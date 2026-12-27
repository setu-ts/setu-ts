/**
 * Internal interfaces and types for the scheduler plugin.
 *
 * This barrel is intentionally NOT exported from `src/index.ts` — it is an
 * internal seam used only by scheduler-plugin implementation files.
 *
 * @module
 */

import type { CompiledCron } from '../cron/cron-parser.ts';
import type { ZoneClock } from '../cron/time-zone.ts';
import type {
  ConnectionErrorReporter,
  IIngressBehavior,
  RegistryFactory,
  RetryOptions,
  SchedulerJobHandler,
} from '@setu-ts/common';

/**
 * Distributed lock interface.
 *
 * Implementations acquire a lock before running a scheduled job handler
 * and release it afterward. When another instance holds the lock, the
 * fire is skipped.
 */
export interface IDistributedLock {
  /**
   * Attempt to acquire the lock.
   *
   * @param key - The lock key
   * @param ttlMs - Time-to-live in milliseconds
   * @returns A unique non-empty token if acquired, or `null` if held by another instance. Any
   *   other answer skips the fire
   */
  acquire(key: string, ttlMs: number): Promise<string | null>;

  /**
   * Release a previously acquired lock.
   *
   * Only releases if the provided token matches the held token.
   *
   * @param key - The lock key
   * @param token - The token returned by `acquire`
   */
  release(key: string, token: string): Promise<void>;

  /**
   * Probe the lock backend without acquiring a lock.
   *
   * @returns `true` if reachable, `false` if unreachable, or `undefined`
   *   when reachability cannot be determined
   * @since 0.10.0
   */
  isHealthy?(): Promise<boolean | undefined>;
}

/**
 * Plugin options passed to `SchedulerPlugin()`.
 */
export interface SchedulerPluginOptions {
  /**
   * The IANA time zone every cron job is read in unless it sets its own
   * `timeZone` (`CronScheduleOptions`, or the `jobs` cron arm). Refused with a
   * `RangeError` when `SchedulerPlugin(...)` is called if the runtime's `Intl`
   * does not recognise it, or if it is an offset such as `'+01:00'`. The
   * option was called `timezone` before 0.14.0; passing that key now throws.
   *
   * @default 'UTC'
   * @since 0.14.0
   */
  readonly timeZone?: string;

  /**
   * Distributed lock configuration.
   *
   * When absent or `enabled: false` a `MemoryLock` is used (process-local).
   * `enabled: true` needs `storage: 'redis'` or a `lock`.
   * When `storage: 'redis'` a `RedisLock` is used for multi-instance safety.
   */
  distributedLock?: DistributedLockOptions;

  /**
   * Jobs registered declaratively, as an alternative to calling
   * `scheduler.cron()`/`every()`/`delay()` imperatively after `start()`.
   * Each entry — instance or `RegistryFactory` — produces one registration
   * call, dispatched on its `trigger`, so a job can be declared where the
   * plugin is composed instead of after the application has started.
   *
   * Instance entries register during the plugin's `register()` phase,
   * identical to the imperative timing.
   * Factory entries are resolved in the
   * `onInit` phase — the first at which the registry holds every capability —
   * so a factory can build its definition from a resolved capability. A
   * factory that throws rejects `start()` with an error naming
   * `SchedulerPlugin({ jobs })` and the entry's index in THIS declared array,
   * not its position among the factories.
   *
   * On Cloudflare Workers the plugin refuses registration outright
   * (`SchedulerUnavailableError`) before any entry is read — the refusal
   * fires before an instance registers and before `onInit` can resolve a
   * factory.
   *
   * @since 0.3.0
   */
  readonly jobs?: readonly SchedulerJobEntry[];

  /**
   * Ingress behaviours wrapped around every job handler — the scheduler arm
   * of the transport-neutral behaviour chain shared with the websocket,
   * queue, and messaging plugins (`IIngressBehavior` in `@setu-ts/common`).
   *
   * Each behaviour observes an `IngressContext` carrying `kind: 'scheduler'`,
   * the job name as `name`, the delivered `ScheduledJob` as `payload`, and
   * the 1-based `attempt`, and runs in declared order ahead of the handler —
   * INSIDE the distributed lock, so a replica that loses the lock runs no
   * behaviour for that fire. A behaviour that returns without calling
   * `next()` short-circuits: the handler never sees the fire. A behaviour
   * that throws follows the handler's own failure path — retried per the
   * job's `RetryOptions` exactly as a handler throw is. Every registration
   * is wrapped — imperative `cron()`/`every()`/`delay()` calls included — so
   * a mixed application cannot leave a handler unchained.
   *
   * With no behaviours configured, dispatch is byte-identical to the
   * pre-chain behaviour: the handler is handed the job directly, with no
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
   * `start()` naming `SchedulerPlugin({ behaviors })` and the entry's index
   * in THIS declared array.
   *
   * @since 0.3.0
   */
  readonly behaviors?: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[];

  /**
   * Opt-in scheduler execution observations (M98k). Absent — the default —
   * registers an inert `disabled` diagnostics source and attaches no
   * collector: no fire is ever timed or labelled. When supplied, `enabled`
   * must be the literal `true`, `alias` names this scheduler instance, and
   * `jobs` maps EXACT job names to approved display aliases — only those
   * jobs are observed. Validation happens when `SchedulerPlugin(...)` is
   * called, so an invalid option refuses before any application exists.
   *
   * Records carry only approved aliases and fixed-vocabulary counters: a
   * job name, cron expression, payload, lock key or thrown value never
   * enters a record. A read never acquires a lock or invokes a handler, and
   * a skipped local fire is never reported as a globally missed execution.
   *
   * @since 0.8.0
   */
  readonly diagnostics?: SchedulerDiagnosticsOptions;

  /**
   * The longest `app.stop()` waits for jobs that are still running. From the
   * moment the application begins to stop, no job fires again: armed timers
   * are cleared, a job registered after that point never fires in this
   * process, and a handler waiting out its retry backoff gives up at once. A
   * handler that is already running is waited for, its lock release included,
   * while requests are still served. Past the bound one warning names the jobs
   * still running and the stop goes on.
   *
   * A whole number of milliseconds from `0` to `2147483647`; `0` does not
   * wait. Any other value is refused with a `RangeError` when
   * `SchedulerPlugin(...)` is called.
   *
   * @default 5000
   * @since 0.15.0
   */
  readonly drainTimeoutMs?: number;
}

/**
 * The opt-in scheduler-observation policy (M98k).
 *
 * Only fires of and attempts by THIS plugin instance's own
 * `SchedulerService` are counted, per approved job, under the approved
 * aliases. `jobs` is required: an empty map approves no observations, which
 * is distinct from omitting `diagnostics` entirely (an inert `disabled`
 * source with no collector at all). Alias values must be unique, 1–64
 * UTF-8 bytes, and free of control characters — "safe" is a SHAPE, not
 * secret detection; approving an alias IS authorizing its disclosure, so
 * never derive one by truncating or hashing a sensitive name. At most 64
 * exact entries.
 *
 * @since 0.8.0
 */
export interface SchedulerDiagnosticsOptions {
  /**
   * The explicit opt-in, deliberately the LITERAL `true`: `enabled: false`
   * (or any other value) is refused; omit `diagnostics` instead.
   */
  readonly enabled: true;
  /** The display alias for this scheduler instance; unique across sources. */
  readonly alias: string;
  /**
   * Exact job names approved for observation, mapped to their approved
   * display aliases. Required; an empty map approves nothing. Lookup uses
   * own entries only, never inherited properties.
   */
  readonly jobs: Readonly<Record<string, string>>;
}

/**
 * The declarative form of one scheduler job registration — the entry an
 * application writes instead of calling `cron()`/`every()`/`delay()`
 * imperatively after `start()`.
 *
 * A union discriminated on `trigger`: each arm carries exactly the field its
 * scheduling strategy needs (`expression` for `cron`, `intervalMs` for
 * `every`, `delayMs` for `delay`), so a cron entry without an `expression` —
 * the one mistake that would otherwise produce a job that silently never
 * fires — is a COMPILE error rather than a runtime one.
 *
 * @since 0.3.0
 */
export type SchedulerJobDefinition =
  | {
      /** Discriminator: this job fires on a 5-field cron expression. */
      readonly trigger: 'cron';
      /** Unique job name (the `cron()` name argument). */
      readonly name: string;
      /** 5-field cron expression. Required on the `cron` arm. */
      readonly expression: string;
      /**
       * IANA time zone the expression is read in; defaults to the plugin's
       * `timeZone`. @since 0.14.0
       */
      readonly timeZone?: string;
      /** Invoked on each fire, exactly as the imperative `cron()` accepts. */
      readonly handler: SchedulerJobHandler;
      /** Optional payload handed to the handler. */
      readonly data?: unknown;
      /** Optional retry configuration, exactly as the imperative `cron()` accepts. */
      readonly retry?: RetryOptions;
    }
  | {
      /** Discriminator: this job fires on a fixed interval. */
      readonly trigger: 'every';
      /** Unique job name (the `every()` name argument). */
      readonly name: string;
      /** Interval in milliseconds, at least `1`. Required on the `every` arm. */
      readonly intervalMs: number;
      /** Invoked on each fire, exactly as the imperative `every()` accepts. */
      readonly handler: SchedulerJobHandler;
      /** Optional payload handed to the handler. */
      readonly data?: unknown;
      /** Optional retry configuration, exactly as the imperative `every()` accepts. */
      readonly retry?: RetryOptions;
    }
  | {
      /** Discriminator: this job fires once, after a delay. */
      readonly trigger: 'delay';
      /** Unique job name (the `delay()` name argument). */
      readonly name: string;
      /** Delay in milliseconds. Required on the `delay` arm. */
      readonly delayMs: number;
      /** Invoked when the delay expires, exactly as the imperative `delay()` accepts. */
      readonly handler: SchedulerJobHandler;
      /** Optional payload handed to the handler. */
      readonly data?: unknown;
      /** Optional retry configuration, exactly as the imperative `delay()` accepts. */
      readonly retry?: RetryOptions;
    };

/**
 * One entry of {@linkcode SchedulerPluginOptions.jobs}: a job definition, or
 * a {@linkcode RegistryFactory} producing one when the definition needs a
 * resolved capability.
 *
 * @since 0.3.0
 */
export type SchedulerJobEntry = SchedulerJobDefinition | RegistryFactory<SchedulerJobDefinition>;

/**
 * Options for distributed locking.
 */
export interface DistributedLockOptions {
  /**
   * Whether to use the shared lock. `true` needs `storage: 'redis'` or a `lock`; `false` uses the
   * process-local lock, a given `lock` included. Must be set when `storage`, `url` or `client` is.
   * Left out, a given `lock` is used and otherwise the process-local one.
   */
  enabled?: boolean;

  /** Lock backend. Only `'redis'` is supported. */
  storage?: 'redis';

  /** Redis connection URL. Default `'redis://localhost:6379'`. */
  url?: string;

  /**
   * Injected ioredis-compatible client (preferred over lazy load). The lock
   * does not open it: the application connects it. The application owns it,
   * and the lock never quits or disconnects it, on any path — it only removes
   * the listener it added. The exception is an adapter built from
   * `fromNodeRedis(() => ...)`, which creates its client itself; the lock
   * closes that one.
   */
  client?: IRedisLockClient;

  /**
   * Custom lock implementation. Takes priority over `storage` when present, and is not used with
   * `enabled: false`.
   */
  lock?: IDistributedLock;

  /**
   * Lock TTL in milliseconds, a whole number of at least `1`. Must exceed the job's worst-case
   * runtime.
   *
   * Bounds TWO distinct guarantees (M70l C3): how long the per-handler
   * OVERLAP mutex lives after a holder dies without releasing, and how long
   * a claimed fire SLOT is remembered before a late replica may re-run it —
   * the slot lock of a `cron` or `every` job is not released once its handler
   * was called, so this value is the replica-skew window.
   * A value below the maximum skew between replicas lets a slow replica
   * re-run an already-claimed fire.
   *
   * @default 30000
   */
  ttlMs?: number;

  /**
   * How long one lock acquire may run before the fire it serves is skipped
   * and counted `lock-failed` (M101a V8-24). Bounds every acquire the
   * scheduler makes — the fire slot, the handler mutex and the `delay` slot
   * claimed at registration — for EVERY lock, including an injected `lock`,
   * so a lock backend that stops answering skips fires instead of stopping
   * them. Keep it below the job's interval. An acquire abandoned at the bound
   * that later returns a token has that token released.
   *
   * `0` disables the bound. Must be a number from `0` to `2147483647`.
   *
   * @default 5000
   * @since 0.9.0
   */
  acquireTimeoutMs?: number;

  /**
   * ioredis `commandTimeout` for the Redis client the lock BUILDS
   * (`storage: 'redis'` with no `client`), so a parked `SET NX` rejects on
   * the client rather than waiting for the TCP connection. Never applied to an
   * injected `client` or `lock`.
   *
   * Defaults to the resolved `acquireTimeoutMs` (and to `15000` when that is
   * `0`); a value greater than a non-zero `acquireTimeoutMs` is refused,
   * because the command must not outlast the call it bounds. `0` disables the
   * bound.
   *
   * @since 0.9.0
   */
  commandTimeoutMs?: number;
}

/**
 * Fields common to every registry-entry variant.
 *
 * Variant-specific fields live on the discriminated union members below; the
 * shared scheduling state (pause flag, next fire time, armed timer) lives here.
 */
interface RegistryEntryBase<T = unknown> {
  /** Unique job name (registry key). */
  name: string;
  /** Handler callback. */
  handler: (job: import('@setu-ts/common').ScheduledJob<T>) => void | Promise<void>;
  /** Optional payload. */
  data?: T;
  /** Optional retry config. */
  retry?: import('@setu-ts/common').RetryOptions;
  /** Current pause state. */
  paused: boolean;
  /** Next fire time (epoch ms). */
  nextRunAtMs: number;
  /** Armed timer handle. */
  timerHandle: import('@setu-ts/common').TimerHandle | null;
  /**
   * Generation counter for re-arm guarding (C4).
   * Incremented on each resume() to prevent double-fire when pause()+resume()
   * fires during an in-flight job's await.
   */
  generation?: number;
}

/**
 * Registry entry for a cron-scheduled job.
 */
export interface CronRegistryEntry<T = unknown> extends RegistryEntryBase<T> {
  /** Discriminator: this entry is scheduled via a cron expression. */
  kind: 'cron';
  /** 5-field cron expression, as written. Always present for `cron` entries. */
  expression: string;
  /** The expression compiled once at registration. */
  compiled: CompiledCron;
  /** The clock of the zone the expression is read in. */
  clock: ZoneClock;
}

/**
 * Registry entry for a fixed-interval (every) job.
 */
export interface EveryRegistryEntry<T = unknown> extends RegistryEntryBase<T> {
  /** Discriminator: this entry fires on a fixed interval. */
  kind: 'every';
  /** Interval in milliseconds. Always present for `every` entries. */
  intervalMs: number;
}

/**
 * Registry entry for a one-shot delayed job.
 */
export interface DelayRegistryEntry<T = unknown> extends RegistryEntryBase<T> {
  /** Discriminator: this entry fires once after a delay. */
  kind: 'delay';
  /** Original delay in milliseconds. Always present for `delay` entries. */
  delayMs: number;
  /**
   * Outcome of this entry's fire-slot claim (M70l F2; tri-state since M101a).
   *
   * Claimed at REGISTRATION time, keyed on the job name — never on
   * `nextRunAtMs`, which for a delay is `now + delayMs` and therefore
   * carries per-replica startup skew that a fire-time key would turn into
   * non-colliding slots. Set by `SchedulerService` in `delay()`; read by
   * `#fire` to decide whether this replica runs the handler. `'contended'`
   * means another replica holds the slot and will run it; `'failed'` means
   * the lock backend could not answer, which `#fire` counts `lock-failed` —
   * a failed lock is evidence of nothing about other replicas.
   */
  slotClaim: 'claimed' | 'contended' | 'failed';
  /**
   * The token of the held fire slot, or `null` when this entry does not
   * hold it. Released when the entry leaves the registry (fire, `remove`),
   * so a re-registration under the same name gets a fresh slot.
   */
  slotToken: string | null;
}

/**
 * Internal registry entry for a scheduled job.
 *
 * A discriminated union over `kind`: each variant carries exactly the fields
 * its scheduling strategy needs. Consumers narrow by `kind` and read those
 * fields directly, so there is no need for defensive `?? 0` defaults,
 * `=== undefined` guards, or a switch `default: throw` — the union is closed
 * and TypeScript enforces exhaustiveness.
 */
export type RegistryEntry<T = unknown> =
  CronRegistryEntry<T> | EveryRegistryEntry<T> | DelayRegistryEntry<T>;

/**
 * Minimal ioredis client shape required by RedisLock.
 */
export interface IRedisLockClient {
  /** Optional reachability probe; a resolved PING means reachable. @since 0.10.0 */
  ping?(): Promise<unknown>;
  /**
   * SET key value PX ttl NX — acquire only if absent, with a millisecond lease.
   * The flags are spelled in the order ioredis types them, so a real ioredis
   * client is assignable without a cast; Redis accepts the flags in any order.
   */
  set(key: string, value: string, px: 'PX', ttl: number, nx: 'NX'): Promise<string | null>;
  /** Quit the connection */
  quit(): Promise<unknown>;
  /** EVAL script numkeys keys... argv... */
  eval(script: string, numkeys: number, ...keysAndArgs: string[]): Promise<unknown>;
}

/**
 * Options for RedisLock construction.
 */
export interface RedisLockOptions {
  /** Redis connection URL. */
  url: string;
  /**
   * Injected ioredis-compatible client. The lock does not open it: the
   * application connects it. The application owns it, and the lock never quits
   * or disconnects it, on any path — it only removes the listener it added.
   * The exception is an adapter built from `fromNodeRedis(() => ...)`, which
   * creates its client itself; the lock closes that one.
   */
  client?: IRedisLockClient;
  /**
   * Receives the connection errors (`'error'` events) of the client the lock
   * uses, instead of `ioredis` printing each reconnect failure to the console.
   * Since 0.12.0 it is attached to an injected `client` too, and detached
   * again on disconnect. `SchedulerPlugin` supplies one backed by its logger.
   *
   * @since 0.8.0
   */
  connectionErrorReporter?: ConnectionErrorReporter;
  /**
   * ioredis `commandTimeout` for the client the lock BUILDS; never applied to
   * an injected `client`. `0` disables it.
   *
   * @default 15000
   * @since 0.9.0
   */
  commandTimeoutMs?: number;
}
