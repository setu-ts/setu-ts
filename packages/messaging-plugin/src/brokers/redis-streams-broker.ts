import {
  attachConnectionErrorReporter,
  checkMessageHandler,
  checkMessageTopic,
  closeOwnedRedisClient,
  closesGivenRedisClient,
  createCachedProbe,
  openGivenRedisClient,
  OptionalDependencyUnavailableError,
  parseBatchSubscribeOptions,
  refuseTopicWildcard,
  resolveProbeTiming,
  toBackendFault,
  watchConnection,
  withDeadline,
} from '@setu-ts/common';
import type {
  BatchMessage,
  BatchMessageHandler,
  BatchSubscribeOptions,
  ConnectionErrorReporter,
  ConnectionWatch,
  IRuntimeServices,
  ISubscription,
  MessageHandler,
  PublishOptions,
  RequestHandler,
  RequestOptions,
  SubscribeOptions,
  TimerHandle,
} from '@setu-ts/common';
import { PublishTimeoutError, ReplyInboxUnavailableError } from '../errors.ts';
import type { IRedisStreamsClient, RedisStreamsOptions } from '../interfaces/index.ts';
import type { ISerializer } from '../serializers/serializer.ts';
import { checkRedisStreamsOptions, checkSubscribeOptions } from '../options.ts';
import { type GuardedLogger, guardLogger } from './broker-logger.ts';
import { resolveRedisRetry } from './consumer-retry.ts';
import type { ResolvedConsumerRetry } from './consumer-retry.ts';
import { describeError } from './describe-error.ts';
import { wantsFanOut } from './fan-out.ts';
import { type DrainPhase, HandlerDrain, SHUTDOWN_DRAIN_MS } from './handler-drain.ts';
import { createTopicInbox, isTopicInboxAddress } from './inbox.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import {
  buildTransportHeaders,
  refuseScheduledDelivery,
  validatePublishOptions,
} from './publish-options.ts';
import { resolvePublishTimeoutMs } from './publish-timeout.ts';
import { createGroup, INBOX_EXPIRY_S, StreamGroup } from './redis-streams-group.ts';
import type { StreamEntry } from './redis-streams-group.ts';
import type { StreamReader, StreamReaderDeps } from './redis-streams-reader.ts';
import { createStreamReader, forceClose } from './redis-streams-reader.ts';
import { trimHandledEntries } from './redis-streams-trim.ts';
import { requestChannel, RequestReplyCore } from './request-reply-core.ts';
import { serializeMessage } from './serialized-message.ts';
import { SubscriptionRegistry } from './subscription-registry.ts';
import { isReplyOutage } from './reply-outage.ts';

/**
 * The stream field carrying the serialized message body. Reserved: it is never
 * written as a transport header, and the first occurrence wins on read.
 */
const PAYLOAD_FIELD = 'payload';
/** What is left to do for a subscription once its handlers have ended. */
const CLEANUP_MS = 1000;
/** Bound on the `QUIT` of the broker's client, which goes behind the commands already sent. */
const QUIT_MS = 5000;
/** A stream is trimmed at most this often. */
const TRIM_INTERVAL_MS = 60_000;

/**
 * Lazily load ioredis at runtime. Pin to 5.x for stability.
 *
 * @returns The ioredis constructor
 * @throws {Error} If the ioredis package cannot be resolved
 */
async function loadIoredis(): Promise<typeof import('ioredis').Redis> {
  try {
    const mod = await import('ioredis');
    return mod.Redis;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('ioredis', {
      requiredBy: '@setu-ts/messaging-plugin',
      cause: error,
    });
  }
}

/** Constructs an ioredis client without opening its socket before connect(). */
export function createLazyRedisClient(
  RedisCtor: new (url: string, options: { readonly lazyConnect: true }) => unknown,
  url: string,
): IRedisStreamsClient {
  return new RedisCtor(url, { lazyConnect: true }) as IRedisStreamsClient;
}

/**
 * Validate that the supplied object has the structural shape required by
 * RedisStreamsBroker. Checks the exact methods the broker calls — no duplicates.
 *
 * @param client - The object to validate
 * @returns `true` if structural checks pass
 */
export function validateClient(client: unknown): client is IRedisStreamsClient {
  if (client === null || typeof client !== 'object') {
    return false;
  }
  const required = [
    'xadd',
    'xgroup',
    'xreadgroup',
    'xack',
    'quit',
    'connect',
    'xpending',
    'xclaim',
    'xinfo',
  ];
  for (const method of required) {
    if (typeof (client as Record<string, unknown>)[method] !== 'function') {
      return false;
    }
  }
  return true;
}

/**
 * Resolve the Redis client: prefer injected `options.client`, then lazy-load
 * ioredis from npm.
 *
 * @param url - Redis connection URL
 * @param injectedClient - Optionally injected ioredis-compatible client
 * @param reporter - Receives the connection errors of BOTH the built and an
 *   injected client (M131a X88-3): an injected node-redis client's outages must
 *   be as visible as a built ioredis client's. The attach is structural, so a
 *   client without `on` is left alone.
 * @returns The resolved client, and the watch on an injected client's events —
 *   `undefined` for a built one, whose reporter stays attached for the
 *   client's lifetime so an error after `disconnect()` is still reported
 * @throws {Error} If no client injected and ioredis cannot be loaded
 */
async function resolveClient(
  url: string,
  injectedClient: IRedisStreamsClient | undefined,
  reporter: ConnectionErrorReporter | undefined,
): Promise<{ readonly client: IRedisStreamsClient; readonly watch: ConnectionWatch | undefined }> {
  if (injectedClient !== undefined) {
    if (!validateClient(injectedClient)) {
      throw new Error(
        'Injected Redis client does not match the required structural shape ' +
          '(needs: xadd, xgroup, xreadgroup, xack, quit, connect, xpending, xclaim, xinfo)',
      );
    }
    // Detached on disconnect: an injected client outlives this broker.
    return { client: injectedClient, watch: watchConnection(injectedClient, reporter) };
  }
  const RedisCtor = await loadIoredis();
  const client = createLazyRedisClient(RedisCtor, url);
  // This broker built and closes the client, so its reporter stays attached
  // after `disconnect()`, like the queue's, the cache store's and the lock's.
  attachConnectionErrorReporter(client, reporter);
  return { client, watch: undefined };
}

/** What a `connect()` that a `disconnect()` overtook rejects with. */
function disconnectedWhileConnecting(): Error {
  return new Error('RedisStreamsBroker was disconnected while it was connecting');
}

/** One open subscription, driven by the broker's two shared timers. */
interface ActiveSubscription {
  /** When its handlers are awaited at stop; `null` for the reply inbox. */
  readonly phase: DrainPhase | null;
  /** Whether nothing can arrive at the moment. */
  readonly unreachable: boolean;
  pollTick(): void;
  reclaimTick(): void;
  /** Takes no further message; running handlers go on. */
  stopReceiving(): void;
  /** Ends it, waiting at most this long for running handlers. */
  close(timeoutMs: number): Promise<void>;
  /** Settles nothing from here on. */
  abandon(): void;
}

/** What one group subscription delivers to, and how. */
interface GroupRules {
  readonly phase: DrainPhase | null;
  readonly batch: boolean;
  readonly count: number;
  readonly blockMs: number;
  readonly handle: (items: readonly BatchMessage<unknown>[]) => void | Promise<void>;
}

/** The leading Redis error code (`NOPERM`, `WRONGTYPE`, …) of a failure, never its text. */
function redisErrorCode(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message : '';
    return /^([A-Z][A-Z_]{1,31})\b/.exec(message)?.[1] ?? 'unknown error';
  } catch {
    return 'unknown error';
  }
}

/**
 * Redis Streams message broker implementation.
 *
 * Uses Redis Streams for persistent message delivery with consumer groups
 * for load-balanced processing.
 *
 * @since 0.1.0
 */
export class RedisStreamsBroker implements MessageBrokerAdapter {
  #runtime: IRuntimeServices;
  #serializer: ISerializer;
  #url: string;
  #injectedClient: IRedisStreamsClient | undefined;
  #defaultQueue: string;
  #publishTimeoutMs: number;
  #pollIntervalMs: number;
  #blockSizeMs: number;
  #logger: GuardedLogger | undefined;
  /** Whether the missing `duplicate()` was reported; once per broker. */
  #sharedReadsReported = false;
  #reporter: ConnectionErrorReporter | undefined;
  #client: IRedisStreamsClient | null = null;
  /** The reporter on a GIVEN client; detached on disconnect. A built client's reporter stays attached. */
  #watch: ConnectionWatch | undefined;
  #ready = false;
  #disconnecting = false;
  readonly #activeSubscriptions = new Set<ActiveSubscription>();
  readonly #registry = new SubscriptionRegistry();
  readonly #running: HandlerDrain;
  /** Phases a stop has already given up waiting for. */
  readonly #abandoned = new Set<DrainPhase>();
  readonly #retry: ResolvedConsumerRetry;
  readonly #trimHandled: boolean;
  readonly #maxStreamLength: number | undefined;
  /** When each stream was last trimmed. */
  readonly #trimmedAt = new Map<string, number>();
  /** Groups already reported for holding their stream back. */
  readonly #heldBackReported = new Set<string>();
  #trimFailureReported = false;
  #reclaimIntervalMs: number;
  #deadLetterMaxLen: number;
  #consumerIdleSweepMs: number;
  #rr: RequestReplyCore;
  #probe: () => Promise<boolean>;
  /** The one poll timer serving every subscription (M131a X88-7). */
  #pollTimer: TimerHandle | undefined;
  /** The one reclaim timer serving every subscription (M131a X88-7). */
  #reclaimTimer: TimerHandle | undefined;
  #generation = 0;
  /** Counts how often the reply inbox was closed; one that was opening then is refused. */
  #ended = 0;
  /** From the close of the reply inbox to the next connection, no new one opens. */
  #inboxClosed = false;

  /**
   * Creates a new Redis Streams broker.
   *
   * @param runtime - Runtime services for uuid, timestamps, and timers
   * @param serializer - Serializer for message payloads
   * @param options - Redis connection and polling options
   * @throws {RangeError} If a retry, reclaim, retention, sweep, stream-length
   *   or publish bound is invalid
   * @throws {TypeError} If another option has the wrong type, or `defaultQueue` is
   *   not well-formed Unicode
   */
  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: RedisStreamsOptions) {
    checkRedisStreamsOptions(options);
    this.#publishTimeoutMs = resolvePublishTimeoutMs(options?.publishTimeoutMs);
    this.#runtime = runtime;
    this.#serializer = serializer;
    this.#url = options?.url ?? 'redis://localhost:6379';
    this.#injectedClient = options?.client;
    this.#defaultQueue = options?.defaultQueue ?? 'messaging-consumers';
    this.#pollIntervalMs = options?.pollIntervalMs ?? 100;
    this.#blockSizeMs = options?.blockSizeMs ?? 100;
    this.#retry = resolveRedisRetry(options?.consumerRetry);
    this.#reclaimIntervalMs = options?.reclaimIntervalMs ?? 5000;
    this.#deadLetterMaxLen = options?.deadLetterMaxLen ?? 10000;
    this.#consumerIdleSweepMs = options?.consumerIdleSweepMs ?? 3600000;
    this.#maxStreamLength = options?.maxStreamLength;
    this.#trimHandled = options?.trimHandled ?? true;
    this.#logger = guardLogger(options?.logger);
    this.#reporter = options?.connectionErrorReporter;
    this.#running = new HandlerDrain({
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
    });
    this.#rr = new RequestReplyCore({
      warn: (message) => this.#logger?.error(message),
      publish: (topic, message, headers) => this.publishWithHeaders(topic, message, headers ?? {}),
      publishReply: (address, reply) => this.#append(address, ['NOMKSTREAM'], reply, {}),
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
    });
    // Built once so the TTL cache and coalescing persist across health
    // scrapes (M70c §3.3). The inner probe reads the live client each call
    // (it is set in connect()); a rejecting ping is unreachable.
    this.#probe = createCachedProbe({
      probe: async () => {
        const client = this.#client;
        if (client === null || typeof client.ping !== 'function') {
          return false;
        }
        const ping = client.ping;
        await ping.call(client);
        return true;
      },
      ...resolveProbeTiming(this.#runtime),
    });
  }

  /**
   * Connects the broker to Redis.
   *
   * @returns Resolves when connected
   * @since 0.1.0
   */
  async connect(): Promise<void> {
    if (this.#ready) {
      return;
    }
    this.#registry.reopen();
    const generation = this.#generation;
    this.#disconnecting = false;
    const resolved = await resolveClient(this.#url, this.#injectedClient, this.#reporter);
    const { client, watch } = resolved;
    if (generation !== this.#generation) {
      if (this.#injectedClient === undefined) forceClose(client);
      watch?.detach();
      throw disconnectedWhileConnecting();
    }
    this.#client = client;
    // A watch left by an earlier or concurrent attempt is replaced, not
    // stacked: each attempt would otherwise add a listener pair (N-3).
    this.#watch?.detach();
    this.#watch = watch;
    try {
      if (this.#injectedClient !== undefined) await openGivenRedisClient(client);
      else await client.connect?.();
    } catch (error) {
      const stopped = generation !== this.#generation;
      // A client this component built keeps reconnecting after a failed
      // connect; stop it before its listener comes off, or every retry prints
      // to the console. An injected client stays the caller's (CodeRabbit #543).
      if (this.#injectedClient === undefined) {
        forceClose(client);
      }
      // Only this attempt's watch: a concurrent attempt may have replaced it
      // with its own, which must stay attached (audit R3-2).
      watch?.detach();
      if (this.#watch === watch) this.#watch = undefined;
      if (stopped) throw disconnectedWhileConnecting();
      throw error;
    }
    if (generation !== this.#generation) {
      if (this.#injectedClient === undefined) forceClose(client);
      watch?.detach();
      if (this.#watch === watch) this.#watch = undefined;
      throw disconnectedWhileConnecting();
    }
    // M131a X88-7: ONE poll timer and ONE reclaim timer, started here at
    // connect() (startup, no active span), serve every subscription. Creating
    // them in subscribe() would parent each poll's span to the caller's
    // request context.
    // `??=`: two concurrent connect() calls both reach here, and the second must
    // not orphan the first's intervals past disconnect() (CodeRabbit #543).
    this.#pollTimer ??= this.#runtime.setInterval(() => {
      for (const subscription of this.#activeSubscriptions) {
        subscription.pollTick();
      }
    }, this.#pollIntervalMs);
    this.#reclaimTimer ??= this.#runtime.setInterval(() => {
      for (const subscription of this.#activeSubscriptions) {
        subscription.reclaimTick();
      }
    }, this.#reclaimIntervalMs);
    this.#abandoned.clear();
    this.#inboxClosed = false;
    this.#ready = true;
  }

  /**
   * Disconnects the broker and ends all subscriptions. Handlers that are
   * running get up to five seconds to end and acknowledge, unless the
   * application's stop already waited for them.
   *
   * Every step runs whatever an earlier one did, and the broker always ends
   * closed, so a later `connect()` connects again. A client the application
   * passed in stays open; see {@linkcode RedisStreamsOptions.client}.
   *
   * @returns Resolves when disconnected
   * @throws {Error} The first step's failure, such as a refused `QUIT`, once the
   *   broker is closed
   * @since 0.1.0
   */
  async disconnect(): Promise<void> {
    this.#disconnecting = true;
    this.#generation++;
    const failures: unknown[] = [];
    const note = (error: unknown): void => void failures.push(error);
    const subscriptions = [...this.#activeSubscriptions];
    const own = subscriptions.filter(({ phase }) => phase !== null);
    // In parallel: draining in sequence would multiply the bound by the
    // number of subscriptions. The shared timers keep running until then,
    // because a handler that is awaited may be waiting for a reply.
    await Promise.all(
      own.map((subscription) =>
        subscription
          .close(this.#abandoned.has(subscription.phase!) ? CLEANUP_MS : SHUTDOWN_DRAIN_MS)
          .catch(note),
      ),
    );
    this.#ended++;
    this.#inboxClosed = true;
    // Bounded, as Redis may no longer answer an inbox that is opening. An
    // open one is released without waiting for its read, so the bound covers
    // only its removal and the passes that end with it.
    await this.#rr.close({ retireBoundMs: 2 * CLEANUP_MS }).catch(note);
    if (this.#pollTimer !== undefined) this.#runtime.clearInterval(this.#pollTimer);
    this.#pollTimer = undefined;
    if (this.#reclaimTimer !== undefined) this.#runtime.clearInterval(this.#reclaimTimer);
    this.#reclaimTimer = undefined;
    for (const subscription of subscriptions) subscription.abandon();
    this.#activeSubscriptions.clear();
    this.#registry.clear();
    this.#trimmedAt.clear();

    // Detached only after QUIT, whether or not it was refused: an ioredis client with no
    // 'error' listener prints QUIT's EPIPE on an unreachable server to the
    // console (M131a re-audit N-4), and a shared injected client must not report
    // into this stopped component afterwards.
    const watch = this.#watch;
    this.#watch = undefined;
    const client = this.#client;
    if (client && (this.#injectedClient === undefined || closesGivenRedisClient(client))) {
      await closeOwnedRedisClient(client, this.#ready, {
        timeoutMs: QUIT_MS,
        timing: resolveProbeTiming(this.#runtime),
      }).catch(note);
    }
    this.#client = null;
    this.#ready = false;
    watch?.detach();
    if (failures.length > 0) throw failures[0];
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
   * Stops reading for the subscriptions of one phase and waits for the
   * handlers that are running. An entry that still arrives goes back to its
   * group. @internal
   *
   * @param phase - Which subscriptions stop
   * @param timeoutMs - The longest wait; `0` does not wait
   * @returns How many deliveries still run
   */
  async drainHandlers(phase: DrainPhase, timeoutMs: number): Promise<number> {
    this.#registry.stop();
    this.#running.stopOpening(phase);
    for (const subscription of this.#activeSubscriptions) {
      if (subscription.phase === phase) subscription.stopReceiving();
    }
    const left = await this.#running.wait(phase, timeoutMs);
    if (left > 0) this.#abandoned.add(phase);
    return left;
  }

  /**
   * Tri-state backend reachability (M70c).
   *
   * ioredis auto-reconnects via its default retry strategy, so the broker
   * does not run a reconnect loop of its own; the truth is what `ping()`
   * reports right now. `true` when `ping()` resolves, `false` when it
   * rejects, the client reports a disconnected status, or when a
   * subscription's own connection failed its last read or its consumer group
   * is gone, `undefined`
   * when the injected client exposes no `ping` (a minimal fake) — in which
   * case the indicator reports `reachable: 'unknown'` rather than lying.
   *
   * @returns `true`/`false`/`undefined` as described
   * @since 0.1.0
   */
  async reachability(): Promise<boolean | undefined> {
    // A subscription whose own connection is down, or whose group is gone,
    // receives nothing, whatever the broker's client answers.
    for (const { unreachable } of this.#activeSubscriptions) {
      if (unreachable) return false;
    }
    const client = this.#client;
    const status = (client as (IRedisStreamsClient & { status?: string }) | null)?.status;
    if (status === 'reconnecting' || status === 'close' || status === 'end') return false;
    if (client === null || typeof client.ping !== 'function') {
      return undefined;
    }
    return await this.#probe();
  }

  /**
   * Boolean port member (M70c): `false` only when positively unreachable.
   *
   * @returns `true` when reachable or unprobeable, `false` when `ping` fails
   * @since 0.1.0
   */
  async isHealthy(): Promise<boolean> {
    const reachable = await this.reachability();
    return reachable !== false;
  }

  /**
   * Publishes a message to a topic (Redis stream).
   *
   * @typeParam T - The message payload type
   * @param topic - The topic (stream name) to publish to
   * @param message - The message payload
   * @param options - Caller headers, ordering key and de-duplication id
   * @returns Resolves when published
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible
   * @throws {TypeError} When the topic is not non-blank text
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
    if (!this.#client) {
      throw new Error('RedisStreamsBroker is not connected');
    }
    const validated = await validatePublishOptions(options);
    // M149 D7: Redis Streams has no native delayed delivery; refused before
    // the XADD, never carried as a field.
    refuseScheduledDelivery('redis-streams', validated);
    const limit =
      this.#maxStreamLength === undefined ? [] : ['MAXLEN', '~', String(this.#maxStreamLength)];
    await this.#append(topic, limit, message, buildTransportHeaders(validated, headers));
  }

  /**
   * Adds one message to a stream under the publish bound.
   *
   * @param topic - The stream
   * @param limits - What XADD takes between the stream and the id
   * @param message - The payload
   * @param headers - The transport headers
   */
  async #append(
    topic: string,
    limits: readonly string[],
    message: unknown,
    headers: Readonly<Record<string, string>>,
  ): Promise<void> {
    const client = this.#client;
    if (!client) throw new Error('RedisStreamsBroker is not connected');
    const serialized = serializeMessage(this.#serializer, message);
    // XADD with '*' for auto-generated ID. Headers ride as extra field/value
    // pairs beside `payload`, so `payload` is RESERVED: emitting a second field
    // with that name would shadow the body, and the reader would hand the
    // header value to the deserializer instead of the message.
    const fields = Object.entries(headers)
      .filter(([key]) => key !== PAYLOAD_FIELD)
      .flatMap(([key, value]) => [key, value]);
    try {
      await withDeadline(
        () => client.xadd(topic, ...limits, '*', PAYLOAD_FIELD, serialized, ...fields),
        {
          timeoutMs: this.#publishTimeoutMs,
          onTimeout: () =>
            new PublishTimeoutError(
              `Redis did not acknowledge the message published to ${JSON.stringify(topic)} within ${this.#publishTimeoutMs} ms (publishTimeoutMs); it may still be delivered`,
              { topic, timeoutMs: this.#publishTimeoutMs },
            ),
          timing: resolveProbeTiming(this.#runtime),
        },
      );
    } catch (error) {
      // M131a X88-5: a backend fault says whether the message was applied.
      // `PublishTimeoutError` is NOT rewrapped — it keeps its name and carries
      // the 504 hint itself. An unrecognised shape passes through unchanged.
      if (error instanceof PublishTimeoutError) throw error;
      const fault = toBackendFault(error, 'messaging-plugin: redis-streams broker');
      if (fault !== undefined) throw fault;
      throw error;
    }
  }

  /**
   * Subscribes to a topic using Redis Streams consumer groups. A group that is
   * new on the server starts at new messages; an existing one keeps its
   * position. A group that disappears while the subscription is open is created
   * again where this process had read up to.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic (stream name) to subscribe to
   * @param handler - The handler to invoke for each message
   * @param options - Optional subscription options (queue for consumer group)
   * @returns The subscription handle
   * @throws {TypeError} When the topic is not non-blank text or has a
   *   wildcard segment, or the handler is not a function
   * @throws {QueueTopicConflictError} When `queue` already serves another topic
   * @throws {SharedDefaultQueueError} When the topic already has a subscriber
   *   without `queue` and `fanOut`
   * @throws {Error} When the application is stopping
   * @since 0.1.0
   */
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    this.#checkSubscribe(topic, handler);
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      wantsFanOut(options)
        ? this.#subscribeFanOut(topic, handler)
        : this.#consumeMessages(topic, handler as MessageHandler<unknown>, options, 'shared'),
    );
  }

  /** The argument checks `subscribe`, `subscribeBatch` and `respond` share. */
  #checkSubscribe(topic: unknown, handler: unknown): void {
    checkMessageTopic(topic);
    checkMessageHandler(handler);
    refuseTopicWildcard('RedisStreamsBroker', topic);
    if (!this.#client) throw new Error('RedisStreamsBroker is not connected');
    if (this.#disconnecting) throw new Error('RedisStreamsBroker disconnected while subscribing');
  }

  /**
   * Remembers where a subscription begins to open.
   *
   * @param phase - Its phase; `null` is the reply inbox, which no phase stops
   * @returns Whether it was stopped since. The reply inbox stops when
   *   `disconnect()` closes it, and a new one is refused until the next `connect()`
   */
  #opening(phase: DrainPhase | null): () => boolean {
    const count = (): number => (phase === null ? this.#ended : this.#generation);
    const begun = count();
    const phaseStopped = this.#running.opening(phase);
    return () =>
      begun !== count() ||
      phaseStopped() ||
      (phase === null ? this.#inboxClosed : this.#disconnecting);
  }

  /** One handler call per message; responders and the reply inbox use it too. */
  #consumeMessages(
    topic: string,
    handler: MessageHandler<unknown>,
    options: SubscribeOptions | undefined,
    phase: DrainPhase | null,
  ): Promise<ISubscription> {
    return this.#openGroup(topic, options, {
      phase,
      batch: false,
      count: 1,
      blockMs: this.#blockSizeMs,
      handle: ([item]) => handler(item!.message, item!.metadata),
    });
  }

  /** Opens a subscription that reads through a consumer group. */
  async #openGroup(
    topic: string,
    options: SubscribeOptions | undefined,
    rules: GroupRules,
  ): Promise<ISubscription> {
    const client = this.#client;
    const { phase } = rules;
    const isStopped = this.#opening(phase);
    if (!client || isStopped()) {
      throw new Error('RedisStreamsBroker disconnected while subscribing');
    }
    const groupId = options?.queue ?? this.#defaultQueue;
    // Read before the group exists, so the position a lost group goes back to
    // cannot be past a message published in between.
    const stream = await this.#describeStream(client, topic);
    if (isStopped()) throw new Error('RedisStreamsBroker disconnected while subscribing');
    // Sent together: a stop between the two would leave the inbox stream for ever.
    const opening = createGroup(client, topic, groupId, '$');
    const expiring =
      phase === null && client.call !== undefined
        ? client.call('EXPIRE', topic, String(INBOX_EXPIRY_S))
        : undefined;
    // Read below, but it may be refused before the group's answer is here.
    expiring?.catch(() => {});
    const created = await opening;
    if (expiring !== undefined) {
      try {
        await expiring;
      } catch (error) {
        // The group exists by now, so the removal cannot race its creation.
        // An inbox without an expiry would stay for ever, so it goes with the
        // opening: a refusal of the command is this error, a connection that
        // failed is the connection's own error.
        this.#discardInbox(client, topic, phase, created);
        if (toBackendFault(error, 'messaging-plugin: redis-streams broker') !== undefined) {
          throw error;
        }
        throw new ReplyInboxUnavailableError(topic, {
          reason:
            'Redis refused EXPIRE, and an inbox without an expiry would stay for ever; allow EXPIRE and DEL for this user',
          cause: error,
        });
      }
    }
    // Whatever fails or is stopped from here leaves the group behind: a reply
    // inbox takes its stream with it, and no other subscription removes one.
    try {
      if (isStopped()) throw new Error('RedisStreamsBroker disconnected while subscribing');
      if (created && stream.length > 0) {
        this.#logger?.info(
          `Redis consumer group ${JSON.stringify(groupId)} of ${JSON.stringify(topic)} is new and starts at new ` +
            `messages; it does not get the ${stream.length} already in the stream`,
        );
      }
      if (this.#trimHandled && client.call === undefined && !this.#trimFailureReported) {
        this.#trimFailureReported = true;
        this.#logger?.warn(
          'RedisStreamsBroker: the injected client has no call(), so handled messages stay in their streams',
        );
      }

      const position = created ? undefined : await this.#groupPosition(client, topic, groupId);
      if (isStopped()) throw new Error('RedisStreamsBroker disconnected while subscribing');

      const group = new StreamGroup({
        runtime: this.#runtime,
        client,
        topic,
        groupId,
        consumerId: this.#runtime.uuid(),
        phase,
        count: rules.count,
        batch: rules.batch,
        startId: position ?? stream.lastId,
        policy: this.#retry,
        deadLetterMaxLen: this.#deadLetterMaxLen,
        consumerIdleSweepMs: this.#consumerIdleSweepMs,
        logger: this.#logger,
        openReader: (report) => this.#openReader(client, rules.blockMs, report),
        parse: (entry) => this.#parseEntry(topic, entry),
        handle: rules.handle,
        track: (work) => (phase === null ? work : this.#running.track(phase, work)),
        trim: () => this.#trim(client, topic),
      });
      this.#activeSubscriptions.add(group);
      return {
        unsubscribe: () =>
          group.close(SHUTDOWN_DRAIN_MS).finally(() => {
            this.#activeSubscriptions.delete(group);
          }),
      };
    } catch (error) {
      this.#discardInbox(client, topic, phase, created);
      throw error;
    }
  }

  /**
   * Removes the stream of a reply inbox whose opening cannot go on, best
   * effort: its own failure is ignored, and only an opening that made the
   * group removes what it made. No other subscription removes a stream.
   *
   * @param client - The broker's client
   * @param topic - The inbox stream
   * @param phase - The opening's phase; `null` is the reply inbox
   * @param created - Whether the opening made the group
   */
  #discardInbox(
    client: IRedisStreamsClient,
    topic: string,
    phase: DrainPhase | null,
    created: boolean,
  ): void {
    if (phase !== null || !created) return;
    void client.call?.('DEL', topic).catch(() => {});
  }

  /**
   * Reads how far a group that already exists has read.
   *
   * @returns The id, or `undefined` when Redis does not say
   */
  async #groupPosition(
    client: IRedisStreamsClient,
    topic: string,
    groupId: string,
  ): Promise<string | undefined> {
    const groups = await client.xinfo('GROUPS', topic).catch(() => undefined);
    for (const fields of Array.isArray(groups) ? (groups as unknown[]) : []) {
      if (!Array.isArray(fields)) continue;
      // Names and values take turns, and a group may be named like a field.
      const valueOf = (name: string): unknown =>
        fields.find((_, index) => index % 2 === 1 && fields[index - 1] === name);
      if (valueOf('name') !== groupId) continue;
      const id = valueOf('last-delivered-id');
      return typeof id === 'string' ? id : undefined;
    }
    return undefined;
  }

  /**
   * Reads a stream's length and last id.
   *
   * @returns `$` as the last id when Redis does not say, so a lost group then
   *   starts at new messages
   */
  async #describeStream(
    client: IRedisStreamsClient,
    topic: string,
  ): Promise<{ readonly length: number; readonly lastId: string }> {
    let fields: unknown;
    try {
      fields = await client.xinfo('STREAM', topic);
    } catch (error) {
      const missing = error instanceof Error && error.message.includes('no such key');
      return { length: 0, lastId: missing ? '0-0' : '$' };
    }
    const read = (name: string): unknown =>
      Array.isArray(fields) ? fields[fields.indexOf(name) + 1] : undefined;
    const [length, lastId] = [read('length'), read('last-generated-id')];
    return {
      length: typeof length === 'number' ? length : 0,
      lastId: typeof lastId === 'string' ? lastId : '$',
    };
  }

  /** Trims one stream, at most once a minute however many groups read it here. */
  async #trim(client: IRedisStreamsClient, topic: string): Promise<void> {
    if (!this.#trimHandled || client.call === undefined) return;
    const now = this.#runtime.hrtime();
    if (now - (this.#trimmedAt.get(topic) ?? Number.NEGATIVE_INFINITY) < TRIM_INTERVAL_MS) return;
    this.#trimmedAt.set(topic, now);
    let holder: string | undefined;
    try {
      holder = await trimHandledEntries(client, topic);
    } catch (error) {
      if (this.#trimFailureReported) return;
      this.#trimFailureReported = true;
      this.#logger?.warn(
        `Redis could not remove handled messages from ${JSON.stringify(topic)}: ${describeError(error)}`,
      );
      return;
    }
    this.#trimFailureReported = false;
    if (holder === undefined) return;
    const name = `${JSON.stringify(holder)} of ${JSON.stringify(topic)}`;
    if (this.#heldBackReported.has(name)) return;
    this.#heldBackReported.add(name);
    this.#logger?.warn(
      `Redis consumer group ${name} has had an unfinished message for more than a day, so the stream ` +
        'keeps everything after it; delete the group if nothing uses it any more',
    );
  }

  /**
   * Subscribes to a topic in batches through `XREADGROUP ... COUNT maxSize`
   * (M149 D8). One poll reads up to `maxSize` entries and delivers them as
   * ONE batch as soon as the read answers; `maxWaitMs` caps the read's BLOCK.
   * Settlement is per batch: a resolved handler
   * ACKs every message, and a throw fails every message through the SAME
   * per-entry retry and dead-letter path a single message already fails
   * through (reclaim redelivers the retryable ones within the attempt
   * budget, then dead-letters them).
   *
   * @typeParam T - The message payload type
   * @param topic - The topic (stream name) to subscribe to
   * @param handler - The handler to invoke per batch
   * @param options - Batch bounds and consumer group behavior
   * @returns The subscription handle
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, before anything subscribes
   * @throws {TypeError} As {@linkcode subscribe}
   * @throws {QueueTopicConflictError} As {@linkcode subscribe}
   * @throws {SharedDefaultQueueError} As {@linkcode subscribe}
   * @throws {Error} When the application is stopping
   * @since 0.14.0
   */
  async subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    const { maxSize, maxWaitMs } = parseBatchSubscribeOptions(options);
    this.#checkSubscribe(topic, handler);
    const blockMs = Math.min(this.#blockSizeMs || maxWaitMs, maxWaitMs);
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      wantsFanOut(options)
        ? this.#subscribeBatchFanOut(topic, handler, maxSize, blockMs)
        : this.#openGroup(topic, options, {
            phase: 'shared',
            batch: true,
            count: maxSize,
            blockMs,
            handle: (items) => handler(items as readonly BatchMessage<T>[]),
          }),
    );
  }

  /**
   * A plain batch reader: no group, no pending list, never redelivered — the
   * fan-out counterpart of {@linkcode RedisStreamsBroker.subscribeBatch},
   * mirroring the per-message fan-out reader's semantics at batch scale.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic (stream name) to read
   * @param handler - The handler to invoke per batch
   * @param maxSize - The most messages one batch holds
   * @param blockMs - The longest one read waits
   * @returns The subscription handle
   */
  #subscribeBatchFanOut<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    maxSize: number,
    blockMs: number,
  ): Promise<ISubscription> {
    return this.#openFanOut(topic, maxSize, blockMs, async (entries, log) => {
      const batch: BatchMessage<unknown>[] = [];
      for (const entry of entries) {
        const parsed = this.#parseEntry(topic, entry);
        if (parsed === null) {
          log('Redis fanOut batch frame undecodable; frame is not redelivered');
          continue;
        }
        batch.push(parsed);
      }
      if (batch.length === 0) return;
      try {
        await handler(batch as readonly BatchMessage<T>[]);
      } catch {
        log('Redis fanOut batch handler failed; frame is not redelivered');
      }
    });
  }

  /** A plain reader owns no group or pending list and never reclaims failures. */
  #subscribeFanOut<T>(topic: string, handler: MessageHandler<T>): Promise<ISubscription> {
    return this.#openFanOut(topic, 100, this.#blockSizeMs, async (entries, log, active) => {
      for (const entry of entries) {
        if (!active()) return;
        try {
          const item = this.#parseEntry(topic, entry);
          if (item === null) throw new Error('Unreadable message');
          await handler(item.message as T, item.metadata);
        } catch {
          log('Redis fanOut handler failed; frame is not redelivered');
        }
      }
    });
  }

  /**
   * The loop both fan-out subscriptions run: it starts after the stream's last
   * entry, keeps its own position, and hands each read's entries to `deliver`.
   */
  async #openFanOut(
    topic: string,
    count: number,
    blockMs: number,
    deliver: (
      entries: readonly StreamEntry[],
      log: (message: string) => void,
      active: () => boolean,
    ) => Promise<void>,
  ): Promise<ISubscription> {
    const client = this.#client!;
    const generation = this.#generation;
    if (typeof client.xread !== 'function')
      throw new TypeError('RedisStreamsBroker fanOut requires client.xread');
    if (typeof client.xrevrange !== 'function')
      throw new TypeError('RedisStreamsBroker fanOut requires client.xrevrange');
    const isStopped = this.#running.opening('rest');
    const latest = await client.xrevrange(topic, '+', '-', 'COUNT', '1');
    if (this.#disconnecting || generation !== this.#generation || isStopped())
      throw new Error('RedisStreamsBroker disconnected while subscribing');
    let lastId = latest[0]?.[0] ?? '0-0';
    let stopped = false;
    let flight: Promise<void> | undefined;
    const log = (message: string, level: 'error' | 'warn' | 'info' = 'error'): void =>
      this.#logger?.[level](message);
    const reader = this.#openReader(client, blockMs, {
      // With the Redis error code, never its text.
      onFailure: (error, connectionLost) =>
        log(
          `Redis fanOut read failed (${redisErrorCode(error)}); retaining last stream ID`,
          connectionLost ? 'warn' : 'error',
        ),
      onRecovered: () => log('Redis fanOut read works again', 'info'),
    });
    const poll = async (): Promise<void> => {
      // Each pass awaits a read the server bounds, or ends.
      for (;;) {
        const read = await reader.read((own, block) =>
          own.xread!('COUNT', String(count), ...block, 'STREAMS', topic, lastId),
        );
        if (stopped || read === undefined) return;
        lastId = read.entries.at(-1)?.[0] ?? lastId;
        if (read.entries.length > 0) {
          await this.#running.track(
            'rest',
            deliver(read.entries, log, () => !stopped),
          );
        }
        if (stopped || !read.again) return;
      }
    };
    const close = async (timeoutMs: number): Promise<void> => {
      subscription.stopReceiving();
      this.#activeSubscriptions.delete(subscription);
      await withDeadline(() => flight ?? Promise.resolve(), {
        timeoutMs,
        onTimeout: () => new Error('Redis fanOut shutdown drain timed out'),
        timing: resolveProbeTiming(this.#runtime),
      }).catch(() => log('Redis fanOut shutdown drain timed out'));
      await reader.close();
    };
    let closing: Promise<void> | undefined;
    const subscription: ActiveSubscription = {
      phase: 'rest',
      get unreachable(): boolean {
        return reader.unreachable;
      },
      pollTick: () => {
        if (stopped || flight !== undefined) return;
        flight = poll().finally(() => {
          flight = undefined;
        });
      },
      reclaimTick: () => {},
      stopReceiving: () => {
        stopped = true;
        reader.stop();
      },
      close: (timeoutMs) => (closing ??= close(timeoutMs)),
      abandon: () => {},
    };
    this.#activeSubscriptions.add(subscription);
    return { fanOut: true, unsubscribe: () => subscription.close(SHUTDOWN_DRAIN_MS) };
  }

  /** Opens a subscription's reader, and says once when it has to share the client. */
  #openReader(
    client: IRedisStreamsClient,
    blockMs: number,
    report: Pick<StreamReaderDeps, 'onFailure' | 'onRecovered'>,
  ): StreamReader {
    if (typeof client.duplicate !== 'function' && !this.#sharedReadsReported) {
      this.#sharedReadsReported = true;
      const text =
        'RedisStreamsBroker: the injected client has no duplicate(), so its subscriptions ' +
        `check for messages every ${this.#pollIntervalMs} ms on the publishing connection`;
      this.#logger?.warn(text);
    }
    return createStreamReader({
      runtime: this.#runtime,
      timing: resolveProbeTiming(this.#runtime),
      main: client,
      blockMs,
      ...report,
    });
  }

  /**
   * Parses one stream entry into the message-plus-metadata shape the batch
   * handler receives, or `null` when the entry is undecodable — the caller
   * dead-letters a `null` immediately, the deterministic path the per-message
   * loop already takes for a bad payload.
   *
   * @param topic - The stream the entry was read from
   * @param entry - The raw stream entry
   * @returns The parsed message, or null
   */
  #parseEntry(topic: string, entry: StreamEntry): BatchMessage<unknown> | null {
    const [id, fields] = entry;
    let payload: string | null = null;
    const headerPairs: Array<[string, string]> = [];
    for (let i = 0; i < fields.length; i += 2) {
      if (fields[i] === PAYLOAD_FIELD) payload ??= fields[i + 1];
      else headerPairs.push([fields[i], fields[i + 1]]);
    }
    if (payload === null) return null;
    try {
      const message = this.#serializer.deserialize<unknown>(payload);
      return {
        message,
        metadata: {
          topic,
          messageId: id,
          timestamp: new Date(parseInt(id.split('-')[0])),
          headers: Object.fromEntries(headerPairs),
        },
      };
    } catch {
      return null;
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
   * Sends a request and awaits a single correlated reply.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - Destination topic a responder is listening on
   * @param message - The request payload
   * @param options - Reply timeout behavior
   * @returns The reply payload
   * @throws {ReplyInboxUnavailableError} When the reply inbox cannot have an expiry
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
    checkSubscribeOptions(options);
    return await this.#registry.open(
      { topic: requestChannel(topic), kind: 'respond', options },
      () =>
        this.#rr.respond(topic, (message, metadata) => handler(message as TReq, metadata), options),
    );
  }
}
