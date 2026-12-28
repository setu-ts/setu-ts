/**
 * Queue plugin interfaces and types.
 *
 * @module
 */

import type { Buffer } from 'node:buffer';
import type {
  ConnectionErrorReporter,
  IIngressBehavior,
  IJob,
  ProcessOptions,
  RegistryFactory,
} from '@setu-ts/common';
import type { QueueResultsOptions } from '../state/job-record.ts';

/**
 * Structural client type for Redis operations used by RedisQueue.
 *
 * Mirrors the IRedisStreamsClient pattern from messaging-plugin.
 * Intentionally not barrel-exported.
 */
export interface IRedisQueueClient {
  /** Add a member to a sorted set. */
  zadd(key: string, score: number, member: string): Promise<number>;
  /** Get members with scores in a range by score. */
  zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]>;
  /** Get at most `count` members with scores in a range by score, after `offset`. */
  zrangebyscore(
    key: string,
    min: number | string,
    max: number | string,
    limit: 'LIMIT',
    offset: number,
    count: number,
  ): Promise<string[]>;
  /** Remove members from a sorted set. */
  zrem(key: string, ...members: string[]): Promise<number>;
  /** Set a hash field. */
  hset(key: string, field: string, value: string): Promise<number>;
  /** Get a hash field. */
  hget(key: string, field: string): Promise<string | null>;
  /** Delete hash fields. */
  hdel(key: string, ...fields: string[]): Promise<number>;
  /** Delete a key. */
  del(...keys: string[]): Promise<number>;
  /**
   * Number of members in a sorted set. OPTIONAL so an existing injected fake
   * still type-checks; an adapter whose client omits it reports no depths
   * rather than reporting zero.
   *
   * @since 0.3.0
   */
  zcard?(key: string): Promise<number>;
  /**
   * Sets a key's time-to-live in seconds. OPTIONAL for the same reason as
   * {@link zcard}; without it a configured `deadLetterTtlMs` cannot be applied
   * and the retained payload keeps today's unbounded lifetime.
   *
   * @since 0.3.0
   */
  expire?(key: string, seconds: number): Promise<number>;
  /**
   * Runs a Lua script atomically (ioredis `eval(script, numKeys, ...keys,
   * ...args)`). OPTIONAL so an existing injected fake still type-checks. When
   * present, every multi-command transition (`enqueue`, `reserve`, `ack`,
   * `requeue`, dead-lettering, progress writes) runs as one script, so a
   * command timeout can leave it applied entirely or not at all. Without it
   * those transitions run as separate commands, and a command that times out
   * locally but is applied by the server afterwards can leave a job in
   * neither the ready nor the processing set. The client the adapter builds
   * itself always has it. Job records and the per-priority ready sets need
   * this member: without it no records are kept, and a priority above 0 is
   * refused.
   *
   * @since 0.9.0
   */
  eval?(script: string, numKeys: number, ...keysAndArgs: (string | number)[]): Promise<unknown>;
  /**
   * Sends a raw command. Clients without scripts use this for recurring schedules.
   * @since 0.15.0
   */
  call?(command: string, ...args: (string | number)[]): Promise<unknown>;
  /** Connect to Redis (optional). */
  connect?(): Promise<void>;
  /**
   * M70c: resolves when the connection is alive. Optional so a minimal injected
   * fake still type-checks; a client that omits it is *unknown*, not `false`.
   */
  ping?(): Promise<unknown>;
  /**
   * The driver's connection state (ioredis `status`; node-redis through
   * `fromNodeRedis` answers the same field). When it says the connection was
   * lost (`reconnecting`, `close`, `end`) the health probe answers `false`
   * without I/O: a stopped server's commands sit in ioredis's offline queue
   * and a ping would hang like a hung one, reading `up`/unknown (M131a V11-10).
   * `QueueService.add` also reads it before enqueueing, to decide a
   * lost-connection failure (X88-5). Absent, the probe pings as before.
   *
   * @since 0.12.0
   */
  readonly status?: string;
  /** Close the connection. */
  quit(): Promise<unknown>;
}

/**
 * Structural client type for AMQP connection used by RabbitMqQueue.
 *
 * Mirrors the IRedisQueueClient pattern. Intentionally not barrel-exported.
 */
export interface IAmqpQueueConnection {
  /** Create a channel. */
  createChannel(): Promise<IAmqpQueueChannel>;
  /**
   * Create a channel in publisher-confirm mode (optional). A real amqplib
   * connection always has it; when present every job publish waits for the
   * broker to accept it. A facade without it keeps a plain channel, and the
   * adapter reports once that its publishes are unconfirmed.
   *
   * @since 0.9.0
   */
  createConfirmChannel?(): Promise<IAmqpQueueChannel>;
  /**
   * M70c: registers a fault listener. The real amqplib connection exposes
   * `'error'`/`'close'`; the adapter sets a fault flag when either fires, which
   * `isHealthy` reads. Optional so a minimal fake still type-checks.
   *
   * @param event - The event name (`'error'` or `'close'`)
   * @param listener - Invoked when the event fires
   * @since 0.1.0
   */
  on?(event: string, listener: (err?: unknown) => void): void;
  /** Close the connection. */
  close(): Promise<void>;
}

/**
 * Structural client type for AMQP channel used by RabbitMqQueue.
 *
 * Intentionally not barrel-exported.
 */
export interface IAmqpQueueChannel {
  /** Assert a queue. */
  assertQueue(queue: string, options?: unknown): Promise<{ queue: string }>;
  /** Assert an exchange. @since 0.15.0 */
  assertExchange(exchange: string, type: string, options?: unknown): Promise<unknown>;
  /** Bind a queue to an exchange. @since 0.15.0 */
  bindQueue(queue: string, source: string, pattern: string): Promise<unknown>;
  /** Bind an exchange to an exchange. @since 0.15.0 */
  bindExchange(destination: string, source: string, pattern: string): Promise<unknown>;
  /** Read a queue's message count without declaring it. @since 0.15.0 */
  checkQueue(queue: string): Promise<{ messageCount: number }>;
  /** Reject one delivery and optionally return it to the queue. @since 0.15.0 */
  nack(message: unknown, allUpTo?: boolean, requeue?: boolean): void;
  /** Observe a channel event, including a returned mandatory publish. @since 0.15.0 */
  on(event: 'return' | 'error' | 'close', listener: (value: unknown) => void): unknown;
  /** Remove a channel event listener. @since 0.15.0 */
  off?(event: 'return' | 'error' | 'close', listener: (value: unknown) => void): unknown;
  /**
   * Publish a message. On a confirm channel `confirm` is called once the
   * broker has accepted (`null`) or refused (an error) the message.
   */
  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options?: unknown,
    confirm?: (err: unknown) => void,
  ): boolean;
  /** Get a message (polling). */
  get(queue: string, options?: unknown): Promise<IAmqpQueueMessage | false>;
  /** Acknowledge a message. */
  ack(message: unknown): void;
  /** Close the channel. */
  close(): Promise<void>;
}

/**
 * Structural type for an AMQP message returned by get().
 *
 * Intentionally not barrel-exported.
 */
export interface IAmqpQueueMessage {
  /** The message content (Buffer). */
  content: Buffer;
  /** Message fields. */
  fields: unknown;
  /** Message properties. */
  properties: unknown;
}

/**
 * A job stored in the queue adapter.
 *
 * Intentionally not barrel-exported.
 */
export interface StoredJob<T = unknown> {
  /** Job ID. */
  id: string;
  /** Job name. */
  name: string;
  /** Job payload. */
  data: T;
  /** Current attempt count. */
  attempts: number;
  /** Maximum attempts allowed. */
  maxAttempts: number;
  /** Timestamp when the job becomes available (ms since epoch). */
  availableAtMs: number;
  /**
   * Opaque token identifying THIS delivery, set by `reserve` on adapters whose
   * transport hands out a per-delivery claim (Redis mints a server sequence,
   * RabbitMQ uses runtime.uuid(), SQS uses the receipt handle). `runJob` passes it back on `ack`/`requeue`/`deadLetter` so the
   * adapter can reject a settle belonging to a superseded delivery.
   *
   * Adapters with no transport-level claim (memory, or Redis without eval) leave it
   * unset and ignore the argument; `runJob` then falls back to {@link id}.
   */
  claimToken?: string;
  /**
   * Transport headers, carried end to end so `IJob.headers` can be delivered:
   * `QueueService.add` copies them from `AddJobOptions`, the adapter persists
   * them, and `runJob` copies them back onto the delivered `IJob`.
   *
   * Persisted as part of the job rather than beside it, which is what makes
   * three of the four adapters need no change at all — memory spreads the job
   * object, redis and rabbitmq serialize it whole. Only SQS builds an explicit
   * envelope and therefore names the member itself.
   */
  headers?: Readonly<Record<string, string>>;
  /**
   * This job's position among due jobs: a whole number from 0 to 9, larger
   * first, `0` (absent) the default. `QueueService.add` copies it from
   * `AddJobOptions.priority`; the adapters order their ready structures by it.
   *
   * @since 0.14.0
   */
  priority?: number;
  /**
   * Each attempt's time limit in milliseconds, carried from
   * `AddJobOptions.timeoutMs` so the limit survives redelivery. Absent means
   * the processor's `ProcessOptions.timeoutMs` applies, or no limit.
   *
   * @since 0.14.0
   */
  timeoutMs?: number;
}

/**
 * The body of a recurring schedule stored in the queue adapter.
 *
 * Intentionally not barrel-exported.
 */
export interface StoredRecurring {
  /** Recurring job ID. */
  id: string;
  /** Job name. */
  name: string;
  /** Job payload. */
  data: unknown;
  /** Cron expression. */
  cron: string;
}

/**
 * Queue adapter type for plugin configuration.
 */
export type QueueAdapterType = 'memory' | 'redis' | 'rabbitmq' | 'sqs';

/**
 * Options for configuring the queue plugin.
 */
export interface QueuePluginOptions {
  /**
   * Retry delay for every adapter: a function or a finite non-negative number.
   * Omitted or undefined uses exponential backoff. A function receives the attempt
   * that just failed; results clamp to 0–2147483647. A throwing function or
   * non-finite result warns once and retries immediately.
   * @throws {RangeError} At QueuePlugin or QueueService construction for any other
   * supplied value, including null or an invalid number.
   * @since 0.14.0
   */
  retryDelayMs?: number | ((attempts: number) => number);
  /**
   * Keeps one stored record per job — its state, progress, result and
   * failure — readable with `IQueue.getJob`. Bounded: a result is kept only
   * when it round-trips as JSON within `maxBytes`; completed records are kept
   * `retainCompletedMs` (default 24 hours) and failed ones `retainFailedMs`
   * (default 7 days); the Memory adapter also keeps at most `maxRecords`
   * finished records per name (default 1000, oldest first out).
   *
   * `false` keeps no records and makes `getJob` reject with a
   * `JobStateUnavailableError`. Refused at construction on the adapters that
   * keep no store (RabbitMQ, SQS).
   *
   * @since 0.14.0
   */
  results?: QueueResultsOptions | false;
  /** Cached reachability policy; failed results share the same cache TTL. @since 0.14.0 */
  health?: {
    /** Cache TTL in integer ms, 0–2147483647, default 5000; 0 probes each read. @since 0.14.0 */
    probeCacheMs?: number;
    /** Probe bound in integer ms, 1–2147483647, default 2000. @since 0.14.0 */
    probeTimeoutMs?: number;
  };
  /**
   * Redis key namespace. Default `queue:`, or `queue@<name>:` when the plugin
   * has a `name` and no prefix is given. A given prefix is used as written,
   * also `queue:` itself beside a name. Non-empty, at most 128 characters,
   * without control characters — a name whose derived prefix breaks that is
   * refused when `QueuePlugin(...)` is called. Does not read the RabbitMQ
   * `prefix` option.
   * @since 0.10.0
   */
  keyPrefix?: string;
  /** Redis lease length in ms, default 30000; from 1000 to 2147483647.
   * Requires eval; otherwise inactive with one connection-error report.
   * Renewed every third of this duration. Redis 5+ required.
   * @since 0.10.0
   */
  visibilityTimeoutMs?: number;
  /** The adapter type to use (default 'memory'). */
  adapter?: QueueAdapterType;
  /**
   * Instance name for multi-instance support. On Redis and RabbitMQ it also
   * namespaces this instance's keys or queue names when no prefix is given:
   * `queue@<name>:` and `he.queue@<name>:`.
   */
  name?: string;
  /** Connection URL (used when adapter is 'redis' or 'rabbitmq'). */
  url?: string;
  /** Injected client (bypasses lazy import). */
  client?: IRedisQueueClient | IAmqpQueueConnection;
  /** Default max attempts for jobs: a whole number from 1 to 1000000 (default 3). */
  defaultMaxAttempts?: number;
  /** Poll interval for worker loop (default 1000ms). */
  pollIntervalMs?: number;
  /**
   * The longest `stop()` waits for running jobs before the adapter disconnects. A
   * whole number of milliseconds from 0 to 2147483647; `0` does not wait. Default 10000.
   * @since 0.14.0
   */
  drainTimeoutMs?: number;
  /**
   * Queue name prefix for RabbitMQ adapter. Default `he.queue`, or
   * `he.queue@<name>:` when the plugin has a `name` and no prefix is given; a
   * given prefix is used as written. Each job name has the queues
   * `<prefix>.<name>.ready` and `<prefix>.<name>.dead`; all names share the
   * delay exchanges and queues `<prefix>.delay.*`. A name is at most 255 UTF-8
   * bytes: a prefix over 235 bytes is refused when `QueuePlugin(...)` is
   * called, also when it was derived from the plugin's `name`, and a job name
   * that does not fit is refused before anything is sent.
   */
  prefix?: string;
  /**
   * Publish every job persistent (`delivery_mode` 2) — adapter `'rabbitmq'`
   * only. Default `true`.
   *
   * The adapter's ready/delay/dead queues are durable, and a durable queue
   * keeps only PERSISTENT messages across a broker restart: before 0.9.0 every
   * job was published transient, so a RabbitMQ restart silently discarded
   * every job not yet processed. `false` restores that behaviour.
   *
   * @since 0.9.0
   */
  persistentMessages?: boolean;
  /**
   * Bound on one job publish, in milliseconds — adapter `'rabbitmq'` only.
   * Default `15000`; `0` waits without a bound.
   *
   * A consumer's queue declarations before its first poll have the same bound;
   * those of the shared delay queues may take several, while they make progress.
   *
   * It covers every broker round trip the publish makes — the job's queue
   * declarations and, on a confirm channel (a real amqplib connection always
   * opens one), the wait for RabbitMQ to accept the job. `add()` resolves once
   * RabbitMQ has accepted the job and rejects when it refuses it or the bound
   * expires; a retry or dead-letter acknowledges the reserved job only after
   * its replacement is accepted, so a broker failure between the two cannot
   * lose it. A rejection is not proof the job was dropped: the broker may
   * still accept it after the bound. A value outside `0`–`2147483647`
   * (including `NaN`) throws `RangeError` when `QueuePlugin(...)` is called.
   *
   * @since 0.9.0
   */
  publishTimeoutMs?: number;
  /**
   * How long a dead-lettered job's payload is retained, in milliseconds.
   *
   * Omitted (the default) keeps today's behaviour: the payload is retained
   * indefinitely "for debugging", so the jobs hash grows without bound for the
   * lifetime of the deployment (X8-4). Applied only by the Redis adapter, and
   * only when the injected client exposes `expire`.
   *
   * Enforced PER PAYLOAD: each dead-letter sweeps the dead set — scored by
   * dead-letter time — and deletes every entry older than this, so a queue that
   * keeps failing still drops its oldest payloads. Setting it also relocates a
   * dead job's payload from `queue:<name>:jobs`, which holds every queued job's
   * payload for that name, into `queue:<name>:dead-jobs`.
   *
   * The retention it delivers is a bound rather than a deadline: AT LEAST this
   * long, and AT MOST this long past the LAST dead-letter on the queue — so a
   * payload that dies just before a short burst can live for just under twice
   * this value. The sweep runs only when a dead-letter arrives, and the
   * key-level backstop beside it carries one deadline for a shared key, which
   * must be the newest or it would take newer payloads with it. It errs late
   * deliberately: dropping a payload early discards the debugging data this
   * option exists to keep.
   *
   * @since 0.3.0
   */
  deadLetterTtlMs?: number;
  /**
   * Bound on one Redis command, in milliseconds (adapter `'redis'` only;
   * ignored by every other adapter). Default `15000`; `0` disables it. A
   * paused or partitioned server keeps its socket open, so without a bound a
   * command waits forever; with it `add()` rejects and a poll records the
   * failure. Applied as ioredis `commandTimeout` to the client the adapter
   * BUILDS — never to an injected `client`, which keeps its own configuration.
   * A value outside `0`–`2147483647` (including `NaN`) throws `RangeError`.
   *
   * A timeout rejects the command LOCALLY; the server may still apply it once
   * it answers. So a rejected `add()` is not proof the job was not enqueued —
   * a caller that retries on rejection can run the job twice, and should give
   * the job an idempotent handler. Each queue transition runs as one Lua script
   * (see `IRedisQueueClient.eval`), so a timeout leaves it whole or absent; a
   * `reserve` applied after its timeout leaves the job and its payload in the
   * processing set. With eval, an expired lease is reclaimed on reserve.
   * A client without eval keeps the previous behaviour: no claims or reclaim.
   *
   * @since 0.9.0
   */
  commandTimeoutMs?: number;
  /** SQS-specific options (required when adapter is 'sqs'). */
  sqs?: import('../adapters/sqs-queue.ts').SqsQueueOptions;
  /**
   * Processors registered declaratively, as an alternative to calling
   * `queue.process(name, processor, options)` imperatively after `start()`.
   * Each entry — instance or `RegistryFactory` — produces one `process()`
   * call, so a processor can be declared where the plugin is composed instead
   * of after the application has started.
   *
   * Instance entries register during the plugin's `register()` phase,
   * identical to the imperative timing. When the array also carries a
   * FACTORY, the whole array registers in `onInit`, in DECLARED order, so a
   * factory entry is never overtaken by a later-declared instance. Factory
   * entries are resolved in the
   * `onInit` phase — the first at which the registry holds every capability —
   * so a factory can build its processor from a resolved capability. A
   * factory that throws rejects `start()` with an error naming
   * `QueuePlugin({ processors })` and the entry's index in THIS declared
   * array, not its position among the factories.
   *
   * Two entries under one job name refuse the start with a
   * `DuplicateProcessorError`, exactly what two imperative `process()` calls
   * with the same name do: the first registration stands, the second stops
   * the start.
   *
   * @since 0.3.0
   */
  readonly processors?: readonly QueueProcessorEntry[];
  /**
   * Ingress behaviours wrapped around every processor — the queue arm of the
   * transport-neutral behaviour chain shared with the websocket, scheduler,
   * and messaging plugins (`IIngressBehavior` in `@setu-ts/common`).
   *
   * Each behaviour observes an `IngressContext` carrying `kind: 'queue'`, the
   * job name as `name`, the delivered `IJob` as `payload`, and `attempt`
   * equal to `IJob.attempts`, and runs in declared order ahead of the
   * processor. A behaviour that returns without calling `next()`
   * short-circuits: the processor never sees the job and the job is
   * acknowledged. A behaviour that throws follows the processor's own failure
   * path — requeue with backoff, and `ProcessOptions.onFailed` plus the
   * dead-letter on the final attempt. Every processor registration is
   * wrapped, imperative `process()` calls included, so a mixed application
   * cannot leave a handler unchained.
   *
   * With no behaviours configured, dispatch is byte-identical to the
   * pre-chain behaviour: the processor is handed the job directly, with no
   * chain allocated.
   *
   * When an entry is a FACTORY, dispatch is HELD until `onInit` has resolved
   * the whole chain, so nothing reaches a handler through a partial one. That
   * gate covers every registration — this plugin's declared entries and any a
   * later plugin makes imperatively through the resolved capability — which
   * is why no registration's timing has to change. It is released once and
   * costs nothing thereafter.
   *
   * Instance entries are handed to the service at `register()`; factory
   * entries are resolved in the `onInit` phase and a throwing factory rejects
   * `start()` naming `QueuePlugin({ behaviors })` and the entry's index in
   * THIS declared array.
   *
   * @since 0.3.0
   */
  readonly behaviors?: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[];
  /**
   * Opt-in, minimized attempt and depth observations for the local
   * diagnostics connector (M98f). Absent (the default) registers an inert
   * `disabled` source under `CAPABILITIES.QUEUE_DIAGNOSTICS` and observes
   * nothing: no ring, no alias map, no timer and no added hook on dispatch.
   * Validated when `QueuePlugin(...)` is called, with fixed messages that
   * never echo a supplied value.
   *
   * @since 0.8.0
   */
  readonly diagnostics?: QueueDiagnosticsOptions;
}

/**
 * Bounded, explicitly scheduled depth collection for queue observations
 * (M98f).
 *
 * Counting has backend cost, so it is its own opt-in: a diagnostic read never
 * counts. One cycle runs at bootstrap and then one per `intervalMs`; cycles
 * never overlap. A count that has not settled within `timeoutMs` is reported
 * as timed out but keeps its concurrency slot until it actually settles, so a
 * hung backend cannot accumulate count calls. Only approved job names this
 * instance has registered a processor for are counted, and only on adapters
 * that can count (memory, and redis with a counting client); RabbitMQ and SQS
 * report depths as `unavailable`, never as zero.
 *
 * @since 0.8.0
 */
export interface QueueDepthDiagnosticsOptions {
  /** Cadence between depth cycles, in milliseconds: `1,000`–`300,000`. */
  readonly intervalMs: number;
  /** Per-count reporting deadline, in milliseconds: `1`–`30,000`. */
  readonly timeoutMs: number;
  /** Maximum count calls in flight at once: `1`–`4`. */
  readonly concurrency: number;
}

/**
 * The opt-in queue-observation policy (M98f).
 *
 * Job names and topology are treated as sensitive: only the exact job names
 * listed in {@linkcode queues} are observed, each under its approved display
 * alias, and a job name outside the map is neither observed nor counted.
 * Raw job identifiers are replaced by session-local `j<N>` aliases before
 * anything is retained, and no payload, header, claim token, credential or
 * thrown value is captured.
 *
 * "Safe" is a SHAPE, not secret detection: every alias is a string of `1`–`64`
 * UTF-8 bytes containing no control character, and queue aliases are unique.
 * Approving an exact alias IS authorizing its disclosure.
 *
 * @since 0.8.0
 */
export interface QueueDiagnosticsOptions {
  /**
   * The explicit opt-in, deliberately the LITERAL `true`: an acknowledgement,
   * not a toggle. `enabled: false` (or any other value) is refused when
   * `QueuePlugin(...)` is called; omit `diagnostics` instead.
   */
  readonly enabled: true;
  /**
   * The display alias for THIS queue plugin instance. It never derives from
   * the plugin's `name`, which is registry topology, so a named instance is
   * identified only by what the application approved.
   */
  readonly instanceAlias: string;
  /**
   * Exact job name → display alias allowlist. At most 64 entries; aliases
   * must be unique.
   */
  readonly queues: Readonly<Record<string, string>>;
  /** Optional, separately bounded depth collection. Absent by default. */
  readonly depths?: QueueDepthDiagnosticsOptions;
}

/**
 * The declarative form of one `IQueue.process()` call — the entry an
 * application writes instead of calling `process()` imperatively after
 * `start()`.
 *
 * @since 0.3.0
 */
export interface QueueProcessorDefinition<T = unknown> {
  /** The job name this processor handles (the `process()` name argument). */
  readonly name: string;
  /**
   * Invoked per delivered job, exactly as the imperative `process()` accepts.
   * The resolved value is the job's result: it reaches `onCompleted` and, when
   * it round-trips as JSON within the queue's result bound, the record
   * `IQueue.getJob` reads.
   *
   * @since 0.14.0 — the resolved value is the job's result
   */
  processor(job: IJob<T>): unknown;
  /** Per-name configuration, exactly as the imperative `process()` accepts. */
  readonly options?: ProcessOptions;
}

/**
 * One entry of {@linkcode QueuePluginOptions.processors}: a processor
 * definition, or a {@linkcode RegistryFactory} producing one when the
 * processor needs a resolved capability.
 *
 * @since 0.3.0
 */
export type QueueProcessorEntry =
  QueueProcessorDefinition | RegistryFactory<QueueProcessorDefinition>;

/**
 * Options for configuring RedisQueue.
 */
export interface RedisQueueOptions {
  /** Redis key namespace, default `queue:`. Non-empty, at most 128 characters,
   * without control characters. Set per application for shared Redis isolation;
   * no prefix on one Redis may be a string prefix of another (`app:` and `app:b:`
   * collide through a job named `b:x`).
   * @since 0.10.0
   */
  keyPrefix?: string;
  /**
   * Receives the one warning a limiter registration that differs from the
   * window's first configuration emits. `QueuePlugin` supplies one backed by
   * its logger.
   * @since 0.14.0
   */
  reportWarning?: (message: string) => void;
  /**
   * Job-record bounds; see {@link QueuePluginOptions.results}. Records need
   * the client's `eval`; without it `getJob` rejects with a
   * `JobStateUnavailableError`.
   * @since 0.14.0
   */
  results?: QueueResultsOptions | false;
  /** Redis lease length in ms, default 30000; from 1000 to 2147483647.
   * Requires eval; otherwise inactive with one connection-error report.
   * Renewed every third of this duration. Redis 5+ required.
   * @since 0.10.0
   */
  visibilityTimeoutMs?: number;
  /** Redis connection URL (default 'redis://localhost:6379'). */
  url?: string;
  /**
   * Injected Redis client (bypasses lazy import). The adapter opens it only
   * while its `status` is `'wait'` (a lazy client), or when it has a `connect`
   * method and no `status`; one already connecting or ready is left to the
   * connection the application started. The application owns it: the adapter
   * never quits or disconnects it, on any path, and only removes the listener
   * it added. The exception is an adapter built from
   * `fromNodeRedis(() => ...)`, which creates its client itself — the adapter
   * opens and closes that one as if it had built it from the URL.
   */
  client?: IRedisQueueClient;
  /**
   * How long a dead-lettered job's payload is retained, in milliseconds; see
   * {@link QueuePluginOptions.deadLetterTtlMs}.
   *
   * @since 0.3.0
   */
  deadLetterTtlMs?: number;
  /**
   * Receives the connection errors (`'error'` events) of the client the
   * adapter uses, instead of `ioredis` printing each reconnect failure to the
   * console. Since 0.12.0 it is attached to an injected `client` too, and
   * detached again on disconnect. `QueuePlugin` supplies one backed by its logger.
   *
   * @since 0.8.0
   */
  connectionErrorReporter?: ConnectionErrorReporter;
  /**
   * Bound on one Redis command, in milliseconds (adapter `'redis'` only;
   * ignored by every other adapter). Default `15000`; `0` disables it. A
   * paused or partitioned server keeps its socket open, so without a bound a
   * command waits forever; with it `add()` rejects and a poll records the
   * failure. Applied as ioredis `commandTimeout` to the client the adapter
   * BUILDS — never to an injected `client`, which keeps its own configuration.
   * A value outside `0`–`2147483647` (including `NaN`) throws `RangeError`.
   *
   * A timeout rejects the command LOCALLY; the server may still apply it once
   * it answers. So a rejected `add()` is not proof the job was not enqueued —
   * a caller that retries on rejection can run the job twice, and should give
   * the job an idempotent handler. Each queue transition runs as one Lua script
   * (see `IRedisQueueClient.eval`), so a timeout leaves it whole or absent; a
   * `reserve` applied after its timeout leaves the job and its payload in the
   * processing set. With eval, an expired lease is reclaimed on reserve.
   * A client without eval keeps the previous behaviour: no claims or reclaim.
   *
   * @since 0.9.0
   */
  commandTimeoutMs?: number;
}

/**
 * Options for configuring RabbitMqQueue.
 */
export interface RabbitMqQueueOptions {
  /** RabbitMQ connection URL (default 'amqp://localhost:5672'). */
  url?: string;
  /** Injected AMQP connection (bypasses lazy import). */
  client?: IAmqpQueueConnection;
  /** Queue name prefix (default 'he.queue'). */
  prefix?: string;
  /**
   * Publish jobs persistent (default `true`). See
   * {@linkcode QueuePluginOptions.persistentMessages}.
   * @since 0.9.0
   */
  persistentMessages?: boolean;
  /**
   * Bound on one job publish, including its confirm, in ms (default `15000`,
   * `0` unbounded). See {@linkcode QueuePluginOptions.publishTimeoutMs}.
   * @since 0.9.0
   */
  publishTimeoutMs?: number;
  /**
   * Receives the one warning the adapter emits when the connection cannot
   * open a confirm channel. `QueuePlugin` supplies one backed by its logger.
   * @since 0.9.0
   */
  reportWarning?: (message: string) => void;
}

/**
 * Options for configuring MemoryQueue.
 *
 * @since 0.14.1
 */
export interface MemoryQueueOptions {
  /**
   * Clock for the job records' timestamps and retention. The plugin passes
   * `runtime.now`. Absent, the adapter keeps no job records: a record's
   * timestamps and its retention both need a clock, and inventing one would
   * put a runtime API outside `packages/runtime`.
   *
   * @since 0.14.0
   */
  readonly now?: () => number;
  /**
   * Job-record bounds; see {@link QueuePluginOptions.results}. `false` keeps
   * no records.
   *
   * @since 0.14.0
   */
  readonly results?: QueueResultsOptions | false;
}
