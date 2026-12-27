/**
 * RabbitMQ queue adapter implementation.
 *
 * Uses AMQP 0-9-1 via amqplib for delayed job storage.
 * Implements polling via basicGet (NOT push consume) and uses
 * per-message TTL + dead-letter-exchange for delayed re-delivery.
 *
 * NOTE: This adapter uses a static `node:buffer` import because amqplib's
 * frame codec requires `Buffer.isBuffer(content)` and throws otherwise.
 * This is a forced, scoped deviation (no web-standard substitute exists).
 *
 * @module
 */

import { Buffer } from 'node:buffer';
import { RabbitMqQueueRefusedError, StaleClaimError } from '../errors.ts';
import type { QueueAdapter } from './queue-adapter.ts';
import type {
  IAmqpQueueChannel,
  IAmqpQueueConnection,
  IAmqpQueueMessage,
  RabbitMqQueueOptions,
  StoredJob,
  StoredRecurring,
} from '../interfaces/index.ts';
import type { IRuntimeServices } from '@setu-ts/common';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  deadlineRangeError,
  describeError,
  ReconnectSupervisor,
  resolveProbeTiming,
  withDeadline,
} from '@setu-ts/common';
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import { checks } from '../options.ts';

/**
 * Lazily load amqplib at runtime.
 *
 * @returns The amqplib module
 * @throws {Error} If the amqplib package cannot be resolved
 */
async function loadAmqplib(): Promise<typeof import('amqplib')> {
  try {
    return await import('amqplib');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('amqplib', {
      requiredBy: '@setu-ts/queue-plugin',
      cause: error,
    });
  }
}

/**
 * Validate that the supplied object has the structural shape required by
 * RabbitMqQueue. Checks the exact AMQP methods used.
 *
 * @param client - The object to validate
 * @returns `true` if structural checks pass
 */
export function validateClient(client: unknown): client is IAmqpQueueConnection {
  if (client === null || typeof client !== 'object') {
    return false;
  }
  const required = ['createChannel', 'close'];
  for (const method of required) {
    if (typeof (client as Record<string, unknown>)[method] !== 'function') {
      return false;
    }
  }
  return true;
}

/**
 * Resolve the AMQP connection: prefer injected client, then lazy-load amqplib.
 *
 * @param url - RabbitMQ connection URL
 * @param injectedClient - Optionally injected AMQP connection
 * @returns The resolved connection
 * @throws {Error} If no client injected and amqplib cannot be loaded
 */
async function resolveClient(
  url: string,
  injectedClient: IAmqpQueueConnection | undefined,
  runtime: IRuntimeServices,
): Promise<IAmqpQueueConnection> {
  if (injectedClient !== undefined) {
    return injectedClient;
  }
  const amqplib = await loadAmqplib();
  // amqplib's socket `timeout` is an IDLE timeout, armed until the AMQP open
  // handshake ends: it fails a silent peer (audit L1) but not one trickling
  // bytes (audit N2). The deadline bounds the whole attempt; a connection that
  // opens after it is closed at once, since the supervisor has moved on.
  const attempt = amqplib.connect(url, {
    timeout: CONNECT_TIMEOUT_MS,
    // Without it the socket holds a small frame back until the previous one is
    // acknowledged, up to 40 ms, on every enqueue and settle.
    noDelay: true,
  }) as unknown as Promise<IAmqpQueueConnection>;
  let expired = false;
  try {
    return await withDeadline(() => attempt, {
      timeoutMs: CONNECT_TIMEOUT_MS,
      onTimeout: () => {
        expired = true;
        return new Error(
          `RabbitMQ did not complete the connection within ${CONNECT_TIMEOUT_MS} ms`,
        );
      },
      timing: {
        setTimer: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimer: (handle) => runtime.clearTimeout(handle),
      },
    });
  } catch (error) {
    if (expired) {
      attempt.then(
        (late) => closeWithin(runtime, null, late),
        () => undefined,
      );
    }
    throw error;
  }
}

/** What a `connect()` that a `disconnect()` overtook rejects with. */
function disconnectedWhileConnecting(): Error {
  return new Error('RabbitMqQueue was disconnected while it was connecting');
}

/** Bound on one close, of a channel or of a connection, in ms. */
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * Closes a channel and then a connection, waiting at most
 * {@linkcode CLOSE_TIMEOUT_MS} for each. Never rejects: a fault can already have
 * closed either one, and a server that does not answer would otherwise be waited
 * for without end.
 *
 * Both ignore their `'error'` event meanwhile, since the adapter's own listeners
 * may be gone and an unlistened one ends the process. The connection needs it
 * from the start: amqplib reports a lost socket there, not on the channel.
 *
 * A connection that did not answer has its socket ended. amqplib would keep it,
 * and the process, until its heartbeat gave up: up to three minutes later at
 * RabbitMQ's default, and never where heartbeats are off.
 */
async function closeWithin(
  runtime: IRuntimeServices,
  channel: IAmqpQueueChannel | null,
  connection: IAmqpQueueConnection | null,
): Promise<void> {
  const listenAgain = [ignoreErrors(channel), ignoreErrors(connection)] as const;
  const answers = async (target: { close(): Promise<void> }): Promise<boolean> => {
    let expired = false;
    try {
      await withDeadline(() => target.close(), {
        timeoutMs: CLOSE_TIMEOUT_MS,
        onTimeout: () => {
          expired = true;
          return new Error(`RabbitMQ did not answer the close within ${CLOSE_TIMEOUT_MS} ms`);
        },
        timing: resolveProbeTiming(runtime),
      });
    } catch {
      // Closed already, or not answered: either way there is nothing to wait for.
    }
    return !expired;
  };
  // An unanswered target keeps its listener: its error can still come.
  if (channel !== null && (await answers(channel))) listenAgain[0]();
  if (connection === null) return;
  if (await answers(connection)) listenAgain[1]();
  else endSocket(connection);
}

/** Ignores a target's `'error'` event until the returned function is called. */
function ignoreErrors(target: unknown): () => void {
  const emitter = target as {
    on?: (event: 'error', listener: () => void) => void;
    off?: (event: 'error', listener: () => void) => void;
  } | null;
  if (typeof emitter?.on !== 'function') return () => {};
  const ignore = (): void => {};
  emitter.on('error', ignore);
  return () => emitter.off?.('error', ignore);
}

/** Fails the socket under an amqplib connection, where the driver exposes one. */
function endSocket(connection: unknown): void {
  const { connection: driver } = connection as {
    connection?: { stream?: { destroy?: (error: Error) => void } };
  };
  try {
    driver?.stream?.destroy?.(new Error('RabbitMQ did not answer the connection close'));
  } catch {
    // Best effort; a heartbeat, where there is one, ends it later.
  }
}

/**
 * Parses a message body as a stored job.
 * @param payload - The body as UTF-8 text
 * @returns The job, or `null` when the body is not JSON, not an object, or lacks a string `id` or
 *   `name`, `data`, or a finite `attempts`, `maxAttempts` or `availableAtMs`
 */
function parseStoredJob<T>(payload: string): StoredJob<T> | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const job = value as Record<string, unknown>;
  const finite = (key: string): boolean => Number.isFinite(job[key]);
  return typeof job['id'] === 'string' &&
    typeof job['name'] === 'string' &&
    'data' in job &&
    finite('attempts') &&
    finite('maxAttempts') &&
    finite('availableAtMs')
    ? (value as StoredJob<T>)
    : null;
}

/** Bound on one whole connection attempt, TCP and AMQP handshake together, in ms. */
const CONNECT_TIMEOUT_MS = 10_000;
type RabbitPublishOperation = 'enqueue' | 'requeue' | 'dead-letter' | 'quarantine';

function publishCause(queue: string, cause: unknown): Error {
  let detail = 'driver diagnostic unavailable';
  try {
    detail = describeError(cause);
  } catch {
    // Diagnostics must never replace the original rejection retained below.
  }
  return new Error(
    `RabbitMQ did not confirm the job published to queue ${JSON.stringify(queue)}: ${detail}`,
    { cause },
  );
}

/** Default bound on one job publish, including its confirm, in ms. */
export const DEFAULT_PUBLISH_TIMEOUT_MS = 15_000;

/**
 * Resolves and validates `publishTimeoutMs`. Shared by
 * `QueuePlugin(...)` (which refuses a bad value at construction) and the
 * adapter constructor, so both read one rule.
 *
 * `messaging-plugin`'s RabbitMQ broker carries the same rule; it is restated
 * here because AI_GUIDELINES §2.2 forbids a plugin importing another plugin,
 * and the validation itself is the shared `deadlineRangeError` in `common`.
 *
 * @param value - The configured bound, or `undefined` for the default
 * @returns The bound in milliseconds (`0` = unbounded)
 * @throws {RangeError} When the value is outside `0`–`2147483647` or not finite
 */
export function resolvePublishTimeoutMs(value: number | undefined): number {
  const resolved = value === undefined ? DEFAULT_PUBLISH_TIMEOUT_MS : value;
  const refusal = deadlineRangeError('queue-plugin: options.publishTimeoutMs', resolved);
  if (refusal !== null) {
    throw refusal;
  }
  return resolved;
}

const DEFAULT_PREFIX = 'he.queue';

/**
 * Checks the RabbitMQ options, for `QueuePlugin` and for `RabbitMqQueue` itself.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When `publishTimeoutMs` is out of its range, or `prefix`
 *   leaves no room for a job name
 * @throws {Error} When the given connection lacks a method the queue uses
 * @internal
 */
export function checkRabbitMqQueueOptions(options: RabbitMqQueueOptions | undefined): void {
  const given = checks.object('options', options);
  if (given === undefined) return;
  resolvePublishTimeoutMs(given.publishTimeoutMs);
  if (given.persistentMessages !== undefined && typeof given.persistentMessages !== 'boolean') {
    throw new TypeError('queue-plugin: options.persistentMessages must be a boolean');
  }
  checks.text('url', given.url);
  if (given.client !== undefined && !validateClient(given.client)) {
    throw new Error(
      'Injected AMQP client does not match the required structural shape ' +
        '(needs: createChannel, close)',
    );
  }
  const prefix = checks.text('prefix', given.prefix) ?? DEFAULT_PREFIX;
  // Refused here rather than at the first queue declaration, which would
  // leave the channel waiting for a reply forever (see fitsAmqpShortString).
  if (!fitsAmqpShortString(`${prefix}.x.ready`)) {
    throw new RangeError(
      "RabbitMqQueue: prefix leaves no room for a job name within AMQP's 255 UTF-8 bytes",
    );
  }
  checks.func('reportWarning', given.reportWarning);
}

/**
 * The close-listener members of an amqplib channel (an `EventEmitter`). Read
 * structurally, so an injected facade without them still publishes; it then
 * relies on `publishTimeoutMs` alone to settle a confirm that never arrives.
 */
interface CloseObservable {
  on(event: 'close' | 'error', listener: () => void): unknown;
  off(event: 'close', listener: () => void): unknown;
}

/**
 * Whether a channel exposes the `on`/`off` pair a per-publish close listener
 * needs.
 *
 * @param channel - The channel to inspect
 * @returns `true` when both members are functions
 */
function isCloseObservable(channel: unknown): channel is CloseObservable {
  return (
    typeof channel === 'object' &&
    channel !== null &&
    typeof (channel as { on?: unknown }).on === 'function' &&
    typeof (channel as { off?: unknown }).off === 'function'
  );
}

/**
 * Publishes on a confirm channel and settles on the broker's answer.
 *
 * amqplib throws SYNCHRONOUSLY when the channel is already closed (probed);
 * the executor turns that into a rejection, so the returned promise is the
 * only failure channel.
 *
 * The promise ALSO rejects when the channel closes before the confirm
 * arrives. amqplib 0.10.x, which an application can inject, drains its unconfirmed callbacks on close, but the
 * drain stops at the first slot an out-of-order confirm already settled, so
 * a later callback can never run — and with `publishTimeoutMs: 0` nothing
 * else would settle `add()`, `requeue()` or `deadLetter()` (the last two would
 * also never ack the reserved job). The listener is removed once the publish
 * settles either way, so a long-lived channel accumulates none.
 *
 * @param channel - The confirm channel
 * @param queue - Target queue (via the default exchange)
 * @param content - Job body
 * @param options - Publish options
 * @returns Resolves once RabbitMQ accepts the job
 */
function publishConfirmed(
  channel: IAmqpQueueChannel,
  queue: string,
  content: Buffer,
  options: Record<string, unknown>,
  source: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const observable = isCloseObservable(channel) ? channel : null;
    let settled = false;
    const settle = (err: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      observable?.off('close', onClose);
      if (err === null || err === undefined) {
        resolve();
        return;
      }
      // amqplib's first close listener drains confirm callbacks before ours.
      // Its close failure is not the broker's explicit `message nacked` refusal.
      let channelClosed = false;
      try {
        channelClosed = err instanceof Error && err.message === 'channel closed';
      } catch {
        // A hostile accessor cannot escape the confirm callback or replace err.
      }
      const Fault = channelClosed ? BackendOutcomeUnknownError : BackendUnavailableError;
      reject(new Fault(source, { cause: publishCause(queue, err) }));
    };
    const onClose = (): void => {
      if (settled) return;
      settled = true;
      observable?.off('close', onClose);
      reject(
        new BackendOutcomeUnknownError(source, {
          cause: new Error(
            `RabbitMQ channel closed before the confirm for queue "${queue}" arrived`,
          ),
        }),
      );
    };
    observable?.on('close', onClose);
    try {
      channel.publish('', queue, content, options, settle);
    } catch (error) {
      settled = true;
      observable?.off('close', onClose);
      reject(new BackendUnavailableError(source, { cause: publishCause(queue, error) }));
    }
  });
}

/**
 * Whether a value fits an AMQP short string: at most 255 UTF-8 bytes.
 *
 * Queue names are short strings, and amqplib claims the channel's RPC reply
 * slot BEFORE it encodes a declaration — so an oversized name is refused only
 * after the channel is left waiting for an answer that never comes, and every
 * later operation on it queues behind that (M106 audit O4). Callers check first.
 *
 * @param value - The name to measure
 * @returns Whether it can be encoded
 */
function fitsAmqpShortString(value: string): boolean {
  return new TextEncoder().encode(value).length <= 255;
}

/** AMQP's class id of the queue methods. */
const AMQP_QUEUE_CLASS = 50;

/**
 * RabbitMQ's reply code when it refused a queue declaration for its settings
 * (`406`) or for missing permission (`403`); `null` for any other failure.
 */
function refusalCode(error: unknown): number | null {
  const { code, classId } = (error ?? {}) as { code?: unknown; classId?: unknown };
  return classId === AMQP_QUEUE_CLASS && (code === 403 || code === 406) ? code : null;
}

/** The highest job priority the queue declares and forwards (plan M149 D4). */
export const RABBITMQ_MAX_PRIORITY = 9;

/** A reserved message not settled yet, and the job read from it. */
interface HeldMessage {
  readonly message: unknown;
  readonly job: StoredJob<unknown>;
}

/**
 * RabbitMQ queue adapter implementation.
 *
 * Uses AMQP 0-9-1 via amqplib. Implements the claim-based reserve
 * pattern to prevent double-dispatch. Uses polling via basicGet
 * (NOT push consume) and per-message TTL + DLX for delayed re-delivery.
 *
 * Key topology per job name `<n>`:
 * - `he.queue.<n>.ready` - Ready queue (polling via basicGet), `x-max-priority: 9`
 * - `he.queue.<n>.delay` - Delay queue (TTL + DLX → ready)
 * - `he.queue.<n>.dead` - Dead queue (final resting place)
 *
 * All queues are reached via the default exchange (routing key = queue name).
 *
 * @since 0.1.0
 */
export class RabbitMqQueue implements QueueAdapter {
  #runtime: IRuntimeServices;
  #url: string;
  #injectedClient: IAmqpQueueConnection | undefined;
  #prefix: string;
  #persistentMessages: boolean;
  #publishTimeoutMs: number;
  #reportWarning: ((message: string) => void) | undefined;
  #connection: IAmqpQueueConnection | null = null;
  #channel: IAmqpQueueChannel | null = null;
  /** Whether `#channel` is a confirm channel (set where the channel is made). */
  #confirmed = false;
  /** Whether the no-confirm-channel warning has been reported (once). */
  #warnedUnconfirmed = false;
  #ready = false;
  #supervisor: ReconnectSupervisor;
  /** The connect and the disconnect in progress, when there is one. */
  #connecting: Promise<void> | undefined;
  #disconnecting: Promise<void> | undefined;
  /** Counts disconnects. Work that waited checks it, to see that one overtook it. */
  #disconnects = 0;
  #disposeConnectionFault: () => void = () => {};
  #disposeChannelFault: () => void = () => {};
  /**
   * No shared state to hold a global rate window, so `QueueService.process`
   * refuses a `ProcessOptions.limiter` with a `QueueRateLimitUnsupportedError`
   * (plan M149 D5).
   *
   * @since 0.14.0
   */
  readonly supportsRateLimit = false;
  /**
   * M70c: present only when the connection exposes `on?`; its absence is
   * *unknown* reachability, not `false`.
   * A fault returns false immediately; otherwise a throwaway channel round trip
   * measures reachability. QueueService bounds and caches this probe.
   *
   * @since 0.1.0
   */
  isHealthy?: () => Promise<boolean>;
  /**
   * Unacknowledged messages by job name, then by claim token. Not by job id:
   * two messages can carry one id, and each must be settled on its own.
   */
  #processing: Map<string, Map<string, HeldMessage>>;
  // Recurring jobs (in-memory, non-durable)
  #recurringJobs: Map<string, StoredRecurring>;
  /** Job names whose queues this connection has declared. */
  #asserted = new Set<string>();
  /** Declarations not answered yet, by job name. */
  #declaring = new Map<string, Promise<void>>();

  /**
   * Creates a new RabbitMQ queue adapter.
   *
   * @param runtime - Runtime services for clock conversion (absolute → relative TTL)
   * @param options - RabbitMQ connection and configuration options
   */
  constructor(runtime: IRuntimeServices, options?: RabbitMqQueueOptions) {
    checkRabbitMqQueueOptions(options);
    this.#runtime = runtime;
    this.#url = options?.url ?? 'amqp://localhost:5672';
    this.#injectedClient = options?.client;
    this.#prefix = options?.prefix ?? DEFAULT_PREFIX;
    this.#persistentMessages = options?.persistentMessages ?? true;
    this.#publishTimeoutMs = resolvePublishTimeoutMs(options?.publishTimeoutMs);
    this.#reportWarning = options?.reportWarning;
    this.#processing = new Map();
    this.#recurringJobs = new Map();
    this.#supervisor = this.#createSupervisor();
  }

  /**
   * Get the ready queue name for a job name.
   */
  #readyQueue(name: string): string {
    return `${this.#prefix}.${name}.ready`;
  }

  /**
   * Get the delay queue name for a job name.
   */
  #delayQueue(name: string): string {
    return `${this.#prefix}.${name}.delay`;
  }

  /**
   * Get the dead queue name for a job name.
   */
  #deadQueue(name: string): string {
    return `${this.#prefix}.${name}.dead`;
  }

  /**
   * Why this adapter cannot use a job name, or `null` when it can. The derived
   * `<prefix>.<name>.ready` / `.delay` queue names (the longest suffixes) must
   * each fit an AMQP short string. The text never quotes the name, which may
   * be caller data. `QueueService` calls this at `process()` and
   * `addRecurring()` so an unusable name fails at registration rather than on
   * every poll.
   *
   * @param name - The job name
   * @returns The refusal text, or `null`
   * @internal
   */
  jobNameProblem(name: string): string | null {
    return fitsAmqpShortString(this.#readyQueue(name)) &&
      fitsAmqpShortString(this.#delayQueue(name))
      ? null
      : "RabbitMqQueue cannot use the job name: its queue names exceed AMQP's 255 UTF-8 byte limit";
  }

  /**
   * Declares a consumed name's queues before the first poll, so a queue RabbitMQ
   * refuses stops the start instead of failing every poll.
   *
   * @param name - The job name
   * @throws {RabbitMqQueueRefusedError} When RabbitMQ refuses one
   * @throws {BackendUnavailableError} When it could not be asked
   * @internal
   */
  async prepareConsumer(name: string): Promise<void> {
    const source = 'queue-plugin: rabbitmq declare';
    try {
      await withDeadline(() => this.#assertQueues(name), {
        timeoutMs: this.#publishTimeoutMs,
        onTimeout: () =>
          new Error(
            `RabbitMQ did not answer within ${this.#publishTimeoutMs} ms (publishTimeoutMs)`,
          ),
        timing: resolveProbeTiming(this.#runtime),
      });
    } catch (error) {
      if (error instanceof RabbitMqQueueRefusedError || error instanceof RangeError) throw error;
      throw new BackendUnavailableError(source, { cause: error });
    }
  }

  /**
   * Declares a name's queues once per connection. Callers at the same time share
   * one declaration.
   */
  async #assertQueues(name: string, operation?: RabbitPublishOperation): Promise<void> {
    if (!this.#channel || !this.#connection) {
      throw new Error('RabbitMqQueue is not connected');
    }

    // Checked before any channel operation: every path reaches the channel
    // through here first, and an oversized queue name would leave the
    // channel's RPC slot waiting forever.
    const problem = this.jobNameProblem(name);
    if (problem !== null) throw new RangeError(problem);
    const asserted = this.#asserted;
    if (asserted.has(name)) return;
    let declaration = this.#declaring.get(name);
    if (declaration === undefined) {
      const declaring = this.#declaring;
      const pending = this.#declareQueues(this.#connection, name)
        .then(() => void asserted.add(name))
        .finally(() => declaring.delete(name));
      declaring.set(name, pending);
      declaration = pending;
    }
    try {
      await declaration;
    } catch (cause) {
      if (operation === undefined || cause instanceof RabbitMqQueueRefusedError) throw cause;
      throw new BackendUnavailableError(this.#publishSource(operation), {
        cause: new Error(
          `RabbitMQ could not declare the queues of ${JSON.stringify(this.#readyQueue(name))} before ${operation}`,
          { cause },
        ),
      });
    }
  }

  /**
   * Declares the three queues of a name, on a channel of its own: RabbitMQ
   * closes the channel a refused declaration came on.
   */
  async #declareQueues(connection: IAmqpQueueConnection, name: string): Promise<void> {
    const ready = this.#readyQueue(name);
    const channel = await connection.createChannel();
    // amqplib throws an 'error' nothing listens to. The declaration carries it.
    (channel as Partial<Pick<CloseObservable, 'on'>>).on?.('error', () => {});
    try {
      // Ready: a priority queue. RabbitMQ's own direction is larger is higher,
      // as `AddJobOptions.priority` (plan M149 D4).
      await this.#declareQueue(
        channel,
        ready,
        { durable: true, maxPriority: RABBITMQ_MAX_PRIORITY },
        `durable and x-max-priority ${RABBITMQ_MAX_PRIORITY}, which queues made before 0.14.0 lack`,
      );
      // Delay: an expired message goes back to the ready queue.
      await this.#declareQueue(
        channel,
        this.#delayQueue(name),
        { durable: true, deadLetterExchange: '', deadLetterRoutingKey: ready },
        `durable and dead-lettering to ${JSON.stringify(ready)}`,
      );
      await this.#declareQueue(channel, this.#deadQueue(name), { durable: true }, 'durable');
    } finally {
      // Not awaited: a server that does not answer would leave the caller
      // waiting for ever. A refusal has closed the channel already, which throws.
      void Promise.resolve()
        .then(() => channel.close())
        .catch(() => {});
    }
  }

  async #declareQueue(
    channel: IAmqpQueueChannel,
    queue: string,
    options: Record<string, unknown>,
    settings: string,
  ): Promise<void> {
    try {
      await channel.assertQueue(queue, options);
    } catch (error) {
      const code = refusalCode(error);
      if (code === null) throw error;
      throw new RabbitMqQueueRefusedError(queue, code, settings, error);
    }
  }

  connect(): Promise<void> {
    if (this.#connecting !== undefined) return this.#connecting;
    const connecting = this.#connect(this.#untilDisconnect()).finally(() => {
      if (this.#connecting === connecting) this.#connecting = undefined;
    });
    this.#connecting = connecting;
    return connecting;
  }

  /** A check that turns true once `disconnect()` is called. */
  #untilDisconnect(): () => boolean {
    const now = this.#disconnects;
    return () => this.#disconnects !== now;
  }

  async #connect(overtaken: () => boolean): Promise<void> {
    if (this.#disconnecting !== undefined) await this.#disconnecting;
    if (overtaken()) throw disconnectedWhileConnecting();
    if (this.#ready) return;
    const owned = this.#injectedClient === undefined;
    const opened = await resolveClient(this.#url, this.#injectedClient, this.#runtime);
    if (overtaken()) {
      await closeWithin(this.#runtime, null, owned ? opened : null);
      throw disconnectedWhileConnecting();
    }
    this.#connection = opened;
    this.#supervisor = this.#createSupervisor();
    this.#supervisor.start();
    // Install the connection fault listener BEFORE `createChannel()`: the
    // broker can reset the socket while the channel is being created, and an
    // unlistened connection `'error'` is an unhandled event that crashes the
    // host process — a defect a fake-based test can never construct (a fake
    // connection never emits).
    this.#installConnectionFaultListener();
    let channel: IAmqpQueueChannel;
    try {
      channel = await this.#openChannel(opened);
    } catch (error) {
      // Left running, this attempt's supervisor would replace the connection of
      // a later `connect()`.
      if (!overtaken()) await this.disconnect();
      throw error;
    }
    if (overtaken()) {
      await closeWithin(this.#runtime, channel, owned ? opened : null);
      throw disconnectedWhileConnecting();
    }
    this.#channel = channel;
    this.#ready = true;
    // Guard the channel the same way: amqplib emits `'close'` on every channel
    // when the connection resets, and `'error'` when RabbitMQ closes the channel.
    this.#installChannelFaultListener();
    // Expose the probe only once the lifecycle is ready. A connection without
    // an `on` surface is *unknown* reachability, not `false` (the indicator
    // reads absence, not a false positive).
    if (this.#connection !== null && typeof this.#connection.on === 'function') {
      this.isHealthy = (): Promise<boolean> =>
        this.#supervisor.faulted ? Promise.resolve(false) : this.#openThrowawayChannel();
    } else {
      delete this.isHealthy;
    }
  }

  /**
   * Open a dedicated AMQP channel so a paused broker cannot report reachable.
   * Release it even if the caller's probe deadline has already elapsed; the
   * shared processing channel must never be touched by a health poll.
   */
  async #openThrowawayChannel(): Promise<boolean> {
    const connection = this.#connection;
    if (connection === null) return false;
    try {
      const channel = await connection.createChannel();
      try {
        return true;
      } finally {
        if (typeof channel.close === 'function') await channel.close();
      }
    } catch {
      // A refused round trip is positively unreachable; a hung one is resolved
      // as unknown by QueueService's outer bound.
      return false;
    }
  }

  /**
   * Opens the adapter's channel: a confirm channel when the connection can
   * open one (a real amqplib connection always can), otherwise a plain channel
   * — reported once, since its publishes resolve before RabbitMQ has stored
   * the job.
   */
  async #openChannel(connection: IAmqpQueueConnection): Promise<IAmqpQueueChannel> {
    if (typeof connection.createConfirmChannel === 'function') {
      const channel = await connection.createConfirmChannel();
      this.#confirmed = true;
      return channel;
    }
    const channel = await connection.createChannel();
    this.#confirmed = false;
    if (!this.#warnedUnconfirmed) {
      this.#warnedUnconfirmed = true;
      this.#reportWarning?.(
        'RabbitMqQueue: the injected AMQP connection has no createConfirmChannel(), so job ' +
          'publishes are NOT confirmed: add() resolves before RabbitMQ has stored the job, ' +
          'and a broker failure can lose it',
      );
    }
    return channel;
  }

  /**
   * Publishes one job message to `queue` through the default exchange —
   * persistent unless `persistentMessages: false`, and, on a confirm channel,
   * resolving only once the broker has accepted it. Every publish site goes
   * through here, so no site can drift from the durability policy. Bounded by
   * the caller through {@linkcode RabbitMqQueue.#bounded}.
   */
  async #publish(
    channel: IAmqpQueueChannel,
    queue: string,
    content: Buffer,
    source: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    // Set only when enabled, so `persistentMessages: false` publishes exactly
    // what every release before 0.9.0 published.
    const options: Record<string, unknown> = this.#persistentMessages
      ? { ...extra, persistent: true }
      : { ...extra };
    if (!this.#confirmed) {
      channel.publish('', queue, content, options);
      return;
    }
    await publishConfirmed(channel, queue, content, options, source);
  }

  /**
   * Runs one publish operation — queue declarations included — under
   * `publishTimeoutMs`. The bound covers EVERY broker round trip, not only
   * the confirm: a paused broker keeps its socket open, so a queue assert
   * never answers either (measured on the messaging broker's equivalent
   * exchange assert), and bounding only the confirm would leave the call
   * pending before the bound armed.
   */
  async #bounded(queue: string, source: string, run: () => Promise<void>): Promise<void> {
    const timeoutMs = this.#publishTimeoutMs;
    await withDeadline(
      async () => {
        try {
          await run();
        } catch (error) {
          if (
            error instanceof BackendUnavailableError ||
            error instanceof BackendOutcomeUnknownError ||
            error instanceof RabbitMqQueueRefusedError
          )
            throw error;
          throw new BackendUnavailableError(source, { cause: publishCause(queue, error) });
        }
      },
      {
        timeoutMs,
        onTimeout: () =>
          new BackendOutcomeUnknownError(source, {
            cause: new Error(
              `RabbitMQ did not accept the job published to queue "${queue}" within ` +
                `${timeoutMs} ms (publishTimeoutMs); it may still be accepted`,
            ),
          }),
        timing: {
          setTimer: (fn, ms) => this.#runtime.setTimeout(fn, ms),
          clearTimer: (handle) => this.#runtime.clearTimeout(handle),
        },
      },
    );
  }

  #publishSource(operation: RabbitPublishOperation): string {
    return `queue-plugin: rabbitmq ${operation}`;
  }

  #createSupervisor(): ReconnectSupervisor {
    const overtaken = this.#untilDisconnect();
    return new ReconnectSupervisor({
      runtime: this.#runtime,
      mode: 'drive',
      reconnect: () => this.#reconnect(overtaken),
      reassert: () => {
        if (!overtaken()) this.#forgetDeclarations();
        return Promise.resolve();
      },
      replay: () => Promise.resolve(),
      attachFaultListener: () => {
        if (overtaken()) return () => {};
        this.#installConnectionFaultListener();
        this.#installChannelFaultListener();
        const connection = this.#disposeConnectionFault;
        const channel = this.#disposeChannelFault;
        return () => {
          connection();
          channel();
        };
      },
    });
  }

  /** New collections, so an old connection's late answer changes nothing. */
  #forgetDeclarations(): void {
    this.#asserted = new Set();
    this.#declaring = new Map();
  }

  /** Attach before channel creation so a socket error always has a listener. */
  #installConnectionFaultListener(): void {
    this.#disposeConnectionFault();
    this.#disposeConnectionFault = this.#listenForFault(this.#connection, ['error', 'close']);
  }

  #installChannelFaultListener(): void {
    this.#disposeChannelFault();
    this.#disposeChannelFault = this.#listenForFault(this.#channel, ['error', 'close']);
  }

  #listenForFault(target: unknown, events: readonly string[]): () => void {
    const observable = target as {
      on?: (event: string, listener: () => void) => void;
      off?: (event: string, listener: () => void) => void;
    } | null;
    if (observable === null || typeof observable.on !== 'function') return () => {};
    const listener = () => this.#supervisor.fault();
    for (const event of events) observable.on(event, listener);
    return () => {
      for (const event of events) observable.off?.(event, listener);
    };
  }

  /**
   * Re-open only the channel for caller-owned connections.
   *
   * A shutdown can overtake an attempt at any wait, and a later `connect()` can
   * then have replaced the channel, the connection and the supervisor. Such an
   * attempt closes what it opened itself and changes nothing else.
   */
  async #reconnect(overtaken: () => boolean): Promise<void> {
    const owned = this.#injectedClient === undefined;
    await closeWithin(this.#runtime, this.#channel, owned ? this.#connection : null);
    if (overtaken()) return;
    if (owned) {
      const opened = await resolveClient(this.#url, undefined, this.#runtime);
      if (overtaken()) {
        await closeWithin(this.#runtime, null, opened);
        return;
      }
      this.#connection = opened;
      this.#installConnectionFaultListener();
    }
    const connection = this.#connection!;
    const channel = await this.#openChannel(connection);
    if (overtaken()) {
      await closeWithin(this.#runtime, channel, owned ? connection : null);
      return;
    }
    this.#channel = channel;
    this.#installChannelFaultListener();
    this.#processing.clear();
  }

  disconnect(): Promise<void> {
    this.#disconnects++;
    this.#connecting = undefined;
    // Shared by overlapping calls: a second run of its own could finish first,
    // and the one still waiting would then clear what a new `connect()` opened.
    this.#disconnecting ??= this.#disconnect().finally(() => {
      this.#disconnecting = undefined;
    });
    return this.#disconnecting;
  }

  async #disconnect(): Promise<void> {
    this.#supervisor.stop();
    this.#disposeConnectionFault();
    this.#disposeChannelFault();
    // Clear processing state
    this.#processing.clear();
    // Clear asserted queues so they are re-asserted on next connect
    this.#forgetDeclarations();
    delete this.isHealthy;
    // Best-effort and bounded: after an outage amqplib has already closed both,
    // and one that is lost during this never answers. A caller's own connection
    // stays open.
    const owned = this.#injectedClient === undefined;
    await closeWithin(this.#runtime, this.#channel, owned ? this.#connection : null);
    this.#channel = null;
    if (owned) this.#connection = null;
    this.#ready = false;
  }

  isReady(): boolean {
    return this.#ready;
  }

  async enqueue<T>(job: StoredJob<T>): Promise<void> {
    const source = this.#publishSource('enqueue');
    if (!this.#channel || this.#supervisor.faulted) {
      throw new BackendUnavailableError(source, {
        cause: new Error(
          `RabbitMqQueue is not connected or its channel is faulted for queue ${JSON.stringify(this.#readyQueue(job.name))}`,
        ),
      });
    }

    const problem = this.jobNameProblem(job.name);
    if (problem !== null) throw new RangeError(problem);

    const channel = this.#channel;
    const content = Buffer.from(JSON.stringify(job), 'utf8');
    const readyQ = this.#readyQueue(job.name);
    const delayQ = this.#delayQueue(job.name);

    // Check if delayed (availableAtMs > now)
    const now = this.#runtime.now();
    const delayed = job.availableAtMs > now;
    // The message priority is set on BOTH publishes: on the ready queue it is
    // what orders due jobs; on the delay queue it is what the dead-letter
    // exchange carries back to the ready queue when the delay expires. A job
    // without a priority publishes exactly what every release before 0.14.0
    // published.
    const priorityOption: Record<string, unknown> =
      job.priority === undefined ? {} : { priority: job.priority };
    await this.#bounded(delayed ? delayQ : readyQ, source, async () => {
      await this.#assertQueues(job.name, 'enqueue');
      await this.#publish(
        channel,
        delayed ? delayQ : readyQ,
        content,
        source,
        delayed
          ? { expiration: job.availableAtMs - now, ...priorityOption }
          : { ...priorityOption },
      );
    });
  }

  async reserve<T>(name: string, limit: number, _nowMs: number): Promise<readonly StoredJob<T>[]> {
    if (!this.#channel) {
      throw new Error('RabbitMqQueue is not connected');
    }

    await this.#assertQueues(name);

    const readyQ = this.#readyQueue(name);
    const processing = this.#getOrCreateProcessing(name);
    const result: StoredJob<T>[] = [];

    // Poll up to limit times, stopping at first false (BasicGetEmpty)
    for (let i = 0; i < limit; i++) {
      const msg = await this.#channel.get(readyQ, { noAck: false });
      if (msg === false) {
        // Empty queue sentinel - stop polling
        break;
      }

      const job = parseStoredJob<T>(msg.content.toString('utf8'));
      if (job === null) {
        // A body that is not a stored job cannot be claimed, run or settled.
        // Throwing here would strand the messages already fetched this call, so
        // it is moved, bytes unchanged, into the dead queue (audit L4).
        try {
          await this.#quarantine(name, msg);
        } catch (error) {
          // The dead queue refused the move (a reject-publish length policy, or
          // a blocked broker past publishTimeoutMs). Stop fetching and return
          // what was claimed; the message stays unacknowledged until the
          // channel closes, then is redelivered and moved again (audit N1).
          this.#reportWarning?.(
            `${error instanceof BackendUnavailableError || error instanceof BackendOutcomeUnknownError ? error.source : this.#publishSource('quarantine')}: a RabbitMQ message that is not a stored job could not be moved to ` +
              'the dead queue; it stays unacknowledged until the channel closes',
          );
          break;
        }
        continue;
      }
      const token = this.#runtime.uuid();
      job.claimToken = token;

      // Claim the job
      processing.set(token, { message: msg, job: job as StoredJob<unknown> });
      result.push(job);
    }

    return result as readonly StoredJob<T>[];
  }

  /**
   * Moves an unreadable message into the dead queue with its bytes unchanged,
   * then acks it, and warns without echoing the body.
   * @param name - Job name whose ready queue delivered it
   * @param msg - The message as fetched
   */
  async #quarantine(name: string, msg: IAmqpQueueMessage): Promise<void> {
    const channel = this.#channel!;
    const deadQ = this.#deadQueue(name);
    const source = this.#publishSource('quarantine');
    await this.#bounded(deadQ, source, async () => {
      await this.#publish(channel, deadQ, msg.content, source);
    });
    channel.ack(msg);
    this.#reportWarning?.(
      'queue-plugin: a RabbitMQ message that is not a stored job was moved to the dead queue',
    );
  }

  // eslint-disable-next-line require-await
  async ack(name: string, id: string, claimToken?: string): Promise<void> {
    if (!this.#channel) {
      throw new Error('RabbitMqQueue is not connected');
    }

    const { entry, release } = this.#heldMessage(name, id, claimToken);

    // Ack the message
    this.#channel.ack(entry.message);
    release();
  }

  async requeue<T>(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    claimToken?: string,
  ): Promise<void> {
    if (!this.#channel) {
      throw new Error('RabbitMqQueue is not connected');
    }

    // The channel is captured BEFORE any await: a `disconnect()` during the
    // publish nulls `#channel`, and the ack must go to the channel the job was
    // reserved on (a closed one throws, leaving the job unacked for RabbitMQ to
    // redeliver — never lost).
    const channel = this.#channel;
    const { entry, release } = this.#heldMessage(name, id, claimToken);

    // Update job
    const updated = { ...entry.job, availableAtMs, attempts } as StoredJob<T>;

    // Publish to delay queue with fresh TTL, re-setting the message priority
    // so the retried job keeps its position among due jobs (plan M149 F3).
    const content = Buffer.from(JSON.stringify(updated), 'utf8');
    const delayQ = this.#delayQueue(name);
    const now = this.#runtime.now();
    const expiration = Math.max(1, availableAtMs - now);
    // Ack only AFTER the replacement is accepted: acking first would let a
    // broker failure between the two lose the job outright, where this order
    // can at worst run it twice.
    const source = this.#publishSource('requeue');
    await this.#bounded(delayQ, source, async () => {
      await this.#assertQueues(name, 'requeue');
      await this.#publish(channel, delayQ, content, source, {
        expiration,
        ...(entry.job.priority === undefined ? {} : { priority: entry.job.priority }),
      });
    });

    // Ack the original message
    channel.ack(entry.message);

    // Remove from processing
    release();
  }

  async deadLetter(
    name: string,
    id: string,
    nowMs: number,
    claimToken?: string,
    _reason?: 'attempts-exhausted' | 'abandoned',
    _failureName?: string,
  ): Promise<void> {
    if (!this.#channel) {
      throw new Error('RabbitMqQueue is not connected');
    }

    // Captured before any await, for the same reason as `requeue`.
    const channel = this.#channel;
    const { entry, release } = this.#heldMessage(name, id, claimToken);

    // Publish to dead queue — accepted before the ack, as in `requeue`.
    const content = Buffer.from(JSON.stringify(entry.job), 'utf8');
    const deadQ = this.#deadQueue(name);
    const source = this.#publishSource('dead-letter');
    await this.#bounded(deadQ, source, async () => {
      await this.#assertQueues(name, 'dead-letter');
      await this.#publish(channel, deadQ, content, source, { timestamp: nowMs });
    });

    // Ack the original message
    channel.ack(entry.message);

    // Remove from processing
    release();
  }

  // eslint-disable-next-line require-await
  async storeRecurring(rec: StoredRecurring): Promise<void> {
    if (!this.#channel) {
      throw new Error('RabbitMqQueue is not connected');
    }

    this.#recurringJobs.set(rec.id, { ...rec });
  }

  // eslint-disable-next-line require-await
  async fetchRecurringDue(nowMs: number): Promise<readonly StoredRecurring[]> {
    if (!this.#channel) {
      throw new Error('RabbitMqQueue is not connected');
    }

    const due: StoredRecurring[] = [];
    for (const rec of this.#recurringJobs.values()) {
      if (rec.nextRunAtMs <= nowMs) {
        due.push({ ...rec });
      }
    }
    return due as readonly StoredRecurring[];
  }

  // eslint-disable-next-line require-await
  async advanceRecurring(id: string, nextRunAtMs: number): Promise<void> {
    if (!this.#channel) {
      throw new Error('RabbitMqQueue is not connected');
    }

    const rec = this.#recurringJobs.get(id);
    if (!rec) {
      return;
    }
    this.#recurringJobs.set(id, { ...rec, nextRunAtMs });
  }

  /**
   * Finds the message a settlement names.
   * @param name - Job name
   * @param id - Job id the message must carry
   * @param claimToken - Claim token `reserve` returned
   * @returns The held message, and `release`, which forgets only that message
   * @throws {StaleClaimError} When this channel does not hold that delivery
   */
  #heldMessage(
    name: string,
    id: string,
    claimToken: string | undefined,
  ): { readonly entry: HeldMessage; readonly release: () => void } {
    const processing = this.#getOrCreateProcessing(name);
    const entry = claimToken === undefined ? undefined : processing.get(claimToken);
    if (claimToken === undefined || entry === undefined || entry.job.id !== id) {
      throw new StaleClaimError();
    }
    return { entry, release: () => void processing.delete(claimToken) };
  }

  /**
   * Get or create the processing map for a job name.
   */
  #getOrCreateProcessing(name: string): Map<string, HeldMessage> {
    if (!this.#processing.has(name)) {
      this.#processing.set(name, new Map());
    }
    return this.#processing.get(name)!;
  }
}
