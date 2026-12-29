/**
 * Internal and option types for the messaging plugin.
 *
 * @module
 */

import type {
  ConnectionErrorReporter,
  IInboxStore,
  IIngressBehavior,
  IMessageBroker,
  IOutboxStore,
  IOutboxWriteScope,
  MessageHandler,
  MessageMetadata,
  PublishOptions,
  RequestOptions,
  RegistryFactory,
  SubscribeOptions,
} from '@setu-ts/common';
import type { IntegrationEventDefinition } from '../integration/definition.ts';
import type { IntegrationEventMetadata } from '../integration/publish.ts';
import type { ISerializer } from '../serializers/serializer.ts';

/**
 * Structural type for Redis Streams client.
 *
 * This type defines the minimal Redis client interface needed for stream operations.
 *
 * @since 0.1.0
 */
export interface IRedisStreamsClient {
  /** Adds a message to a stream; `null` when `NOMKSTREAM` found no stream. */
  xadd(name: string, ...args: string[]): Promise<string | null>;
  /** Creates a consumer group, and the stream when it is missing. */
  xgroup(
    command: 'CREATE',
    name: string,
    group: string,
    id: string,
    makeStream: 'MKSTREAM',
  ): Promise<unknown>;
  /** Removes one consumer from its group. */
  xgroup(command: 'DELCONSUMER', name: string, group: string, consumer: string): Promise<unknown>;
  /** Read messages from consumer groups. */
  xreadgroup(...args: string[]): Promise<unknown>;
  /**
   * Reads independently of consumer groups; required only for fanOut subscriptions.
   * @param args - Positional XREAD arguments
   * @returns Streams and entry arrays, or null for an empty read
   * @throws {Error} When the Redis command fails
   * @since 0.14.0
   */
  xread?(...args: string[]): Promise<unknown[][] | null>;
  /**
   * Captures the last stream ID at fanOut subscription time.
   * @param name - The stream
   * @param end - The newest ID to read
   * @param start - The oldest ID to read
   * @param countToken - `COUNT`
   * @param count - The most entries to return
   * @returns Entries in reverse order
   * @throws {Error} When the Redis command fails
   * @since 0.14.0
   */
  xrevrange?(
    name: string,
    end: string,
    start: string,
    countToken: 'COUNT',
    count: string,
  ): Promise<Array<[string, string[]]>>;
  /** Pending entries: [id, owner, idle milliseconds, delivery count]. */
  xpending(
    name: string,
    group: string,
    idleToken: 'IDLE',
    minIdleMs: string,
    start: string,
    end: string,
    count: string,
  ): Promise<unknown[]>;
  /** The pending entries of one consumer, in the same shape. */
  xpending(
    name: string,
    group: string,
    start: string,
    end: string,
    count: string,
    consumer: string,
  ): Promise<unknown[]>;
  /** Atomically claims idle entries, returning [id, field/value list]. */
  xclaim(name: string, ...args: string[]): Promise<unknown[]>;
  /** The consumers of a group, as alternating field/value arrays (ioredis RESP2). */
  xinfo(command: 'CONSUMERS', name: string, group: string): Promise<unknown>;
  /** What a stream holds, as one alternating field/value array. */
  xinfo(command: 'STREAM', name: string): Promise<unknown>;
  /** The groups of a stream, as alternating field/value arrays. */
  xinfo(command: 'GROUPS', name: string): Promise<unknown>;
  /**
   * Optional ioredis command surface. Without it idle consumers are not
   * removed, handled messages are not trimmed, reply streams neither expire nor
   * are deleted, and a group that another process created again is not moved
   * back to an older position. A subscription that stops gives no message back:
   * it is claimed again after its `consumerRetry` delay, and that attempt counts,
   * so one on its last attempt is dead-lettered.
   */
  call?(command: string, ...args: string[]): Promise<unknown>;
  /** Acknowledge processed messages. */
  xack(name: string, group: string, ...ids: string[]): Promise<number>;
  /** Quit/close the connection. */
  quit(): Promise<unknown>;
  /** Connect to the server (optional, for lazy clients). */
  connect?(): Promise<void>;
  /**
   * Pings the server (optional, M70c). The broker's reachability probe calls
   * it; a client that does not expose it reports `unknown` reachability
   * rather than lying. The real ioredis adapter implements it.
   */
  ping?(): Promise<string>;
  /**
   * Connection status string (optional, M70c). ioredis reports `'ready'`,
   * `'connecting'`, `'reconnecting'`, `'end'`, …
   */
  status?: string;
  /**
   * Creates another client to the same server with the same options.
   *
   * Each subscription reads on its own duplicate, because a blocking read holds
   * its whole connection. Without this method a subscription checks for
   * messages once per `pollIntervalMs` on the publishing connection.
   *
   * The duplicate should have a `disconnect()` that ends its connection at once,
   * as the ioredis and `fromNodeRedis` clients do. Without one, a read that must
   * be given up is ended with `quit()`, which a dead connection never answers.
   *
   * @param override - Options to change; the broker asks for a client that does
   *   not connect by itself, and calls `connect()`
   * @returns A client of its own, never this one
   * @since 0.15.0
   */
  duplicate?(override?: { readonly lazyConnect?: boolean }): IRedisStreamsClient;
}

/**
 * Structural type for AMQP 0-9-1 connection (RabbitMQ).
 *
 * This type defines the minimal RabbitMQ client interface needed for topic exchange operations.
 *
 * @since 0.1.0
 */
export interface IAmqpConnection {
  /** Create a channel. */
  createChannel(): Promise<unknown>;
  /**
   * Create a channel in publisher-confirm mode (optional).
   *
   * Real amqplib connections always have it. When present the broker
   * publishes on a confirm channel, so `publish()` resolves only once the
   * broker has accepted the message and rejects when it refuses it. A facade
   * without it keeps a plain channel — `publish()` then resolves before the
   * broker has stored anything — and the broker logs one warning saying so.
   *
   * @returns A channel whose `publish` takes a confirmation callback
   * @since 0.9.0
   */
  createConfirmChannel?(): Promise<unknown>;
  /** Close the connection. */
  close(): Promise<void>;
  /**
   * Registers a connection-level event listener (optional, M70c).
   *
   * amqplib's `ChannelModel` is an `EventEmitter`; the real adapter
   * implements this for `'error'` and `'close'`, which the broker's
   * reconnect supervisor listens on. A client without an event surface
   * omits it and reports `unknown` reachability.
   *
   * @param event - Event name (`'error'` or `'close'`)
   * @param listener - Invoked when the event fires
   */
  on?(event: string, listener: (err?: unknown) => void): void;
  /**
   * Removes a connection-level event listener (optional, M70c). Paired with
   * {@linkcode on}; the supervisor's `stop()` calls it so a reconnect cycle
   * accumulates no listeners. The real amqplib adapter implements it.
   *
   * @param event - Event name (`'error'` or `'close'`)
   * @param listener - The listener to remove
   */
  off?(event: string, listener: (err?: unknown) => void): void;
}

/**
 * Structural type for NATS connection.
 *
 * Lists the methods the broker checks or calls. The JetStream client reads more, so pass a
 * connection opened with `connect` from `@nats-io/transport-node`, not an object of
 * your own with these methods.
 *
 * @since 0.1.0
 */
export interface INatsConnection {
  /** Sends a core NATS request. */
  request(subject: string): Promise<unknown>;
  /** Publishes to a core NATS subject. */
  publish(subject: string): void;
  /** Subscribes to a core NATS subject. */
  subscribe(subject: string): unknown;
  /** Connect with the NATS 3.x transport. */
  readonly jetstream?: never;
  /** Close the connection. */
  close(): void;
  /**
   * True when the connection is closed (optional, M70c). The broker's
   * reachability probe requires `isClosed() === false` **and** a successful
   * `rtt()`. The real nats adapter implements it.
   */
  isClosed?(): boolean;
  /**
   * Measures round-trip time (optional, M70c). Resolving proves the server
   * answers; the probe bounds it with its timeout. The real nats adapter
   * implements it.
   */
  rtt?(): Promise<number>;
  /**
   * Reports connection changes as an async iterable of `{ type }`; the broker
   * reads `disconnect` and `reconnect`. The real client implements it. Without
   * it a lost connection shows only in the health probe.
   */
  status?(): AsyncIterable<{ readonly type: string }>;
}

/**
 * Structural type for Kafka client factory.
 *
 * This type defines the minimal Kafka client interface needed for producer/consumer operations.
 *
 * @since 0.1.0
 */
export interface IKafkaFactory {
  /** Create a producer. */
  producer(): unknown;
  /** Create a consumer. */
  consumer(options: { groupId: string }): unknown;
  /** Optional admin for reachability and fresh-group offsets. Injected client timeouts apply. @since 0.10.0 */
  admin?(options?: { retry?: { retries: number } }): unknown;
}

/**
 * Structural type for a kafkajs consumer or producer instance (M70c).
 *
 * kafkajs instances expose an `on(event, listener)` surface emitting
 * `producer.connect`, `producer.disconnect` (producer) and `consumer.crash`
 * (consumer) events — the VALUES of the module's `events` map. The map's
 * UPPERCASE KEYS (`CONNECT`, `DISCONNECT`, `CRASH`) are not accepted listener
 * names: kafkajs validates the string and throws
 * `KafkaJSNonRetriableError: Event name should be one of producer.events.*`
 * for a key (X28-1 — passing the keys is the defect that stopped the Kafka
 * broker starting at all). The broker's reconnect supervisor tracks the wire
 * values so `isHealthy` is truthful while the client self-heals.
 *
 * @since 0.1.0
 */
export interface IKafkaEventEmitter {
  /**
   * Registers an event listener.
   *
   * @param event - The wire event value (`'producer.connect'`,
   *   `'producer.disconnect'`, `'consumer.crash'`, …) — NOT the uppercase
   *   `events` map key
   * @param listener - Invoked when the event fires
   */
  on(event: string, listener: (...args: unknown[]) => void): void;
}

/**
 * Broker type identifier.
 *
 * @since 0.1.0
 */
export type MessagingBrokerType =
  'memory' | 'redis-streams' | 'rabbitmq' | 'nats' | 'kafka' | 'pubsub' | 'service-bus' | 'custom';

/**
 * Shared options present on every {@linkcode MessagingPluginOptions} arm.
 *
 * @since 0.1.0
 */
export interface MessagingCommonOptions {
  /**
   * Instance name for multi-instance support.
   */
  name?: string;

  /**
   * Serializer for message payloads.
   */
  serializer?: ISerializer;
  /** Whether to create producer and consumer spans when telemetry is available. */
  tracing?: boolean;
  /**
   * Subscriptions registered declaratively, as an alternative to calling
   * `broker.subscribe(topic, handler, options)` imperatively after `start()`.
   * Each entry — instance or `RegistryFactory` — produces one `subscribe()`
   * call, so a subscription can be declared where the plugin is composed
   * instead of after the application has started.
   *
   * Instance entries register during the plugin's `register()` phase,
   * identical to the imperative timing. Factory entries are resolved in the
   * `onInit` phase — the first at which the registry holds every capability —
   * and the plugin AWAITS each `subscribe()` there, so the subscription is
   * established before the application serves. A factory that throws rejects
   * `start()` with an error naming `MessagingPlugin({ subscriptions })` and
   * the entry's index in THIS declared array, not its position among the
   * factories.
   *
   * Because the arm sits on this shared interface, EVERY
   * `MessagingPluginOptions` union arm inherits it — the declarative form is
   * broker-agnostic, exactly like the imperative `subscribe()` it mirrors.
   *
   * @since 0.3.0
   */
  readonly subscriptions?: readonly SubscriptionEntry[];
  /**
   * Ingress behaviours wrapped around every subscription handler — the
   * messaging arm of the transport-neutral behaviour chain shared with the
   * websocket, queue, and scheduler plugins (`IIngressBehavior` in
   * `@setu-ts/common`).
   *
   * Each behaviour observes an `IngressContext` carrying `kind: 'messaging'`,
   * the topic as `name`, the delivered message as `payload`, and the
   * transport `headers` from `MessageMetadata` (absent when the transport
   * carried no channel — there is deliberately NO `attempt`: brokers
   * redeliver, but `MessageMetadata` exposes no delivery count), and runs in
   * declared order ahead of the handler. A behaviour that returns without calling `next()`
   * short-circuits: the handler never sees the message. A behaviour that
   * throws follows the messaging handler's existing rejection path. The chain
   * wraps SUBSCRIBE handlers only — `respond` (RPC) is deliberately not
   * chained and not armed in this milestone.
   *
   * With no behaviours configured, the broker chain is byte-identical to the
   * pre-arm behaviour: no `PipelinedBroker` decorator is applied at all.
   *
   * Instance entries are read by the chain at `register()`; factory entries
   * are resolved in the `onInit` phase and a throwing factory rejects
   * `start()` naming `MessagingPlugin({ behaviors })` and the entry's index
   * in THIS declared array.
   *
   * When an entry is a FACTORY, DELIVERY is held until `onInit` has resolved
   * the whole chain, so no message reaches a handler through a partial one.
   * A broker holding a backlog delivers the moment a consumer attaches, and
   * the gate covers every subscription — this plugin's declared entries and
   * any a later plugin makes imperatively through the resolved broker — which
   * is why no registration's timing has to change. It is released once and
   * costs nothing thereafter.
   *
   * @since 0.3.0
   */
  readonly behaviors?: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[];
  /**
   * Bounds a dispatch held on the behaviour-chain gate, which exists only when
   * a `RegistryFactory` behaviour is declared. A held dispatch that waits
   * longer than this rejects with `ChainGateTimeoutError`, whose message names
   * the likely cause (a plugin publishing during its own `register()`); the
   * gate itself is left in place, so later dispatches refuse the same way
   * rather than delivering through a partial chain.
   *
   * Default `10_000` ms. `0` disables the bound and restores the wait-forever
   * behaviour, for an application that would rather hang than fail. The value
   * must be a finite, non-negative number no greater than `2_147_483_647`:
   * `NaN`, a negative value, `Infinity`, or a larger value throws a `RangeError`
   * naming this option at registration (`Infinity` does NOT mean
   * wait-forever — `0` does). A valid value has no effect when no behaviour
   * factory is configured, because the gate is then never armed. Declared on this shared
   * base — never per-arm — since the gate exists for every broker.
   *
   * @since 0.4.0
   */
  readonly chainReadyTimeoutMs?: number;
  /**
   * How long a stop waits for message handlers that are already running, in
   * milliseconds. Default `5000`; `0` does not wait.
   *
   * While the application still serves requests, subscriptions without `fanOut`
   * stop taking messages and their running handlers finish. After the last
   * request, `fanOut` subscriptions, responders, RabbitMQ subscriptions
   * without a `queue` and everything on the memory broker follow. Both waits share this one bound. A handler may still
   * publish and send requests. When handlers are left at the bound, one
   * warning gives their number and the stop goes on.
   *
   * Add it to the time your platform gives the process before killing it.
   *
   * @throws {RangeError} From `MessagingPlugin(...)` when it is not a whole
   *   number from 0 to 2147483647
   * @since 0.15.0
   */
  readonly drainTimeoutMs?: number;
  /**
   * The transactional outbox (M107). When set, the plugin registers an
   * {@linkcode IOutbox} under `CAPABILITIES.OUTBOX` (`outbox.<name>` for a
   * named instance) and an `outbox` health indicator. At `onInit` it resolves
   * the store(s), runs each store's `verify()` — a refusal fails `start()` —
   * and, unless `relay.schedule` is `false`, schedules the relay
   * (`outbox-relay[.<name>]`, every `relay.intervalMs`) and the purge
   * (`outbox-purge[.<name>]`, every `purgeIntervalMs`) on
   * `CAPABILITIES.SCHEDULER`; with no scheduler registered `start()` rejects
   * `OutboxRelayUnscheduledError`. On shutdown the relay is drained in an
   * `onShutdown` hook, before any close hook — the broker's included.
   *
   * Every numeric option is validated when `MessagingPlugin(...)` is called.
   * Absent, nothing changes: no capability, hook, indicator or ordering edge
   * is added.
   *
   * @since 0.9.0
   */
  readonly outbox?: OutboxOptions;
  /**
   * The consumer inbox (M108). When set, the plugin registers an
   * {@linkcode IInbox} under `CAPABILITIES.INBOX` (`inbox.<name>` for a named
   * instance) and an `inbox` health indicator, so that
   * `onIntegrationEvent(definition, handler, { inbox: { consumer } })`
   * subscriptions apply each event's database writes once per consumer. At
   * `onInit` it resolves the store, runs its `verify()` — a refusal fails
   * `start()` — and, unless `purge.schedule` is `false`, schedules the
   * retention purge (`inbox-purge[.<name>]`) on `CAPABILITIES.SCHEDULER`;
   * with no scheduler registered `start()` rejects
   * `InboxPurgeUnscheduledError`. The inbox closes after the broker
   * disconnects, so no in-flight delivery is refused during a stop.
   *
   * Every numeric option is validated when `MessagingPlugin(...)` is called.
   * Absent, nothing changes: no capability, hook, indicator or ordering edge
   * is added.
   *
   * @since 0.9.0
   */
  readonly inbox?: InboxOptions;
}

/**
 * Options for the in-memory broker — the adapter behind the `memory` arm of
 * {@linkcode MessagingPluginOptions}, constructed by it and by applications
 * that build `InMemoryBroker` directly.
 *
 * @since 0.4.0
 */
export interface InMemoryBrokerOptions {
  /**
   * Reports ignored responder fan-out requests once per broker.
   * @param message - Fixed configuration warning, without payloads or headers
   * @returns Nothing
   * @throws Never; warning failures are swallowed
   * @since 0.14.0
   */
  readonly warn?: (message: string) => void;
  /**
   * Called once per REJECTED subscription handler, with the error and the
   * message metadata of the failed dispatch. `publish` resolves on dispatch
   * hand-off — never on handler completion — so this reporter is the terminus
   * of the broker's failure path: the in-memory broker has no ack model and
   * no redelivery to fall back on (unlike RabbitMQ, where a rejection reaching
   * the broker's failure path can nack and redeliver). Absent, the rejection
   * is still observed and settled — never an unhandled rejection — then
   * dropped. A reporter that itself throws or rejects is swallowed by the broker: it is
   * the last-resort sink, so its own failure can neither reject `publish` nor
   * abort the sibling fan-out nor surface as an unhandled rejection.
   * `MessagingPlugin` always supplies one backed by the application's logger,
   * so the absent case is reachable only by constructing the broker directly.
   */
  readonly onDispatchError?: (error: unknown, metadata: MessageMetadata) => void | Promise<void>;
}

/**
 * The declarative form of one `IMessageBroker.subscribe()` call — the entry
 * an application writes instead of calling `subscribe()` imperatively after
 * `start()`.
 *
 * @typeParam T - The message type the handler takes
 * @since 0.3.0
 */
export interface SubscriptionDefinition<T = unknown> {
  /** The topic to subscribe to (the `subscribe()` topic argument). */
  readonly topic: string;
  /**
   * Invoked per delivered message, exactly as the imperative `subscribe()`
   * accepts, on this definition: a handler written as a method may use `this`.
   *
   * @param message - The message
   * @param metadata - Its topic, headers and identity
   */
  handler(message: T, metadata: MessageMetadata): ReturnType<MessageHandler>;
  /** Consumer-group configuration, exactly as the imperative `subscribe()` accepts. */
  readonly options?: SubscribeOptions;
}

/**
 * One entry of {@linkcode MessagingCommonOptions.subscriptions}: a
 * subscription definition, or a {@linkcode RegistryFactory} producing one
 * when the handler needs a resolved capability.
 *
 * @since 0.3.0
 */
export type SubscriptionEntry = SubscriptionDefinition | RegistryFactory<SubscriptionDefinition>;

// ─── Arms of the discriminated union ───────────────────────────────────────────

/**
 * Default (memory) arm. The discriminant is optional so that `MessagingPlugin()`
 * and `MessagingPlugin({})` remain valid.
 *
 * @since 0.1.0
 */
export interface MemoryMessagingOptions extends MessagingCommonOptions {
  broker?: 'memory';
}

/**
 * Consumer delivery budget, tiered delays, and application failure classification.
 * The defaults depend on the broker. Used by RabbitMQ, Redis Streams, Kafka, NATS, Pub/Sub and
 * Service Bus.
 * @since 0.9.0
 */
export interface ConsumerRetryOptions {
  /**
   * Positive safe integer delivery budget, including the initial attempt. Pub/Sub uses it as
   * the platform's `maxDeliveryAttempts` and requires 5 to 100 when `deadLetterTopic` is set.
   * @since 0.9.0
   */
  readonly maxAttempts?: number;
  /** Nonempty, nondecreasing integer milliseconds. RabbitMQ, Redis, Kafka and NATS require positive delays ≤2147483647; Pub/Sub accepts one or two bounds from 0 to 600000, and Service Bus requires delays below 240000. @since 0.9.0 */
  readonly delaysMs?: readonly number[];
  /**
   * False dead-letters immediately; a throwing classifier is logged and retries. Pub/Sub refuses
   * `isRetryable` without `deadLetterTopic` (a not-retryable message is forwarded there).
   * May return a promise since 0.15.0; the message stays unsettled until it answers. Asked
   * once for a failed batch. Any other answer than a boolean is logged once and retries.
   * @since 0.9.0
   */
  readonly isRetryable?: (error: unknown) => boolean | Promise<boolean>;
}

/**
 * Redis Streams arm.
 *
 * @since 0.1.0
 */
export interface RedisStreamsMessagingOptions extends MessagingCommonOptions {
  /**
   * Publish acknowledgement bound in ms, from 0 through 2147483647.
   * Zero disables the bound; an expired publish may still be delivered.
   * Consumer reads are unaffected.
   * @defaultValue 15000
   * @since 0.11.0
   */
  publishTimeoutMs?: number;
  /**
   * Consumer retry policy. maxAttempts includes the initial delivery (default 5).
   * delaysMs defaults to [30000, 60000, 300000, 600000]; a nonempty,
   * nondecreasing list of positive integer milliseconds ≤2147483647.
   * The first delay must exceed the longest handler run to avoid concurrent
   * processing by another replica. No false arm: failed messages are retried.
   * @since 0.9.0
   */
  consumerRetry?: ConsumerRetryOptions;
  /** Reclaim timer in positive integer ms ≤2147483647. Default 5000. @since 0.9.0 */
  reclaimIntervalMs?: number;
  /** Approximate DLQ MAXLEN, a positive safe integer. Default 10000. @since 0.9.0 */
  deadLetterMaxLen?: number;
  /** Foreign-consumer inactivity in positive integer ms ≤2147483647. Default 3600000. @since 0.9.0 */
  consumerIdleSweepMs?: number;
  /**
   * Remove the messages every consumer group of a stream has finished with, at
   * most once a minute per stream. A message stays for an hour, and for as
   * long as any group, a stopped one included, has not read or not
   * acknowledged it. A stream without groups is left alone, so one that only
   * `fanOut` subscriptions read needs `maxStreamLength`. `false` keeps every
   * message.
   *
   * @defaultValue true
   * @throws {TypeError} At construction for a value that is not a boolean
   * @since 0.15.0
   */
  trimHandled?: boolean;
  /**
   * The most messages a stream keeps, approximately; whole number of at least
   * 1, no limit when absent. The oldest are removed at publish **whether or
   * not they were handled**.
   *
   * @throws {RangeError} At construction for any other number
   * @since 0.15.0
   */
  maxStreamLength?: number;
  broker: 'redis-streams';
  url?: string;
  /**
   * An open or lazy Redis client, such as `new Redis()` from `ioredis`. The
   * application closes it: the broker closes only the connections it made
   * itself, and a client that `fromNodeRedis` creates through a factory.
   */
  client?: IRedisStreamsClient;
  defaultQueue?: string;
  /**
   * How often an idle or failed subscription starts reading again, in ms
   * (default 100). While its own connection works, a subscription reads without
   * pauses; this is the only wait for an injected client without `duplicate()`.
   */
  pollIntervalMs?: number;
  /**
   * How long one read waits for a message, in ms (default 100; `0` is sent as
   * 5000, or as `maxWaitMs` on a batch subscription). A message ends the wait at once, so this does not delay delivery.
   * Not used by an injected client without `duplicate()`.
   */
  blockSizeMs?: number;
}

/**
 * RabbitMQ arm.
 *
 * @since 0.1.0
 */
export interface RabbitMqMessagingOptions extends MessagingCommonOptions {
  /**
   * Durable group retries; false retains nack-and-discard for operator DLX policies.
   * Default maxAttempts 5, delaysMs [5000, 30000, 120000, 600000].
   * Deterministic failures dead-letter immediately. Private queues and RPC reply inboxes discard.
   * With retries enabled, group suffixes .dead and .retry.<digits>ms are reserved.
   * Generated helper names must fit 255 UTF-8 bytes; a retrying group on an injected channel without
   * confirms and on/off return listeners is refused at subscribe().
   * @since 0.9.0
   */
  consumerRetry?: false | ConsumerRetryOptions;
  /**
   * Q.dead retention cap (positive safe integer, default 10000).
   * Changing it requires draining and deleting the existing dead queue before restart.
   * @since 0.9.0
   */
  deadLetterMaxLength?: number;
  /** Per-consumer unacked delivery limit, integer 1–65535, default 32. @since 0.9.0 */
  prefetch?: number;
  broker: 'rabbitmq';
  url?: string;
  client?: IAmqpConnection;
  exchangeName?: string;
  defaultQueue?: string;
  /**
   * Publish every message persistent (`delivery_mode` 2). Default `true`.
   *
   * Consumer-group queues are declared durable, and a durable queue keeps
   * only PERSISTENT messages across a broker restart: before 0.9.0 every
   * message was published transient, so a RabbitMQ restart emptied every
   * queue of messages not yet consumed. `false` restores that behaviour, for
   * deliberately ephemeral traffic where losing in-flight messages on a
   * restart is acceptable in exchange for skipping the broker's disk write.
   *
   * @since 0.9.0
   */
  persistentMessages?: boolean;
  /**
   * Bound on one `publish()`, in milliseconds. Default `15000`; `0` waits
   * without a bound.
   *
   * It covers every broker round trip a publish makes — the exchange assert,
   * and, on a confirm channel (a real amqplib connection always opens one),
   * the wait for RabbitMQ to accept the message. `publish()` resolves once
   * RabbitMQ has accepted it, rejects when it refuses it or the channel closes
   * first, and rejects when the bound expires: a paused broker keeps its
   * socket open, so without a bound the call would stay pending forever. A
   * rejection is not proof the message was dropped — the broker may still
   * accept it after the bound. A value outside `0`–`2147483647` (including
   * `NaN`) throws `RangeError` when `MessagingPlugin(...)` is called.
   *
   * @since 0.9.0
   */
  publishTimeoutMs?: number;
}

/**
 * NATS arm.
 *
 * @since 0.1.0
 */
export interface NatsMessagingOptions extends MessagingCommonOptions {
  /**
   * Publish acknowledgement bound in ms, from 0 through 2147483647.
   * Zero disables the bound; an expired publish may still be delivered.
   * Consumer reads are unaffected.
   * @defaultValue 15000
   * @since 0.11.0
   */
  publishTimeoutMs?: number;
  /**
   * Lazy connection reconnect policy. Defaults: maxAttempts -1 (forever), waitMs 2000.
   * maxAttempts must be an integer >= -1; waitMs an integer 1–2147483647.
   * Invalid values throw RangeError at construction; an injected client with this option
   * throws TypeError. Exhausting a finite budget closes the connection and health stays down.
   * @since 0.10.0
   */
  reconnect?: { maxAttempts?: number; waitMs?: number };

  /**
   * What happens to a message whose handler fails; see
   * {@linkcode NatsOptions.consumerRetry}.
   *
   * @throws {RangeError} At construction for an invalid retry policy
   * @since 0.15.0
   */
  consumerRetry?: false | ConsumerRetryOptions;
  /**
   * How many handlers one subscription runs at once; see
   * {@linkcode NatsOptions.concurrency}.
   *
   * @defaultValue 32
   * @throws {RangeError} At construction for a number out of range
   * @since 0.15.0
   */
  concurrency?: number;

  broker: 'nats';
  /**
   * Address of the NATS server. Do not put a user name, password or token in
   * it: the client does not sign in with them. Open such a connection yourself
   * and pass it as `client`.
   */
  url?: string;
  client?: INatsConnection;
  /**
   * Factory building the NATS `MsgHdrs` used to carry transport headers.
   *
   * Required alongside {@link client} for trace propagation: an injected
   * connection carries no transport module, so the broker has no `headers()` to call.
   * A lazily-loaded connection supplies its own and needs nothing here.
   *
   * @example
   * ```typescript
   * import { headers } from '@nats-io/transport-node';
   * MessagingPlugin({ broker: 'nats', client, headersFactory: headers });
   * ```
   */
  headersFactory?: () => INatsHeaders;
  streamName?: string;
  /**
   * Subjects the broker may create {@link streamName} with when the stream is
   * absent on the server.
   *
   * There is deliberately NO default and no catch-all: NATS refuses a stream
   * capturing every subject unless it is created with `no_ack: true`, and
   * `no_ack` suppresses the acknowledgement the publish awaits. Supplied
   * and the stream is absent → the broker creates it with exactly these
   * subjects. Absent and the stream is absent → startup rejects with
   * `JetStreamStreamError`, naming the stream and both remedies (create the
   * stream out of band, or supply this option). An existing stream is never
   * touched either way.
   *
   * @since 0.5.0
   * @example
   * ```typescript
   * MessagingPlugin({
   *   broker: 'nats',
   *   streamSubjects: ['orders.>', 'billing.>'],
   * });
   * ```
   */
  streamSubjects?: readonly string[];
  /**
   * Shared queue-less group prefix; the group is `<defaultQueue>.<topic>`.
   * A newly created group starts at new messages; later subscribers resume it.
   * @defaultValue 'messaging-consumers'
   */
  defaultQueue?: string;
}

/**
 * Kafka arm.
 *
 * @since 0.1.0
 */
export interface KafkaMessagingOptions extends MessagingCommonOptions {
  /** Publish bound in ms, default 15000; 0 disables it. A timeout may still deliver. @since 0.10.0 */
  publishTimeoutMs?: number;

  /**
   * What happens to a message whose handler fails; see
   * {@linkcode KafkaOptions.consumerRetry}.
   *
   * @throws {RangeError} At construction for an invalid retry policy
   * @since 0.15.0
   */
  consumerRetry?: false | ConsumerRetryOptions;

  broker: 'kafka';
  brokers?: readonly string[];
  client?: IKafkaFactory;
  clientId?: string;
  defaultQueue?: string;
  replyTopic?: string;
  /** kafkajs retry policy; see {@linkcode KafkaOptions.retry}. */
  retry?: KafkaOptions['retry'];
}

/**
 * GCP Pub/Sub arm — injected transport variant.
 *
 * When {@link client} is provided, production credentials are not required.
 *
 * @since 0.1.0
 */
export interface PubSubMessagingOptionsInjected extends MessagingCommonOptions {
  /**
   * Consumer retry policy, enabled by default; false restores immediate negative settlement.
   * @returns The configured handler retry policy
   * @throws {RangeError} At construction for an invalid retry policy
   * @since 0.14.0
   */
  consumerRetry?: false | ConsumerRetryOptions;

  /**
   * Pre-existing topic for terminal deliveries; absent, retries have no platform limit.
   * @returns The configured dead-letter topic
   * @throws {RangeError} When isRetryable is configured without a target
   * @since 0.14.0
   */
  deadLetterTopic?: string;

  /**
   * How many handlers one subscription runs at once, default 32. As many messages are held in this
   * process, or `maxSize` for a batch subscription when that is larger. Order per ordering key is
   * kept.
   * @throws {RangeError} At construction when it is not a whole number from 1 to 10,000
   * @since 0.15.0
   */
  concurrency?: number;

  /**
   * Publish bound in ms, default 15000; 0 disables it, except for the terminal dead-letter forward,
   * which is always bounded at 15000 (0.14.0). A timeout may still deliver. @since 0.10.0
   */
  publishTimeoutMs?: number;

  broker: 'pubsub';
  /** Injected transport (bypasses lazy SDK load). Required for this arm. */
  client: import('../brokers/pubsub-broker.ts').IPubSubTransport;
  /** GCP project ID. Optional when {@link client} is injected. */
  projectId?: string;
  /** Service-account credentials. Optional when {@link client} is injected. */
  credentials?: unknown;
  /**
   * Not accepted with an injected {@link client}: the broker creates
   * subscriptions through the injected transport, so it cannot switch ordering
   * on. Pass `enableMessageOrdering` to `adaptPubSubModule` when building the
   * transport instead.
   */
  enableMessageOrdering?: never;
  defaultQueue?: string;
  replyTopic?: string;
}

/**
 * GCP Pub/Sub arm — production variant.
 *
 * Requires {@link projectId} and does NOT accept an injected {@link client}.
 *
 * @since 0.1.0
 */
export interface PubSubMessagingOptionsProduction extends MessagingCommonOptions {
  /**
   * Consumer retry policy, enabled by default; false restores immediate negative settlement.
   * @returns The configured handler retry policy
   * @throws {RangeError} At construction for an invalid retry policy
   * @since 0.14.0
   */
  consumerRetry?: false | ConsumerRetryOptions;

  /**
   * Pre-existing topic for terminal deliveries; absent, retries have no platform limit.
   * @returns The configured dead-letter topic
   * @throws {RangeError} When isRetryable is configured without a target
   * @since 0.14.0
   */
  deadLetterTopic?: string;

  /**
   * How many handlers one subscription runs at once, default 32. As many messages are held in this
   * process, or `maxSize` for a batch subscription when that is larger. Order per ordering key is
   * kept.
   * @throws {RangeError} At construction when it is not a whole number from 1 to 10,000
   * @since 0.15.0
   */
  concurrency?: number;

  /**
   * Publish bound in ms, default 15000; 0 disables it, except for the terminal dead-letter forward,
   * which is always bounded at 15000 (0.14.0). A timeout may still deliver. @since 0.10.0
   */
  publishTimeoutMs?: number;

  broker: 'pubsub';
  /** GCP project ID. Required for production. */
  projectId: string;
  /** Service-account credentials (object or key path). SDK ADC is used when omitted. */
  credentials?: unknown;
  /**
   * Create the transport's own subscriptions with message ordering enabled
   * (default `false`), required before a native `orderingKey` is delivered in
   * order. Fixed at subscription creation and it costs throughput, so it is
   * opt-in (M106 §3.5).
   */
  enableMessageOrdering?: boolean;
  /** Mutually exclusive with production arm — use {@link PubSubMessagingOptionsInjected} instead. */
  client?: never;
  defaultQueue?: string;
  replyTopic?: string;
}

/**
 * GCP Pub/Sub options — exclusive union of injected and production arms.
 *
 * @since 0.1.0
 */
export type PubSubMessagingOptions =
  PubSubMessagingOptionsInjected | PubSubMessagingOptionsProduction;

/**
 * Azure Service Bus SDK retry budget for the data client (M90b / X28-6).
 *
 * Shape mirrors `@azure/service-bus`'s `RetryOptions`: `maxRetries`,
 * `retryDelayInMs`, `maxRetryDelayInMs`, `mode`, and `timeoutInMs`. It is
 * passed ONLY to `ServiceBusClient` — never to the administration client,
 * whose pipeline options are a different contract. Omission preserves the
 * Azure SDK default; `maxRetries: 0` is the documented short retry budget
 * for a deployment that must fail fast toward a dead broker rather than
 * hold a request for the 90 s default chain.
 *
 * @since 0.5.0
 */
export interface ServiceBusRetryOptions {
  /**
   * Maximum number of retry attempts before an operation fails.
   * The SDK default is `3`; `0` disables retries entirely.
   */
  readonly maxRetries?: number;
  /** Delay before the first retry, in milliseconds. The SDK default is `30000`. */
  readonly retryDelayInMs?: number;
  /** Ceiling the exponential backoff grows to, in milliseconds. The SDK default is `90000`. */
  readonly maxRetryDelayInMs?: number;
  /**
   * Backoff curve. Translated to the SDK's numeric `RetryMode` before
   * `ServiceBusClient` is constructed (the SDK compares the value with
   * `===` against its enum). The SDK default when omitted is `'fixed'`.
   */
  readonly mode?: 'fixed' | 'exponential';
  /** Whole-operation timeout, in milliseconds. The SDK default is `60000`. */
  readonly timeoutInMs?: number;
}

/**
 * Azure Service Bus arm — injected transport variant.
 *
 * When {@link client} is provided, production credentials are not required.
 *
 * @since 0.1.0
 */
export interface ServiceBusMessagingOptionsInjected extends MessagingCommonOptions {
  /** Whole publish bound in ms, default 15000; 0 disables it. @since 0.14.0 */
  publishTimeoutMs?: number;
  /** Application receive concurrency, integer 1–1000, default 1. @since 0.14.0 */
  maxConcurrentCalls?: number;
  /**
   * Consumer retry policy, enabled by default; false restores immediate negative settlement.
   * @returns The configured handler retry policy
   * @throws {RangeError} At construction for an invalid retry policy
   * @since 0.14.0
   */
  consumerRetry?: false | ConsumerRetryOptions;

  broker: 'service-bus';
  /** Injected transport (bypasses lazy SDK load). Required for this arm. */
  client: import('../brokers/service-bus-broker.ts').IServiceBusTransport;
  /** Connection string. Optional when {@link client} is injected. */
  connectionString?: string;
  adminConnectionString?: string;
  defaultQueue?: string;
  replyTopic?: string;
}

/**
 * Azure Service Bus arm — production variant.
 *
 * Requires {@link connectionString} and does NOT accept an injected {@link client}.
 *
 * @since 0.1.0
 */
export interface ServiceBusMessagingOptionsProduction extends MessagingCommonOptions {
  /** Whole publish bound in ms, default 15000; 0 disables it. @since 0.14.0 */
  publishTimeoutMs?: number;
  /** Application receive concurrency, integer 1–1000, default 1. @since 0.14.0 */
  maxConcurrentCalls?: number;
  /**
   * Consumer retry policy, enabled by default; false restores immediate negative settlement.
   * @returns The configured handler retry policy
   * @throws {RangeError} At construction for an invalid retry policy
   * @since 0.14.0
   */
  consumerRetry?: false | ConsumerRetryOptions;

  broker: 'service-bus';
  /** Connection string for the Service Bus namespace. Required for production. */
  connectionString: string;
  /** Connection string for the administration client. Defaults to {@link connectionString}. */
  adminConnectionString?: string;
  /** Mutually exclusive with production arm — use {@link ServiceBusMessagingOptionsInjected} instead. */
  client?: never;
  defaultQueue?: string;
  replyTopic?: string;
  /**
   * SDK retry budget for the data client (M90b / X28-6). Optional on the
   * production arm only — an injected transport owns its own client and its
   * retry configuration. Omitted preserves the Azure SDK default.
   *
   * @since 0.5.0
   */
  retryOptions?: ServiceBusRetryOptions;
}

/**
 * Azure Service Bus options — exclusive union of injected and production arms.
 *
 * @since 0.1.0
 */
export type ServiceBusMessagingOptions =
  ServiceBusMessagingOptionsInjected | ServiceBusMessagingOptionsProduction;

/**
 * Custom (inject-any-broker) arm.
 *
 * @since 0.1.0
 */
export interface CustomMessagingOptions extends MessagingCommonOptions {
  broker: 'custom';
  instance: ICustomMessageBroker;
}

/**
 * A custom broker with an optional framework trace-header channel.
 *
 * `disconnect()` is also called when `connect()` failed, and when the
 * application stops while `connect()` still runs; if that connects after all,
 * it is called once more.
 *
 * @since 0.14.1
 */
export interface ICustomMessageBroker extends IMessageBroker {
  /**
   * Carries framework headers to MessageMetadata.headers on delivery.
   * @param topic - Destination topic
   * @param message - Message payload
   * @param headers - Framework-owned trace headers
   * @param options - Validated caller options
   * @returns Publish completion
   * @throws On transport failure
   * @since 0.14.0
   */
  publishWithHeaders?<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void>;
  /**
   * Carries framework headers with a request.
   * @param topic - Request topic
   * @param request - Request payload
   * @param headers - Framework-owned trace headers
   * @param options - Reply timeout
   * @returns The correlated reply
   * @throws On timeout, responder failure or transport failure
   * @since 0.14.0
   */
  requestWithHeaders?<TReq, TRes>(
    topic: string,
    request: TReq,
    headers: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<TRes>;
  /**
   * Stops taking new messages and waits for running handlers. Called once when
   * the application stops, before `disconnect()`; publishing must keep working.
   * @param timeoutMs - The longest wait; `0` means do not wait
   * @returns Resolves when no handler is running, or the bound has passed
   * @throws A rejection is logged and does not hold up the stop
   * @since 0.15.0
   */
  drain?(timeoutMs: number): Promise<void>;
}

/**
 * Discriminated union of all broker option arms.
 *
 * The memory arm's `broker` is optional so that `{}` and `undefined` satisfy
 * the union, keeping the factory's own `= {}` default and every bare call
 * (`MessagingPlugin()`, `MessagingPlugin({})`) valid.
 *
 * @since 0.1.0
 */
export type MessagingPluginOptions =
  | MemoryMessagingOptions
  | RedisStreamsMessagingOptions
  | RabbitMqMessagingOptions
  | NatsMessagingOptions
  | KafkaMessagingOptions
  | PubSubMessagingOptions
  | ServiceBusMessagingOptions
  | CustomMessagingOptions;

/**
 * Redis-specific options (internal use).
 *
 * @since 0.1.0
 */
export interface RedisStreamsOptions {
  /**
   * Publish acknowledgement bound in ms, from 0 through 2147483647.
   * Zero disables the bound; an expired publish may still be delivered.
   * Consumer reads are unaffected.
   * @defaultValue 15000
   * @since 0.11.0
   */
  publishTimeoutMs?: number;
  /** Shared retry shape used by the Redis plugin arm. */
  consumerRetry?: RedisStreamsMessagingOptions['consumerRetry'];
  /** Reclaim interval; see RedisStreamsMessagingOptions. */
  reclaimIntervalMs?: number;
  /** Approximate dead-letter retention; see RedisStreamsMessagingOptions. */
  deadLetterMaxLen?: number;
  /** Foreign idle-consumer sweep threshold; see RedisStreamsMessagingOptions. */
  consumerIdleSweepMs?: number;
  /** Redis connection URL. */
  url?: string;
  /** Injected Redis client; see RedisStreamsMessagingOptions for who closes it. */
  client?: IRedisStreamsClient;
  /** Remove handled messages; see RedisStreamsMessagingOptions. */
  trimHandled?: boolean;
  /** Most messages a stream keeps; see RedisStreamsMessagingOptions. */
  maxStreamLength?: number;
  /** Default consumer group name. */
  defaultQueue?: string;
  /** Poll interval in milliseconds; see RedisStreamsMessagingOptions. */
  pollIntervalMs?: number;
  /** How long a read waits, in milliseconds; see RedisStreamsMessagingOptions. */
  blockSizeMs?: number;
  /**
   * Optional logger. An outage of a subscription's connection goes to `warn`
   * (`error` when absent) and its end to `info`.
   */
  logger?: {
    error: (msg: string) => void;
    warn?: (msg: string) => void;
    info?: (msg: string) => void;
  };
  /**
   * Receives the connection errors (`'error'` events) of the client the broker
   * uses, instead of `ioredis` printing each reconnect failure to the console.
   * Since 0.12.0 it is attached to an injected `client` too, and detached
   * again on disconnect. `MessagingPlugin` supplies one backed by its logger.
   *
   * @since 0.9.0
   */
  connectionErrorReporter?: ConnectionErrorReporter;
}

/**
 * RabbitMQ-specific options (internal use).
 *
 * @since 0.1.0
 */
export interface RabbitMqOptions {
  /** Durable group retry policy. See RabbitMqMessagingOptions. @since 0.9.0 */
  consumerRetry?: false | ConsumerRetryOptions;
  /** Dead queue retention cap, default 10000. @since 0.9.0 */
  deadLetterMaxLength?: number;
  /** Per-consumer delivery limit, default 32. @since 0.9.0 */
  prefetch?: number;
  /** RabbitMQ connection URL. */
  url?: string;
  /** Injected AMQP connection. */
  client?: IAmqpConnection;
  /** Exchange name (default: 'messaging'). */
  exchangeName?: string;
  /** Default consumer group/queue name. */
  defaultQueue?: string;
  /**
   * Mark every published message persistent (default `true`). See
   * {@linkcode RabbitMqMessagingOptions.persistentMessages}.
   */
  persistentMessages?: boolean;
  /**
   * Bound on one publish, including its confirm, in ms (default `15000`, `0`
   * unbounded). See {@linkcode RabbitMqMessagingOptions.publishTimeoutMs}.
   */
  publishTimeoutMs?: number;
  /** Optional logger for error reporting; `warn` is used when present. */
  logger?: {
    error: (msg: string) => void;
    warn?: (msg: string) => void;
    info?: (msg: string) => void;
  };
}

/**
 * NATS-specific options (internal use).
 *
 * @since 0.1.0
 */
export interface NatsOptions {
  /**
   * What happens to a message whose handler fails; on by default. Five
   * attempts, with 1, 5, 30 and 120 seconds between them, then a copy under
   * `_setu_dead.<stream>.<subject>.<consumer>`. A stream the broker creates
   * captures that subject; an existing one needs `_setu_dead.<stream>.>` added,
   * and until then the message is delivered again at the last delay.
   *
   * `false` retries for ever at the last delay and keeps no copy. Not applied
   * to `fanOut` subscriptions.
   *
   * @throws {RangeError} At construction for an invalid retry policy
   * @since 0.15.0
   */
  consumerRetry?: false | ConsumerRetryOptions;
  /**
   * How many handlers one subscription runs at once, a whole number from 1 to
   * 10000. Messages above it wait in this process. A batch subscription handles
   * one batch at a time.
   *
   * @defaultValue 32
   * @throws {RangeError} At construction for a number out of range
   * @since 0.15.0
   */
  concurrency?: number;

  /**
   * Publish acknowledgement bound in ms, from 0 through 2147483647.
   * Zero disables the bound; an expired publish may still be delivered.
   * Consumer reads are unaffected.
   * @defaultValue 15000
   * @since 0.11.0
   */
  publishTimeoutMs?: number;
  /**
   * Lazy connection reconnect policy. Defaults: maxAttempts -1 (forever), waitMs 2000.
   * maxAttempts must be an integer >= -1; waitMs an integer 1–2147483647.
   * Invalid values throw RangeError at construction; an injected client with this option
   * throws TypeError. Exhausting a finite budget closes the connection and health stays down.
   * @since 0.10.0
   */
  reconnect?: { maxAttempts?: number; waitMs?: number };

  /**
   * Address of the NATS server. Do not put a user name, password or token in
   * it: the client does not sign in with them. Open such a connection yourself
   * and pass it as `client`.
   */
  url?: string;
  /** Injected NATS connection. */
  client?: INatsConnection;
  /** Factory for NATS headers when an application injects the connection. */
  headersFactory?: () => INatsHeaders;
  /** JetStream stream name (default: 'MESSAGING'). */
  streamName?: string;
  /**
   * Subjects the broker may create the stream with when it is absent (X28-2).
   * No default: with the stream absent and this unset, `connect()` throws
   * `JetStreamStreamError` naming both remedies. See
   * {@linkcode NatsMessagingOptions.streamSubjects} for the full behavior.
   *
   * @since 0.5.0
   */
  streamSubjects?: readonly string[];
  /**
   * Shared queue-less group prefix; the group is `<defaultQueue>.<topic>`.
   * A newly created group starts at new messages; later subscribers resume it.
   * @defaultValue 'messaging-consumers'
   */
  defaultQueue?: string;
  /** Optional logger for error reporting. */
  logger?: {
    error: (msg: string) => void;
    warn?: (msg: string) => void;
    info?: (msg: string) => void;
  };
}

/** Public members used from NATS `MsgHdrs`. */
export interface INatsHeaders {
  /** Stores one header value. */
  set(key: string, value: string): void;
  /** Reads one header value. */
  get(key: string): string | undefined;
  /** Lists the header names. */
  keys(): Iterable<string>;
}

/**
 * Kafka-specific options (internal use).
 *
 * @since 0.1.0
 */
export interface KafkaOptions {
  /**
   * What happens to a message whose handler fails; on by default. Five
   * attempts, with 1, 5, 30 and 120 seconds between them, then a copy in the
   * topic `<topic>.dead.<group>`. That topic must exist, or
   * `auto.create.topics.enable` must be on: without it the message holds its
   * partition and the broker reports down.
   *
   * Only the failing partition waits. `false` retries for ever at the last
   * delay and keeps no copy. Not applied to `fanOut` subscriptions.
   *
   * @throws {RangeError} At construction for an invalid retry policy
   * @since 0.15.0
   */
  consumerRetry?: false | ConsumerRetryOptions;

  /** Publish bound in ms, default 15000; 0 disables it. A timeout may still deliver. @since 0.10.0 */
  publishTimeoutMs?: number;

  /** Kafka bootstrap brokers. */
  brokers?: readonly string[];
  /** Injected Kafka factory. */
  client?: IKafkaFactory;
  /** Kafka client ID (default: 'messaging-client'). */
  clientId?: string;
  /** Default consumer group name. */
  defaultQueue?: string;
  /**
   * Retry budget (M101b). The fields that are set go to `new Kafka({ retry })`,
   * where kafkajs uses them for its own retries; and the broker reads them to retry a
   * subscription whose topic the Kafka broker reports unknown.
   *
   * kafkajs does not retry `UNKNOWN_TOPIC_OR_PARTITION` (its metadata retrier
   * gives up on every error but `LEADER_NOT_AVAILABLE`), and a KRaft broker
   * with `auto.create.topics.enable` answers exactly that to the request that
   * creates the topic — measured on Kafka 4.0, the next attempt succeeds. So
   * `subscribe()` retries that one error with exponential backoff: `retries`
   * attempts after the first, waiting `initialRetryTime` and growing by
   * `multiplier` up to `maxRetryTime` — kafkajs's defaults, 5 / 300 ms / 2 /
   * 30 s, about 9 s in all. A topic still unknown after that rejects with
   * `KafkaTopicUnavailableError`; `retries: 0` names it at once. Every field
   * is validated at construction, `factor` (kafkajs's jitter) included, held
   * to [0, 1]. The forwarding to kafkajs is skipped when
   * {@link client} is injected (the application built that `Kafka`); the
   * subscribe retry applies either way.
   */
  retry?: {
    /** Maximum wait between retries, in ms (kafkajs default 30000). */
    maxRetryTime?: number;
    /** Initial wait, in ms (kafkajs default 300). */
    initialRetryTime?: number;
    /** Randomization factor, between 0 and 1 (kafkajs default 0.2). */
    factor?: number;
    /** Exponential growth factor (kafkajs default 2). */
    multiplier?: number;
    /** Maximum number of retries (kafkajs default 5). */
    retries?: number;
  };
  /**
   * Topic every request-reply response is published to and read back from.
   *
   * Kafka topics are durable cluster resources and this broker creates none, so
   * the topic must already exist (or `auto.create.topics.enable` must be on).
   * The same holds for every SUBSCRIBED topic: on a broker that does not
   * auto-create, subscribing a topic that does not exist makes `subscribe()`
   * (and so `start()` for a declared subscription) reject, once the
   * {@link retry} budget is spent, with `KafkaTopicUnavailableError` naming
   * the topic and the consumer group.
   * Each broker instance reads it under its own consumer group, so every
   * instance sees every reply and discards those it did not originate — give a
   * high-traffic service its own reply topic to bound that fan-out.
   *
   * @defaultValue `'messaging.replies'`
   */
  replyTopic?: string;
  /**
   * Optional logger. Reads a consumer whose `consumer.run()` rejects —
   * kafkajs's crash handler rethrows a disconnect that fails — which would
   * otherwise be an unhandled rejection.
   * Fresh-group initialization failures use `warn` when supplied, else `error`,
   * and name the topic and group. The subscription remains active.
   */
  logger?: {
    error: (msg: string) => void;
    warn?: (msg: string) => void;
    info?: (msg: string) => void;
  };
}

/**
 * Options for the EventsMessagingBridge factory.
 *
 * @since 0.1.0
 */
export interface EventsMessagingBridgeOptions {
  /**
   * The event types to forward to the messaging broker.
   */
  eventTypes: readonly string[];

  /**
   * The capability token for the messaging broker to use.
   *
   * @defaultValue `CAPABILITIES.MESSAGING` (`'messaging'`)
   */
  token?: string;

  /**
   * Function to map event types to broker topics.
   *
   * @defaultValue Identity function (event type becomes topic)
   */
  topicMapping?: (eventType: string) => string;

  /**
   * Custom error handler for publish failures.
   *
   * @defaultValue Logs via optional logger, then swallows
   */
  errorHandler?: (error: unknown, eventType: string) => void;
}

// ─── Transactional outbox (M107) ───────────────────────────────────────────────

/**
 * One outbox store: an {@linkcode IOutboxStore} instance, or a
 * {@linkcode RegistryFactory} producing one (for example
 * `createDatabaseOutboxStore()` from `@setu-ts/database-plugin`), resolved in
 * the plugin's `onInit`.
 *
 * @since 0.9.0
 */
export type OutboxStoreEntry = IOutboxStore | RegistryFactory<IOutboxStore>;

/**
 * The outbox relay's schedule, budgets and failure policy (M107 §3.6–§3.8).
 *
 * Every numeric option must be a finite integer in its range, and
 * `publishTimeoutMs + 2 * storeTimeoutMs` must be less than `sweepDeadlineMs`;
 * a violation is refused at construction, naming the option.
 *
 * @since 0.9.0
 */
export interface OutboxRelayOptions {
  /**
   * Register the relay on `CAPABILITIES.SCHEDULER` at `onInit`. Set `false` on
   * Cloudflare Workers and call `outbox.sweep()` from a Cron Trigger.
   * Default `true`.
   */
  readonly schedule?: boolean;
  /** Milliseconds between scheduled sweeps. Default `1000`. */
  readonly intervalMs?: number;
  /** Rows read per `scanPending` page. Default `100`. */
  readonly pageSize?: number;
  /** Rows examined per sweep, skips included. Default `1000`. */
  readonly scanLimit?: number;
  /** Publishes and poison transitions per sweep. Default `100`. */
  readonly publishLimit?: number;
  /** Failed keys read at lap start; a full answer caps the lap. Default `1000`. */
  readonly maxFailedScan?: number;
  /** Publish attempts before a row becomes `failed`. Default `10`. */
  readonly maxAttempts?: number;
  /** First retry delay; doubled per attempt. Default `1000`. */
  readonly baseBackoffMs?: number;
  /** Retry delay ceiling. Default `300000`. */
  readonly maxBackoffMs?: number;
  /**
   * One deadline over the whole sweep, measured on the monotonic clock.
   * Default `30000`. Must be greater than publishTimeoutMs + 2 * storeTimeoutMs.
   * Rows start while the remaining budget covers that reserve: the first
   * `15000` ms with default options. EXCEPT that the status write settling an
   * already-invoked publish runs to its own `storeTimeoutMs` even when a pause
   * has exhausted the budget: a sweep that overran by a pause can outlive this
   * deadline by at most one `storeTimeoutMs`, and the shutdown drain that waits
   * for it is bounded by the same amount.
   */
  readonly sweepDeadlineMs?: number;
  /** Bound on one publish. Default `5000`. */
  readonly publishTimeoutMs?: number;
  /** Bound on one store call. Default `5000`. */
  readonly storeTimeoutMs?: number;
  /**
   * Row lease in ms, integer 1–3600000. Default `30000`. Must cover
   * publishTimeoutMs + 2 * storeTimeoutMs + maxClockSkewMs.
   * @since 0.9.0
   */
  readonly claimLeaseMs?: number;
  /**
   * Assumed maximum wall-clock disagreement in ms, integer 0–60000. Default
   * `5000`. Zero assumes perfectly agreeing clocks and is unsafe across hosts.
   * @since 0.9.0
   */
  readonly maxClockSkewMs?: number;
}

/**
 * Thresholds for the outbox health indicator (M107 §3.11).
 *
 * @since 0.9.0
 */
export interface OutboxHealthOptions {
  /** The oldest pending row's age that degrades health. Default `60000`. */
  readonly degradedAfterMs?: number;
  /** How long any observed relay overlap degrades health. Default `600000`. */
  readonly overlapWindowMs?: number;
}

/**
 * Options shared by both store forms of {@linkcode OutboxOptions}.
 *
 * @since 0.9.0
 */
export interface OutboxCommonOptions {
  /** Largest serialized envelope `write` accepts, in UTF-8 bytes. Default `262144`. */
  readonly maxEnvelopeBytes?: number;
  /**
   * Receives the promise of a sweep `dispatch()` requests. Default: detached,
   * with a rejection logged. On Cloudflare Workers pass `waitUntil`.
   */
  readonly background?: (promise: Promise<unknown>) => void;
  /** The relay schedule, budgets and failure policy. */
  readonly relay?: OutboxRelayOptions;
  /** Health thresholds. */
  readonly health?: OutboxHealthOptions;
  /**
   * How long `sent` and `discarded` rows are kept. Default 7 days. `0` deletes
   * a row at mark-sent, which also disables overlap detection.
   */
  readonly retainSentMs?: number;
  /** Rows deleted per status per purge run. Default `100`. */
  readonly purgeBatch?: number;
  /** Milliseconds between purge runs. Default `60000`. */
  readonly purgeIntervalMs?: number;
}

/**
 * The outbox option arm: ONE store (column isolation — the tenant, when any,
 * is recorded in the row), or per-tenant `stores` (database per tenant).
 * Supplying both is a compile error.
 *
 * @since 0.9.0
 */
export type OutboxOptions = OutboxCommonOptions &
  (
    | {
        /** The one store every write and the relay use. */
        readonly store: OutboxStoreEntry;
        readonly stores?: never;
      }
    | {
        /** A store per tenant id, selected by the `tenantId` a call names. */
        readonly stores: Readonly<Record<string, OutboxStoreEntry>>;
        readonly store?: never;
      }
  );

/**
 * The optional input of {@linkcode IOutbox.write}.
 *
 * @since 0.9.0
 */
export interface OutboxWriteInput {
  /** Causal metadata, as for `publishIntegrationEvent`. */
  readonly metadata?: IntegrationEventMetadata;
  /**
   * Publish options, resolved with the same precedence as
   * `publishIntegrationEvent`: the caller's `orderingKey` beats the
   * definition's selector, and `deduplicationId` defaults to the envelope id.
   * A `delayMs` above 0 is refused with a
   * `ScheduledDeliveryUnsupportedError` naming `outbox`: a future-dated row
   * blocks its ordering key (M149 D7).
   */
  readonly options?: PublishOptions;
  /**
   * The tenant the row belongs to. Recorded in the row with a single store;
   * selects the store (and is required) with per-tenant `stores`.
   */
  readonly tenantId?: string;
}

/**
 * The result of one sweep.
 *
 * @since 0.9.0
 */
export interface OutboxSweepResult {
  /** What requested the sweep. */
  readonly origin: 'scheduled' | 'dispatch';
  /** Rows examined, skips included. */
  readonly scanned: number;
  /** Rows published and marked sent. */
  readonly published: number;
  /** Publish failures recorded. */
  readonly failures: number;
  /** Rows made `failed` (attempts exhausted, or undecodable). */
  readonly poisoned: number;
  /**
   * Why the sweep ended: every store's lap reached its end (`complete`), a
   * budget ran out, a store call rejected (`store-failure`), the outbox is
   * closing, or the broker was unreachable (`broker-unavailable`).
   *
   * `broker-unavailable` means a publish failed while the broker was
   * unreachable: the row keeps its attempt count and stays `pending`, and no
   * further row is published in that sweep. A `dispatch` sweep that ends this
   * way queues no follow-up.
   */
  readonly endedBy:
    | 'complete'
    | 'scan-limit'
    | 'publish-limit'
    | 'deadline'
    | 'store-failure'
    | 'closing'
    | 'broker-unavailable';
}

/**
 * The transactional outbox, registered under `CAPABILITIES.OUTBOX`
 * (`outbox.<name>` for a named messaging instance).
 *
 * **The promise.** At-least-once delivery of every committed row. At most one
 * relay holds a row's claim, provided relays' wall clocks agree within
 * `relay.maxClockSkewMs`. A relay starts publishing only while its claim has
 * room for the publish, status write and skew. Per-key order among first
 * publishes across any number of relays assumes rows commit in write order
 * and writers' clocks agree. Delivery order is the broker's; consumers compare
 * `aggregateVersion`. A pause after the fence check or a publish the broker
 * accepts after abandonment can cause repeats, including out of order. Never
 * exactly once: repeats carry the same envelope and de-duplication id.
 *
 * @since 0.9.0
 */
export interface IOutbox {
  /**
   * Writes an integration event as an outbox row inside the caller's
   * transaction, through the unit of work the caller's `transaction(...)`
   * handed it. Every refusal is a rejected promise, so the business write
   * rolls back with it.
   *
   * **Caller obligation:** the selected store must read the database `scope`
   * belongs to. A per-tenant store for another tenant, or a store bound to
   * another `database.<name>`, receives a row its relay never sees.
   *
   * @param scope - The caller's unit of work
   * @param definition - The integration-event contract
   * @param payload - The event payload
   * @param input - Metadata, publish options and tenant
   * @returns The envelope id
   * @throws {TypeError} As a rejected promise when `scope` is the database
   *   service rather than a unit of work — the service's repository writes
   *   outside the caller's transaction
   */
  write<T>(
    scope: IOutboxWriteScope,
    definition: IntegrationEventDefinition<T>,
    payload: T,
    input?: OutboxWriteInput,
  ): Promise<string>;

  /**
   * Requests a sweep without waiting for it — call it after the transaction
   * resolves. Coalesced: at most one sweep runs and one follow-up waits. Never
   * throws; a no-op once the outbox is closing.
   */
  dispatch(): void;

  /**
   * Runs (or joins) a sweep and resolves with its result.
   *
   * @returns The sweep result
   */
  sweep(): Promise<OutboxSweepResult>;

  /**
   * Deletes `sent` and `discarded` rows older than `retainSentMs`, at most
   * `purgeBatch` per status per store. One deadline, `relay.sweepDeadlineMs`,
   * bounds the whole run across every store; a store call still running at
   * the deadline rejects the purge, and rows already deleted stay deleted.
   *
   * @returns The number of rows deleted
   */
  purge(): Promise<number>;

  /**
   * Releases a `failed` row: `retry` returns it to `pending`; `discard`
   * settles it without publishing. Takes effect for the relay at its next lap.
   * An operator capability: the application gates the route that calls it.
   *
   * @param id - The row (envelope) id
   * @param action - `retry` or `discard`
   * @param options - The tenant, required with per-tenant `stores`
   */
  release(
    id: string,
    action: 'retry' | 'discard',
    options?: { readonly tenantId?: string },
  ): Promise<void>;

  /**
   * Releases every `failed` row: `retry` returns each to `pending`; `discard`
   * settles each without publishing. The action, not-ready and tenant rules
   * are the same as {@linkcode release}. Takes effect for the relay at its next
   * lap. An operator capability: the application gates the route that calls it.
   *
   * @param action - `retry` or `discard`
   * @param options - The tenant, required with per-tenant `stores`
   * @returns The number of rows released
   * @throws {OutboxReleaseFailedUnsupportedError} As a rejected promise when the
   *   selected store does not implement `releaseFailed`
   * @since 0.15.0
   */
  releaseFailed(
    action: 'retry' | 'discard',
    options?: { readonly tenantId?: string },
  ): Promise<number>;
}

/**
 * One inbox store: an {@linkcode IInboxStore} instance, or a
 * {@linkcode RegistryFactory} producing one (for example
 * `createDatabaseInboxStore()` from `@setu-ts/database-plugin`), resolved in
 * the plugin's `onInit`.
 *
 * @since 0.9.0
 */
export type InboxStoreEntry = IInboxStore | RegistryFactory<IInboxStore>;

/**
 * The inbox's retention purge schedule (M108 §3.11).
 *
 * @since 0.9.0
 */
export interface InboxPurgeOptions {
  /**
   * Register the purge on `CAPABILITIES.SCHEDULER` at `onInit`. Set `false` on
   * Cloudflare Workers and call `inbox.purge()` from a Cron Trigger. Default
   * `true`.
   */
  readonly schedule?: boolean;
  /** Milliseconds between purge runs. Default `60000`. */
  readonly intervalMs?: number;
  /** Rows deleted per status per purge run, 1–100 000. Default `100`. */
  readonly batch?: number;
}

/**
 * The inbox option arm (M108 §3.11). Every numeric option must be a finite
 * integer in its range; a violation is refused at construction, naming the
 * option.
 *
 * @since 0.9.0
 */
export interface InboxOptions {
  /** The store every inbox subscription records deliveries through. */
  readonly store: InboxStoreEntry;
  /**
   * Park a delivery after this many handler failures (1–1000), acknowledging
   * it so a Kafka partition or a NATS consumer is no longer blocked. Absent
   * (the default), a failure is rethrown and the broker's own retry budget
   * applies — RabbitMQ and Redis Streams retry and dead-letter, while NATS
   * redelivers without limit and Kafka blocks the partition, so set it there.
   * On RabbitMQ and Redis Streams both budgets apply and the smaller wins:
   * keep it below `consumerRetry.maxAttempts` (or disable `consumerRetry`),
   * because two failures at once can count as one, or the broker dead-letters before the inbox parks.
   */
  readonly maxAttempts?: number;
  /**
   * How long a marker is kept, in milliseconds (at least 60 000). A
   * redelivery older than this is processed again, so it must exceed the
   * broker's redelivery window plus the outbox's re-send window. Default 7
   * days. Parked markers are purged by the same window, envelope included:
   * release or discard a parked delivery before it ages out.
   */
  readonly retainMs?: number;
  /**
   * Bound on every store call the inbox makes except the handler's own
   * transaction, in milliseconds. Default `5000`.
   */
  readonly storeTimeoutMs?: number;
  /**
   * Largest envelope, in UTF-8 bytes, stored on a parked marker for
   * `release('retry')`; a larger one is parked without it. `0` stores none.
   * Default `262144`.
   */
  readonly maxParkedEnvelopeBytes?: number;
  /** The retention purge schedule. */
  readonly purge?: InboxPurgeOptions;
}

/**
 * One parked delivery, as {@linkcode IInbox.parked} lists it — never with its
 * envelope.
 *
 * @since 0.9.0
 */
export interface ParkedInboxEntry {
  /** The marker id, for {@linkcode IInbox.release}. */
  readonly rowId: string;
  /** The consumer name. */
  readonly consumer: string;
  /** The subscription topic. */
  readonly topic: string;
  /** The envelope id, when it was stored (a valid publish id). */
  readonly envelopeId?: string;
  /** Handler failures recorded before the delivery was parked. */
  readonly attempts: number;
  /** Epoch milliseconds the delivery was parked. */
  readonly updatedAt: number;
  /** The last handler failure, one bounded line. */
  readonly lastError?: string;
}

/**
 * What {@linkcode IInbox.release} answers.
 *
 * @since 0.9.0
 */
export interface InboxReleaseResult {
  /** The topic the parked delivery arrived on. */
  readonly topic: string;
  /**
   * The parked envelope, parsed, for `retry` — absent for `discard`, and when
   * it was larger than `maxParkedEnvelopeBytes` or unreadable.
   */
  readonly envelope?: unknown;
}

/**
 * The consumer inbox, registered under `CAPABILITIES.INBOX`
 * (`inbox.<name>` for a named messaging instance).
 *
 * **The promise.** For one consumer name, the handler's writes through the
 * supplied unit of work are committed at most once per topic and envelope id while the
 * marker is retained; a delivery after the marker is purged is processed
 * again. Nothing is promised about effects outside that unit of work, about
 * two processes using one consumer name with different handlers, or about a
 * database other than the store's.
 *
 * The delivery path is internal; these are the operator's methods. Each is an
 * operator capability: the application gates any route that calls it.
 *
 * @since 0.9.0
 */
export interface IInbox {
  /**
   * Lists parked deliveries, never their envelopes.
   *
   * @param limit - At most this many, 1–1000. Default `100`
   * @returns The parked deliveries
   */
  parked(limit?: number): Promise<readonly ParkedInboxEntry[]>;

  /**
   * Releases a parked delivery. `retry` deletes the parked marker and answers
   * the stored envelope; re-publish it with `broker.publish(topic, envelope)`
   * — WITHOUT a `deduplicationId`, which NATS and Service Bus would use to
   * drop the re-publish — and the next delivery runs the handler. `discard`
   * keeps the marker as `discarded` with its envelope cleared, so redeliveries
   * stay skipped. The inbox never re-runs a handler itself: that would bypass
   * the messaging behaviour chain.
   *
   * @param rowId - A marker id from {@linkcode IInbox.parked}
   * @param action - `retry` or `discard`
   * @returns The topic, and for `retry` the envelope
   */
  release(rowId: string, action: 'retry' | 'discard'): Promise<InboxReleaseResult>;

  /**
   * Deletes rows of every status — processed, discarded and parked markers
   * and failure-count rows — last written before `retainMs` ago, at most
   * `purge.batch` per status per run. The table stays within the window only
   * while inflow per status stays below that rate.
   *
   * @returns The number of rows deleted
   */
  purge(): Promise<number>;
}

/** Standard capability bindings. @since 0.13.0 */
declare module '@setu-ts/common' {
  interface CapabilityServices {
    /** Bound plugin service. @since 0.13.0 */
    outbox: IOutbox;
    /** Bound plugin service. @since 0.13.0 */
    inbox: IInbox;
  }
}
