/**
 * RabbitMQ queue adapter implementation.
 *
 * Uses AMQP 0-9-1 via amqplib for delayed job storage.
 * Implements polling via basicGet (NOT push consume) and uses
 * shared TTL queues and dead-letter exchanges for delays.
 *
 * NOTE: This adapter uses a static `node:buffer` import because amqplib's
 * frame codec requires `Buffer.isBuffer(content)` and throws otherwise.
 * This is a forced, scoped deviation (no web-standard substitute exists).
 *
 * @module
 */

import { Buffer } from 'node:buffer';
import {
  RabbitMqMessageTooLargeError,
  RabbitMqQueueRefusedError,
  StaleClaimError,
} from '../errors.ts';
import type { QueueAdapter } from './queue-adapter.ts';
import type {
  IAmqpQueueChannel,
  IAmqpQueueConnection,
  IAmqpQueueMessage,
  RabbitMqQueueOptions,
  StoredJob,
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
import { checks, MAX_JOB_ATTEMPTS } from '../options.ts';
import { logId, parseStoredJob } from './stored-job.ts';
import {
  declareDelayLevels,
  declareDelivery,
  declareRabbitMqResource,
  delayedRoute,
  deliveryExchange,
  encodeRabbitMqJobName,
  MAX_ENCODED_JOB_NAME_BYTES,
  MAX_RABBITMQ_DELAY_MS,
  readyBinding,
  undeliverableQueue,
} from './rabbitmq-delays.ts';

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
  // handshake ends. A peer that keeps sending bytes can extend the idle wait.
  // The deadline bounds the whole attempt and ends its socket. Where the runtime
  // ignores `signal`, a connection that still opens is closed below.
  const ending = new AbortController();
  const socketOptions = {
    timeout: CONNECT_TIMEOUT_MS,
    // Without it the socket holds a small frame back until the previous one is
    // acknowledged, up to 40 ms, on every enqueue and settle.
    noDelay: true,
    signal: ending.signal,
  };
  const attempt = amqplib.connect(url, socketOptions) as unknown as Promise<IAmqpQueueConnection>;
  let expired = false;
  try {
    return await withDeadline(() => attempt, {
      timeoutMs: CONNECT_TIMEOUT_MS,
      onTimeout: () => {
        expired = true;
        ending.abort();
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
  timeoutMs: number = CLOSE_TIMEOUT_MS,
): Promise<void> {
  const listenAgain = [ignoreErrors(channel), ignoreErrors(connection)] as const;
  const answers = async (target: { close(): Promise<void> }): Promise<boolean> => {
    let expired = false;
    try {
      await withDeadline(() => target.close(), {
        timeoutMs,
        onTimeout: () => {
          expired = true;
          return new Error(`RabbitMQ did not answer the close within ${timeoutMs} ms`);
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

/**
 * Waits until the frames a refused channel still holds are on the socket.
 *
 * RabbitMQ can refuse a message before all of it is sent. amqplib then frees the
 * channel's number with the rest of the body still buffered, and gives the
 * number to the next channel. The frames of the two mix, and RabbitMQ closes the
 * whole connection (505), which returns every delivery it holds.
 *
 * Call it from the channel's `'error'` event, before amqplib lets the buffer go.
 *
 * @returns Resolves once they are sent or the connection has closed, or
 * `undefined` where the driver does not expose the buffer
 */
function framesSent(
  connection: IAmqpQueueConnection,
  channel: IAmqpQueueChannel,
): Promise<void> | undefined {
  const { ch, connection: driver } = channel as {
    ch?: number;
    connection?: {
      channels?: Record<
        number,
        { buffer?: { once?: (event: 'end', listener: () => void) => void } } | null
      >;
    };
  };
  const buffer = ch === undefined ? undefined : driver?.channels?.[ch]?.buffer;
  if (typeof buffer?.once !== 'function') return undefined;
  return new Promise((resolve) => {
    const done = (): void => {
      (connection as { off?: (event: 'close', listener: () => void) => void }).off?.('close', done);
      resolve();
    };
    buffer.once!('end', done);
    // A socket that is gone sends nothing more.
    connection.on?.('close', done);
  });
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

/** Bound on one whole connection attempt, TCP and AMQP handshake together, in ms. */
const CONNECT_TIMEOUT_MS = 10_000;
const OVER_MAX_MESSAGE_SIZE = /message size \d+ is larger than configured max size (\d+)/;
const MAX_RESERVE_SKIPS = 100;
const MAX_REMEMBERED_ATTEMPTS = 1000;

class RabbitMqPublishNackedError extends BackendUnavailableError {}
class RabbitMqPublishReturnedError extends BackendUnavailableError {}

interface IQueuePublishState {
  readonly pending: Map<string, (error: unknown) => void>;
  limit?: number;
  missing?: boolean;
}

const MANDATORY_RETURN = new Error('RabbitMQ returned the mandatory publish');
const CLOSED_WITHOUT_CONFIRM = new Error('RabbitMQ channel closed before the confirm');

type RabbitPublishOperation = 'enqueue' | 'requeue' | 'dead-letter' | 'quarantine' | 'copy';

function wireMessageId(message: unknown): string | undefined {
  const id = (message as { properties?: { messageId?: unknown } } | null)?.properties?.messageId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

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
  if (!fitsAmqpShortString(undeliverableQueue(prefix))) {
    throw new RangeError(
      "RabbitMqQueue: prefix leaves no room for delay resources within AMQP's 255 UTF-8 bytes",
    );
  }
  checks.func('reportWarning', given.reportWarning);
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
 * @param exchange - Target exchange
 * @param key - Routing key
 * @param content - Job body
 * @param options - Publish options
 * @returns Resolves once RabbitMQ accepts the job
 */
function publishConfirmed(
  channel: IAmqpQueueChannel,
  queue: string,
  exchange: string,
  key: string,
  content: Buffer,
  options: Record<string, unknown> & { messageId: string },
  source: string,
  state: IQueuePublishState,
  signal: AbortSignal,
  confirm: boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const off = channel.off?.bind(channel);
    let settled = false;
    const settle = (err: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      off?.('close', onClose);
      signal.removeEventListener('abort', onAbort);
      state.pending.delete(options.messageId);
      if (err === null || err === undefined) {
        resolve();
        return;
      }
      // amqplib's first close listener drains confirm callbacks before ours.
      // Its close failure is not the broker's explicit `message nacked` refusal.
      let channelClosed = false;
      let nacked = false;
      try {
        channelClosed =
          err === CLOSED_WITHOUT_CONFIRM ||
          (err instanceof Error && err.message === 'channel closed');
        nacked = err instanceof Error && err.message === 'message nacked';
      } catch {
        // A hostile accessor cannot escape the confirm callback or replace err.
      }
      if (channelClosed && state.limit !== undefined) {
        reject(
          content.length > state.limit
            ? new RabbitMqMessageTooLargeError(state.limit)
            : new BackendOutcomeUnknownError(source, {
                cause: new Error('RabbitMQ refused another job', { cause: err }),
              }),
        );
        return;
      }
      const Fault = channelClosed
        ? BackendOutcomeUnknownError
        : nacked
          ? RabbitMqPublishNackedError
          : err === MANDATORY_RETURN
            ? RabbitMqPublishReturnedError
            : BackendUnavailableError;
      reject(new Fault(source, { cause: publishCause(queue, err) }));
    };
    const onClose = (): void => settle(CLOSED_WITHOUT_CONFIRM);
    const onAbort = (): void => settle(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (off !== undefined) channel.on('close', onClose);
    state.pending.set(options.messageId, settle);
    try {
      if (confirm) channel.publish(exchange, key, content, options, settle);
      else {
        channel.publish(exchange, key, content, options);
        // A round trip on the same channel lets an unroutable publish return
        // before the ack. The plain channel still has no publisher confirms.
        void channel.checkQueue(exchange || key).then(() => settle(null), settle);
      }
    } catch (error) {
      settle(error);
    }
  });
}

/**
 * Whether a value fits an AMQP short string: at most 255 UTF-8 bytes.
 *
 * Queue names are short strings, and amqplib claims the channel's RPC reply
 * slot BEFORE it encodes a declaration — so an oversized name is refused only
 * after the channel is left waiting for an answer that never comes, and every
 * later operation on it queues behind that. Callers check first.
 *
 * @param value - The name to measure
 * @returns Whether it can be encoded
 */
function fitsAmqpShortString(value: string): boolean {
  return new TextEncoder().encode(value).length <= 255;
}

/** The highest job priority the queue declares and forwards. */
export const RABBITMQ_MAX_PRIORITY = 9;

/** How long a dead letter that RabbitMQ refused waits before it is published again. */
const DEAD_LETTER_RETRY_MS = 60_000;

/** How often a job name that stays blocked is reported again. */
const BLOCKED_WARNING_MS = 60_000;

/** The most refused dead letters one reserve call publishes again. */
const MAX_DEAD_LETTER_RETRIES = 10;

/** A reserved message not settled yet, and the job read from it. */
interface HeldMessage {
  readonly message: IAmqpQueueMessage;
  readonly id: string;
  readonly attempts: number;
  readonly attemptKey: string;
  settling?: Promise<void>;
  /** Set while RabbitMQ refuses the dead letter: when it died, and when to publish it again. */
  deadLetter?: { readonly nowMs: number; readonly retryAt: number };
}

/**
 * RabbitMQ queue adapter implementation.
 *
 * Uses AMQP 0-9-1 via amqplib. Implements the claim-based reserve
 * pattern to prevent double-dispatch. Uses polling via basicGet
 * (NOT push consume). Each name has a ready queue and a dead queue.
 * All names under one prefix share the delay queues and exchanges.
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
  #publisher: Promise<IAmqpQueueChannel> | undefined;
  #publishChannel: IAmqpQueueChannel | null = null;
  #wire = new WeakMap<IAmqpQueueChannel, IQueuePublishState>();
  /** Connections on which a refused channel still sends, see {@linkcode framesSent}. */
  #sending = new WeakMap<IAmqpQueueConnection, Promise<unknown>>();
  #maxMessageSize = Infinity;
  #topology = new Map<'delivery' | 'levels', Promise<void>>();
  #nextUndeliverableCheck = -Infinity;
  #hasUndeliverable = false;
  /** Per job name, when a blocked move or copy was last reported. */
  readonly #quarantineBlocked = new Map<string, number>();
  readonly #copiesBlocked = new Map<string, number>();
  #rememberedAttempts = new Map<string, number>();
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
   * refuses a `ProcessOptions.limiter` with a `QueueRateLimitUnsupportedError`.
   *
   * @since 0.14.0
   */
  readonly supportsRateLimit = false;

  /** This adapter leaves recurring schedules to the scheduler plugin. @since 0.15.0 */
  readonly supportsRecurring = false;
  /**
   * Present only when the connection exposes `on?`; its absence is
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
    this.#supervisor = this.#createSupervisor();
  }

  /**
   * Get the ready queue name for a job name.
   */
  #readyQueue(name: string): string {
    return `${this.#prefix}.${name}.ready`;
  }

  /**
   * Get the dead queue name for a job name.
   */
  #deadQueue(name: string): string {
    return `${this.#prefix}.${name}.dead`;
  }

  /**
   * Why this adapter cannot use a job name, or `null` when it can. The derived
   * ready queue and the encoded routing key must fit AMQP short strings.
   * The text never quotes the name. `QueueService` checks this when registering a processor.
   *
   * @param name - The job name
   * @returns The refusal text, or `null`
   * @internal
   */
  jobNameProblem(name: string): string | null {
    if (!fitsAmqpShortString(this.#readyQueue(name))) {
      return "RabbitMqQueue cannot use the job name: its queue names exceed AMQP's 255 UTF-8 byte limit";
    }
    if (new TextEncoder().encode(encodeRabbitMqJobName(name)).length > MAX_ENCODED_JOB_NAME_BYTES) {
      return `RabbitMqQueue cannot use the job name: its encoded name exceeds ${MAX_ENCODED_JOB_NAME_BYTES} UTF-8 bytes`;
    }
    return null;
  }

  /**
   * Declares a consumed name's queues and shared delay levels before the first
   * poll, so a refusal stops preparation before the worker can take a job.
   *
   * @param name - The job name
   * @throws {RabbitMqQueueRefusedError} When RabbitMQ refuses one
   * @throws {BackendUnavailableError} When it could not be asked
   * @internal
   */
  async prepareConsumer(name: string): Promise<void> {
    const source = 'queue-plugin: rabbitmq declare';
    try {
      const connection = this.#connection;
      await withDeadline(() => this.#assertQueues(name), this.#operationDeadline());
      if (connection === null || this.#connection !== connection) {
        throw new Error('RabbitMQ connection was replaced during preparation');
      }
      await this.#assertTopology(connection, 'levels');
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

  /** The shared declarations are independent and each is retried on failure. */
  #assertTopology(connection: IAmqpQueueConnection, part: 'delivery' | 'levels'): Promise<void> {
    const topology = this.#topology;
    const existing = topology.get(part);
    if (existing !== undefined) return existing;
    const declaring =
      part === 'delivery'
        ? this.#withTemporaryChannel(connection, (channel) =>
            declareDelivery(channel, this.#prefix),
          )
        : this.#declareLevels(connection);
    const pending = declaring.catch((error: unknown) => {
      topology.delete(part);
      throw error;
    });
    topology.set(part, pending);
    return pending;
  }

  /**
   * Declares the delay levels. They take over a hundred broker calls, so on a
   * slow link one bound may not be enough: each try goes on from the level the
   * last one reached, and only a try that reaches no further level fails.
   */
  async #declareLevels(connection: IAmqpQueueConnection): Promise<void> {
    let levels = 0;
    for (;;) {
      const from = levels;
      try {
        return await this.#withTemporaryChannel(connection, (channel, signal) =>
          declareDelayLevels(channel, this.#prefix, from, (count) => {
            levels = Math.max(levels, count);
            // The next try goes on from here, so this one must not.
            signal.throwIfAborted();
          }),
        );
      } catch (error) {
        if (levels === from || error instanceof RabbitMqQueueRefusedError) throw error;
      }
    }
  }

  /** Declares and binds the ready queue on a channel that a refusal can close. */
  async #declareQueues(connection: IAmqpQueueConnection, name: string): Promise<void> {
    await this.#assertTopology(connection, 'delivery');
    const ready = this.#readyQueue(name);
    const dead = this.#deadQueue(name);
    await this.#withTemporaryChannel(connection, async (channel) => {
      // Ready: a priority queue. RabbitMQ's own direction is larger is higher.
      await declareRabbitMqResource(
        'queue',
        ready,
        `durable and x-max-priority ${RABBITMQ_MAX_PRIORITY}, which queues made before 0.14.0 lack`,
        () => channel.assertQueue(ready, { durable: true, maxPriority: RABBITMQ_MAX_PRIORITY }),
      );
      await declareRabbitMqResource('binding', ready, 'the ready queue binding', () =>
        channel.bindQueue(ready, deliveryExchange(this.#prefix), readyBinding(name)),
      ).catch((error: unknown) => {
        if ((error as { code?: unknown } | null)?.code === 404 && this.#connection === connection) {
          this.#invalidateRoute(name, true);
        }
        throw error;
      });
      await declareRabbitMqResource('queue', dead, 'durable', () =>
        channel.assertQueue(dead, { durable: true }),
      );
    });
  }

  async #withTemporaryChannel<T>(
    connection: IAmqpQueueConnection,
    run: (channel: IAmqpQueueChannel, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    let channel: IAmqpQueueChannel | undefined;
    // A broker refusal is reported by the declaration or check itself.
    const refused = (): void => {
      if (channel !== undefined) this.#holdNewChannels(connection, channel);
    };
    try {
      return await withDeadline(async (signal) => {
        const opened = await this.#createChannel(connection, false, signal);
        if (signal.aborted) {
          void closeWithin(this.#runtime, opened, null);
          throw signal.reason;
        }
        channel = opened;
        channel.on('error', refused);
        return run(channel, signal);
      }, this.#operationDeadline());
    } finally {
      if (channel !== undefined) {
        void closeWithin(this.#runtime, channel, null);
        channel.off?.('error', refused);
      }
    }
  }

  #operationDeadline() {
    return {
      timeoutMs: this.#publishTimeoutMs,
      onTimeout: () =>
        new Error(`RabbitMQ did not answer within ${this.#publishTimeoutMs} ms (publishTimeoutMs)`),
      timing: resolveProbeTiming(this.#runtime),
    };
  }

  async #checkUndeliverable(connection: IAmqpQueueConnection): Promise<void> {
    const now = this.#runtime.hrtime();
    if (now < this.#nextUndeliverableCheck) return;
    this.#nextUndeliverableCheck = now + 60_000;
    const queue = undeliverableQueue(this.#prefix);
    let count: number;
    try {
      const result = await this.#withTemporaryChannel(connection, (channel) =>
        channel.checkQueue(queue),
      );
      count = result.messageCount;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 404) {
        // The count is advisory. An unsuccessful check leaves its prior state in place.
        return;
      }
      count = 0;
    }
    if (this.#connection !== connection) return;
    const warn = count > 0 && !this.#hasUndeliverable;
    this.#hasUndeliverable = count > 0;
    if (warn) this.#warn(`RabbitMQ delay queue "${queue}" has ${count} undeliverable jobs`);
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
    // host process.
    this.#installConnectionFaultListener();
    try {
      await this.#openChannels(opened, overtaken);
      await this.#checkUndeliverable(opened);
    } catch (error) {
      // Left running, this attempt's supervisor would replace the connection of
      // a later `connect()`.
      if (!overtaken()) await this.disconnect();
      throw error;
    }
    if (overtaken()) throw disconnectedWhileConnecting();
    this.#ready = true;
    // Expose the probe only once the lifecycle is ready. A connection without
    // an `on` surface is *unknown* reachability, not `false` (the indicator
    // reads absence, not a false positive).
    if (typeof opened.on === 'function') {
      this.isHealthy = (): Promise<boolean> =>
        this.#supervisor.faulted ? Promise.resolve(false) : this.#probeChannels();
    } else {
      delete this.isHealthy;
    }
  }

  async #probeChannels(): Promise<boolean> {
    if (!(await this.#openThrowawayChannel())) return false;
    try {
      await this.#openPublisher();
      return true;
    } catch {
      return false;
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
      const channel = await this.#createChannel(connection, false);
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

  async #openChannels(connection: IAmqpQueueConnection, overtaken: () => boolean): Promise<void> {
    const channel = await this.#openValidatedChannel(connection, false);
    if (overtaken()) {
      await closeWithin(this.#runtime, channel, null);
      throw disconnectedWhileConnecting();
    }
    this.#channel = channel;
    this.#watchPublishes(channel, connection);
    this.#installChannelFaultListener();
    await this.#openPublisher();
  }

  /** Opens a channel, after the frames of a refused one have left its number. */
  async #createChannel(
    connection: IAmqpQueueConnection,
    confirm: boolean,
    signal?: AbortSignal,
  ): Promise<IAmqpQueueChannel> {
    let sending: Promise<unknown> | undefined;
    while ((sending = this.#sending.get(connection)) !== undefined) await sending;
    if (signal?.aborted) throw signal.reason;
    return confirm ? connection.createConfirmChannel!() : connection.createChannel();
  }

  #holdNewChannels(connection: IAmqpQueueConnection, refused: IAmqpQueueChannel): void {
    const sent = framesSent(connection, refused);
    if (sent === undefined) return;
    const sending = Promise.all([this.#sending.get(connection), sent]).then(() => {
      if (this.#sending.get(connection) === sending) this.#sending.delete(connection);
    });
    this.#sending.set(connection, sending);
  }

  #openValidatedChannel(
    connection: IAmqpQueueConnection,
    confirm: boolean,
  ): Promise<IAmqpQueueChannel> {
    return withDeadline(async (signal) => {
      const channel = await this.#createChannel(connection, confirm, signal);
      if (signal.aborted) {
        void closeWithin(this.#runtime, channel, null);
        throw signal.reason;
      }
      for (const method of [
        'assertQueue',
        'assertExchange',
        'bindQueue',
        'bindExchange',
        'checkQueue',
        'publish',
        'get',
        'ack',
        'nack',
        'on',
        'close',
      ] as const) {
        if (typeof channel?.[method] === 'function') continue;
        void closeWithin(this.#runtime, channel ?? null, null);
        throw new TypeError(`Injected AMQP channel must provide ${method}()`);
      }
      return channel;
    }, this.#operationDeadline());
  }

  #openPublisher(): Promise<IAmqpQueueChannel> {
    if (this.#publisher !== undefined) return this.#publisher;
    const connection = this.#connection!;
    const confirm = typeof connection.createConfirmChannel === 'function';
    const opening = this.#openValidatedChannel(connection, confirm)
      .then(async (channel) => {
        if (this.#publisher !== opening) {
          await closeWithin(this.#runtime, channel, null);
          throw disconnectedWhileConnecting();
        }
        this.#publishChannel = channel;
        this.#watchPublishes(channel, connection);
        if (!confirm && !this.#warnedUnconfirmed) {
          this.#warnedUnconfirmed = true;
          this.#reportWarning?.(
            'RabbitMqQueue: the injected AMQP connection has no createConfirmChannel(), so job ' +
              'publishes are NOT confirmed: add() resolves before RabbitMQ has stored the job, ' +
              'and a broker failure can lose it',
          );
        }
        return channel;
      })
      .catch((error: unknown) => {
        if (this.#publisher === opening) this.#publisher = undefined;
        throw error;
      });
    this.#publisher = opening;
    return opening;
  }

  #watchPublishes(channel: IAmqpQueueChannel, connection: IAmqpQueueConnection): void {
    const state: IQueuePublishState = { pending: new Map() };
    this.#wire.set(channel, state);
    const observable = channel as { setMaxListeners?: (max: number) => void };
    // Concurrent confirms each have a close listener until they settle.
    observable.setMaxListeners?.(0);
    const forget = (): void => {
      if (this.#publishChannel !== channel) return;
      this.#publishChannel = null;
      this.#publisher = undefined;
    };
    const onClose = (): void => {
      forget();
      if (channel.off === undefined) {
        for (const settle of state.pending.values()) settle(CLOSED_WITHOUT_CONFIRM);
      }
      channel.off?.('close', onClose);
      channel.off?.('error', onError);
      channel.off?.('return', onReturn);
    };
    let reported = false;
    const onError = (error: unknown): void => {
      if (reported) return;
      reported = true;
      this.#holdNewChannels(connection, channel);
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 404) {
        state.missing = true;
        if (
          this.#publishChannel === channel &&
          typeof connection.createConfirmChannel !== 'function'
        ) {
          // A plain publish already resolved, so there is no waiter to invalidate this topology.
          this.#invalidateDelayTopology();
        }
      }
      forget();
      const diagnostic = describeError(error);
      const limit = code === 406 ? OVER_MAX_MESSAGE_SIZE.exec(diagnostic)?.[1] : undefined;
      if (limit !== undefined) {
        state.limit = Number(limit);
        if (this.#connection === connection) this.#maxMessageSize = state.limit;
      }
      this.#warn(`RabbitMQ channel error${limit === undefined ? '' : ' (406)'}: ${diagnostic}`);
    };
    const onReturn = (returned: unknown): void => {
      const id = wireMessageId(returned);
      const settle = id === undefined ? undefined : state.pending.get(id);
      if (settle !== undefined) settle(MANDATORY_RETURN);
      else {
        if (this.#connection === connection) this.#invalidateReturnedRoute(returned);
        this.#warn(MANDATORY_RETURN.message);
      }
    };
    channel.on('close', onClose);
    channel.on('error', onError);
    channel.on('return', onReturn);
  }

  /** Publishes persistent, mandatory messages through the selected channel. */
  async #publish(
    consumer: IAmqpQueueChannel,
    name: string,
    route: { exchange: string; key: string },
    content: Buffer,
    source: string,
    signal: AbortSignal,
    extra: Record<string, unknown> = {},
    settle = true,
  ): Promise<void> {
    if (this.#channel !== consumer) throw new Error('RabbitMQ channel was replaced');
    const confirm = typeof this.#connection!.createConfirmChannel === 'function';
    const channel = confirm || !settle ? await this.#openPublisher() : consumer;
    if (signal.aborted) throw signal.reason;
    if (this.#channel !== consumer) throw new Error('RabbitMQ channel was replaced');
    this.#checkSize(content);
    const { exchange, key } = route;
    const options = {
      ...extra,
      ...(this.#persistentMessages ? { persistent: true } : {}),
      mandatory: true,
      messageId: this.#runtime.uuid(),
    };
    if (!confirm && !settle) {
      channel.publish(exchange, key, content, options);
      return;
    }
    const state = this.#wire.get(channel)!;
    try {
      await publishConfirmed(
        channel,
        exchange || key,
        exchange,
        key,
        content,
        options,
        source,
        state,
        signal,
        confirm,
      );
    } catch (error) {
      if (
        (state.missing || error instanceof RabbitMqPublishReturnedError) &&
        this.#channel === consumer
      ) {
        this.#invalidateRoute(name, exchange !== '');
      }
      throw error;
    }
  }

  #invalidateRoute(name: string, delayed: boolean): void {
    this.#asserted.delete(name);
    if (delayed) this.#invalidateDelayTopology();
  }

  #invalidateDelayTopology(): void {
    // The failing route relied on both the delivery exchange and the levels.
    this.#topology = new Map();
    this.#asserted = new Set();
    this.#declaring = new Map();
  }

  #invalidateReturnedRoute(returned: unknown): void {
    const fields = (returned as { fields?: { exchange?: unknown; routingKey?: unknown } } | null)
      ?.fields;
    if (typeof fields?.routingKey !== 'string') return;
    if (fields.exchange === '') {
      const start = this.#prefix + '.';
      if (fields.routingKey.startsWith(start) && fields.routingKey.endsWith('.ready')) {
        this.#invalidateRoute(fields.routingKey.slice(start.length, -'.ready'.length), false);
      }
    } else if (
      typeof fields.exchange === 'string' &&
      fields.exchange.startsWith(this.#prefix + '.delay.')
    ) {
      const word = fields.routingKey.split('.').at(-1)!;
      // A routing word contains only escapes emitted by the job name encoder.
      try {
        this.#invalidateRoute(decodeURIComponent(word), true);
      } catch {
        // The channel can also carry a return from its caller.
      }
    }
  }

  #warn(message: string): void {
    try {
      this.#reportWarning?.(message);
    } catch {
      // A warning callback must not interrupt transport state changes.
    }
  }

  #checkSize(content: Buffer): void {
    if (content.length > this.#maxMessageSize) {
      throw new RabbitMqMessageTooLargeError(this.#maxMessageSize);
    }
  }

  /**
   * Runs one publish operation — queue declarations included — under
   * `publishTimeoutMs`. The bound covers EVERY broker round trip, not only
   * the confirm: a paused broker keeps its socket open, so a queue assert
   * never answers either (measured on the messaging broker's equivalent
   * exchange assert), and bounding only the confirm would leave the call
   * pending before the bound armed.
   */
  async #bounded(
    queue: string,
    source: string,
    run: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const timeoutMs = this.#publishTimeoutMs;
    await withDeadline(
      async (signal) => {
        try {
          await run(signal);
        } catch (error) {
          if (
            error instanceof BackendUnavailableError ||
            error instanceof BackendOutcomeUnknownError ||
            error instanceof RabbitMqQueueRefusedError ||
            error instanceof RabbitMqMessageTooLargeError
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
      reassert: () => Promise.resolve(),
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
    this.#topology = new Map();
    this.#nextUndeliverableCheck = -Infinity;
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
    await this.#closeChannels(owned);
    if (overtaken()) return;
    this.#processing.clear();
    this.#asserted = new Set();
    this.#declaring = new Map();
    if (!owned) this.#installConnectionFaultListener();
    if (owned) {
      const opened = await resolveClient(this.#url, undefined, this.#runtime);
      if (overtaken()) {
        await closeWithin(this.#runtime, null, opened);
        return;
      }
      this.#connection = opened;
      this.#forgetDeclarations();
      this.#maxMessageSize = Infinity;
      this.#installConnectionFaultListener();
    }
    const connection = this.#connection!;
    await this.#openChannels(connection, overtaken);
    await this.#checkUndeliverable(connection);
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
    const canSettle = this.#ready && !this.#supervisor.faulted;
    this.#ready = false;
    this.#supervisor.stop();
    const startedAt = this.#runtime.hrtime();
    if (
      canSettle &&
      this.#channel !== null &&
      [...this.#processing.values()].some((claims) => claims.size > 0)
    ) {
      const channel = this.#channel;
      const held = this.#processing;
      this.#processing = new Map();
      try {
        await withDeadline(
          async (signal) => {
            const pending: Promise<void>[] = [];
            for (const [name, claims] of held) {
              for (const entry of claims.values()) {
                pending.push(
                  entry.settling?.catch(() => {}) ?? this.#giveBack(channel, name, entry, signal),
                );
              }
            }
            await Promise.all(pending);
          },
          {
            timeoutMs: CLOSE_TIMEOUT_MS,
            onTimeout: () => new Error('RabbitMQ did not answer before shutdown'),
            timing: resolveProbeTiming(this.#runtime),
          },
        );
      } catch {
        // Closing the consumer channel returns deliveries that could not be settled.
      }
    }
    this.#processing.clear();
    this.#forgetDeclarations();
    this.#quarantineBlocked.clear();
    this.#copiesBlocked.clear();
    this.#rememberedAttempts.clear();
    delete this.isHealthy;
    const owned = this.#injectedClient === undefined;
    // The give-backs above and the channel close share one bound.
    const spentMs = this.#runtime.hrtime() - startedAt;
    await this.#closeChannels(owned, Math.max(1, Math.ceil(CLOSE_TIMEOUT_MS - spentMs)));
    this.#connection = null;
    if (owned) this.#maxMessageSize = Infinity;
  }

  async #closeChannels(owned: boolean, timeoutMs?: number): Promise<void> {
    const channel = this.#channel;
    const publisher = this.#publishChannel;
    const connection = owned ? this.#connection : null;
    const unguard = ignoreErrors(connection);
    this.#disposeConnectionFault();
    this.#disposeChannelFault();
    this.#publisher = undefined;
    this.#publishChannel = null;
    this.#channel = null;
    await Promise.all([
      closeWithin(this.#runtime, channel, null, timeoutMs),
      publisher === channel
        ? Promise.resolve()
        : closeWithin(this.#runtime, publisher, null, timeoutMs),
    ]);
    const closing = closeWithin(this.#runtime, null, connection);
    unguard();
    await closing;
  }

  isReady(): boolean {
    return this.#ready && !this.#supervisor.faulted;
  }

  /**
   * Enqueues a job, optionally using a relative wait in milliseconds.
   * @param job - The job to publish
   * @param waitMs - Relative wait, or omitted to use the job's timestamp
   * @since 0.15.0
   */
  async enqueue<T>(job: StoredJob<T>, waitMs?: number): Promise<void> {
    const source = this.#publishSource('enqueue');
    if (!this.#channel || this.#supervisor.faulted || this.#disconnecting !== undefined) {
      throw new BackendUnavailableError(source, {
        cause: new Error(
          `RabbitMqQueue is not connected or its channel is faulted for queue ${JSON.stringify(this.#readyQueue(job.name))}`,
        ),
      });
    }

    const problem = this.jobNameProblem(job.name);
    if (problem !== null) throw new RangeError(problem);
    const wait = this.#jobWait(job.availableAtMs, waitMs);
    if (wait > MAX_RABBITMQ_DELAY_MS) {
      throw new RangeError(`RabbitMQ delay must be at most ${MAX_RABBITMQ_DELAY_MS} ms`);
    }
    const { claimToken: _claimToken, ...stored } = job;
    const content = Buffer.from(JSON.stringify(stored), 'utf8');
    await this.#publishJob(this.#channel, job, content, wait, 'enqueue');
  }

  #jobWait(availableAtMs: number, waitMs: number | undefined): number {
    return (
      checks.number('waitMs', waitMs, { min: 0, integer: true }) ??
      Math.max(0, availableAtMs - this.#runtime.now())
    );
  }

  /** A ready or delayed job keeps its priority on the wire. */
  async #publishJob(
    channel: IAmqpQueueChannel,
    job: StoredJob,
    content: Buffer,
    wait: number,
    operation: 'enqueue' | 'requeue' | 'copy',
    shutdown?: AbortSignal,
  ): Promise<void> {
    const source = this.#publishSource(operation);
    const ready = this.#readyQueue(job.name);
    const route =
      wait > 0 ? delayedRoute(this.#prefix, job.name, wait) : { exchange: '', key: ready };
    const connection = this.#connection!;
    await this.#bounded(route.exchange || ready, source, async (signal) => {
      await this.#assertQueues(job.name, operation);
      if (route.exchange !== '') {
        await this.#assertTopology(connection, 'levels');
        void this.#checkUndeliverable(connection);
      }
      if (shutdown?.aborted) throw shutdown.reason;
      const priority = job.priority === undefined ? {} : { priority: job.priority };
      await this.#publish(
        channel,
        job.name,
        route,
        content,
        source,
        signal,
        priority,
        operation !== 'enqueue',
      );
    });
  }

  async reserve<T>(name: string, limit: number, _nowMs: number): Promise<readonly StoredJob<T>[]> {
    const channel = this.#channel;
    if (channel === null) throw new Error('RabbitMqQueue is not connected');

    await this.#assertQueues(name);
    const ready = this.#readyQueue(name);
    const processing = this.#getOrCreateProcessing(name);
    this.#retryDeadLetters(channel, name, processing);
    const result: StoredJob<T>[] = [];

    let skipped = 0;
    while (skipped < MAX_RESERVE_SKIPS && result.length < limit) {
      const msg = await channel.get(ready, { noAck: false });
      if (msg === false) break;

      const job = this.#readMessage(msg, name) as StoredJob<T> | null;
      if (job === null) {
        skipped++;
        if (!(await this.#quarantine(channel, name, msg))) break;
        continue;
      }
      const attemptKey = wireMessageId(msg) ?? job.id;
      let last = false;
      if ((msg.fields as { redelivered?: unknown } | null)?.redelivered === true) {
        job.attempts = Math.max(job.attempts, this.#rememberedAttempts.get(attemptKey) ?? 1, 1) + 1;
        if (job.attempts <= job.maxAttempts) {
          const copied = await this.#copyRedelivery(channel, job, msg);
          if (copied === 'stop') break;
          if (copied === 'uncopyable') {
            skipped++;
            if (!(await this.#quarantine(channel, name, msg, job.id))) break;
            continue;
          }
          if (copied === 'copied') {
            this.#rememberedAttempts.delete(attemptKey);
            skipped++;
            continue;
          }
          last = copied === 'last';
        }
      }
      const token = this.#runtime.uuid();
      job.claimToken = token;
      processing.set(token, { message: msg, id: job.id, attempts: job.attempts, attemptKey });
      result.push(job);
      // RabbitMQ did not answer: hand over what there is instead of waiting again.
      if (last) break;
    }

    // RabbitMQ takes back what a closed channel delivered, so none of it may run here.
    return this.#canSettle(channel) ? result : [];
  }

  #readMessage(message: IAmqpQueueMessage, name: string): StoredJob | null {
    try {
      const job = parseStoredJob(message.content.toString('utf8'), name, null);
      return job !== null && 'data' in job ? (job as StoredJob) : null;
    } catch {
      // Unreadable content goes to the dead queue without parser diagnostics.
      return null;
    }
  }

  #rememberAttempt(entry: HeldMessage): void {
    const remembered = this.#rememberedAttempts;
    remembered.set(entry.attemptKey, entry.attempts);
    if (remembered.size > MAX_REMEMBERED_ATTEMPTS) {
      remembered.delete(remembered.keys().next().value!);
    }
  }

  async #copyRedelivery(
    channel: IAmqpQueueChannel,
    job: StoredJob,
    msg: IAmqpQueueMessage,
  ): Promise<'copied' | 'stop' | 'dispatch' | 'last' | 'uncopyable'> {
    const content = this.#storeCopy(job);
    if (content === null) return 'uncopyable';
    try {
      await this.#publishJob(channel, job, content, 0, 'copy');
    } catch (error) {
      this.#warnBlocked(
        this.#copiesBlocked,
        job.name,
        `RabbitMQ could not copy redelivered job ${logId(job.id)}: ${describeError(this.#diagnostic(error))}`,
      );
      // On a closed channel the delivery is no longer ours, so it must not run here.
      if (!this.#canSettle(channel)) return 'stop';
      if (
        error instanceof RabbitMqMessageTooLargeError ||
        error instanceof RabbitMqPublishNackedError
      ) {
        return 'dispatch';
      }
      if (error instanceof BackendOutcomeUnknownError) return 'last';
      this.#nack(channel, msg);
      return 'stop';
    }
    channel.ack(msg);
    return 'copied';
  }

  /**
   * Moves a message that cannot be read or written again into the dead queue
   * with its bytes unchanged, then acks it, and warns without echoing the body.
   */
  async #quarantine(
    channel: IAmqpQueueChannel,
    name: string,
    msg: IAmqpQueueMessage,
    id?: string,
  ): Promise<boolean> {
    const dead = this.#deadQueue(name);
    const source = this.#publishSource('quarantine');
    const what =
      id === undefined
        ? 'a RabbitMQ message that is not a stored job'
        : `job ${logId(id)}, which cannot be stored again for another attempt,`;
    try {
      await this.#bounded(dead, source, (signal) =>
        this.#publish(channel, name, { exchange: '', key: dead }, msg.content, source, signal),
      );
    } catch (error) {
      this.#warnBlocked(
        this.#quarantineBlocked,
        name,
        `${source}: ${what} could not be moved to the dead queue; ` +
          `it stays unacknowledged until the channel closes: ${describeError(this.#diagnostic(error))}`,
      );
      return false;
    }
    channel.ack(msg);
    this.#warn(`queue-plugin: ${what} was moved to the dead queue`);
    return true;
  }

  #warnBlocked(blocked: Map<string, number>, name: string, message: string): void {
    const now = this.#runtime.hrtime();
    const last = blocked.get(name);
    if (last !== undefined && now - last < BLOCKED_WARNING_MS) return;
    blocked.set(name, now);
    this.#warn(message);
  }

  #diagnostic(error: unknown): unknown {
    return error instanceof Error ? (error.cause ?? error) : error;
  }

  #nack(channel: IAmqpQueueChannel, message: unknown): void {
    try {
      // If nack is the only way to return a delivery, redelivery spends an
      // attempt. If the channel is gone, the broker has already returned it.
      channel.nack(message, false, true);
    } catch {
      // A closed channel returns its unacknowledged deliveries.
    }
  }

  // eslint-disable-next-line require-await
  async ack(name: string, id: string, claimToken?: string): Promise<void> {
    if (!this.#channel) {
      throw new Error('RabbitMqQueue is not connected');
    }

    const { entry, release } = this.#heldMessage(name, id, claimToken);

    // Ack the message
    this.#channel.ack(entry.message);
    this.#rememberedAttempts.delete(entry.attemptKey);
    release();
  }

  /**
   * Replaces a delivery with an updated attempt and an optional relative wait.
   * @param name - The job name
   * @param id - The job id
   * @param availableAtMs - The next available timestamp
   * @param attempts - The updated attempt count
   * @param claimToken - The delivery's claim token
   * @param waitMs - Relative wait, or omitted to use the available timestamp
   * @since 0.15.0
   */
  async requeue(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    claimToken?: string,
    waitMs?: number,
  ): Promise<void> {
    const channel = this.#channel;
    if (channel === null) throw new Error('RabbitMqQueue is not connected');
    const held = this.#heldMessage(name, id, claimToken);
    const wait = Math.min(this.#jobWait(availableAtMs, waitMs), MAX_RABBITMQ_DELAY_MS);
    await this.#settle(
      channel,
      held,
      async () => {
        const updated = { ...this.#readHeld(name, held.entry), availableAtMs, attempts };
        const content = this.#storeCopy(updated);
        if (content === null) throw new Error('RabbitMQ could not copy a stored job');
        await this.#publishJob(channel, updated, content, wait, 'requeue');
      },
      async (error) => {
        try {
          if (
            error instanceof RabbitMqMessageTooLargeError ||
            error instanceof BackendOutcomeUnknownError
          ) {
            this.#returnRetry(channel, held.entry);
          } else {
            await this.#giveBack(channel, name, held.entry, undefined, attempts);
          }
        } finally {
          held.release();
        }
      },
    );
  }

  async deadLetter(
    name: string,
    id: string,
    nowMs: number,
    claimToken?: string,
    _reason?: 'attempts-exhausted' | 'abandoned',
    _failureName?: string,
  ): Promise<void> {
    const channel = this.#channel;
    if (channel === null) throw new Error('RabbitMqQueue is not connected');
    const held = this.#heldMessage(name, id, claimToken);
    await this.#settle(
      channel,
      held,
      () => this.#publishDead(channel, name, held.entry, nowMs),
      (error) => {
        // The broker keeps the unacknowledged delivery: it neither runs again nor is lost.
        this.#rememberAttempt(held.entry);
        const again = this.#planDeadLetterRetry(held.entry, nowMs, error);
        if (this.#canSettle(channel)) {
          this.#warn(
            `RabbitMQ could not dead-letter job ${logId(id)}; it stays unacknowledged ` +
              `${again ? 'and is tried again every minute' : 'until the channel closes'}: ` +
              describeError(this.#diagnostic(error)),
          );
        }
      },
    );
  }

  async #publishDead(
    channel: IAmqpQueueChannel,
    name: string,
    entry: HeldMessage,
    nowMs: number,
  ): Promise<void> {
    const dead = this.#deadQueue(name);
    const source = this.#publishSource('dead-letter');
    const publish = (content: Buffer): Promise<void> =>
      this.#bounded(dead, source, async (signal) => {
        await this.#assertQueues(name, 'dead-letter');
        await this.#publish(channel, name, { exchange: '', key: dead }, content, source, signal, {
          timestamp: nowMs,
        });
      });
    // A body that cannot be written again, or grows over the server's limit
    // when it is, goes there with its bytes unchanged.
    const copy = this.#storeCopy(this.#readHeld(name, entry));
    if (copy === null) return await publish(entry.message.content);
    try {
      await publish(copy);
    } catch (error) {
      if (
        !(error instanceof RabbitMqMessageTooLargeError) ||
        copy.length <= entry.message.content.length
      ) {
        throw error;
      }
      await publish(entry.message.content);
    }
  }

  /**
   * A dead letter that RabbitMQ refused or left unanswered is tried again, so
   * each lost answer can leave another copy. One that is too large never fits.
   */
  #planDeadLetterRetry(entry: HeldMessage, nowMs: number, error: unknown): boolean {
    if (error instanceof RabbitMqMessageTooLargeError) return false;
    entry.deadLetter = { nowMs, retryAt: this.#runtime.hrtime() + DEAD_LETTER_RETRY_MS };
    return true;
  }

  /** Publishes refused dead letters again, beside the reserve that calls it. */
  #retryDeadLetters(
    channel: IAmqpQueueChannel,
    name: string,
    processing: Map<string, HeldMessage>,
  ): void {
    if (!this.#canSettle(channel)) return;
    let started = 0;
    for (const [token, entry] of processing) {
      const plan = entry.deadLetter;
      if (plan === undefined || this.#runtime.hrtime() < plan.retryAt) continue;
      if (++started > MAX_DEAD_LETTER_RETRIES) return;
      delete entry.deadLetter;
      entry.settling = this.#publishDead(channel, name, entry, plan.nowMs).then(
        () => {
          processing.delete(token);
          channel.ack(entry.message);
          this.#rememberedAttempts.delete(entry.attemptKey);
        },
        (error: unknown) => {
          if (this.#planDeadLetterRetry(entry, plan.nowMs, error) || !this.#canSettle(channel)) {
            return;
          }
          this.#warn(
            `RabbitMQ could not dead-letter job ${logId(entry.id)}; it stays ` +
              `unacknowledged until the channel closes: ${describeError(this.#diagnostic(error))}`,
          );
        },
      );
      // An ack on a channel that has just closed: RabbitMQ delivers the job again.
      entry.settling.catch(() => {});
    }
  }

  #readHeld(name: string, entry: HeldMessage): StoredJob {
    const stored = this.#readMessage(entry.message, name);
    if (stored === null) throw new Error('RabbitMQ could not read a stored job');
    stored.attempts = entry.attempts;
    return stored;
  }

  /**
   * The body of a copy, or `null` when it cannot be written: the parser reads
   * data nested more deeply than the serializer can write.
   */
  #storeCopy(job: StoredJob): Buffer | null {
    try {
      return Buffer.from(JSON.stringify(job), 'utf8');
    } catch {
      return null;
    }
  }

  async #settle(
    channel: IAmqpQueueChannel,
    held: { entry: HeldMessage; release: () => void },
    publish: () => Promise<void>,
    onFailure: (error: unknown) => void | Promise<void>,
  ): Promise<void> {
    const { entry, release } = held;
    const pending = async (): Promise<void> => {
      try {
        await publish();
      } catch (error) {
        await onFailure(error);
        throw error;
      }
      // Ack only after the replacement is accepted, on the original channel.
      // A failure between the two can redeliver the original, but cannot lose it.
      try {
        channel.ack(entry.message);
        this.#rememberedAttempts.delete(entry.attemptKey);
      } finally {
        release();
      }
    };
    entry.settling = Promise.resolve().then(pending);
    await entry.settling;
  }

  #canSettle(channel: IAmqpQueueChannel): boolean {
    return this.#channel === channel && !this.#supervisor.faulted;
  }

  #returnRetry(channel: IAmqpQueueChannel, entry: HeldMessage): void {
    this.#rememberAttempt(entry);
    if (this.#canSettle(channel)) this.#nack(channel, entry.message);
  }

  async #giveBack(
    channel: IAmqpQueueChannel,
    name: string,
    entry: HeldMessage,
    shutdown?: AbortSignal,
    retryAttempts?: number,
  ): Promise<void> {
    const attempts = retryAttempts ?? entry.attempts;
    try {
      // A fresh body would be read back at the stored attempt ceiling.
      // A count above that ceiling can only be recovered from a redelivery.
      if (this.#canSettle(channel) && attempts <= MAX_JOB_ATTEMPTS) {
        const job = this.#readHeld(name, entry);
        job.attempts = attempts;
        const content = this.#storeCopy(job);
        if (content !== null) {
          await this.#publishJob(channel, job, content, 0, 'copy', shutdown);
          channel.ack(entry.message);
          this.#rememberedAttempts.delete(entry.attemptKey);
          return;
        }
      }
    } catch {
      // A refused or unconfirmed copy cannot settle the original.
    }
    if (retryAttempts !== undefined) this.#returnRetry(channel, entry);
    else if (this.#canSettle(channel)) this.#nack(channel, entry.message);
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
    if (
      claimToken === undefined ||
      entry === undefined ||
      entry.id !== id ||
      entry.settling !== undefined
    ) {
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
