import {
  checkMessageHandler,
  checkMessageTopic,
  createCachedProbe,
  OptionalDependencyUnavailableError,
  parseBatchSubscribeOptions,
  ReconnectSupervisor,
  resolveProbeTiming,
  ScheduledDeliveryUnsupportedError,
  withDeadline,
} from '@setu-ts/common';
import type {
  BatchMessage,
  BatchMessageHandler,
  BatchSubscribeOptions,
  IRuntimeServices,
  ISubscription,
  MessageHandler,
  PublishOptions,
  RequestHandler,
  RequestOptions,
  SubscribeOptions,
} from '@setu-ts/common';
import {
  JetStreamStreamError,
  JetStreamUnavailableError,
  NatsConsumerNameCollisionError,
  PublishTimeoutError,
} from '../errors.ts';
import type { INatsConnection, INatsHeaders, NatsOptions } from '../interfaces/index.ts';
import type { ISerializer } from '../serializers/serializer.ts';
import { checkNatsOptions } from '../options.ts';
import { type GuardedLogger, guardLogger } from './broker-logger.ts';
import { resolveConcurrency } from './concurrency.ts';
import { resolveNatsRetry } from './consumer-retry.ts';
import type { ResolvedConsumerRetry } from './consumer-retry.ts';
import { describeError } from './describe-error.ts';
import { isFailureHeader } from './failure-policy.ts';
import { fanOutName, markFanOut, wantsFanOut } from './fan-out.ts';
import { type DrainPhase, HandlerDrain } from './handler-drain.ts';
import {
  createTopicInbox,
  isTopicInboxAddress,
  REPLY_INBOX_OPEN_TIMEOUT_MS,
  REPLY_INBOX_TRANSIENT,
} from './inbox.ts';
import type { InternalSubscribeOptions } from './inbox.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { toJetStreamConsumerName } from './nats-consumer-name.ts';
import { NatsDeliveries, type NatsDelivery } from './nats-delivery.ts';
import { INBOX_INACTIVE_THRESHOLD_NS, sweepLeakedConsumers } from './nats-leaked-consumers.ts';
import type { ILeakedConsumerManager } from './nats-leaked-consumers.ts';
import { classifyPublishFailure } from './nats-publish-failure.ts';
import {
  deadSubjects,
  shortenSubject,
  type DeadLetterSupport,
  isReservedSubject,
  readDeadLetterSupport,
  refuseReservedSubject,
  refuseWhiteSpace,
  scheduleSubjects,
} from './nats-subjects.ts';
import {
  buildTransportHeaders,
  scheduledInstant,
  validatePublishOptions,
} from './publish-options.ts';
import { resolvePublishTimeoutMs } from './publish-timeout.ts';
import { requestChannel, RequestReplyCore } from './request-reply-core.ts';
import { serializeMessage } from './serialized-message.ts';
import { SubscriptionRegistry } from './subscription-registry.ts';
import { isReplyOutage } from './reply-outage.ts';

/** Consumer metadata key recording the raw queue a consumer was created for (M101b). */
const QUEUE_METADATA_KEY = 'setu.queue';

/**
 * JetStream's own de-duplication header — the broker's NATIVE mapping for
 * `deduplicationId`. The `nats-` prefix is reserved for callers, so the
 * framework writes it here.
 */
const NATS_MSG_ID_HEADER = 'Nats-Msg-Id';

/** JetStream API error code for "consumer already exists" (probed, nats-server 2.14). */
const CONSUMER_EXISTS_ERR_CODE = 10148;

/**
 * The shortest `expires` a JetStream pull `fetch` accepts: nats 2.29.3's
 * `PullConsumerMessagesImpl` refuses a shorter one in its constructor
 * (`lib/jetstream/consumer.js`, "expires should be at least 1000ms").
 */
const NATS_MIN_FETCH_EXPIRES_MS = 1000;

/** The acknowledgement wait of a consumer whose config does not say: the server's default. */
const DEFAULT_ACK_WAIT_MS = 30_000;

/** How long `disconnect()` waits for handlers that are still running. */
const HANDLER_RELEASE_TIMEOUT_MS = 5_000;

/** How long `disconnect()` waits for a reply inbox that is retiring. */
const REPLY_INBOX_RETIRE_BOUND_MS = 5_000;

/** How long the server may take to say which stream captures a subject. */
const STREAM_LOOKUP_TIMEOUT_MS = 2_000;

/** The JetStream header carrying the schedule trigger. @since 0.14.1 */
const NATS_SCHEDULE_HEADER = 'Nats-Schedule';

/** The JetStream header naming the subject a scheduled message is redelivered to. @since 0.14.1 */
const NATS_SCHEDULE_TARGET_HEADER = 'Nats-Schedule-Target';

/**
 * The two stream settings scheduled delivery requires, named together in the
 * refusal so the operator knows exactly what an existing stream lacks (R7):
 * the stream's own schedule subject space (I9) and `allow_msg_schedules`.
 *
 * @param streamName - The broker's JetStream stream name
 * @returns The refusal detail naming both settings
 * @since 0.14.1
 */
function scheduleSettingsDetail(streamName: string): string {
  return `scheduled delivery needs both the ${JSON.stringify(
    scheduleSubjects(streamName).wildcard,
  )} subject and allow_msg_schedules: true`;
}

/** The fields of a consumer's config that decide whether this queue may attach. */
interface ConsumerIdentity {
  readonly durable_name?: string;
  readonly filter_subject?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /** In nanoseconds. */
  readonly ack_wait?: number;
}

/** The JetStream manager's consumer calls this broker uses. */
interface ConsumerManager {
  add(stream: string, config: unknown): Promise<unknown>;
  info(stream: string, name: string): Promise<{ config: ConsumerIdentity }>;
  delete(stream: string, name: string): Promise<unknown>;
}

/**
 * Reports whether a `jsm.consumers.add` rejection means the name is already
 * taken by a consumer whose config differs (the server is idempotent for an
 * identical config, so this arm is reached only on a difference).
 */
function isConsumerExistsError(err: unknown): boolean {
  const apiError = (err as { api_error?: { err_code?: unknown } } | null)?.api_error;
  if (apiError?.err_code === CONSUMER_EXISTS_ERR_CODE) {
    return true;
  }
  const message = err instanceof Error ? err.message : '';
  return message.includes('already exists') || message.includes('duplicate');
}

/**
 * Lazily load nats at runtime.
 *
 * @returns The nats module
 * @throws {Error} If the nats package cannot be resolved
 */
async function loadNats(): Promise<typeof import('nats')> {
  try {
    return await import('nats');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('nats', {
      requiredBy: '@setu-ts/messaging-plugin',
      cause: error,
    });
  }
}

/**
 * Structural validation for NATS connection.
 *
 * @param client - The object to validate
 * @returns `true` if structural checks pass
 */
export function validateClient(client: unknown): client is INatsConnection {
  if (client === null || typeof client !== 'object') {
    return false;
  }
  const required = ['jetstream', 'jetstreamManager', 'close'];
  for (const method of required) {
    if (typeof (client as Record<string, unknown>)[method] !== 'function') {
      return false;
    }
  }
  return true;
}

/**
 * The connection plus the header factory that came with it.
 *
 * A lazily-loaded nats module carries `headers()`, so a real connection can
 * always build `MsgHdrs`. An injected connection carries no module, so the
 * factory is absent unless the application supplied one through
 * {@linkcode NatsOptions.headersFactory}.
 */
interface ResolvedNatsClient {
  readonly connection: INatsConnection;
  readonly headersFactory?: () => INatsHeaders;
}

/**
 * Resolve the NATS connection: prefer injected client, then lazy-load nats.
 *
 * This is the single connect path. An earlier revision branched in `connect()`
 * and left this function's lazy arm unreachable — the same logic in two places,
 * one of them dead.
 *
 * @param url - NATS connection URL(s)
 * @param injectedClient - Optionally injected NATS connection
 * @returns The resolved connection and, for a lazily-loaded module, its header factory
 * @throws {Error} If no client injected and nats cannot be loaded
 */
async function resolveClient(
  url: string,
  reconnect: ReturnType<typeof resolveNatsReconnect>,
  injectedClient?: INatsConnection,
): Promise<ResolvedNatsClient> {
  if (injectedClient !== undefined) {
    if (!validateClient(injectedClient)) {
      throw new Error(
        'Injected NATS client does not match the required structural shape ' +
          '(needs: jetstream, jetstreamManager, close)',
      );
    }
    return { connection: injectedClient };
  }
  const nats = await loadNats();
  const connection = await nats.connect({ servers: url, ...reconnect });
  return {
    connection: connection as unknown as INatsConnection,
    headersFactory: () => nats.headers() as unknown as INatsHeaders,
  };
}

/**
 * Validates and resolves the lazy connection policy for plugin and broker construction.
 * @param options - Connection and reconnect options
 * @returns The nats.connect reconnect fields with defaults applied
 * @throws {RangeError} For an invalid reconnect field
 * @throws {TypeError} When reconnect is supplied with an injected connection
 */
export function resolveNatsReconnect(options: NatsOptions = {}): {
  maxReconnectAttempts: number;
  reconnectTimeWait: number;
} {
  if (options.client !== undefined && options.reconnect !== undefined) {
    throw new TypeError('NatsBroker: reconnect has no effect with an injected client');
  }
  const { maxAttempts: maxReconnectAttempts = -1, waitMs: reconnectTimeWait = 2000 } =
    options.reconnect ?? {};
  if (!Number.isInteger(maxReconnectAttempts) || maxReconnectAttempts < -1) {
    throw new RangeError('NatsBroker: reconnect.maxAttempts must be an integer >= -1');
  }
  if (
    !Number.isInteger(reconnectTimeWait) ||
    reconnectTimeWait < 1 ||
    reconnectTimeWait > 2147483647
  ) {
    throw new RangeError('NatsBroker: reconnect.waitMs must be an integer 1–2147483647');
  }
  return { maxReconnectAttempts, reconnectTimeWait };
}

/** One open subscription. */
interface ActiveConsumer {
  /** When its handlers are awaited at stop; `null` for the reply inbox. */
  readonly phase: DrainPhase | null;
  /** Takes no further message; what is held and not handled goes back. */
  readonly stopReceiving: () => Promise<void>;
  /** Ends the subscription. A second call returns the first one's promise. */
  readonly close: () => Promise<void>;
  /** Ends what is left of it when the connection closes. */
  readonly abandon: () => void;
}

/** What one subscription delivers to, and when it stops. */
interface ConsumeRules {
  readonly phase: DrainPhase | null;
  readonly handle: (items: readonly BatchMessage<unknown>[]) => void | Promise<void>;
}

/** A consumer that exists on the server. */
interface OpenConsumer {
  readonly name: string;
  /** Whether it exists only for this subscription and is deleted with it. */
  readonly transient: boolean;
  readonly ackWaitMs: number;
  /** Creates it again, or adopts it; the same checks as when it was opened. */
  readonly ensure: () => Promise<number>;
  readonly get: () => Promise<unknown>;
  /** Deletes a transient consumer; a failure is reported. */
  readonly remove: () => Promise<void>;
}

/**
 * Reads a stream's config and answers whether scheduled delivery (M149 D7,
 * R7) works on it: the stream must capture its own `_setu_sched.<stream>.>`
 * subject space (I9) AND allow message schedules. A config that cannot be read
 * is `unsupported` — fail closed, never guess.
 *
 * @param info - The value `streams.info` (or `streams.add`) resolved to
 * @param streamName - The broker's JetStream stream name
 * @returns `'supported'` when both settings are present, else `'unsupported'`
 * @since 0.14.1
 */
function streamScheduleSupport(info: unknown, streamName: string): 'supported' | 'unsupported' {
  const config = (info as { config?: unknown } | null)?.config;
  if (typeof config !== 'object' || config === null) return 'unsupported';
  const { subjects, allow_msg_schedules } = config as {
    subjects?: unknown;
    allow_msg_schedules?: unknown;
  };
  if (allow_msg_schedules !== true) return 'unsupported';
  if (!Array.isArray(subjects) || !subjects.includes(scheduleSubjects(streamName).wildcard)) {
    return 'unsupported';
  }
  return 'supported';
}

/**
 * NATS JetStream message broker implementation.
 *
 * @since 0.1.0
 */
export class NatsBroker implements MessageBrokerAdapter {
  #runtime: IRuntimeServices;
  #serializer: ISerializer;
  #url: string;
  #reconnect: ReturnType<typeof resolveNatsReconnect>;
  #injectedClient: INatsConnection | undefined;
  #streamName: string;
  #defaultQueue: string;
  #publishTimeoutMs: number;
  #sweepActive: { active: boolean } | null = null;
  #streamSubjects: readonly string[] | undefined;
  #headersFactory: (() => INatsHeaders) | undefined;
  #logger: GuardedLogger | undefined;
  /** Guards the no-header-channel report so it is emitted once, not per publish. */
  #headerWarningEmitted = false;
  #connection: INatsConnection | null = null;
  #js: unknown | null = null;
  #ready = false;
  readonly #activeConsumers = new Set<ActiveConsumer>();
  readonly #registry = new SubscriptionRegistry();
  readonly #running: HandlerDrain;
  /** Phases a stop has already given up waiting for. */
  readonly #abandoned = new Set<DrainPhase>();
  readonly #consumerRetry: ResolvedConsumerRetry;
  readonly #concurrency: number;
  /** Unsubscribed, with a message still held for a running handler. */
  readonly #unsubscribed = new Set<NatsDeliveries>();
  /** Reads the client's connection events; `null` when it offers none. */
  #connectionEvents: { stop(): void } | null = null;
  #onDisconnected: (() => void) | null = null;
  #onReconnected: (() => void) | null = null;
  #deadLetters: DeadLetterSupport = { keeps: undefined, workQueue: false };
  #warnedDeadLetters = false;
  #generation = 0;
  /** Counts the connections that ended, after the last handler could use them. */
  #ended = 0;
  /** How many `disconnect()` calls are running. */
  #disconnecting = 0;
  /**
   * Whether the stream allows scheduled delivery (M149 D7, R7): `supported`
   * only when the config of the stream the SERVER created — read from the
   * `streams.add` result (or one `streams.info` when that result carries no
   * config), or an existing stream's config — carries both schedule settings;
   * otherwise `unsupported`, and the FIRST delayed publish is refused. Set at
   * connect, read at publish — an existing stream is never updated in place.
   */
  #scheduleSupport: 'supported' | 'unsupported' = 'unsupported';
  #rr: RequestReplyCore;
  #supervisor: ReconnectSupervisor;
  #probe: () => Promise<boolean>;

  /**
   * Creates a new NATS broker.
   *
   * @param runtime - Runtime services for uuid, timestamps, and timers
   * @param serializer - Serializer for message payloads
   * @param options - NATS connection and configuration options
   * @throws {RangeError} If a reconnect or publish bound, `consumerRetry` or
   *   `concurrency` is invalid
   * @throws {TypeError} If an option has the wrong type, or `defaultQueue` is not
   *   well-formed Unicode
   */
  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: NatsOptions) {
    checkNatsOptions(options);
    this.#reconnect = resolveNatsReconnect(options);
    this.#defaultQueue = options?.defaultQueue ?? 'messaging-consumers';
    this.#publishTimeoutMs = resolvePublishTimeoutMs(options?.publishTimeoutMs);
    this.#runtime = runtime;
    this.#serializer = serializer;
    this.#url = options?.url ?? 'nats://localhost:4222';
    this.#injectedClient = options?.client;
    this.#streamName = options?.streamName ?? 'MESSAGING';
    this.#streamSubjects = options?.streamSubjects;
    this.#headersFactory = options?.headersFactory;
    this.#logger = guardLogger(options?.logger);
    this.#consumerRetry = resolveNatsRetry(options?.consumerRetry);
    this.#concurrency = resolveConcurrency(options?.concurrency, 'NatsBroker');
    this.#running = new HandlerDrain({
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
    });
    this.#rr = new RequestReplyCore({
      warn: (message) => this.#logger?.warn(message),
      publish: (topic, message, headers) => this.publishWithHeaders(topic, message, headers ?? {}),
      subscribe: (topic, handler, options) =>
        this.#consumeMessages(topic, handler, options, 'rest'),
      serialize: (message) => serializeMessage(this.#serializer, message),
      now: () => this.#runtime.now(),
      uuid: () => this.#runtime.uuid(),
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      isReplyAddress: isTopicInboxAddress,
      isOutage: (error) => isReplyOutage(error, () => this.reachability(), this.#runtime),
      openInbox: createTopicInbox({
        subscribe: (topic, handler, options) =>
          this.#consumeMessages(topic, handler, options, null),
        uuid: () => this.#runtime.uuid(),
      }),
      openTimeoutMs: REPLY_INBOX_OPEN_TIMEOUT_MS,
    });
    this.#supervisor = new ReconnectSupervisor({
      runtime,
      mode: 'observe',
      attachFaultListener: (onFault) => {
        this.#onDisconnected = onFault;
        return () => {
          this.#onDisconnected = null;
        };
      },
      attachRecoveryListener: (onRecovered) => {
        this.#onReconnected = onRecovered;
        return () => {
          this.#onReconnected = null;
        };
      },
      onLost: () => this.#logger?.warn('NATS connection lost; the client reconnects by itself'),
      onRestored: () => this.#logger?.info('NATS connection restored'),
    });
    // Built once so the TTL cache and coalescing persist across health
    // scrapes (M70c §3.3). The inner probe performs only the I/O half of the
    // check (isClosed + rtt); the zero-cost fault-flag check is done fresh in
    // reachability() so an observed Disconnect is never hidden by the cache.
    this.#probe = createCachedProbe({
      probe: async () => {
        const connection = this.#connection;
        if (connection === null) {
          return false;
        }
        if (typeof connection.isClosed !== 'function' || typeof connection.rtt !== 'function') {
          return false;
        }
        const isClosed = connection.isClosed;
        const rtt = connection.rtt;
        if (isClosed.call(connection) === false) {
          await rtt.call(connection);
          return true;
        }
        return false;
      },
      hrtime: () => this.#runtime.hrtime(),
      setTimer: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimer: (handle) => this.#runtime.clearTimeout(handle),
    });
  }

  /**
   * Connects to NATS and ensures the JetStream stream exists.
   *
   * @returns Resolves when connected
   * @throws {JetStreamUnavailableError} When the server has no JetStream
   *   enabled (start it with the `-js` flag)
   * @throws {JetStreamStreamError} When the stream is absent and
   *   {@linkcode NatsOptions.streamSubjects} was not supplied, or when the
   *   platform refuses the stream read/create
   * @since 0.1.0
   */
  async connect(): Promise<void> {
    if (this.#ready) {
      return;
    }
    this.#registry.reopen();
    const generation = this.#generation;
    const refuseStopped = (): void => {
      if (generation !== this.#generation)
        throw new Error('NatsBroker was disconnected while it was connecting');
    };
    const resolved = await resolveClient(this.#url, this.#reconnect, this.#injectedClient);
    if (generation !== this.#generation) this.#closeQuietly(resolved.connection);
    refuseStopped();
    this.#connection = resolved.connection;
    // An explicitly supplied factory wins; the module's own is the fallback.
    this.#headersFactory ??= resolved.headersFactory;

    // Every startup check below can throw, and a caller that uses the broker
    // without `MessagingPlugin` does not disconnect after a failed connect. The
    // absent-stream arm makes that reachable on ordinary misconfiguration, so
    // the socket is released before the startup error is rethrown unchanged.
    try {
      await this.#establishJetStream(resolved.connection, refuseStopped);
      refuseStopped();
    } catch (err) {
      this.#closeQuietly(resolved.connection);
      // A connection the disconnect closed fails its check in its own way.
      refuseStopped();
      throw err;
    }
    this.#ready = true;
    this.#abandoned.clear();
    this.#supervisor.start();
    this.#connectionEvents = this.#readConnectionEvents(resolved.connection);
  }

  /**
   * Runs the JetStream startup prerequisites against the open connection.
   *
   * Extracted from {@linkcode NatsBroker.connect} so ONE `catch` releases the
   * connection for every failure path rather than each throw site repeating
   * the cleanup — a new prerequisite added later cannot forget it.
   *
   * @param connection - The connection of this attempt
   * @param refuseStopped - Throws when the broker was disconnected since
   * @throws {JetStreamUnavailableError} When the server has no JetStream
   * @throws {JetStreamStreamError} When the stream is absent without
   *   {@linkcode NatsOptions.streamSubjects}, or the platform refuses it
   */
  async #establishJetStream(connection: INatsConnection, refuseStopped: () => void): Promise<void> {
    // X28-3: the JetStream probe is INSIDE the try so a server without
    // JetStream rejects as a named `JetStreamUnavailableError` rather than a
    // bare `NatsError: 503` (`NO_RESPONDERS` for the `$JS.API` subjects).
    const realConn = connection as unknown as { jetstreamManager(): Promise<unknown> };
    let jsm: unknown;
    try {
      jsm = await realConn.jetstreamManager();
    } catch (err) {
      throw new JetStreamUnavailableError(err);
    }
    refuseStopped();

    const jsmTyped = jsm as unknown as {
      streams: {
        info(name: string): Promise<unknown>;
        add(config: {
          name: string;
          subjects: string[];
          allow_msg_schedules?: boolean;
        }): Promise<unknown>;
      };
    };

    // Ensure the stream exists. An existing stream is never touched — the
    // `add` here is reached ONLY from the absence arm, so a suite that reuses
    // a warm server exercises nothing (X28-2: that is how the catch-all
    // subject shipped and stayed).
    let streamExists = false;
    let existingInfo: unknown;
    try {
      existingInfo = await jsmTyped.streams.info(this.#streamName);
      streamExists = true;
    } catch (err) {
      const e = err as Error;
      // A rejection that is not "absent" is a real fault — rethrow it named,
      // with the platform's own sentence as `cause`, rather than bare.
      if (!e.message.includes('stream not found')) {
        throw new JetStreamStreamError(this.#streamName, err);
      }
    }
    refuseStopped();
    if (!streamExists) {
      // X28-2: NATS refuses a stream capturing every subject unless it is
      // created with `no_ack: true` — and `no_ack` makes `js.publish()`
      // REJECT with TIMEOUT on every publish, because the server is
      // configured never to answer an ack. This broker does not await that
      // promise, so the catch-all is unusable in BOTH forms. A subject set
      // must therefore come from the application; with none configured the
      // refusal is named rather than retried with a doomed default.
      if (this.#streamSubjects === undefined) {
        throw new JetStreamStreamError(this.#streamName);
      }
      let added: unknown;
      try {
        added = await jsmTyped.streams.add({
          name: this.#streamName,
          // M149 D7 (R7): a stream THIS broker creates captures the schedule
          // and dead-letter subject spaces and allows message schedules, so
          // both work without any out-of-band stream setup.
          subjects: [
            ...this.#streamSubjects,
            scheduleSubjects(this.#streamName).wildcard,
            deadSubjects(this.#streamName).wildcard,
          ],
          allow_msg_schedules: true,
        });
      } catch (err) {
        throw new JetStreamStreamError(this.#streamName, err);
      }
      // M149 D7 (R7): support is derived from what the SERVER actually created,
      // never from the config this broker requested — a server that ignores
      // `allow_msg_schedules` would otherwise hold every delayed message on a
      // `_setu_sched.<stream>.*` subject forever. `add` resolves to a StreamInfo
      // carrying a config; a result with no config falls back to one
      // `streams.info` read.
      const created =
        (added as { config?: unknown } | null)?.config === undefined
          ? await jsmTyped.streams.info(this.#streamName)
          : added;
      refuseStopped();
      this.#scheduleSupport = streamScheduleSupport(created, this.#streamName);
      this.#deadLetters = readDeadLetterSupport(created, this.#streamName);
    } else {
      // M149 D7 (R7): an EXISTING stream is never updated in place — an
      // update would enable rollup and clear `DenyPurge`. Whether scheduled
      // delivery works is READ from its config once, here, and the first
      // delayed publish refuses with the named error when both settings are
      // absent. An app that never delays is unaffected either way.
      this.#scheduleSupport = streamScheduleSupport(existingInfo, this.#streamName);
      this.#deadLetters = readDeadLetterSupport(existingInfo, this.#streamName);
    }

    // Get JetStream instance unconditionally
    const realConn2 = connection as unknown as { jetstream(): unknown };
    this.#js = realConn2.jetstream();
    const sweep = { active: true };
    this.#sweepActive = sweep;
    void sweepLeakedConsumers(
      (jsm as { consumers: ILeakedConsumerManager }).consumers,
      this.#streamName,
      () => sweep.active,
      (error) => this.#reportLifecycleError('legacy consumer sweep', error),
    );
  }

  /**
   * Closes and clears a partially initialized connection, swallowing any
   * close failure so the ORIGINAL startup error is what the caller sees.
   *
   * Takes the connection as a parameter rather than reading the field: the
   * only caller has it in hand, so there is no reachable null case to guard.
   *
   * @param connection - The connection {@linkcode NatsBroker.connect} opened
   */
  #closeQuietly(connection: unknown): void {
    // A later attempt may have put its own connection here.
    if (this.#connection === connection) {
      this.#connection = null;
      this.#js = null;
    }
    const conn = connection as { close(): unknown };
    try {
      const closed = conn.close();
      if (closed instanceof Promise) {
        // The real `NatsConnection.close()` returns `Promise<void>`, resolving
        // after the socket drains. Nothing awaits this method — a rejection
        // must not replace the startup error, and must not surface as an
        // unhandled rejection either.
        closed.catch(() => {});
      }
    } catch {
      // Already closing, or an injected client with no usable `close`.
    }
  }

  /**
   * Disconnects from NATS. Handlers that are running get up to five seconds to
   * end and acknowledge, unless the application's stop already waited for them.
   *
   * @returns Resolves when disconnected
   * @since 0.1.0
   */
  async disconnect(): Promise<void> {
    this.#disconnecting++;
    try {
      await this.#disconnect();
    } finally {
      this.#disconnecting--;
    }
  }

  async #disconnect(): Promise<void> {
    this.#generation++;
    this.#supervisor.stop();
    if (this.#sweepActive) this.#sweepActive.active = false;
    const consumers = [...this.#activeConsumers];
    await Promise.all(
      consumers.filter(({ phase }) => phase !== null).map((consumer) => consumer.stopReceiving()),
    );
    const left = await Promise.all(
      (['shared', 'rest'] as const)
        .filter((phase) => !this.#abandoned.has(phase))
        .map((phase) => this.#running.wait(phase, HANDLER_RELEASE_TIMEOUT_MS)),
    );
    if (left.some((count) => count > 0)) {
      this.#logger?.warn(
        'NATS stopped waiting for a message handler that is still running; its message is delivered again',
      );
    }
    this.#ended++;
    await this.#rr.close({ retireBoundMs: REPLY_INBOX_RETIRE_BOUND_MS });
    await Promise.all([...this.#activeConsumers].map((consumer) => consumer.close()));
    for (const consumer of consumers) consumer.abandon();
    for (const deliveries of this.#unsubscribed) deliveries.abandon();
    this.#unsubscribed.clear();
    this.#registry.clear();
    this.#connectionEvents?.stop();
    this.#connectionEvents = null;
    if (this.#connection) {
      const realConn = this.#connection as unknown as { close(): void };
      realConn.close();
    }
    this.#connection = null;
    this.#js = null;
    this.#ready = false;
    this.#warnedDeadLetters = false;
  }

  /**
   * Checks if the broker is connected.
   *
   * @returns `true` if connected, `false` otherwise
   * @since 0.1.0
   */
  isReady(): boolean {
    return this.#ready;
  }

  /**
   * Stops receiving for the subscriptions of one phase and waits for the
   * handlers that are running. Messages waiting for a free slot go back to the
   * server at once. @internal
   *
   * @param phase - Which subscriptions stop
   * @param timeoutMs - The longest wait; `0` does not wait
   * @returns How many deliveries still run
   */
  async drainHandlers(phase: DrainPhase, timeoutMs: number): Promise<number> {
    this.#registry.stop();
    this.#running.stopOpening(phase);
    await Promise.all(
      [...this.#activeConsumers]
        .filter((consumer) => consumer.phase === phase)
        .map((consumer) => consumer.stopReceiving()),
    );
    const left = await this.#running.wait(phase, timeoutMs);
    if (left > 0) this.#abandoned.add(phase);
    return left;
  }

  /**
   * Tri-state backend reachability (M70c).
   *
   * nats reconnects itself, so the broker runs the supervisor in **observe**
   * mode: the client's `disconnect`/`reconnect` status events mark the fault window, and the
   * probe is `isClosed() === false` **and** `rtt()` resolving. `true` when
   * both hold, `false` when the window is active or the connection reports
   * closed, `undefined` when the injected client exposes neither member (a
   * minimal fake) — the indicator then reports `reachable: 'unknown'`.
   *
   * @returns `true`/`false`/`undefined` as described
   * @since 0.1.0
   */
  async reachability(): Promise<boolean | undefined> {
    const connection = this.#connection;
    if (connection === null) {
      return undefined;
    }
    if (typeof connection.isClosed !== 'function' || typeof connection.rtt !== 'function') {
      return undefined;
    }
    // The observed fault window is a zero-cost, always-current signal; check
    // it fresh (uncached) so a Disconnect is reported immediately and a
    // Reconnect clears it without waiting for the I/O probe's TTL.
    if (this.#supervisor.faulted) {
      return false;
    }
    return await this.#probe();
  }

  /**
   * Boolean port member (M70c): `false` only when positively unreachable.
   *
   * @returns `true` when reachable or unprobeable, `false` when the fault
   *   window is active or the connection is closed
   * @since 0.1.0
   */
  async isHealthy(): Promise<boolean> {
    const reachable = await this.reachability();
    return reachable !== false;
  }

  /**
   * Follows the client's connection status, which it reports only through the
   * async iterable `status()` returns.
   *
   * @param connection - The open connection, the application's own included
   * @returns Ends the reading; `null` for a client that reports no status
   */
  #readConnectionEvents(connection: INatsConnection): { stop(): void } | null {
    if (typeof connection.status !== 'function') return null;
    const events = connection.status() as AsyncIterable<{ readonly type: string }> & {
      stop?(): void;
    };
    let active = true;
    const read = async (): Promise<void> => {
      for await (const { type } of events) {
        if (!active) return;
        if (type === 'disconnect') this.#onDisconnected?.();
        else if (type === 'reconnect') this.#onReconnected?.();
      }
    };
    void read().catch((error: unknown) => {
      if (active) this.#reportLifecycleError('connection status', error);
    });
    return {
      stop: (): void => {
        active = false;
        // The client's iterable waits for the next event until it is stopped.
        events.stop?.();
      },
    };
  }

  /**
   * Publishes a message to a subject (topic).
   *
   * A `delayMs` above 0 (M149 D7) is delivered through a JetStream message
   * schedule: the message rides its own `_setu_sched.<stream>.<topic>.<uuid>` subject
   * and the server redelivers it to the topic at the scheduled instant. The
   * stream must capture the schedule space and allow schedules — an existing
   * stream without both is never updated in place.
   *
   * @typeParam T - The message payload type
   * @param topic - The subject to publish to
   * @param message - The message payload
   * @param options - Optional publish headers, ordering key, de-duplication id
   *   and delay
   * @returns Resolves when published
   * @throws {PublishTimeoutError} When the acknowledgement exceeds publishTimeoutMs;
   *   the message may still be delivered (504)
   * @throws {BackendUnavailableError} When NATS or its JetStream is not
   *   available, so nothing was stored (503)
   * @throws {BackendOutcomeUnknownError} When the connection ended before the
   *   acknowledgement, so the message may be stored (504)
   * @throws {TypeError} When the topic is not non-blank text, has white space
   *   or starts with `_setu_sched.` or `_setu_dead.`
   * @throws {ScheduledDeliveryUnsupportedError} When `delayMs` is above 0 and
   *   the stream does not both capture `_setu_sched.<stream>.>` and allow message schedules
   * @throws {RangeError} As a rejected promise when `delayMs` puts the scheduled
   *   instant past the latest instant a `Date` can hold
   * @since 0.1.0
   */
  publish<T>(topic: string, message: T, options?: PublishOptions): Promise<void> {
    return this.publishWithHeaders(topic, message, {}, options);
  }

  /**
   * Publishes with framework-owned headers under the configured acknowledgement bound.
   * @param topic - Destination topic
   * @param message - Payload to serialize
   * @param headers - Framework-owned transport headers
   * @param options - Caller headers, ordering key and de-duplication id
   * @returns Resolves when the transport acknowledges the publish
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible
   * @internal
   */
  async publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
    checkMessageTopic(topic);
    refuseReservedSubject(topic);
    if (!this.#connection) {
      throw new Error('NatsBroker is not connected');
    }
    const validated = await validatePublishOptions(options);

    // M149 D7 (R7): a delayed publish does NOT go to the topic. It goes to its
    // OWN `_setu_sched.<stream>.<topic>.<uuid>` subject carrying `Nats-Schedule: @at
    // <RFC 3339 UTC>` and `Nats-Schedule-Target: <topic>`, so the server holds
    // it and redelivers it to the topic at the scheduled instant. A consumer
    // filtered on the topic never sees the scheduling message. The schedule
    // headers are framework-owned (`nats-` is reserved from callers).
    let publishSubject = topic;
    let frameworkHeaders = headers;
    if (validated.delayMs !== undefined) {
      if (this.#scheduleSupport !== 'supported') {
        throw new ScheduledDeliveryUnsupportedError(
          'nats',
          `the stream ${JSON.stringify(this.#streamName)} ${scheduleSettingsDetail(this.#streamName)}; the stream ` +
            'is never updated in place — an update would enable rollup and clear DenyPurge',
        );
      }
      const at = scheduledInstant('NatsBroker', this.#runtime.now(), validated.delayMs);
      publishSubject = scheduleSubjects(this.#streamName).subject(topic, this.#runtime.uuid());
      frameworkHeaders = {
        ...headers,
        [NATS_SCHEDULE_HEADER]: `@at ${at.toISOString()}`,
        [NATS_SCHEDULE_TARGET_HEADER]: topic,
      };
    }
    const wireHeaders = buildTransportHeaders(validated, frameworkHeaders);
    const data = new TextEncoder().encode(serializeMessage(this.#serializer, message));
    // A delayed publish is meaningless without the header channel: the
    // schedule trigger and target ride `Nats-Schedule`/`Nats-Schedule-Target`,
    // and an injected client with no `headersFactory` cannot carry them, so the
    // message would be stored on a `_setu_sched.<stream>.*` subject no consumer filters
    // and never redelivered. Refuse rather than lose it silently.
    if (validated.delayMs !== undefined && this.#headersFactory === undefined) {
      throw new ScheduledDeliveryUnsupportedError(
        'nats',
        'an injected NATS client without a headersFactory cannot carry the Nats-Schedule ' +
          'headers a delayed publish needs; pass NatsOptions.headersFactory (for example ' +
          '`() => nats.headers()`)',
      );
    }
    await this.#store(topic, publishSubject, data, wireHeaders, validated.deduplicationId);
  }

  /**
   * Hands one message to JetStream and waits for its acknowledgement.
   *
   * `js.publish` answers with a promise of the server's PubAck. Awaiting it is
   * what makes a resolved publish mean "stored". M119a bounds the wait by
   * `publishTimeoutMs`, passed to the client as its own `timeout` and held by
   * `withDeadline` as well (the client's default was a fixed 5 s).
   *
   * @param topic - The topic, for error texts
   * @param subject - The subject stored under
   * @param data - The payload
   * @param headers - The transport headers
   * @param messageId - The id JetStream de-duplicates by
   */
  async #store(
    topic: string,
    subject: string,
    data: Uint8Array,
    headers: Readonly<Record<string, string>>,
    messageId: string | undefined,
  ): Promise<void> {
    if (this.#js === null) throw new Error('NatsBroker is not connected');
    refuseWhiteSpace(subject);
    const realJs = this.#js as {
      publish(
        subject: string,
        data: Uint8Array,
        options: { timeout: number; headers?: INatsHeaders; msgID?: string },
      ): Promise<unknown>;
    };
    const natsHeaders = this.#headersFactory?.();
    const publishOptions: { timeout: number; headers?: INatsHeaders; msgID?: string } = {
      timeout: this.#publishTimeoutMs || 2147483647,
    };
    if (natsHeaders) {
      for (const [key, value] of Object.entries(headers)) natsHeaders.set(key, value);
      // NATS's native mapping: the server de-duplicates within the stream's
      // `duplicate_window` from this header. Framework-written, because the
      // `nats-` prefix is reserved for callers.
      if (messageId !== undefined) natsHeaders.set(NATS_MSG_ID_HEADER, messageId);
      publishOptions.headers = natsHeaders;
    } else {
      // No `MsgHdrs` factory: an injected connection carries no nats module,
      // so there is nothing to build headers with. Publishing still
      // succeeds, but trace context and caller headers cannot cross this
      // broker — report it once rather than dropping them silently on every
      // publish. The de-duplication id survives: nats.js's own `msgID`
      // option builds the `Nats-Msg-Id` header internally, so the server
      // still de-duplicates.
      this.#reportMissingHeaderChannel(headers);
      if (messageId !== undefined) publishOptions.msgID = messageId;
    }
    const timeoutError = (): PublishTimeoutError =>
      new PublishTimeoutError(
        `NATS did not acknowledge the message published to ${JSON.stringify(topic)} within ${this.#publishTimeoutMs} ms (publishTimeoutMs); it may still be delivered`,
        { topic, timeoutMs: this.#publishTimeoutMs },
      );
    try {
      await withDeadline(() => realJs.publish(subject, data, publishOptions), {
        timeoutMs: this.#publishTimeoutMs,
        onTimeout: timeoutError,
        timing: resolveProbeTiming(this.#runtime),
      });
    } catch (error) {
      if (error instanceof PublishTimeoutError) throw error;
      if ((error as { code?: unknown } | null)?.code === 'TIMEOUT') throw timeoutError();
      throw await classifyPublishFailure(topic, error, () => this.#isCaptured(subject));
    }
  }

  /**
   * Asks the server whether a stream captures a subject.
   *
   * @param subject - The subject a publish was refused for
   * @returns `false` when none does, or when the client cannot ask;
   *   `undefined` when the server does not answer
   */
  async #isCaptured(subject: string): Promise<boolean | undefined> {
    const connection = this.#connection;
    if (connection === null) return undefined;
    try {
      return await withDeadline(
        async () => {
          const { streams } = (await connection.jetstreamManager()) as {
            streams: { find?(subject: string): Promise<string> };
          };
          if (typeof streams.find !== 'function') return false;
          await streams.find(subject);
          return true;
        },
        {
          timeoutMs: STREAM_LOOKUP_TIMEOUT_MS,
          onTimeout: () => new Error('NATS did not answer'),
          timing: resolveProbeTiming(this.#runtime),
        },
      );
    } catch (error) {
      // nats 2.29.3 `findStream`: the one sentence for "the server answered: none".
      return error instanceof Error && error.message === 'no stream matches subject'
        ? false
        : undefined;
    }
  }

  /**
   * Subscribes through a durable JetStream group. Without an explicit queue,
   * replicas share `<defaultQueue>.<topic>`. A group that is new on the server
   * starts at new messages; an existing one keeps its position and settings.
   *
   * At most {@linkcode NatsOptions.concurrency} handlers run at once. A message
   * whose handler fails is delivered again under
   * {@linkcode NatsOptions.consumerRetry}, and then kept under
   * `_setu_dead.<stream>.<subject>.<consumer>`. With `fanOut` it is logged and
   * skipped. An attempt is a delivery, so one that ended with its process
   * counts too.
   *
   * A consumer that is deleted while the subscription is open is created again.
   * Like any new group it starts at new messages: what the old one still had to
   * deliver, or is published in between, is not received, except on a stream
   * with work-queue retention.
   *
   * @typeParam T - The message payload type
   * @param topic - The subject to subscribe to; it may hold wildcards
   * @param handler - The handler to invoke for each message;
   *   `metadata.topic` is the message's own subject
   * @param options - Optional subscription options (queue for durable consumer name,
   *   encoded through `toJetStreamConsumerName`)
   * @returns The subscription handle
   * @throws {TypeError} When the topic is not non-blank text or starts with
   *   `_setu_sched.` or `_setu_dead.`, has a `#` segment or white space, or the
   *   handler is not a function, or — on a stream with work-queue retention —
   *   begins with the wildcard `*` or `>`
   * @throws {QueueTopicConflictError} When `queue` already serves another topic
   * @throws {SharedDefaultQueueError} When the topic already has a subscriber
   *   without `queue` and `fanOut`
   * @throws {NatsConsumerNameCollisionError} When the queue's consumer name
   *   already belongs to a different queue or topic on the server
   * @throws {Error} When the application is stopping
   * @since 0.1.0
   */
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    this.#checkSubscribe(topic, handler);
    const phase = wantsFanOut(options) ? 'rest' : 'shared';
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consumeMessages(topic, handler as MessageHandler<unknown>, options, phase),
    );
  }

  /** The argument checks `subscribe`, `subscribeBatch` and `respond` share. */
  #checkSubscribe(topic: unknown, handler: unknown): void {
    checkMessageTopic(topic);
    checkMessageHandler(handler);
    if (topic.split('.').includes('#')) {
      throw new TypeError(
        'NatsBroker does not know the wildcard "#"; use ">" for the rest of the subject',
      );
    }
    refuseReservedSubject(topic);
    refuseWhiteSpace(topic);
    if (!this.#connection) throw new Error('NatsBroker is not connected');
    if (this.#disconnecting > 0) throw new Error('NatsBroker disconnected while subscribing');
  }

  /**
   * Creates the consumer of one subscription, or adopts the durable already
   * holding its name when that belongs to the same queue and topic.
   *
   * M90d, probed against nats 2.29: consumer CREATION is a management
   * operation on the JetStream MANAGER (`jsm.consumers.add`); the JetStream
   * CLIENT exposes only `get`/`ordered`.
   */
  async #openConsumer(topic: string, options: SubscribeOptions | undefined): Promise<OpenConsumer> {
    // A subscription this wide would also receive this broker's own copies of
    // spent messages under `_setu_dead.` and remove them from a work-queue
    // stream, which holds only messages nobody has handled.
    const [first] = topic.split('.');
    if (this.#deadLetters.workQueue && (first === '*' || first === '>')) {
      throw new TypeError(
        `NATS topic "${topic}" begins with a wildcard, which a stream with work-queue retention ` +
          "cannot serve: it also matches the framework's own subjects. Begin the topic with a fixed part.",
      );
    }
    if (!this.#connection) throw new Error('NatsBroker is not connected');
    const independent = wantsFanOut(options);
    const transient =
      independent ||
      (options as InternalSubscribeOptions | undefined)?.[REPLY_INBOX_TRANSIENT] === true;
    // M101b (V8-6): the raw queue may contain characters the nats client
    // refuses in a consumer name (the reply inbox's `rr.inbox.<uuid>` always
    // does), so it is encoded; the SUBJECT filter below stays verbatim.
    const queue = independent
      ? fanOutName(this.#defaultQueue, this.#runtime.uuid())
      : (options?.queue ?? `${this.#defaultQueue}.${topic}`);
    const name = toJetStreamConsumerName(queue);
    const js = this.#js as {
      consumers: { get(stream: string, consumer: string): Promise<unknown> };
    };
    const { consumers } = (await this.#connection.jetstreamManager()) as {
      consumers: ConsumerManager;
    };
    // A group's consumer is durable and records its raw queue as metadata, so
    // a later process can tell which queue created the name. A transient one is
    // unique per subscription, reaped by the server after `inactive_threshold`,
    // and deleted on close.
    const config = {
      name,
      filter_subject: topic,
      ack_policy: 'explicit',
      // A work-queue stream holds only messages nobody has handled, and the server
      // refuses a consumer on it that would leave some of them out (error 10101).
      deliver_policy: this.#deadLetters.workQueue && !transient ? 'all' : 'new',
      ...(transient
        ? { inactive_threshold: INBOX_INACTIVE_THRESHOLD_NS }
        : { durable_name: name, metadata: { [QUEUE_METADATA_KEY]: queue } }),
    };
    const ensure = async (): Promise<number> => {
      let found: { config?: ConsumerIdentity } | null;
      try {
        found = (await consumers.add(this.#streamName, config)) as typeof found;
      } catch (err) {
        // The server answers an IDENTICAL config idempotently, so this arm is
        // reached only when a consumer of this name exists with a different
        // config — another queue, another topic, or one created by an earlier
        // version. Attaching blindly would let two independent queues (or two
        // topics) split one consumer's deliveries.
        if (transient || !isConsumerExistsError(err)) throw err;
        const existing = await consumers.info(this.#streamName, name);
        const owner =
          existing.config.metadata?.[QUEUE_METADATA_KEY] ?? existing.config.durable_name ?? name;
        if (owner !== queue || existing.config.filter_subject !== topic) {
          throw new NatsConsumerNameCollisionError(queue, owner, name);
        }
        found = existing;
      }
      const ackWait = found?.config?.ack_wait;
      return typeof ackWait === 'number' && ackWait > 0 ? ackWait / 1e6 : DEFAULT_ACK_WAIT_MS;
    };
    return {
      name,
      transient,
      ackWaitMs: await ensure(),
      ensure,
      get: () => js.consumers.get(this.#streamName, name),
      remove: async (): Promise<void> => {
        if (!transient) return;
        try {
          await withDeadline(() => consumers.delete(this.#streamName, name), {
            timeoutMs: 2000,
            onTimeout: () => new Error('NATS consumer delete exceeded 2000 ms'),
            timing: resolveProbeTiming(this.#runtime),
          });
        } catch (error) {
          this.#reportLifecycleError('consumer delete', error);
        }
      },
    };
  }

  /** Builds the settlement rules of one subscription. */
  #deliveriesOf(topic: string, consumer: OpenConsumer, rules: ConsumeRules): NatsDeliveries {
    const { phase } = rules;
    const policy = consumer.transient ? null : this.#consumerRetry;
    const { keeps } = this.#deadLetters;
    // A topic that begins with a wildcard is refused on a work-queue stream,
    // so no subscription here can reach its own copies under `_setu_dead.`:
    // what decides is the stream alone.
    const keepsCopy = (): boolean => keeps !== false;
    if (policy?.retry && !keepsCopy() && !this.#warnedDeadLetters) {
      this.#warnedDeadLetters = true;
      this.#logger?.warn(
        `NATS stream ${JSON.stringify(this.#streamName)} does not keep dead letters: a message that keeps failing ` +
          `is delivered again without end. Add the subject ${JSON.stringify(deadSubjects(this.#streamName).wildcard)} to the stream ` +
          '(with limits or work-queue retention), or set consumerRetry: false',
      );
    }
    return new NatsDeliveries({
      topic,
      policy,
      keepsCopy,
      concurrency: this.#concurrency,
      ackWaitMs: consumer.ackWaitMs,
      clock: {
        setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      },
      logger: this.#logger,
      read: (delivery) => this.#read(delivery),
      handle: rules.handle,
      copiesOf: (delivery, about) => this.#copiesOf(delivery, about, consumer.name),
      track: (work) => (phase === null ? work : this.#running.track(phase, work)),
    });
  }

  #read(delivery: NatsDelivery): BatchMessage<unknown> {
    const nanos = delivery.info?.timestampNanos;
    return {
      message: this.#serializer.deserialize<unknown>(new TextDecoder().decode(delivery.data)),
      metadata: {
        topic: delivery.subject,
        messageId: String(delivery.seq),
        // Divide through BigInt: the nanosecond epoch exceeds the float
        // safe-integer range, and an Invalid Date must never reach a
        // handler as `metadata.timestamp`.
        ...(nanos !== undefined ? { timestamp: new Date(Number(BigInt(nanos) / 1_000_000n)) } : {}),
        headers: toHeaderRecord(delivery.headers),
      },
    };
  }

  /**
   * The ways to store the copy of a spent message, each smaller than the one
   * before. The first has an id of its own: with the original's, JetStream
   * would take it for a duplicate and not store it.
   */
  #copiesOf(
    delivery: NatsDelivery,
    about: Readonly<Record<string, string>>,
    consumerName: string,
  ): (() => Promise<void>)[] {
    const { subject, data, seq } = delivery;
    let headers: [string, string][] = [];
    try {
      headers = Object.entries(toHeaderRecord(delivery.headers)).filter(
        ([name]) => !isFailureHeader(name) && !name.toLowerCase().startsWith('nats-'),
      );
    } catch {
      // Headers the client cannot read cannot be written either.
    }
    const kept = Object.fromEntries(headers);
    const target = deadSubjects(this.#streamName).subject(shortenSubject(subject), consumerName);
    return [
      () =>
        this.#store(
          subject,
          target,
          data,
          Object.fromEntries([...headers, ...Object.entries(about)]),
          `setu-dead:${seq}:${consumerName}`,
        ),
      () => this.#store(subject, target, data, kept, undefined),
      // Another client may have written the same headers in fewer bytes.
      () => this.#store(subject, target, data, {}, undefined),
    ];
  }

  /**
   * Remembers where a subscription begins to open.
   *
   * @returns Whether it was stopped since. The reply inbox stops last: a
   *   handler that a disconnect waits for may itself wait for a reply.
   */
  #opening(phase: DrainPhase | null): () => boolean {
    const count = (): number => (phase === null ? this.#ended : this.#generation);
    const begun = count();
    const phaseStopped = this.#running.opening(phase);
    return () => begun !== count() || phaseStopped();
  }

  /** Records an open subscription, or ends it when it was stopped meanwhile. */
  async #activate(consumer: ActiveConsumer, isStopped: () => boolean): Promise<void> {
    this.#activeConsumers.add(consumer);
    if (!isStopped()) return;
    await consumer.close();
    throw new Error('NatsBroker disconnected while subscribing');
  }

  /** One handler call per message; responders and the reply inbox use it too. */
  async #consumeMessages(
    topic: string,
    handler: MessageHandler<unknown>,
    options: SubscribeOptions | undefined,
    phase: DrainPhase | null,
  ): Promise<ISubscription> {
    const isStopped = this.#opening(phase);
    const ended = this.#ended;
    const consumer = await this.#openConsumer(topic, options);
    const deliveries = this.#deliveriesOf(topic, consumer, {
      phase,
      handle: ([item]) => handler(item!.message, item!.metadata),
    });
    let receiving = true;
    let cancelPause: (() => void) | undefined;

    const consume = async (): Promise<unknown> => {
      const handle = (await consumer.get()) as {
        // Probed against the shipped nats 2.29.3 `.d.ts`: it RESOLVES to the
        // stoppable `ConsumerMessages`; `stop()` does not exist on `Consumer`.
        consume(options: { callback: (delivery: NatsDelivery) => void }): Promise<unknown>;
      };
      return await handle.consume({
        callback: (delivery) => {
          if (ended !== this.#ended) return;
          // Stopped before it was open: what arrives goes back to the server.
          if (isStopped()) deliveries.stop();
          // A subscription as wide as `>` also matches the framework's own
          // subjects; those messages are not the application's.
          if (isReservedSubject(delivery.subject)) delivery.ack();
          else deliveries.accept(delivery);
        },
      });
    };

    let messages = await consume();

    const recover = async (): Promise<void> => {
      this.#stopConsumer(messages);
      while (receiving) {
        try {
          const ackWaitMs = await consumer.ensure();
          deliveries.setAckWait(ackWaitMs);
          const replacement = await consume();
          if (!receiving) {
            this.#stopConsumer(replacement);
            await consumer.remove();
            return;
          }
          messages = replacement;
          void watch(replacement);
          return;
        } catch (error) {
          if (!receiving) return;
          this.#reportLifecycleError('consumer recovery', error);
          await this.#pause((cancel) => {
            cancelPause = cancel;
          });
        }
      }
    };
    const watch = async (handle: unknown): Promise<void> => {
      const { status } = handle as { status?: () => Promise<AsyncIterable<{ type: string }>> };
      if (typeof status !== 'function') return;
      try {
        // nats 2.29 resolves the status iterator asynchronously, just like consume().
        for await (const event of await status.call(handle)) {
          if (!receiving || messages !== handle) return;
          // Missed heartbeats need nothing here: the client then asks for the consumer
          // itself, and reports it here when the server no longer has it.
          if (event.type === 'consumer_not_found' || event.type === 'consumer_deleted') {
            if (!consumer.transient) {
              this.#logger?.warn(
                `The NATS consumer of ${JSON.stringify(topic)} no longer exists; it is created again`,
              );
            }
            await recover();
            return;
          }
        }
      } catch (error) {
        this.#reportLifecycleError('consumer status', error);
      }
    };

    const stopReceiving = (): Promise<void> => {
      if (receiving) {
        receiving = false;
        cancelPause?.();
        this.#stopConsumer(messages);
        deliveries.stop();
      }
      return Promise.resolve();
    };
    const active = this.#subscription(phase, consumer, deliveries, stopReceiving);
    await this.#activate(active, isStopped);
    void watch(messages);
    return markFanOut({ unsubscribe: active.close }, wantsFanOut(options));
  }

  /** The bookkeeping entry of one subscription. */
  #subscription(
    phase: DrainPhase | null,
    consumer: OpenConsumer,
    deliveries: NatsDeliveries,
    stopReceiving: () => Promise<void>,
  ): ActiveConsumer {
    let closed: Promise<void> | undefined;
    const entry: ActiveConsumer = {
      phase,
      stopReceiving,
      close: () =>
        (closed ??= (async (): Promise<void> => {
          await stopReceiving();
          this.#activeConsumers.delete(entry);
          // Its handlers may still run. Their messages are kept from being delivered
          // again until they end, or until the broker disconnects.
          for (const ended of this.#unsubscribed) {
            if (!ended.holding) this.#unsubscribed.delete(ended);
          }
          if (deliveries.holding) this.#unsubscribed.add(deliveries);
          await consumer.remove();
        })()),
      abandon: () => deliveries.abandon(),
    };
    return entry;
  }

  /** Waits the reconnect interval before another attempt; the cancel ends it at once. */
  #pause(expose: (cancel: (() => void) | undefined) => void): Promise<void> {
    return new Promise<void>((resolve) => {
      const end = (): void => {
        expose(undefined);
        resolve();
      };
      const timer = this.#runtime.setTimeout(end, this.#reconnect.reconnectTimeWait);
      expose(() => {
        this.#runtime.clearTimeout(timer);
        end();
      });
    });
  }

  /**
   * Stops a consume handle. `stop()` is a `ConsumerMessages` member, so the
   * SUBSCRIPTION handle is what carries it — the `Consumer` has only
   * `info`/`delete`/`next`/`fetch`/`consume`, and calling it there raised a
   * swallowed `TypeError` that left the callbacks running.
   *
   * @param handle - The `ConsumerMessages` handle `consume()` resolved to
   */
  #stopConsumer(handle: unknown): void {
    try {
      (handle as { stop(): void }).stop();
    } catch (error) {
      this.#reportLifecycleError('consumer stop', error);
    }
  }

  /**
   * Reports a consumer-lifecycle failure (stop, inbox delete, recovery, the
   * leaked-consumer sweep) to the logger.
   *
   * @param operation - The lifecycle step that failed, named in the log line
   * @param error - The failure, rendered through `describeError`
   */
  #reportLifecycleError(operation: string, error: unknown): void {
    this.#logger?.error(`NatsBroker ${operation} failed: ${describeError(error)}`);
  }

  /** Subscribes through the header-aware internal path. @internal */
  subscribeWithHeaders<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.subscribe(topic, handler, options);
  }

  /**
   * Subscribes to a topic in batches through a pull consumer's `fetch`
   * (M149 D8). Each pass fetches up to `maxSize` messages with a server-bounded
   * wait of `maxWaitMs` (`expires`), so a partial batch is delivered after the
   * wait instead of blocking until the batch is full. One batch is handled at a
   * time.
   *
   * Settlement: a resolved handler acknowledges every message. When it throws,
   * every message is delivered again under {@linkcode NatsOptions.consumerRetry},
   * each by its own number of attempts, and a spent one is dead-lettered. A
   * message that cannot be read is dead-lettered alone, and the handler
   * receives the others.
   *
   * `maxWaitMs` must be at least 1000 on NATS: it is the fetch's `expires`,
   * and the nats client refuses an `expires` below 1000 ms. A shorter wait is
   * refused here, before anything subscribes, rather than accepted and then
   * never consuming.
   *
   * The fetch loop recovers: a fetch that ends with an error (JetStream
   * restarting, the consumer deleted) or a refused acknowledgement is
   * reported, and after `reconnect.waitMs` the consumer is re-created and read
   * again, until `unsubscribe` or `disconnect`. A `fanOut` subscription's
   * consumer is transient, as `subscribe`'s is: ephemeral, reaped by the
   * server once idle, and deleted on `unsubscribe`.
   *
   * @typeParam T - The message payload type
   * @param topic - The subject to subscribe to
   * @param handler - The handler to invoke per batch
   * @param options - Batch bounds and consumer-group options
   * @returns The subscription handle
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, or `maxWaitMs` is below 1000, before anything subscribes
   * @throws {TypeError} As {@linkcode subscribe}
   * @throws {QueueTopicConflictError} As {@linkcode subscribe}
   * @throws {SharedDefaultQueueError} As {@linkcode subscribe}
   * @throws {NatsConsumerNameCollisionError} As {@linkcode subscribe}
   * @throws {Error} When the application is stopping
   * @since 0.14.0
   */
  async subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    const bounds = parseBatchSubscribeOptions(options);
    if (bounds.maxWaitMs < NATS_MIN_FETCH_EXPIRES_MS) {
      throw new RangeError(
        `NatsBroker: batch subscribe options maxWaitMs must be at least ${NATS_MIN_FETCH_EXPIRES_MS} on NATS, the shortest JetStream fetch expiry`,
      );
    }
    this.#checkSubscribe(topic, handler);
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consumeBatches(topic, options, bounds, {
        phase: wantsFanOut(options) ? 'rest' : 'shared',
        handle: (items) => handler(items as readonly BatchMessage<T>[]),
      }),
    );
  }

  /** Runs the fetch loop of one batch subscription. */
  async #consumeBatches(
    topic: string,
    options: SubscribeOptions | undefined,
    bounds: { readonly maxSize: number; readonly maxWaitMs: number },
    rules: ConsumeRules,
  ): Promise<ISubscription> {
    type Fetchable = {
      fetch(opts: { max_messages: number; expires: number }): Promise<NatsFetchHandle>;
    };
    const isStopped = this.#opening(rules.phase);
    const consumer = await this.#openConsumer(topic, options);
    const deliveries = this.#deliveriesOf(topic, consumer, rules);
    let fetchable = (await consumer.get()) as Fetchable;
    let receiving = true;
    let current: NatsFetchHandle | undefined;
    let cancelPause: (() => void) | undefined;

    const closeHandle = async (handle: NatsFetchHandle | undefined): Promise<void> => {
      if (handle === undefined) return;
      try {
        await handle.close();
      } catch {
        // Best effort: the loop exits on `receiving` either way.
      }
    };

    const loop = async (): Promise<void> => {
      // Termination argument: every pass awaits a `fetch` the SERVER bounds by
      // `expires` (= maxWaitMs, 1–60 s), so the loop either delivers a batch,
      // re-enters after a bounded wait, or exits — stopping clears `receiving`
      // and closes the current handle, and the checks below end the loop. No
      // pass spins in microtasks: the await is real I/O.
      while (receiving) {
        const handle = await fetchable.fetch({
          max_messages: bounds.maxSize,
          expires: bounds.maxWaitMs,
        });
        if (!receiving) {
          await closeHandle(handle);
          return;
        }
        current = handle;
        const page: NatsDelivery[] = [];
        // Never `break` out of the page: nats 2.29's fetch `close()` never
        // resolves once its iterator was left early (measured against
        // nats-server 2.14), which hung the loop before the handler and hung
        // unsubscribe and disconnect. The page ends on its own — the server
        // delivers at most `max_messages`, and a closed handle ends at once.
        try {
          for await (const delivery of handle) {
            if (isReservedSubject(delivery.subject)) {
              delivery.ack();
              continue;
            }
            deliveries.hold(delivery);
            page.push(delivery);
          }
        } catch (error) {
          // The page is incomplete and is read again; what it already gave is held
          // here, and nothing else would settle it.
          deliveries.giveBack(page);
          throw error;
        }
        await closeHandle(handle);
        if (current === handle) current = undefined;
        if (!receiving) {
          deliveries.stop(page);
          return;
        }
        if (page.length === 0) continue;
        const work = deliveries.handle(page);
        await (rules.phase === null ? work : this.#running.track(rules.phase, work));
      }
    };

    /**
     * Runs the fetch loop and RECOVERS it: a fetch ended with an error (a 503
     * "no responders" while JetStream restarts, a 409 "consumer deleted"), a
     * refused fetch, or a refused ack is reported, and after the reconnect
     * interval the consumer is re-created — idempotent for an identical config —
     * and read again. Only stopping ends it.
     */
    const consume = async (): Promise<void> => {
      let recovering = false;
      // Termination argument: every failed pass waits `reconnectTimeWait`
      // (a real timer) before the next, and stopping clears `receiving` and
      // releases the wait, which ends the loop.
      while (receiving) {
        try {
          if (recovering) {
            // The durable may have been deleted and re-created by another
            // queue meanwhile: the same checks as at subscribe run again. A
            // refusal is reported, and the next pass tries again.
            const ackWaitMs = await consumer.ensure();
            deliveries.setAckWait(ackWaitMs);
            const replacement = await consumer.get();
            if (!receiving) {
              // Stopped while the consumer was being re-created: a transient
              // one is deleted here rather than left on the server.
              await consumer.remove();
              return;
            }
            fetchable = replacement as Fetchable;
            recovering = false;
          }
          await loop();
          return;
        } catch (error) {
          this.#reportLifecycleError('batch consume', error);
          const failed = current;
          current = undefined;
          await closeHandle(failed);
          if (!receiving) return;
          recovering = true;
          await this.#pause((cancel) => {
            cancelPause = cancel;
          });
        }
      }
    };

    const active = this.#subscription(rules.phase, consumer, deliveries, async () => {
      if (!receiving) return;
      receiving = false;
      cancelPause?.();
      const handle = current;
      current = undefined;
      await closeHandle(handle);
    });
    await this.#activate(active, isStopped);
    // `consume` never rejects: every failure inside it is reported and
    // recovered, so nothing escapes as an unhandled rejection.
    void consume();
    return markFanOut({ unsubscribe: active.close }, wantsFanOut(options));
  }

  /**
   * Sends a request and awaits a single correlated reply.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - Destination topic a responder is listening on
   * @param message - The request payload
   * @param options - Reply timeout behavior
   * @returns The reply payload
   * @throws {ReplyInboxUnavailableError} When the reply inbox does not open in time
   * @since 0.1.0
   */
  request<TReq, TRes>(topic: string, message: TReq, options?: RequestOptions): Promise<TRes> {
    return this.requestWithHeaders(topic, message, {}, options);
  }

  /** Sends request-reply traffic with framework-owned headers. @internal */
  requestWithHeaders<TReq, TRes>(
    topic: string,
    message: TReq,
    headers: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<TRes> {
    return this.#rr.request<TRes>(topic, message, options, headers);
  }

  /**
   * Registers a responder whose result is returned to the requesting caller.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - The request topic to respond on
   * @param handler - Invoked per request; its result is returned to the caller
   * @param options - Consumer group behavior
   * @returns The active subscription
   * @throws {Error} When the application is stopping
   * @since 0.1.0
   */
  async respond<TReq, TRes>(
    topic: string,
    handler: RequestHandler<TReq, TRes>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    this.#checkSubscribe(topic, handler);
    return await this.#registry.open(
      { topic: requestChannel(topic), kind: 'respond', options },
      () =>
        this.#rr.respond(topic, (message, metadata) => handler(message as TReq, metadata), options),
    );
  }

  /**
   * Reports, at most once, that headers were dropped for want of a `MsgHdrs`
   * factory. Silent when the caller supplied no headers, since nothing is lost.
   *
   * @param headers - The headers that could not be attached
   */
  #reportMissingHeaderChannel(headers: Readonly<Record<string, string>>): void {
    if (this.#headerWarningEmitted || Object.keys(headers).length === 0) {
      return;
    }
    this.#headerWarningEmitted = true;
    this.#logger?.error(
      'NatsBroker: transport headers (trace context, publish-option headers and the ' +
        'ordering key) dropped because no NATS headers factory is available; a ' +
        'de-duplication id is still applied as the native message id. Pass ' +
        'NatsOptions.headersFactory (for example `() => nats.headers()`) alongside an ' +
        'injected client so headers can cross the broker.',
    );
  }
}

function toHeaderRecord(headers: unknown): Readonly<Record<string, string>> {
  if (!headers || typeof headers !== 'object') return {};
  const candidate = headers as { keys?: unknown; get?: unknown };
  if (typeof candidate.keys !== 'function' || typeof candidate.get !== 'function') return {};
  const entries: [string, string][] = [];
  for (const key of candidate.keys() as Iterable<string>) {
    const value = (candidate.get as (name: string) => unknown)(key);
    if (typeof value === 'string') entries.push([key, value]);
  }
  // `Object.fromEntries`, never assignment: Node and Bun keep the
  // `Object.prototype.__proto__` setter, which would swallow a delivered
  // `__proto__` header (M106 §10 obligation 4).
  return Object.fromEntries(entries);
}

/**
 * One `fetch` page of a pull consumer: an async iterable of deliveries the
 * server bounds by `max_messages` and `expires`, closed once the page is done.
 */
interface NatsFetchHandle {
  [Symbol.asyncIterator](): AsyncIterator<NatsDelivery>;
  close(): Promise<void | Error> | void;
}
