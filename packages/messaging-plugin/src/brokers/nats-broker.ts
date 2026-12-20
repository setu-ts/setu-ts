import { wantsFanOut, markFanOut, fanOutName } from './fan-out.ts';
import { createCachedProbe, withDeadline, resolveProbeTiming } from '@setu-ts/common';
import type {
  BatchMessage,
  BatchMessageHandler,
  BatchSubscribeOptions,
  ISubscription,
  MessageHandler,
  MessageMetadata,
  PublishOptions,
  RequestHandler,
  RequestOptions,
  SubscribeOptions,
} from '@setu-ts/common';
import { parseBatchSubscribeOptions, ScheduledDeliveryUnsupportedError } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { ISerializer } from '../serializers/serializer.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { createTopicInbox, REPLY_INBOX_TRANSIENT } from './inbox.ts';
import type { InternalSubscribeOptions } from './inbox.ts';
import {
  buildTransportHeaders,
  scheduledInstant,
  validatePublishOptions,
} from './publish-options.ts';
import { RequestReplyCore } from './request-reply-core.ts';
import { ReconnectSupervisor } from '@setu-ts/common';
import type { INatsConnection, INatsHeaders, NatsOptions } from '../interfaces/index.ts';
import {
  JetStreamStreamError,
  JetStreamUnavailableError,
  NatsConsumerNameCollisionError,
  PublishTimeoutError,
} from '../errors.ts';
import { describeError } from './describe-error.ts';
import { toJetStreamConsumerName } from './nats-consumer-name.ts';

import { resolvePublishTimeoutMs } from './publish-timeout.ts';
import { INBOX_INACTIVE_THRESHOLD_NS, sweepLeakedConsumers } from './nats-leaked-consumers.ts';
import type { ILeakedConsumerManager } from './nats-leaked-consumers.ts';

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

/**
 * The subject space JetStream message schedules occupy for ONE stream (M149
 * D7 R7, I9): `_setu_sched.<stream>.`. A delayed publish goes to its OWN
 * subject here, never to the topic itself, so a consumer filtered on the topic
 * never sees the scheduling message. The space is per stream because NATS
 * refuses two streams whose subjects overlap: one fixed `_setu_sched.>` let
 * only one broker-created stream exist per server. A stream name cannot
 * contain `.`, `*`, `>`, `/`, `\` or whitespace (nats.js refuses them before the wire,
 * and so does the server), so `<stream>` is always one subject token.
 *
 * @param streamName - The broker's JetStream stream name
 * @returns The stream's wildcard (what the stream captures) and the subject
 *   builder for one delayed publish (`_setu_sched.<stream>.<topic>.<uuid>`)
 * @since 0.14.0
 * @internal
 */
export function scheduleSubjects(streamName: string): {
  readonly wildcard: string;
  readonly subject: (topic: string, id: string) => string;
} {
  const space = `_setu_sched.${streamName}.`;
  return { wildcard: `${space}>`, subject: (topic, id) => `${space}${topic}.${id}` };
}

/** The JetStream header carrying the schedule trigger. @since 0.14.0 */
const NATS_SCHEDULE_HEADER = 'Nats-Schedule';

/** The JetStream header naming the subject a scheduled message is redelivered to. @since 0.14.0 */
const NATS_SCHEDULE_TARGET_HEADER = 'Nats-Schedule-Target';

/**
 * The two stream settings scheduled delivery requires, named together in the
 * refusal so the operator knows exactly what an existing stream lacks (R7):
 * the stream's own schedule subject space (I9) and `allow_msg_schedules`.
 *
 * @param streamName - The broker's JetStream stream name
 * @returns The refusal detail naming both settings
 * @since 0.14.0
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
  const maxReconnectAttempts = options.reconnect?.maxAttempts ?? -1;
  const reconnectTimeWait = options.reconnect?.waitMs ?? 2000;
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

/**
 * Internal consumer entry.
 */
interface ActiveConsumer {
  id: string;
  consumer: unknown;
  subscription: unknown;
  active: boolean;
  cancelRetry?: () => void;
  close: () => Promise<void>;
}

/**
 * Describes a publish JetStream did not acknowledge. The client's own message
 * is bare (`503`, `TIMEOUT`), so this names the subject and, for `503` — the
 * code a subject no stream captures is refused with (measured on nats 2.29) —
 * the remedy.
 */
function describePublishRefusal(topic: string, error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === '503') {
    return (
      `NATS JetStream refused the message published to ${JSON.stringify(topic)}: no ` +
      "stream captures this subject. Add it to the stream's subjects " +
      '(NatsOptions.streamSubjects when the broker creates the stream).'
    );
  }
  return `NATS JetStream did not acknowledge the message published to ${JSON.stringify(topic)}: ${describeError(
    error,
  )}`;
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
 * @since 0.14.0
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
  #logger: { error: (msg: string) => void; warn?: (msg: string) => void } | undefined;
  /** Guards the no-header-channel report so it is emitted once, not per publish. */
  #headerWarningEmitted = false;
  #connection: INatsConnection | null = null;
  #js: unknown | null = null;
  #ready = false;
  #activeConsumers: Map<string, ActiveConsumer>;
  #generation = 0;
  /**
   * Whether the stream allows scheduled delivery (M149 D7, R7): `supported`
   * only when the config of the stream the SERVER created — read from the
   * `streams.add` result (or one `streams.info` when that result carries no
   * config), or an existing stream's config — carries both schedule settings;
   * otherwise `unsupported`, and the FIRST delayed publish is refused. Set at
   * connect, read at publish — an existing stream is never updated in place.
   */
  #scheduleSupport: 'supported' | 'unsupported' = 'unsupported';
  /** Consumer name → raw queue for this broker's own subscriptions (M101b collision refusal). */
  #consumerQueues = new Map<string, string>();
  #rr: RequestReplyCore;
  #supervisor: ReconnectSupervisor;
  #probe: () => Promise<boolean>;

  /**
   * Creates a new NATS broker.
   *
   * @param runtime - Runtime services for uuid, timestamps, and timers
   * @param serializer - Serializer for message payloads
   * @param options - NATS connection and configuration options
   * @throws {RangeError} If a reconnect or publish bound is invalid
   */
  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: NatsOptions) {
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
    this.#logger = options?.logger;
    this.#activeConsumers = new Map();
    this.#rr = new RequestReplyCore({
      warn: (message) => {
        const logger = this.#logger;
        (logger?.warn ?? logger?.error)?.call(logger, message);
      },
      publish: (topic, message, headers) => this.publishWithHeaders(topic, message, headers ?? {}),
      subscribe: (topic, handler, options) => this.subscribe(topic, handler, options),
      uuid: () => this.#runtime.uuid(),
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      openInbox: createTopicInbox({
        subscribe: (topic, handler, options) => this.subscribe(topic, handler, options),
        uuid: () => this.#runtime.uuid(),
      }),
    });
    this.#supervisor = new ReconnectSupervisor({
      runtime,
      mode: 'observe',
      attachFaultListener: (onFault) => this.#attachEvent('Disconnect', onFault),
      attachRecoveryListener: (onRecovered) => this.#attachEvent('Reconnect', onRecovered),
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
    const resolved = await resolveClient(this.#url, this.#reconnect, this.#injectedClient);
    this.#connection = resolved.connection;
    // An explicitly supplied factory wins; the module's own is the fallback.
    this.#headersFactory ??= resolved.headersFactory;

    // Every startup check below can throw, and `MessagingPlugin` awaits
    // `connect()` BEFORE it installs `ctx.lifecycle.onClose` — so a failure
    // that escapes here leaves the connection this method just opened live,
    // with nothing left holding a reference that could close it. The absent-
    // stream arm makes that reachable on ordinary misconfiguration, so the
    // socket is released before the startup error is rethrown unchanged.
    try {
      await this.#establishJetStream();
    } catch (err) {
      this.#closeQuietly(resolved.connection);
      throw err;
    }
    this.#ready = true;
    this.#supervisor.start();
  }

  /**
   * Runs the JetStream startup prerequisites against the open connection.
   *
   * Extracted from {@linkcode NatsBroker.connect} so ONE `catch` releases the
   * connection for every failure path rather than each throw site repeating
   * the cleanup — a new prerequisite added later cannot forget it.
   *
   * @throws {JetStreamUnavailableError} When the server has no JetStream
   * @throws {JetStreamStreamError} When the stream is absent without
   *   {@linkcode NatsOptions.streamSubjects}, or the platform refuses it
   */
  async #establishJetStream(): Promise<void> {
    // X28-3: the JetStream probe is INSIDE the try so a server without
    // JetStream rejects as a named `JetStreamUnavailableError` rather than a
    // bare `NatsError: 503` (`NO_RESPONDERS` for the `$JS.API` subjects).
    const realConn = this.#connection as unknown as { jetstreamManager(): Promise<unknown> };
    let jsm: unknown;
    try {
      jsm = await realConn.jetstreamManager();
    } catch (err) {
      throw new JetStreamUnavailableError(err);
    }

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
          // subject space and allows message schedules, so a delayed publish
          // works without any out-of-band stream setup.
          subjects: [...this.#streamSubjects, scheduleSubjects(this.#streamName).wildcard],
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
      const addedConfig = (added as { config?: unknown } | null)?.config;
      this.#scheduleSupport =
        addedConfig === undefined
          ? streamScheduleSupport(await jsmTyped.streams.info(this.#streamName), this.#streamName)
          : streamScheduleSupport(added, this.#streamName);
    } else {
      // M149 D7 (R7): an EXISTING stream is never updated in place — an
      // update would enable rollup and clear `DenyPurge`. Whether scheduled
      // delivery works is READ from its config once, here, and the first
      // delayed publish refuses with the named error when both settings are
      // absent. An app that never delays is unaffected either way.
      this.#scheduleSupport = streamScheduleSupport(existingInfo, this.#streamName);
    }

    // Get JetStream instance unconditionally
    const realConn2 = this.#connection as unknown as { jetstream(): unknown };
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
    this.#connection = null;
    this.#js = null;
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
   * Disconnects from NATS.
   *
   * @returns Resolves when disconnected
   * @since 0.1.0
   */
  async disconnect(): Promise<void> {
    this.#generation++;
    this.#supervisor.stop();
    if (this.#sweepActive) this.#sweepActive.active = false;
    await this.#rr.close();
    await Promise.all([...this.#activeConsumers.values()].map((consumer) => consumer.close()));
    this.#activeConsumers.clear();
    this.#consumerQueues.clear();
    if (this.#connection) {
      const realConn = this.#connection as unknown as { close(): void };
      realConn.close();
    }
    this.#connection = null;
    this.#js = null;
    this.#ready = false;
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
   * Tri-state backend reachability (M70c).
   *
   * nats reconnects itself, so the broker runs the supervisor in **observe**
   * mode: `Disconnect`/`Reconnect` events mark the fault window, and the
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
   * Attaches a connection event listener and returns a disposer that removes
   * it. A client without an event surface (a minimal injected fake) returns a
   * no-op disposer.
   */
  #attachEvent(event: string, onEvent: () => void): () => void {
    const connection = this.#connection;
    if (connection === null || typeof connection.on !== 'function') {
      return () => {};
    }
    const listener = (...args: unknown[]): void => {
      void args;
      onEvent();
    };
    connection.on(event, listener);
    return (): void => {
      if (typeof connection.off === 'function') {
        connection.off(event, listener);
      }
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
   *   the message may still be delivered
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
    const serialized = this.#serializer.serialize(message);
    const encoder = new TextEncoder();
    const data = encoder.encode(serialized);

    // `js.publish` answers with a promise of the server's PubAck. Awaiting it
    // is what makes a resolved publish mean "stored": unawaited, a refusal
    // resolved as a success and escaped as an unhandled rejection, which
    // terminates a Deno or Node process. M119a bounds the wait by
    // `publishTimeoutMs`, passed to the client as its own `timeout` and held
    // by `withDeadline` as well (the client's default was a fixed 5 s).
    const realJs = this.#js as unknown as {
      publish(
        subject: string,
        data: Uint8Array,
        options: { timeout: number; headers?: INatsHeaders; msgID?: string },
      ): Promise<unknown>;
    };
    const natsHeaders = this.#headersFactory?.();
    // A delayed publish is meaningless without the header channel: the
    // schedule trigger and target ride `Nats-Schedule`/`Nats-Schedule-Target`,
    // and an injected client with no `headersFactory` cannot carry them, so the
    // message would be stored on a `_setu_sched.<stream>.*` subject no consumer filters
    // and never redelivered. Refuse rather than lose it silently.
    if (validated.delayMs !== undefined && natsHeaders === undefined) {
      throw new ScheduledDeliveryUnsupportedError(
        'nats',
        'an injected NATS client without a headersFactory cannot carry the Nats-Schedule ' +
          'headers a delayed publish needs; pass NatsOptions.headersFactory (for example ' +
          '`() => nats.headers()`)',
      );
    }
    const publishOptions: { timeout: number; headers?: INatsHeaders; msgID?: string } = {
      timeout: this.#publishTimeoutMs || 2147483647,
    };
    if (natsHeaders) {
      for (const [key, value] of Object.entries(wireHeaders)) natsHeaders.set(key, value);
      // NATS's native mapping: the server de-duplicates within the stream's
      // `duplicate_window` from this header. Framework-written, because the
      // `nats-` prefix is reserved for callers.
      if (validated.deduplicationId !== undefined) {
        natsHeaders.set(NATS_MSG_ID_HEADER, validated.deduplicationId);
      }
      publishOptions.headers = natsHeaders;
    } else {
      // No `MsgHdrs` factory: an injected connection carries no nats module,
      // so there is nothing to build headers with. Publishing still
      // succeeds, but trace context and caller headers cannot cross this
      // broker — report it once rather than dropping them silently on every
      // publish. The de-duplication id survives: nats.js's own `msgID`
      // option builds the `Nats-Msg-Id` header internally, so the server
      // still de-duplicates.
      this.#reportMissingHeaderChannel(wireHeaders);
      if (validated.deduplicationId !== undefined) publishOptions.msgID = validated.deduplicationId;
    }
    const timeoutError = (): PublishTimeoutError =>
      new PublishTimeoutError(
        `NATS did not acknowledge the message published to ${JSON.stringify(topic)} within ${this.#publishTimeoutMs} ms (publishTimeoutMs); it may still be delivered`,
        { topic, timeoutMs: this.#publishTimeoutMs },
      );
    try {
      await withDeadline(() => realJs.publish(publishSubject, data, publishOptions), {
        timeoutMs: this.#publishTimeoutMs,
        onTimeout: timeoutError,
        timing: resolveProbeTiming(this.#runtime),
      });
    } catch (error) {
      if (error instanceof PublishTimeoutError) throw error;
      if ((error as { code?: unknown } | null)?.code === 'TIMEOUT') throw timeoutError();
      throw new Error(describePublishRefusal(topic, error), { cause: error });
    }
  }

  /**
   * Subscribes through a durable JetStream group. Without an explicit queue,
   * replicas share `<defaultQueue>.<topic>`, starting at new messages when the
   * group is first created. Explicit queues retain the server's delivery policy.
   * Internal reply inboxes use ephemeral consumers and recover deleted handles.
   *
   * @typeParam T - The message payload type
   * @param topic - The subject to subscribe to
   * @param handler - The handler to invoke for each message
   * @param options - Optional subscription options (queue for durable consumer name,
   *   encoded through `toJetStreamConsumerName`)
   * @returns The subscription handle
   * @throws {NatsConsumerNameCollisionError} When the queue's consumer name
   *   already belongs to a different queue or topic
   * @since 0.1.0
   */
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    const independent = wantsFanOut(options);
    const generation = this.#generation;
    if (!this.#connection) {
      throw new Error('NatsBroker is not connected');
    }

    const subscriptionId = this.#runtime.uuid();
    // M101b (V8-6): the raw queue may contain characters the nats client
    // refuses in a consumer name (the reply inbox's `rr.inbox.<uuid>` always
    // does), so it is encoded; the SUBJECT filter below stays verbatim.
    const transient =
      independent ||
      (options as InternalSubscribeOptions | undefined)?.[REPLY_INBOX_TRANSIENT] === true;
    const queue = independent
      ? fanOutName(this.#defaultQueue, this.#runtime.uuid())
      : (options?.queue ?? `${this.#defaultQueue}.${topic}`);
    const consumerName = toJetStreamConsumerName(queue);
    const mappedQueue = this.#consumerQueues.get(consumerName);
    if (!transient && mappedQueue !== undefined && mappedQueue !== queue) {
      throw new NatsConsumerNameCollisionError(queue, mappedQueue, consumerName);
    }

    const realJs = this.#js!;

    // M90d, probed against nats 2.29: consumer CREATION is a management
    // operation on the JetStream MANAGER (`jsm.consumers.add`); the JetStream
    // CLIENT exposes only `get`/`ordered` — `js.consumers.add` is undefined.
    // The pre-M90d code called it, so every real subscribe failed with
    // `TypeError: realJsTyped.consumers.add is not a function` — invisible to
    // any injected fake that modeled `add` on the client (X28's question: does
    // the adapter read what its transport actually says).
    const realConn = this.#connection as unknown as { jetstreamManager(): Promise<unknown> };
    const jsm = await realConn.jetstreamManager();
    const jsmTyped = jsm as unknown as {
      consumers: {
        add(stream: string, config: unknown): Promise<unknown>;
        info(stream: string, name: string): Promise<{ config: ConsumerIdentity }>;
        delete(stream: string, name: string): Promise<unknown>;
      };
    };

    // A group's consumer is durable and records its raw queue as metadata, so
    // a later process can tell which queue created the name. A queue-less
    // group (`<defaultQueue>.<topic>`, M119a) starts at new messages when it
    // is first created, as a new Kafka group does; an explicit queue keeps the
    // server's delivery policy. The reply inbox is ephemeral: unique per
    // process, reaped by the server after `inactive_threshold`, deleted on close.
    const consumerConfig = {
      name: consumerName,
      filter_subject: topic,
      ack_policy: 'explicit',
      ...(transient
        ? {
            deliver_policy: 'new',
            inactive_threshold: INBOX_INACTIVE_THRESHOLD_NS,
          }
        : {
            durable_name: consumerName,
            metadata: { [QUEUE_METADATA_KEY]: queue },
            ...(options?.queue === undefined ? { deliver_policy: 'new' } : {}),
          }),
    };
    try {
      await jsmTyped.consumers.add(this.#streamName, consumerConfig);
    } catch (err) {
      // The server answers an IDENTICAL config idempotently, so this arm is
      // reached only when a consumer of this name exists with a different
      // config — another queue, another topic, or one created before M101b
      // without the metadata. Attaching blindly would let two independent
      // queues (or two topics) split one consumer's deliveries.
      if (transient || !isConsumerExistsError(err)) throw err;
      const { config } = await jsmTyped.consumers.info(this.#streamName, consumerName);
      const owner = config.metadata?.[QUEUE_METADATA_KEY] ?? config.durable_name ?? consumerName;
      if (owner !== queue || config.filter_subject !== topic) {
        throw new NatsConsumerNameCollisionError(queue, owner, consumerName);
      }
    }
    if (!transient) this.#consumerQueues.set(consumerName, queue);

    const realJsTyped = realJs as unknown as {
      consumers: {
        get(stream: string, consumer: string): Promise<unknown>;
      };
    };

    // Get consumer and start consuming
    const consumer = await realJsTyped.consumers.get(this.#streamName, consumerName);
    // M90d review, probed against the shipped nats 2.29.3 `.d.ts`:
    // `Consumer.consume(opts?): Promise<ConsumerMessages>` — it RESOLVES to
    // the stoppable handle. Storing the promise itself made `unsubscribe()`
    // call `.stop()` on a `Promise` (a `TypeError` its `catch` swallowed), so
    // the consumer callback stayed active after a caller cancelled it. `stop()`
    // lives on `ConsumerMessages` (via `QueuedIterator`) and NOT on `Consumer`,
    // which is why `disconnect()` stops this handle too.
    const consumerTyped = consumer as unknown as {
      consume(options: { callback: (msg: unknown) => void }): Promise<unknown>;
    };

    const consumeOptions = {
      callback: (msg: unknown) => {
        if (generation !== this.#generation) return;
        const msgTyped = msg as unknown as {
          data: Uint8Array;
          seq: number;
          // M90d, probed against nats 2.29: a real delivery's `info` carries
          // `timestampNanos` (integer ns, above Number.MAX_SAFE_INTEGER) —
          // NOT the `timestamp` string this cast claimed before, which turned
          // every real delivery into `new Date(undefined)`, an Invalid Date.
          info: { timestampNanos?: number | bigint };
          headers: unknown;
          ack(): void;
          nak(): void;
        };

        // ONE disposition path for every failure shape, shared by the
        // synchronous and asynchronous branches below.
        //
        // `nak()` REDELIVERS, so a message this consumer can never accept
        // comes back for as long as the stream retains it. Discarding the
        // error left that loop completely silent — the one broker that
        // retries was the only one that reported nothing. Report first,
        // exactly as the RabbitMQ adapter does, then nak.
        //
        // The reporter is an application-supplied callback with no
        // non-throwing contract, and it is the LAST-RESORT sink: its own
        // failure must never cost the message its disposition, nor escape as
        // an unhandled rejection. Swallowed for the same reason
        // `InMemoryBroker.#reportDispatchError` swallows.
        const fail = (error: unknown): void => {
          try {
            this.#logger?.error(`Message handler failed: ${describeError(error)}`);
          } catch {
            // Swallowed deliberately — see above.
          }
          msgTyped.nak();
        };

        // `MessageHandler` returns `void | Promise<void>`, so a handler may
        // throw SYNCHRONOUSLY — and deserializing a malformed payload throws
        // earlier still. Either escaped this callback before `ack()` or
        // `nak()` ran, leaving the message undisposed until the ack-wait
        // timeout. The RabbitMQ adapter awaits inside a try/catch and never
        // had this hole; NATS was the outlier.
        try {
          const content = new TextDecoder().decode(msgTyped.data);
          const deserialized = this.#serializer.deserialize<T>(content);

          const metadata = natsDeliveryMetadata(topic, msgTyped);

          const handlerResult = handler(deserialized, metadata);
          if (handlerResult instanceof Promise) {
            handlerResult
              .then(() => {
                msgTyped.ack();
              })
              .catch(fail);
          } else {
            msgTyped.ack();
          }
        } catch (error) {
          fail(error);
        }
      },
    };
    const subscription = await consumerTyped.consume(consumeOptions);

    const deleteConsumer = async (): Promise<void> => {
      try {
        await withDeadline(() => jsmTyped.consumers.delete(this.#streamName, consumerName), {
          timeoutMs: 2000,
          onTimeout: () => new Error('NATS inbox delete exceeded 2000 ms'),
          timing: resolveProbeTiming(this.#runtime),
        });
      } catch (error) {
        this.#reportLifecycleError('inbox delete', error);
      }
    };
    const activeConsumer: ActiveConsumer = {
      id: subscriptionId,
      consumer,
      subscription,
      active: true,
      close: async () => {
        if (!activeConsumer.active) return;
        activeConsumer.active = false;
        activeConsumer.cancelRetry?.();
        this.#stopConsumer(activeConsumer.subscription);
        this.#activeConsumers.delete(subscriptionId);
        if (transient) await deleteConsumer();
      },
    };
    this.#activeConsumers.set(subscriptionId, activeConsumer);
    if (generation !== this.#generation) {
      await activeConsumer.close();
      throw new Error('NatsBroker disconnected while subscribing');
    }

    const startConsuming = async (): Promise<unknown> => {
      const replacement = await realJsTyped.consumers.get(this.#streamName, consumerName);
      return await (replacement as typeof consumerTyped).consume(consumeOptions);
    };
    const recover = async (): Promise<void> => {
      this.#stopConsumer(activeConsumer.subscription);
      while (activeConsumer.active) {
        try {
          await jsmTyped.consumers.add(this.#streamName, consumerConfig);
          const replacement = await startConsuming();
          if (!activeConsumer.active) {
            this.#stopConsumer(replacement);
            await deleteConsumer();
            return;
          }
          activeConsumer.subscription = replacement;
          void watch(replacement);
          return;
        } catch (error) {
          this.#reportLifecycleError('inbox recovery', error);
          if (!activeConsumer.active) return;
          await new Promise<void>((resolve) => {
            const timer = this.#runtime.setTimeout(() => {
              delete activeConsumer.cancelRetry;
              resolve();
            }, this.#reconnect.reconnectTimeWait);
            activeConsumer.cancelRetry = () => {
              this.#runtime.clearTimeout(timer);
              delete activeConsumer.cancelRetry;
              resolve();
            };
          });
        }
      }
    };
    const watch = async (handle: unknown): Promise<void> => {
      const messages = handle as { status?: () => Promise<AsyncIterable<{ type: string }>> };
      if (typeof messages.status !== 'function') return;
      try {
        // nats 2.29 resolves the status iterator asynchronously, just like consume().
        for await (const event of await messages.status()) {
          if (!activeConsumer.active || activeConsumer.subscription !== handle) return;
          if (event.type === 'consumer_not_found' || event.type === 'consumer_deleted') {
            await recover();
            return;
          }
        }
      } catch (error) {
        this.#reportLifecycleError('inbox status', error);
      }
    };
    if (transient) void watch(subscription);
    return markFanOut({ unsubscribe: activeConsumer.close }, independent);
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
   * leaked-consumer sweep) to the logger. Never throws: a failing logger must
   * not interrupt shutdown or recovery.
   *
   * @param operation - The lifecycle step that failed, named in the log line
   * @param error - The failure, rendered through `describeError`
   */
  #reportLifecycleError(operation: string, error: unknown): void {
    try {
      this.#logger?.error(`NatsBroker ${operation} failed: ${describeError(error)}`);
    } catch {
      // Last-resort logging must not interrupt shutdown or recovery.
    }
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
   * wait instead of blocking until the batch is full. The server's
   * `max_messages` bound — and the read loop's `maxSize` skip — keep every
   * delivered batch within `maxSize`, so R6's splitter is not needed here.
   *
   * The consumer is filtered on the TOPIC subject only, so a message
   * published through the stream's `_setu_sched.<stream>.*` schedule space (M149 D7, I9) never
   * reaches it before its scheduled instant — the server redelivers a
   * scheduled message to its `Nats-Schedule-Target` subject at the scheduled
   * time, and only then does this consumer see it.
   *
   * Settlement is per batch: a resolved handler acknowledges every message; a
   * throw (or an undecodable payload) fails every message through this
   * broker's existing failure path — one error report, then `nak`, which
   * redelivers while the stream retains the message.
   *
   * `maxWaitMs` must be at least 1000 on NATS: it is the fetch's `expires`,
   * and the nats client refuses an `expires` below 1000 ms. A shorter wait is
   * refused here, before anything subscribes, rather than accepted and then
   * never consuming.
   *
   * The fetch loop recovers the way the per-message consumer does: a fetch
   * that ends with an error (JetStream restarting, the consumer deleted) or a
   * refused acknowledgement is reported, and after `reconnect.waitMs` the
   * consumer is re-created and read again, until `unsubscribe` or
   * `disconnect`. A `fanOut` subscription's consumer is transient, as
   * `subscribe`'s is: ephemeral, reaped by the server once idle, and deleted
   * on `unsubscribe`.
   *
   * @typeParam T - The message payload type
   * @param topic - The subject to subscribe to
   * @param handler - The handler to invoke per batch
   * @param options - Batch bounds and consumer-group options
   * @returns The subscription handle
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, or `maxWaitMs` is below 1000, before anything subscribes
   * @throws {NatsConsumerNameCollisionError} When the queue's consumer name
   *   already belongs to a different queue or topic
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
    const independent = wantsFanOut(options);
    const generation = this.#generation;
    if (!this.#connection) {
      throw new Error('NatsBroker is not connected');
    }

    const subscriptionId = this.#runtime.uuid();
    const queue = independent
      ? fanOutName(this.#defaultQueue, this.#runtime.uuid())
      : (options?.queue ?? `${this.#defaultQueue}.${topic}`);
    const consumerName = toJetStreamConsumerName(queue);
    const mappedQueue = this.#consumerQueues.get(consumerName);
    if (!independent && mappedQueue !== undefined && mappedQueue !== queue) {
      throw new NatsConsumerNameCollisionError(queue, mappedQueue, consumerName);
    }

    const realConn = this.#connection as unknown as { jetstreamManager(): Promise<unknown> };
    const jsm = await realConn.jetstreamManager();
    const jsmTyped = jsm as unknown as {
      consumers: {
        add(stream: string, config: unknown): Promise<unknown>;
        info(stream: string, name: string): Promise<{ config: ConsumerIdentity }>;
        delete(stream: string, name: string): Promise<unknown>;
      };
    };

    // The same consumer shapes `subscribe` creates, read through `fetch`
    // instead of a push callback: a group's consumer is durable, filtered on
    // the topic, with explicit acks; a fan-out consumer is TRANSIENT exactly as
    // `subscribe`'s is — ephemeral, reaped by the server after
    // `inactive_threshold`, deleted on close, and never mapped to a queue — so
    // each fan-out subscription leaves no durable consumer behind.
    const consumerConfig = {
      name: consumerName,
      filter_subject: topic,
      ack_policy: 'explicit',
      ...(independent
        ? { deliver_policy: 'new', inactive_threshold: INBOX_INACTIVE_THRESHOLD_NS }
        : {
            durable_name: consumerName,
            metadata: { [QUEUE_METADATA_KEY]: queue },
            ...(options?.queue === undefined ? { deliver_policy: 'new' } : {}),
          }),
    };
    /**
     * Creates the consumer, or for a group adopts the durable already holding
     * the name, only when it belongs to the same queue and filters the same
     * topic; anything else is a name collision. Both the subscribe and every
     * recovery run this one check.
     */
    const ensureConsumer = async (): Promise<void> => {
      try {
        await jsmTyped.consumers.add(this.#streamName, consumerConfig);
      } catch (err) {
        if (independent || !isConsumerExistsError(err)) throw err;
        const { config } = await jsmTyped.consumers.info(this.#streamName, consumerName);
        const owner = config.metadata?.[QUEUE_METADATA_KEY] ?? config.durable_name ?? consumerName;
        if (owner !== queue || config.filter_subject !== topic) {
          throw new NatsConsumerNameCollisionError(queue, owner, consumerName);
        }
      }
    };
    await ensureConsumer();
    if (!independent) this.#consumerQueues.set(consumerName, queue);

    const realJsTyped = this.#js as unknown as {
      consumers: { get(stream: string, consumer: string): Promise<unknown> };
    };
    type Fetchable = {
      fetch(opts: { max_messages: number; expires: number }): Promise<NatsFetchHandle>;
    };
    const consumer = await realJsTyped.consumers.get(this.#streamName, consumerName);
    let fetchable = consumer as unknown as Fetchable;

    let active = true;
    let current: NatsFetchHandle | undefined;
    let cancelRetry: (() => void) | undefined;

    const closeHandle = async (handle: NatsFetchHandle | undefined): Promise<void> => {
      if (handle === undefined) return;
      try {
        await handle.close();
      } catch {
        // Best effort: the loop exits on `active` either way.
      }
    };

    const deleteConsumer = async (): Promise<void> => {
      try {
        await withDeadline(() => jsmTyped.consumers.delete(this.#streamName, consumerName), {
          timeoutMs: 2000,
          onTimeout: () => new Error('NATS fan-out batch consumer delete exceeded 2000 ms'),
          timing: resolveProbeTiming(this.#runtime),
        });
      } catch (error) {
        this.#reportLifecycleError('fan-out batch consumer delete', error);
      }
    };

    const settle = async (msgs: readonly NatsDelivery[]): Promise<void> => {
      // ONE disposition path for the whole batch: one error report, then every
      // message nacked — the per-message path's `fail`, applied per batch.
      const failAll = (error: unknown): void => {
        try {
          this.#logger?.error(
            `Message batch handler failed for ${msgs.length} message(s) on ${JSON.stringify(
              topic,
            )}: ${describeError(error)}`,
          );
        } catch {
          // Last-resort logging must not interrupt the loop.
        }
        for (const msg of msgs) msg.nak();
      };
      const batch: BatchMessage<unknown>[] = [];
      try {
        for (const msg of msgs) {
          const content = new TextDecoder().decode(msg.data);
          const deserialized = this.#serializer.deserialize<unknown>(content);
          batch.push({ message: deserialized, metadata: natsDeliveryMetadata(topic, msg) });
        }
      } catch (error) {
        failAll(error);
        return;
      }
      try {
        await handler(batch as readonly BatchMessage<T>[]);
      } catch (error) {
        failAll(error);
        return;
      }
      // Acknowledged OUTSIDE the handler's `try`: an ack the connection
      // refuses is a transport failure, never a handler failure, so it reaches
      // the loop's recovery instead of nacking messages the handler processed.
      for (const msg of msgs) msg.ack();
    };

    const loop = async (): Promise<void> => {
      // Termination argument: every pass awaits a `fetch` the SERVER bounds by
      // `expires` (= maxWaitMs, 1–60 s), so the loop either delivers a batch,
      // re-enters after a bounded wait, or exits — `unsubscribe`/`disconnect`
      // clear `active` and close the current handle, and the checks below end
      // the loop. No pass spins in microtasks: the await is real I/O.
      while (active) {
        const handle = await fetchable.fetch({
          max_messages: bounds.maxSize,
          expires: bounds.maxWaitMs,
        });
        if (!active) {
          await closeHandle(handle);
          return;
        }
        current = handle;
        const msgs: NatsDelivery[] = [];
        // Never `break` out of the page: nats 2.29's fetch `close()` never
        // resolves once its iterator was left early (measured against
        // nats-server 2.14), which hung the loop before `settle` and hung
        // unsubscribe and disconnect. The page ends on its own — the server
        // delivers at most `max_messages`, and a closed handle ends at once —
        // so a delivery after unsubscribe, or past the bound, is skipped
        // unsettled and redelivered after the ack wait.
        for await (const msg of handle) {
          if (!active || msgs.length >= bounds.maxSize) continue;
          msgs.push(msg);
        }
        await closeHandle(handle);
        if (current === handle) current = undefined;
        if (!active) return;
        if (msgs.length === 0) continue;
        await settle(msgs);
      }
    };

    /** Waits the reconnect interval before a recovery attempt; `close` ends it at once. */
    const pause = (): Promise<void> =>
      new Promise<void>((resolve) => {
        const timer = this.#runtime.setTimeout(() => {
          cancelRetry = undefined;
          resolve();
        }, this.#reconnect.reconnectTimeWait);
        cancelRetry = (): void => {
          this.#runtime.clearTimeout(timer);
          cancelRetry = undefined;
          resolve();
        };
      });

    /**
     * Runs the fetch loop and RECOVERS it, as the per-message path's `consume`
     * re-pulls: a fetch ended with an error (a 503 "no responders" while
     * JetStream restarts, a 409 "consumer deleted"), a refused fetch, or a
     * refused ack is reported, and after the reconnect interval the consumer
     * is re-created — idempotent for an identical config — and read again.
     * Only `unsubscribe`/`disconnect` end it.
     */
    const consume = async (): Promise<void> => {
      let recovering = false;
      // Termination argument: every failed pass waits `reconnectTimeWait`
      // (a real timer) before the next, and `close` clears `active` and
      // releases the wait, which ends the loop.
      while (active) {
        try {
          if (recovering) {
            // A group's durable whose stored config differs (one created by an
            // older version without the queue metadata, or one an operator
            // tuned) answers "already exists" (10148). It is adopted only after
            // the same owner and filter check the subscribe ran: the durable
            // may have been deleted and re-created by another queue meanwhile.
            // A refusal is reported, and the next pass tries again.
            await ensureConsumer();
            const replacement = await realJsTyped.consumers.get(this.#streamName, consumerName);
            if (!active) {
              // `close` ran while the consumer was being re-created: the
              // re-created transient consumer is deleted here, as the
              // per-message recovery deletes it, rather than left on the server.
              if (independent) await deleteConsumer();
              return;
            }
            fetchable = replacement as unknown as Fetchable;
            recovering = false;
          }
          await loop();
          return;
        } catch (error) {
          this.#reportLifecycleError('batch consume', error);
          const failed = current;
          current = undefined;
          await closeHandle(failed);
          if (!active) return;
          recovering = true;
          await pause();
        }
      }
    };

    const activeConsumer: ActiveConsumer = {
      id: subscriptionId,
      consumer,
      // A fetch loop has no push handle to stop: `close` (which `disconnect`
      // also calls) ends the loop and closes the current page.
      subscription: undefined,
      active: true,
      close: async (): Promise<void> => {
        if (!activeConsumer.active) return;
        activeConsumer.active = false;
        active = false;
        cancelRetry?.();
        await closeHandle(current);
        current = undefined;
        this.#activeConsumers.delete(subscriptionId);
        if (independent) await deleteConsumer();
      },
    };
    this.#activeConsumers.set(subscriptionId, activeConsumer);
    if (generation !== this.#generation) {
      await activeConsumer.close();
      throw new Error('NatsBroker disconnected while subscribing');
    }
    // `consume` never rejects: every failure inside it is reported and
    // recovered, so nothing escapes as an unhandled rejection.
    void consume();

    return markFanOut({ unsubscribe: activeConsumer.close }, independent);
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
   * @since 0.1.0
   */
  respond<TReq, TRes>(
    topic: string,
    handler: RequestHandler<TReq, TRes>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.#rr.respond(
      topic,
      (message, metadata) => handler(message as TReq, metadata),
      options,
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

/** One JetStream delivery as the per-message and batch paths read it. */
interface NatsDelivery {
  data: Uint8Array;
  seq: number;
  info?: { timestampNanos?: number | bigint };
  headers: unknown;
  ack(): void;
  nak(): void;
}

/**
 * One `fetch` page of a pull consumer: an async iterable of deliveries the
 * server bounds by `max_messages` and `expires`, closed once the page is done.
 */
interface NatsFetchHandle {
  [Symbol.asyncIterator](): AsyncIterator<NatsDelivery>;
  close(): Promise<void | Error> | void;
}

/**
 * Builds the delivery metadata of one JetStream message — the ONE shape both
 * the per-message callback and the batch consumer hand a handler (M149 D8).
 *
 * @param topic - The subject filter the consumer was created with
 * @param msg - The delivery
 * @returns The metadata
 */
function natsDeliveryMetadata(topic: string, msg: NatsDelivery): MessageMetadata {
  const nanos = msg.info?.timestampNanos;
  return {
    topic,
    messageId: String(msg.seq),
    // Divide through BigInt: the nanosecond epoch exceeds the float
    // safe-integer range, and an Invalid Date must never reach a
    // handler as `metadata.timestamp`.
    ...(nanos !== undefined ? { timestamp: new Date(Number(BigInt(nanos) / 1_000_000n)) } : {}),
    headers: toHeaderRecord(msg.headers),
  };
}
