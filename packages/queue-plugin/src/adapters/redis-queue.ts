/**
 * Redis queue adapter implementation.
 *
 * Uses Redis sorted sets (ZSET) and hashes (HASH) for delayed job storage.
 * Follows the inject-or-lazy pattern from RedisStreamsBroker and RedisStore.
 *
 * @module
 */

import {
  attachConnectionErrorReporter,
  closeOwnedRedisClient,
  closesGivenRedisClient,
  deadlineRangeError,
  openGivenRedisClient,
  watchConnection,
} from '@setu-ts/common';
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import { JobPriorityUnsupportedError, QueueRateLimitUnsupportedError } from '@setu-ts/common';
import { StaleClaimError } from '../errors.ts';
import type { ConnectionErrorReporter, ConnectionWatch } from '@setu-ts/common';
import type { JobStateRecord, QueueRateLimit, RecurringSchedule } from '@setu-ts/common';
import { RedisSchedules } from './redis-schedules.ts';
import type {
  IRecurringBatch,
  IRecurringOccurrence,
  QueueAdapter,
  QueueDepths,
  ReserveOptions,
} from './queue-adapter.ts';
import {
  ACK_SCRIPT,
  DEAD_LETTER_SCRIPT,
  DEPTHS_SCRIPT,
  ENQUEUE_SCRIPT,
  EXTEND_SCRIPT,
  GET_RECORD_SCRIPT,
  RATE_CONFIG_CONFLICT,
  REQUEUE_SCRIPT,
  RESERVE_SCRIPT,
  SET_ASIDE_SCRIPT,
  UPDATE_PROGRESS_SCRIPT,
} from './redis-queue-scripts.ts';
import { checks } from '../options.ts';
import { logId, parseStoredJob } from './stored-job.ts';
import {
  decodeJobRecord,
  type QueueResultsOptions,
  resolveAdapterResults,
} from '../state/job-record.ts';
import type { IRedisQueueClient, RedisQueueOptions, StoredJob } from '../interfaces/index.ts';

/**
 * The client shape the retention path needs: `expire` is optional on the
 * facade, so a fake without it still type-checks, and the retention helpers
 * only ever run once {@link RedisQueue} has established it is there.
 */
type RetentionCommands = { expire: NonNullable<IRedisQueueClient['expire']> };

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
      requiredBy: '@setu-ts/queue-plugin',
      cause: error,
    });
  }
}

/**
 * Default bound on one Redis command, in milliseconds (M101a V8-5).
 *
 * Above the ~10 s `maxRetriesPerRequest` budget that already covers a STOPPED
 * server, so it bounds only the open-but-silent connection (a paused or
 * partitioned server) and never rejects a command a reconnect was about to
 * deliver — the M98l backplane reasoning, unchanged.
 */
export const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 15_000;

/** The largest delay a runtime timer accepts (2^31 - 1 ms). */
const MAX_REDIS_COMMAND_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolve and validate `commandTimeoutMs`.
 *
 * `NaN` (what `Number(env.X)` yields for an unset variable) would otherwise
 * reach ioredis and silently disable the bound, so it is refused with the
 * other out-of-range values. The message is fixed and never echoes the value.
 *
 * @param value - The configured bound, or `undefined` for the default
 * @returns The bound in milliseconds; `0` disables it
 * @throws {RangeError} If the value is not a number from `0` to `2147483647`
 */
export function resolveCommandTimeoutMs(value: number | undefined): number {
  const resolved = value === undefined ? DEFAULT_REDIS_COMMAND_TIMEOUT_MS : value;
  if (
    typeof resolved !== 'number' ||
    !Number.isFinite(resolved) ||
    resolved < 0 ||
    resolved > MAX_REDIS_COMMAND_TIMEOUT_MS
  ) {
    throw new RangeError(
      'queue-plugin: options.commandTimeoutMs must be a number from 0 to ' +
        `${MAX_REDIS_COMMAND_TIMEOUT_MS} (0 disables the bound)`,
    );
  }
  return resolved;
}

/** The shortest accepted Redis lease; keeps the renewal interval at 333 ms or more (§10 S4). */
export const MIN_VISIBILITY_TIMEOUT_MS = 1_000;

/**
 * Resolve the Redis lease length; no runtime is needed by this adapter.
 * @param value - Configured duration, default 30 seconds
 * @returns Validated duration in milliseconds
 * @throws {RangeError} Below {@linkcode MIN_VISIBILITY_TIMEOUT_MS} or outside the runtime timer range
 * @internal
 */
export function resolveVisibilityTimeoutMs(value: number | undefined): number {
  const resolved = value === undefined ? 30_000 : value;
  // deadlineRangeError's message says 0 disables a bound, which is false here,
  // so it decides validity and this function words the refusal (audit L3).
  if (
    deadlineRangeError('queue-plugin: options.visibilityTimeoutMs', resolved) !== null ||
    resolved < MIN_VISIBILITY_TIMEOUT_MS
  )
    throw new RangeError(
      `queue-plugin: options.visibilityTimeoutMs must be a finite number between ` +
        `${MIN_VISIBILITY_TIMEOUT_MS} and 2147483647 milliseconds`,
    );
  return resolved;
}

/**
 * Resolve the Redis namespace without echoing caller data in refusals.
 * @param value - Configured prefix; absent uses the existing `queue:` namespace
 * @returns The validated prefix
 * @throws {RangeError} For an empty, oversized or control-containing prefix
 * @internal
 */
export function resolveKeyPrefix(value: string | undefined): string {
  const prefix = value === undefined ? 'queue:' : value;
  if (
    typeof prefix !== 'string' ||
    prefix.length === 0 ||
    prefix.length > 128 ||
    Array.from(prefix).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    })
  ) {
    throw new RangeError(
      'queue-plugin: options.keyPrefix must be a non-empty string of at most 128 characters without control characters',
    );
  }
  return prefix;
}

/** The constructor options a lazily built client receives. */
export type LazyRedisClientOptions = {
  readonly lazyConnect: true;
  readonly commandTimeout?: number;
};

/**
 * Constructs an ioredis client without opening its socket before connect().
 *
 * @param RedisCtor - The ioredis constructor
 * @param url - Redis connection URL
 * @param commandTimeoutMs - Bound on one command; `0` omits `commandTimeout`
 *   so ioredis applies none
 * @returns The constructed client
 */
export function createLazyRedisClient(
  RedisCtor: new (url: string, options: LazyRedisClientOptions) => unknown,
  url: string,
  commandTimeoutMs: number = DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
): IRedisQueueClient {
  const options: LazyRedisClientOptions =
    commandTimeoutMs === 0
      ? { lazyConnect: true }
      : { lazyConnect: true, commandTimeout: commandTimeoutMs };
  return new RedisCtor(url, options) as IRedisQueueClient;
}

/**
 * Validate that the supplied object has the structural shape required by
 * RedisQueue. Checks the exact Redis commands used.
 *
 * @param client - The object to validate
 * @returns `true` if structural checks pass
 */
export function validateClient(client: unknown): client is IRedisQueueClient {
  if (client === null || typeof client !== 'object') {
    return false;
  }
  const required = ['zadd', 'zrangebyscore', 'zrem', 'hset', 'hget', 'hdel', 'del', 'quit'];
  for (const method of required) {
    if (typeof (client as Record<string, unknown>)[method] !== 'function') {
      return false;
    }
  }
  return true;
}

/** The longest dead-letter retention: the span of a JavaScript date, in milliseconds. */
const MAX_DEAD_LETTER_TTL_MS = 8_640_000_000_000_000;

/**
 * One reserve call reads no further rows once it has set this many unreadable
 * bodies aside. A run of unreadable bodies must not turn one call into an
 * unbounded walk of the ready set; the next call picks up where this one
 * stopped.
 */
const RESERVE_MAX_SET_ASIDE = 100;

/**
 * Checks the Redis options, for `QueuePlugin` and for `RedisQueue` itself.
 * `results` has its own check, `resolveResultsOptions`.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When a number or the key prefix is out of its range
 * @throws {Error} When the given client lacks a command the queue uses
 * @internal
 */
export function checkRedisQueueOptions(options: RedisQueueOptions | undefined): void {
  const given = checks.object('options', options);
  if (given === undefined) return;
  resolveKeyPrefix(given.keyPrefix);
  resolveVisibilityTimeoutMs(given.visibilityTimeoutMs);
  resolveCommandTimeoutMs(given.commandTimeoutMs);
  checks.text('url', given.url);
  if (given.client !== undefined && !validateClient(given.client)) {
    throw new Error(
      'Injected Redis client does not match the required structural shape ' +
        '(needs: zadd, zrangebyscore, zrem, hset, hget, hdel, del, quit)',
    );
  }
  checks.number('deadLetterTtlMs', given.deadLetterTtlMs, { min: 1, max: MAX_DEAD_LETTER_TTL_MS });
  checks.object('connectionErrorReporter', given.connectionErrorReporter);
  checks.func('reportWarning', given.reportWarning);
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
 * @param commandTimeoutMs - Bound applied to the BUILT client only; an
 *   injected client is the caller's and keeps its own configuration
 * @returns The resolved client, and the watch on an injected client's events —
 *   `undefined` for a built one, whose reporter stays attached for the
 *   client's lifetime so an error after `disconnect()` is still reported
 * @throws {Error} If no client injected and ioredis cannot be loaded
 */
async function resolveClient(
  url: string,
  injectedClient: IRedisQueueClient | undefined,
  reporter: ConnectionErrorReporter | undefined,
  commandTimeoutMs: number,
): Promise<{ readonly client: IRedisQueueClient; readonly watch: ConnectionWatch | undefined }> {
  if (injectedClient !== undefined) {
    // Detached on disconnect: an injected client outlives this queue.
    return { client: injectedClient, watch: watchConnection(injectedClient, reporter) };
  }
  const RedisCtor = await loadIoredis();
  const client = createLazyRedisClient(RedisCtor, url, commandTimeoutMs);
  // This queue built and closes the client, so its reporter stays attached
  // after `disconnect()`, like the cache store's and the lock's.
  attachConnectionErrorReporter(client, reporter);
  return { client, watch: undefined };
}

/** What a `connect()` that a `disconnect()` overtook rejects with. */
function disconnectedWhileConnecting(): Error {
  return new Error('RedisQueue was disconnected while it was connecting');
}

/**
 * The client states that mean the connection was lost (ioredis's vocabulary,
 * which `fromNodeRedis` reports too). `wait` and `connecting` are absent on
 * purpose: a client that has not connected yet is not evidence of an outage.
 */
const DISCONNECTED_STATUSES: ReadonlySet<string> = new Set(['reconnecting', 'close', 'end']);

/**
 * Redis queue adapter implementation.
 *
 * Uses Redis sorted sets (ZSET) for ready/processing/dead sets and
 * hashes (HASH) for job payloads. Implements the claim-based reserve
 * pattern to prevent double-dispatch.
 *
 * Key structure per job name:
 * - `queue:<name>:ready` - ZSET (score = the job's due time — `availableAtMs`,
 *   or the server clock plus a wait the caller gave — plus a step per job of
 *   one ms) — priority level 0
 * - `queue:<name>:ready:<p>` - ZSET per priority level 1–9 (same score)
 * - `queue:<name>:processing` - ZSET (score = lease deadline on the Redis clock)
 * - `queue:<name>:claims` / `stalls` - HASH (delivery tokens / abandoned attempts)
 * - `queue:<name>:claimseq` - persistent INCR sequence shared across replicas
 * - `queue:<name>:dead` - ZSET (score = deadLetterAtMs, member = jobId)
 * - `queue:<name>:dead-jobs` - HASH (dead payloads; only when a TTL is configured)
 * - `queue:<name>:jobs` - HASH (field = jobId, value = JSON job)
 * - `queue:<name>:record:<id>` - HASH (the job's stored record; records need eval)
 * - `queue:<name>:rate` / `rate:config` - the shared start-rate window (eval only)
 *
 * Recurring jobs:
 * - `queue:schedules` - HASH (field = schedule id, value = schedule JSON)
 * - `queue:schedules.due` - ZSET (score = next run time, member = schedule id)
 * - `queue:schedules.epoch` - STRING (identifies the current schedule store)
 *
 * Clients without `eval` use separate commands for recurring schedules and can
 * add an occurrence twice when multiple replicas run it.
 *
 * @since 0.1.0
 */
export class RedisQueue implements QueueAdapter {
  #client: IRedisQueueClient | null = null;
  readonly #schedules: RedisSchedules;
  #scheduleConnection = 0;
  /** How often `disconnect()` ran, so a waiting `connect()` sees that one overtook it. */
  #disconnects = 0;
  /** The reporter on a GIVEN client; detached on disconnect. A built client's reporter stays attached. */
  #watch: ConnectionWatch | undefined;
  #url: string;
  #injectedClient: IRedisQueueClient | undefined;
  /** Retention for a dead-lettered job's payload; unbounded when undefined. */
  #deadLetterTtlMs: number | undefined;
  #reporter: ConnectionErrorReporter | undefined;
  #commandTimeoutMs: number;
  #keyPrefix: string;
  #visibilityTimeoutMs: number;
  /** The job-record bounds; `false` keeps no records. */
  #results: Required<QueueResultsOptions> | false;
  /** Receives the one warning a differing limiter registration emits. */
  #reportWarning: ((message: string) => void) | undefined;
  /**
   * Name-and-value keys whose differing-limiter warning already fired (once
   * per name and setting — a NEW different setting warns again).
   */
  readonly #rateConflictWarned = new Set<string>();
  /**
   * Name-and-id keys whose damaged-record warning already fired (once per
   * record — a repeated read of the same damaged record stays silent).
   */
  readonly #recordWarned = new Set<string>();
  #warnedInactiveLease = false;
  /** Renewed lease, present only while connected to an eval-capable client. */
  claimRenewal?: NonNullable<QueueAdapter['claimRenewal']>;
  /**
   * Whether the adapter can hold a SHARED start-rate window right now (fix
   * M1): the window lives in the reserve script, so it needs the client's
   * `eval`. Read at call time — the client is resolved at `connect`, and an
   * injected facade without `eval` reports `false`, which makes
   * `QueueService.process` refuse a limiter by name (plan M149 F2) instead of
   * silently enforcing a per-instance window.
   */
  get supportsRateLimit(): boolean {
    // The injected client is known in the CONSTRUCTOR, so a limiter
    // registered before `connect` is refused there too, not silently
    // downgraded to a per-instance window after it.
    const client = this.#client ?? this.#injectedClient;
    return client === undefined || client === null || typeof client.eval === 'function';
  }
  /** Whether the Redis client can read the server clock for schedules. @since 0.15.0 */
  get supportsRecurring(): boolean {
    const client = this.#client ?? this.#injectedClient;
    return (
      client === undefined || typeof client.eval === 'function' || typeof client.call === 'function'
    );
  }

  #ready = false;
  /**
   * M70c: present only when the client exposes `ping()`; its absence is
   * *unknown* reachability, not `false` (a minimal injected fake has not told
   * us the server is dead).
   *
   * @since 0.1.0
   */
  isHealthy?: () => Promise<boolean>;

  /**
   * @param options - Connection, client, retention and record options
   * @throws {RangeError} For an invalid key prefix, a non-positive lease, or
   *   a duration outside the finite timer range (`0` disables only commandTimeoutMs)
   */
  constructor(options?: RedisQueueOptions) {
    checkRedisQueueOptions(options);
    this.#keyPrefix = resolveKeyPrefix(options?.keyPrefix);
    this.#visibilityTimeoutMs = resolveVisibilityTimeoutMs(options?.visibilityTimeoutMs);
    this.#commandTimeoutMs = resolveCommandTimeoutMs(options?.commandTimeoutMs);
    this.#url = options?.url ?? 'redis://localhost:6379';
    this.#injectedClient = options?.client;
    this.#deadLetterTtlMs = options?.deadLetterTtlMs;
    this.#reporter = options?.connectionErrorReporter;
    this.#reportWarning = options?.reportWarning;
    this.#schedules = new RedisSchedules(this.#keyPrefix, (message) => this.#warnSchedule(message));
    this.#results = resolveAdapterResults(options?.results);
  }

  #key(...parts: readonly string[]): string {
    return this.#keyPrefix + parts.join(':');
  }

  /** The ready-set key of one priority level: level 0 keeps the legacy key. */
  #readyKey(name: string, priority: number): string {
    return priority <= 0 ? this.#key(name, 'ready') : this.#key(name, 'ready', String(priority));
  }

  /** The per-priority ready-set keys, level 0 first. */
  #readyKeys(name: string): string[] {
    return [
      this.#key(name, 'ready'),
      ...Array.from({ length: 9 }, (_, i) => this.#readyKey(name, i + 1)),
    ];
  }

  /** The record-hash key PREFIX; the job id completes it in the scripts. */
  #recordPrefix(name: string): string {
    return this.#key(name, 'record:');
  }

  /**
   * @throws {Error} When `disconnect()` was called while it was connecting
   */
  async connect(): Promise<void> {
    if (this.#ready) {
      return;
    }
    const generation = ++this.#scheduleConnection;
    const disconnects = this.#disconnects;
    const resolved = await resolveClient(
      this.#url,
      this.#injectedClient,
      this.#reporter,
      this.#commandTimeoutMs,
    );
    const { client, watch } = resolved;
    // Before the check below, which a second `connect()` triggers too and which stays silent.
    if (this.#disconnects !== disconnects) {
      try {
        if (this.#injectedClient === undefined) await closeOwnedRedisClient(client, false);
      } finally {
        watch?.detach();
      }
      throw disconnectedWhileConnecting();
    }
    if (generation !== this.#scheduleConnection) {
      watch?.detach();
      return;
    }
    this.#client = client;
    // A watch left by an earlier or concurrent attempt is replaced, not
    // stacked: each attempt would otherwise add a listener pair (N-3).
    this.#watch?.detach();
    this.#watch = watch;
    try {
      if (this.#injectedClient !== undefined) {
        // A given client is opened only while it waits; one already connecting
        // or ready is left to the connection the application started.
        await openGivenRedisClient(client);
      } else if (typeof client.connect === 'function') {
        await client.connect();
      }
    } catch (error) {
      // A client this component built from a URL keeps reconnecting after a
      // failed connect; stop it before its listener comes off, or every retry
      // prints to the console. A given client stays the caller's — even one a
      // factory created, which this component closes, is left openable for a
      // retry; the final disconnect closes it.
      if (this.#injectedClient === undefined) {
        const force = (client as { disconnect?: unknown }).disconnect;
        if (typeof force === 'function') (force as () => void).call(client);
      }
      // Only this attempt's watch: a concurrent attempt may have replaced it
      // with its own, which must stay attached (audit R3-2).
      watch?.detach();
      if (this.#watch === watch) this.#watch = undefined;
      if (this.#disconnects !== disconnects) throw disconnectedWhileConnecting();
      throw error;
    }
    if (this.#disconnects !== disconnects) throw disconnectedWhileConnecting();
    if (generation !== this.#scheduleConnection) return;
    this.#ready = true;
    this.#installProbe();
    this.#installDepths();
    this.#installGetJobRecord();
    if (typeof this.#client.eval === 'function') {
      this.claimRenewal = {
        intervalMs: Math.floor(this.#visibilityTimeoutMs / 3),
        extend: async (name, id, token) => {
          const atomic = this.#atomic(
            [this.#key(name, 'processing'), this.#key(name, 'claims')],
            [id, token, this.#visibilityTimeoutMs],
          );
          return atomic !== null && (await atomic(EXTEND_SCRIPT)) === 1;
        },
      };
    } else if (!this.#warnedInactiveLease) {
      this.#warnedInactiveLease = true;
      this.#reporter?.report(
        new Error(
          'RedisQueue: visibilityTimeoutMs is inactive because the client has no eval; claims and reclaim are disabled',
        ),
      );
    }
  }

  /**
   * M70c: installs `isHealthy` from the client's `ping()` when present; leaves
   * it absent (unknown) otherwise.
   *
   * M131a V11-10: a client whose `status` says it LOST its connection
   * (`reconnecting`, `close`, `end`) answers `false` without I/O. ioredis parks
   * a stopped server's commands in its offline queue, so a ping there hangs
   * like a hung one and the indicator read `up`/unknown. A client that has not
   * connected yet (`wait`, `connecting` — an injected lazy client, such as the
   * generated node-redis helper's) still pings, which connects it. A PAUSED
   * server keeps `'ready'` (the TCP connection is open), so a pause still reads
   * `up`/unknown, the intended M119b rule.
   */
  #installProbe(): void {
    const client = this.#client;
    if (client !== null && typeof client.ping === 'function') {
      const ping = client.ping;
      this.isHealthy = async (): Promise<boolean> => {
        if (client.status !== undefined && DISCONNECTED_STATUSES.has(client.status)) {
          return false;
        }
        try {
          // ioredis `ping` reads `this.options` — an unbound call throws
          // `TypeError: Cannot read properties of undefined (reading 'options')`
          // and `isHealthy()` would report `false` forever against a healthy server.
          await ping.call(client);
          return true;
        } catch {
          return false;
        }
      };
    } else {
      delete this.isHealthy;
    }
  }

  async disconnect(): Promise<void> {
    this.#disconnects++;
    this.#scheduleConnection++;
    // Detached only after QUIT, in a finally: an ioredis client with no
    // 'error' listener prints QUIT's EPIPE on an unreachable server to the
    // console (M131a re-audit N-4), and a shared injected client must not report
    // into this stopped component afterwards.
    const watch = this.#watch;
    this.#watch = undefined;
    // Cleared before the close, which can fail or take its whole time limit: either way this queue
    // is no longer connected, and a later connect() of a queue built from a URL opens a new client.
    const client = this.#client;
    const opened = this.#ready;
    this.#client = null;
    this.#ready = false;
    delete this.isHealthy;
    delete this.depths;
    delete this.getJobRecord;
    delete this.claimRenewal;
    try {
      // A client this component built from a URL, or one a factory created, is
      // ours to close. A client the application passed in stays open for the
      // application; only our listener comes off.
      if (
        client !== null &&
        (this.#injectedClient === undefined || closesGivenRedisClient(client))
      ) {
        await closeOwnedRedisClient(client, opened);
      }
    } finally {
      watch?.detach();
    }
  }

  isReady(): boolean {
    return this.#ready;
  }

  async enqueue<T>(job: StoredJob<T>, waitMs?: number): Promise<void> {
    if (!this.#client) {
      throw new Error('RedisQueue is not connected');
    }

    const priority = job.priority ?? 0;
    // The per-priority ready sets are script-only: without `eval` every job
    // would land in level 0 regardless, so a priority above 0 is refused
    // before anything is written (plan M149 F2).
    if (priority > 0 && typeof this.#client.eval !== 'function') {
      throw new JobPriorityUnsupportedError('redis (the client has no eval; priorities need it)');
    }

    const readyKeys = this.#readyKeys(job.name);
    const jobsKey = this.#key(job.name, 'jobs');
    const payload = JSON.stringify(job);

    const atomic = this.#atomic(
      [jobsKey, ...readyKeys, this.#recordPrefix(job.name)],
      [
        job.id,
        payload,
        job.availableAtMs,
        priority,
        this.#recordsKept() ? '1' : '0',
        job.name,
        // The wait is empty when none was given; the script then keeps the
        // carried availableAtMs as the due time.
        waitMs === undefined ? '' : waitMs,
      ],
    );
    if (atomic !== null) {
      await atomic(ENQUEUE_SCRIPT);
      return;
    }

    // Store job payload
    await this.#client.hset(jobsKey, job.id, payload);

    // Add to the level-0 ready set with score = availableAtMs (the non-atomic
    // path never carries a priority above 0; `add` refuses those earlier, and
    // a wait needs the server's clock, so it applies only on the script path)
    await this.#client.zadd(this.#readyKey(job.name, 0), job.availableAtMs, job.id);
  }

  async reserve<T>(
    name: string,
    limit: number,
    nowMs: number,
    options?: ReserveOptions,
  ): Promise<readonly StoredJob<T>[]> {
    if (!this.#client) {
      throw new Error('RedisQueue is not connected');
    }

    const limiter: QueueRateLimit | undefined = options?.limiter;
    // The limiter is a GLOBAL limit, and without `eval` there is
    // no shared state to hold it — a per-instance window would multiply with
    // the replica count. Refused by name, never silently downgraded.
    if (limiter !== undefined && typeof this.#client.eval !== 'function') {
      throw new QueueRateLimitUnsupportedError(
        'redis (the client has no eval; the limiter needs it)',
      );
    }
    const readyKeys = this.#readyKeys(name);
    const processingKey = this.#key(name, 'processing');
    const jobsKey = this.#key(name, 'jobs');
    const reserveKeys = [
      ...readyKeys,
      processingKey,
      jobsKey,
      this.#key(name, 'claims'),
      this.#key(name, 'stalls'),
      this.#key(name, 'claimseq'),
      this.#key(name, 'rate'),
      this.#key(name, 'rate', 'config'),
      this.#recordPrefix(name),
    ];
    const limiterActive = limiter === undefined ? '0' : '1';
    const limiterMax = limiter === undefined ? 0 : limiter.max;
    const limiterDurationMs = limiter === undefined ? 0 : limiter.durationMs;
    const recordsEnabled = this.#recordsKept() ? '1' : '0';

    if (typeof this.#client.eval === 'function') {
      const leased: StoredJob<T>[] = [];
      let setAside = 0;
      // Unreadable rows give their slots back, so another round reads on until
      // the slots are filled, nothing more is due, or the cap is reached.
      while (leased.length < limit && setAside < RESERVE_MAX_SET_ASIDE) {
        const atomic = this.#atomic(reserveKeys, [
          limit - leased.length,
          this.#visibilityTimeoutMs,
          limiterActive,
          limiterMax,
          limiterDurationMs,
          recordsEnabled,
          // No nowMs: the script reads the server's TIME itself, so due
          // selection and reclaim do not follow the caller's clock.
        ]);
        if (atomic === null) break;
        let rows: unknown[];
        try {
          rows = (await atomic(RESERVE_SCRIPT)) as unknown[];
        } catch (error) {
          // The jobs of an earlier round are leased to this caller already, so
          // they are handed over; the next reserve meets the fault again.
          if (leased.length > 0) break;
          throw error;
        }
        // The conflict marker precedes the rows; the warning runs GUARDED:
        // a throwing warn sink must never reject the reserve and strand
        // leased jobs in processing.
        const conflict = typeof rows[0] === 'string' && rows[0] === RATE_CONFIG_CONFLICT;
        if (conflict) rows.shift();
        if (conflict) this.#warnRateConflict(name, limiter);
        const unreadable: { id: string; token: string }[] = [];
        for (const row of rows) {
          const [id, raw, stalls, claimToken] = row as readonly [string, string, number, string];
          const parsed = parseStoredJob(raw, name, id);
          if (parsed === null) {
            unreadable.push({ id, token: claimToken });
            continue;
          }
          leased.push({
            ...parsed,
            attempts: Math.max(parsed.attempts, 1) + stalls,
            claimToken,
          } as StoredJob<T>);
        }
        if (unreadable.length === 0) break;
        setAside += unreadable.length;
        if (!(await this.#setAsideRows(name, unreadable, nowMs))) break;
      }
      return leased;
    }

    // Get due jobs (score <= nowMs) — level 0 only, since without `eval` a
    // priority above 0 is refused at `add` (plan M149 F2).
    const dueIds = await this.#client.zrangebyscore(
      this.#readyKey(name, 0),
      '-inf',
      nowMs,
      'LIMIT',
      0,
      limit,
    );

    if (dueIds.length === 0) {
      return [];
    }

    const jobs: StoredJob<T>[] = [];
    let setAside = false;

    // For each due job: remove from ready, add to processing, fetch payload
    for (const id of dueIds) {
      // Remove from ready
      await this.#client.zrem(this.#readyKey(name, 0), id);

      // Add to processing with score = nowMs (reserved timestamp)
      await this.#client.zadd(processingKey, nowMs, id);

      // Fetch payload
      const raw = await this.#client.hget(jobsKey, id);
      if (raw === null) {
        // Nothing to deliver, and the id must not sit in processing forever.
        await this.#client.zrem(processingKey, id);
        continue;
      }
      const parsed = parseStoredJob(raw, name, id);
      if (parsed === null) {
        // A failure must not lose the jobs this call has taken already.
        try {
          await this.#setAside(name, id, '', nowMs);
          this.#warnUnreadable(name, id);
          setAside = true;
        } catch {
          this.#warnSetAsideFailed(name, id, 1, 'it stays in the processing set');
        }
        continue;
      }
      jobs.push(parsed as StoredJob<T>);
    }
    if (setAside) await this.#sweepAfterSetAside(name, nowMs);

    return jobs as readonly StoredJob<T>[];
  }

  /**
   * Sets aside the leased rows of one round whose stored body no reader
   * accepts. The rows go together, so one that waits for its time limit does
   * not use up the lease of the jobs taken with it. Rows that fail are
   * reported once, stay leased, and are tried again when the lease runs out.
   * A claim that another delivery took over is left alone, silently: that
   * delivery owns the job.
   *
   * @param name - Job name
   * @param rows - The id and claim token of each unreadable row
   * @param nowMs - Caller time, stamped on the dead set
   * @returns Whether at least one row was set aside
   */
  async #setAsideRows(
    name: string,
    rows: readonly { id: string; token: string }[],
    nowMs: number,
  ): Promise<boolean> {
    const settled = await Promise.allSettled(
      rows.map(({ id, token }) => this.#setAside(name, id, token, nowMs)),
    );
    let moved = false;
    const failed: string[] = [];
    settled.forEach((outcome, index) => {
      const { id } = rows[index];
      if (outcome.status === 'rejected') {
        failed.push(id);
      } else if (outcome.value) {
        moved = true;
        this.#warnUnreadable(name, id);
      }
    });
    if (failed.length > 0) {
      this.#warnSetAsideFailed(
        name,
        failed[0],
        failed.length,
        'it stays leased and is tried again when its lease runs out',
      );
    }
    if (moved) await this.#sweepAfterSetAside(name, nowMs);
    return moved;
  }

  /**
   * Moves one job with an unreadable body to the dead set, its bytes
   * unchanged. With `eval` one claim-checked script does it; without, the
   * payload moves before the dead-set insert, as in {@link RedisQueue.deadLetter}.
   *
   * @param name - Job name
   * @param id - Job id
   * @param token - The claim token of this delivery
   * @param nowMs - Caller time, stamped on the dead set
   * @returns `false` when another delivery holds the claim
   */
  async #setAside(name: string, id: string, token: string, nowMs: number): Promise<boolean> {
    const client = this.#client;
    if (client === null) throw new Error('RedisQueue is not connected');
    const processingKey = this.#key(name, 'processing');
    const deadKey = this.#key(name, 'dead');
    const atomic = this.#atomic(
      [
        processingKey,
        deadKey,
        this.#key(name, 'jobs'),
        this.#key(name, 'dead-jobs'),
        this.#key(name, 'claims'),
        this.#key(name, 'stalls'),
        this.#key(name, 'rate'),
        this.#recordPrefix(name),
      ],
      [
        id,
        token,
        this.#retention() === null ? '0' : '1',
        this.#recordsKept() ? '1' : '0',
        this.#results === false ? 0 : this.#results.retainFailedMs,
        nowMs,
      ],
    );
    if (atomic !== null) return (await atomic(SET_ASIDE_SCRIPT)) !== 0;
    // Last out of processing, so a failure on the way leaves the id in a set.
    await this.#moveDeadLetterPayload(name, id);
    await client.zadd(deadKey, nowMs, id);
    await client.zrem(processingKey, id);
    return true;
  }

  /**
   * Applies the dead-letter retention after a set-aside. A failure changes
   * nothing for the jobs of the call: the next dead job sweeps again.
   */
  async #sweepAfterSetAside(name: string, nowMs: number): Promise<void> {
    try {
      await this.#sweepDeadLetters(name, nowMs);
    } catch {
      // The next dead-letter or set-aside repeats the sweep.
    }
  }

  /**
   * Reports one unreadable stored body, with the job's name and id and
   * nothing from the body itself. Guarded: a throwing warn sink must not
   * reject the reserve.
   */
  #warnUnreadable(name: string, id: string): void {
    try {
      this.#reportWarning?.(
        `RedisQueue: the stored body of job ${logId(id)} on ${JSON.stringify(name)} ` +
          'is not a readable job; the job was set aside in the dead set',
      );
    } catch {
      // A throwing warn sink must not reject the reserve.
    }
  }

  /**
   * Reports once for all rows of one round that could not be set aside, with
   * the job's name, the first id and the count, and nothing from the body or
   * the error. Guarded: a throwing warn sink must not reject the reserve.
   */
  #warnSetAsideFailed(name: string, id: string, count: number, after: string): void {
    const others = count === 1 ? '' : ` and ${count - 1} more`;
    try {
      this.#reportWarning?.(
        `RedisQueue: setting aside the unreadable body of job ${logId(id)}${others} on ` +
          `${JSON.stringify(name)} failed; ${after}`,
      );
    } catch {
      // A throwing warn sink must not reject the reserve.
    }
  }

  /**
   * Warns once per name AND differing value that the registered limiter
   * differs from the last-seen one (the
   * window holds no authoritative setting — every reserve enforces its own
   * values, and this is the visibility that a fleet disagrees). Guarded:
   * a throwing sink must not reject the reserve.
   */
  #warnRateConflict(name: string, limiter: QueueRateLimit | undefined): void {
    if (limiter === undefined) return;
    const key = `${name}\u0000${limiter.max}\u0000${limiter.durationMs}`;
    if (this.#rateConflictWarned.has(key)) return;
    this.#rateConflictWarned.add(key);
    try {
      this.#reportWarning?.(
        `RedisQueue: the limiter registered for ${JSON.stringify(name)} ` +
          `({max: ${limiter.max}, durationMs: ${limiter.durationMs}}) differs from the last-seen ` +
          "setting another instance used on this window; enforcing the caller's own values",
      );
    } catch {
      // A throwing warn sink must not reject the reserve.
    }
  }

  async ack(
    name: string,
    id: string,
    claimToken?: string,
    resultJson?: string,
    failureName?: string,
  ): Promise<void> {
    if (!this.#client) {
      throw new Error('RedisQueue is not connected');
    }

    const processingKey = this.#key(name, 'processing');
    const jobsKey = this.#key(name, 'jobs');

    const atomic = this.#atomic(
      [
        processingKey,
        jobsKey,
        this.#key(name, 'claims'),
        this.#key(name, 'stalls'),
        this.#recordPrefix(name),
      ],
      [
        id,
        claimToken ?? '',
        resultJson ?? '',
        failureName ?? '',
        this.#recordsKept() ? '1' : '0',
        this.#results === false ? 0 : this.#results.retainCompletedMs,
      ],
    );
    if (atomic !== null) {
      if ((await atomic(ACK_SCRIPT)) === 0) throw new StaleClaimError();
      return;
    }

    // Remove from processing
    await this.#client.zrem(processingKey, id);

    // Optionally delete job payload (could keep for debugging)
    await this.#client.hdel(jobsKey, id);
  }

  async requeue<T>(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    claimToken?: string,
    waitMs?: number,
    unstarted = false,
  ): Promise<void> {
    if (!this.#client) {
      throw new Error('RedisQueue is not connected');
    }

    const processingKey = this.#key(name, 'processing');
    const jobsKey = this.#key(name, 'jobs');

    // Fetch current job
    const raw = await this.#client.hget(jobsKey, id);
    // `disconnect()` may have run during the read.
    if (!this.#client) throw new Error('RedisQueue is not connected');
    if (raw === null) {
      if (typeof this.#client.eval === 'function') throw new StaleClaimError();
      return;
    }

    const parsed = parseStoredJob(raw, name, id);
    if (parsed === null) {
      // The stored body is no longer a job that can run again. A fault or a
      // lost claim is answered as for any other requeue.
      const nowMs = availableAtMs - (waitMs ?? 0);
      if (!(await this.#setAside(name, id, claimToken ?? '', nowMs))) throw new StaleClaimError();
      this.#warnUnreadable(name, id);
      await this.#sweepAfterSetAside(name, nowMs);
      return;
    }

    // Update job from the STORED text: a body parseStoredJob accepted is
    // valid JSON of a valid job, and re-reading it keeps every stored
    // member in its stored place instead of rewriting the body in a
    // canonical order.
    const job = JSON.parse(raw) as StoredJob<T>;
    const updated: StoredJob<T> = { ...job, availableAtMs, attempts };
    const payload = JSON.stringify(updated);

    // The read above changes nothing, so a timeout there is harmless; the three
    // writes are the transition and run as one script.
    const atomic = this.#atomic(
      [
        jobsKey,
        processingKey,
        ...this.#readyKeys(name),
        this.#key(name, 'claims'),
        this.#key(name, 'stalls'),
        this.#recordPrefix(name),
        this.#key(name, 'rate'),
      ],
      [
        id,
        payload,
        availableAtMs,
        claimToken ?? '',
        this.#recordsKept() ? '1' : '0',
        attempts,
        // The wait is empty when none was given; the script then keeps the
        // carried availableAtMs as the due time.
        waitMs === undefined ? '' : waitMs,
        unstarted ? '1' : '0',
      ],
    );
    if (atomic !== null) {
      if ((await atomic(REQUEUE_SCRIPT)) === 0) throw new StaleClaimError();
      return;
    }

    // Update payload
    await this.#client.hset(jobsKey, id, payload);

    // Remove from processing
    await this.#client.zrem(processingKey, id);

    // Add back to the level-0 ready set with new score (priority stays in the
    // payload; without `eval` no priority above 0 was ever accepted, and a
    // wait needs the server's clock, so it applies only on the script path)
    await this.#client.zadd(this.#readyKey(name, 0), availableAtMs, id);
  }

  async deadLetter(
    name: string,
    id: string,
    nowMs: number,
    claimToken?: string,
    _reason?: 'attempts-exhausted' | 'abandoned',
    failureName?: string,
  ): Promise<void> {
    if (!this.#client) {
      throw new Error('RedisQueue is not connected');
    }

    const processingKey = this.#key(name, 'processing');
    const deadKey = this.#key(name, 'dead');

    const atomic = this.#atomic(
      [
        processingKey,
        deadKey,
        this.#key(name, 'jobs'),
        this.#key(name, 'dead-jobs'),
        this.#key(name, 'claims'),
        this.#key(name, 'stalls'),
        this.#recordPrefix(name),
      ],
      [
        id,
        nowMs,
        this.#retention() === null ? '0' : '1',
        claimToken ?? '',
        this.#recordsKept() ? '1' : '0',
        failureName ?? '',
        this.#results === false ? 0 : this.#results.retainFailedMs,
      ],
    );
    if (atomic !== null) {
      // The move and the dead-set insert land together, so a concurrent sweep
      // can never see a member whose payload has not been moved yet.
      if ((await atomic(DEAD_LETTER_SCRIPT)) === 0) throw new StaleClaimError();
      await this.#sweepDeadLetters(name, nowMs);
      return;
    }

    // Remove from processing
    await this.#client.zrem(processingKey, id);

    // X8-4: the retained payload had no TTL and no trim, so the jobs hash grew
    // without bound for the lifetime of the deployment. The TTL is opt-in
    // because dropping a dead job's payload by default would remove the
    // debugging value the retention exists for.
    //
    // The payload moves BEFORE the dead-set insert. These commands are not one
    // atomic unit, so ordering is what keeps a concurrent sweep consistent: a
    // sweep reads the dead set, and reaching a member whose payload has not
    // been written yet deletes the member and leaves the payload behind with
    // nothing that can ever find it again.
    await this.#moveDeadLetterPayload(name, id);

    // Add to dead set with score = nowMs (keep payload in jobs hash for debugging)
    await this.#client.zadd(deadKey, nowMs, id);

    await this.#sweepDeadLetters(name, nowMs);
  }

  /**
   * Returns a runner for one atomic Lua transition over `keys` and `args`, or
   * `null` when the client has no `eval` and the caller must fall back to
   * separate commands (see `IRedisQueueClient.eval`).
   *
   * @param keys - The script's `KEYS`
   * @param args - The script's `ARGV`
   * @returns A function running a script with those keys and args, or `null`
   */
  #atomic(
    keys: readonly string[],
    args: readonly (string | number)[],
  ): ((script: string) => Promise<unknown>) | null {
    const client = this.#client;
    if (client === null || typeof client.eval !== 'function') {
      return null;
    }
    const evaluate = client.eval;
    // Bound to the client: ioredis reads `this` inside every command method.
    return (script) => evaluate.call(client, script, keys.length, ...keys, ...args);
  }

  /**
   * Moves a dead job's payload out of the LIVE jobs hash, when a TTL is set.
   *
   * The payload goes into a dedicated `queue:<name>:dead-jobs`, and the expiry
   * {@link RedisQueue.#sweepDeadLetters} applies lands on that key and the dead
   * set — never on `queue:<name>:jobs`. That hash holds the payload of every
   * job for this name, not only dead ones, so expiring it destroys work that is
   * merely queued: Redis keeps a key's TTL across later `HSET`s (measured), so
   * jobs enqueued after the first dead-letter inherit the countdown, and
   * `reserve` cannot return a job whose payload is missing. That is silent,
   * permanent loss of queued work — caused by
   * an option whose purpose is bounding DEAD payloads.
   *
   * Issued BEFORE the caller's `ZADD` into the dead set. None of these commands
   * is atomic with the next, and a sweep reads the dead set, so a member that
   * became visible before its payload was written can be swept by a concurrent
   * `deadLetter` — deleting the member and stranding the payload where no later
   * sweep can reach it, since every sweep starts from the dead set. Writing
   * first means a sweep either misses the id entirely, and a later one collects
   * it, or finds both together.
   *
   * A no-op when no TTL is configured, and when the injected client does not
   * expose `expire` — the member is optional so an existing fake still
   * type-checks, and reporting a retention the client cannot enforce would be
   * worse than not applying one. Without a TTL the payload stays in the jobs
   * hash exactly as it always has.
   *
   * @param name - Job name
   * @param id - The dead-lettered job's id
   */
  async #moveDeadLetterPayload(name: string, id: string): Promise<void> {
    const retention = this.#retention();
    if (retention === null) {
      return;
    }
    const { client } = retention;
    const jobsKey = this.#key(name, 'jobs');
    const deadJobsKey = this.#key(name, 'dead-jobs');

    // Move the payload out of the LIVE hash: that key holds every queued job's
    // payload for this name, so it can carry no expiry of its own.
    const raw = await client.hget(jobsKey, id);
    if (raw !== null) {
      await client.hset(deadJobsKey, id, raw);
      await client.hdel(jobsKey, id);
    }
  }

  /**
   * Drops every dead-letter that has outlived the retention, and re-arms the
   * key-level backstop.
   *
   * Retention is enforced PER PAYLOAD, by sweeping the dead set — which is
   * scored by dead-letter time — for members older than the TTL and deleting
   * both the member and its payload. Redis has no per-member expiry on a sorted
   * set or a hash, and a key-level `EXPIRE` alone is not equivalent: every new
   * dead-letter renews it, so a queue that keeps failing would retain its
   * oldest payloads forever, which is the opposite of what the option promises
   * and the case where growth actually matters.
   *
   * The key-level expiry is kept BESIDE the sweep, as the backstop for the one
   * case the sweep cannot reach: a queue that dead-letters once and then goes
   * quiet never runs another sweep, so without it that last payload would
   * outlive its retention indefinitely.
   *
   * Together they bound retention rather than pin it: a payload lives at least
   * the TTL, and at most the TTL past the LAST dead-letter — just under twice
   * it for one that dies immediately before a burst that then stops. The
   * backstop is armed from `nowMs` and not from the oldest survivor because one
   * key carries one deadline, and the oldest survivor's would delete the newer
   * payloads sharing the key before their own retention elapsed. Erring late is
   * the deliberate side: an early drop destroys the debugging data the option
   * exists to keep. Exact per-payload expiry is not available — Redis has no
   * per-member TTL on a sorted set, and every payload shares the dead-jobs key.
   *
   * @param name - Job name
   * @param nowMs - Wall-clock time of this dead-letter, the sweep's reference
   */
  async #sweepDeadLetters(name: string, nowMs: number): Promise<void> {
    const retention = this.#retention();
    if (retention === null) {
      return;
    }
    const { client, ttlMs } = retention;
    const deadKey = this.#key(name, 'dead');
    const deadJobsKey = this.#key(name, 'dead-jobs');

    // Sweep whatever has now outlived the retention.
    const expired = await client.zrangebyscore(deadKey, 0, nowMs - ttlMs);
    if (expired.length > 0) {
      await client.hdel(deadJobsKey, ...expired);
      await client.zrem(deadKey, ...expired);
    }

    const seconds = Math.max(1, Math.ceil(ttlMs / 1000));
    await client.expire(deadKey, seconds);
    await client.expire(deadJobsKey, seconds);
  }

  /**
   * The client and TTL to run the retention path against, or `null` when there
   * is no retention to run — no TTL configured, not connected, or a client that
   * cannot `expire`. One reader, so the move and the sweep cannot disagree
   * about whether retention is active, and it hands back the TTL so neither
   * has to re-test a condition this already decided.
   *
   * @returns The client narrowed to carry `expire`, with the TTL, or `null`
   */
  #retention(): { client: IRedisQueueClient & RetentionCommands; ttlMs: number } | null {
    const client = this.#client;
    const ttlMs = this.#deadLetterTtlMs;
    if (ttlMs === undefined || client === null || typeof client.expire !== 'function') {
      return null;
    }
    return { client: client as IRedisQueueClient & RetentionCommands, ttlMs };
  }

  /**
   * Whether the adapter's script writes maintain job records: records need
   * `eval` (the scripts are the only writer) and must not be disabled.
   */
  #recordsKept(): boolean {
    return this.#results !== false;
  }

  /**
   * Writes one validated progress value into the job's record, through the
   * claim-checked script. Resolves without writing when records are off or
   * the client has no `eval` — records are script-only (plan M149 F1, F2).
   *
   * @param name - Job name
   * @param id - Job id
   * @param claimToken - The delivery token `runJob` settles with
   * @param progressJson - The validated progress value, JSON-encoded
   * @since 0.14.0
   */
  async updateJobProgress(
    name: string,
    id: string,
    claimToken: string,
    progressJson: string,
  ): Promise<void> {
    if (!this.#recordsKept()) return;
    const atomic = this.#atomic(
      [this.#key(name, 'claims'), this.#recordPrefix(name)],
      [id, claimToken, progressJson],
    );
    if (atomic === null) return;
    await atomic(UPDATE_PROGRESS_SCRIPT);
  }

  /**
   * Reads one job's record hash and rebuilds the committed record. Installed
   * at `connect` only when the client has `eval` and records are enabled —
   * records are script-only, so a client without `eval` keeps none (plan M149
   * F2), and the presence of this member is exactly how `QueueService.getJob`
   * tells "no records" from "no record for this id". The whole hash is read
   * with one script, so a concurrent settle or expiry cannot return
   * a torn half-record.
   *
   * An id that carries a `:` answers `null` without asking Redis: the id
   * completes the record key, and could carry it into another name's key
   * space.
   *
   * @param name - Job name
   * @param id - Job id
   * @returns The record, or `null` when none exists
   * @since 0.14.0
   */
  getJobRecord?: (name: string, id: string) => Promise<JobStateRecord | null>;

  /** Installs {@link getJobRecord} for the current client, or removes it. */
  #installGetJobRecord(): void {
    const client = this.#client;
    if (client === null || !this.#recordsKept() || typeof client.eval !== 'function') {
      delete this.getJobRecord;
      return;
    }
    const evaluate = client.eval;
    this.getJobRecord = async (name: string, id: string): Promise<JobStateRecord | null> => {
      // The id completes the record key, so an id that carries a `:` can make
      // the key land inside another name's key space. Such a read is refused
      // here, without asking Redis.
      if (typeof id !== 'string' || id.includes(':')) return null;
      const flat = (await evaluate.call(
        client,
        GET_RECORD_SCRIPT,
        1,
        this.#recordPrefix(name) + id,
      )) as string[];
      if (!Array.isArray(flat) || flat.length === 0) return null;
      const fields: Record<string, string> = {};
      for (let i = 0; i + 1 < flat.length; i += 2) {
        fields[flat[i]!] = flat[i + 1]!;
      }
      // The key names the job, so the call's own name and id are its identity:
      // a record the reserve script created (a producer that keeps no
      // records) holds no `id` or `name` field of its own.
      const decoded = decodeJobRecord({ ...fields, id, name });
      if (decoded === null) {
        const seen = `${name}\u0000${id}`;
        if (!this.#recordWarned.has(seen)) {
          this.#recordWarned.add(seen);
          try {
            this.#reportWarning?.(
              `RedisQueue: the stored record of job ${logId(id)} on ` +
                `${JSON.stringify(name)} is damaged and reads as if none was kept`,
            );
          } catch {
            // A throwing warn sink must not reject the read.
          }
        }
        return null;
      }
      return decoded;
    };
  }

  /**
   * M70k (X8-4): counts this name's three states with one `ZCARD` each.
   *
   * Absent on a client that does not expose `zcard`, which is why the member is
   * an assigned property rather than a declared method — the health indicator
   * must be able to tell "cannot report" from "nothing there". Absent again
   * after {@link disconnect}, for the same reason `isHealthy` is: the closure
   * captures the client it was installed for, so leaving it in place would
   * answer a depth read with that dead client's rejection instead of the
   * absence that says the adapter cannot count right now.
   *
   * Since M149 D4 `ready` is the sum of every priority level's ready set: one
   * script when the client has `eval`, one `ZCARD` per level otherwise.
   *
   * @param name - Job name
   * @returns The depth of each state
   * @since 0.3.0
   */
  depths?: (name: string) => Promise<QueueDepths>;

  /**
   * Installs {@link depths} when the resolved client can count a sorted set,
   * and removes it when the client cannot — the same shape as
   * {@link RedisQueue.isHealthy}'s installer, holding the same invariant:
   * `depths` is present exactly when the CURRENT client can answer it.
   */
  #installDepths(): void {
    const client = this.#client;
    if (client === null || typeof client.zcard !== 'function') {
      delete this.depths;
      return;
    }
    const zcard = client.zcard;
    if (typeof client.eval === 'function') {
      const evaluate = client.eval;
      this.depths = async (name: string): Promise<QueueDepths> => {
        const keys = [
          ...this.#readyKeys(name),
          this.#key(name, 'processing'),
          this.#key(name, 'dead'),
        ];
        // Bound to the client for the same reason M70c bound `ping`.
        const counts = (await evaluate.call(
          client,
          DEPTHS_SCRIPT,
          keys.length,
          ...keys,
        )) as number[];
        return { ready: counts[0] ?? 0, processing: counts[1] ?? 0, dead: counts[2] ?? 0 };
      };
      return;
    }
    this.depths = async (name: string): Promise<QueueDepths> => {
      const levelKeys = this.#readyKeys(name);
      // Bound to the client for the same reason M70c bound `ping`.
      const counts = await Promise.all([
        ...levelKeys.map((key) => zcard.call(client, key)),
        zcard.call(client, this.#key(name, 'processing')),
        zcard.call(client, this.#key(name, 'dead')),
      ]);
      const ready = counts.slice(0, levelKeys.length).reduce((sum, n) => sum + n, 0);
      return {
        ready,
        processing: counts[levelKeys.length] ?? 0,
        dead: counts[levelKeys.length + 1] ?? 0,
      };
    };
  }

  /** Writes a schedule on Redis's clock. @since 0.15.0 */
  storeRecurring(
    id: string,
    cron: string,
    raw: string,
    _nowMs: number,
    epoch: string,
  ): Promise<void> {
    return this.#withSchedules((client, active) =>
      this.#schedules.store(client, id, cron, raw, epoch, active),
    );
  }

  /** Removes one schedule. @since 0.15.0 */
  removeRecurring(id: string): Promise<boolean> {
    return this.#withSchedules((client, active) => this.#schedules.remove(client, id, active));
  }

  /** Lists active schedules. @since 0.15.0 */
  listRecurring(): Promise<readonly RecurringSchedule[]> {
    return this.#withSchedules((client, active) => this.#schedules.list(client, active));
  }

  /** Reads up to 100 due schedules on Redis's clock. @since 0.15.0 */
  fetchRecurringDue(
    _nowMs: number,
    newEpoch: () => string,
    active: () => boolean,
  ): Promise<IRecurringBatch> {
    return this.#withSchedules((client, current) =>
      this.#schedules.due(client, newEpoch, () => current() && active()),
    );
  }

  /** Fires one occurrence if its original body and score still match. @since 0.15.0 */
  fireRecurring(
    occurrence: IRecurringOccurrence,
    next: { readonly job: StoredJob; readonly nextRunAtMs: number } | null,
    active: () => boolean,
  ): Promise<boolean> {
    const name = next?.job.name ?? '';
    return this.#withSchedules((client, current) =>
      this.#schedules.fire(client, occurrence, next, () => current() && active(), [
        this.#key(name, 'jobs'),
        this.#readyKey(name, 0),
        next !== null && this.#recordsKept() ? this.#recordPrefix(name) + next.job.id : '',
      ]),
    );
  }

  #withSchedules<T>(
    run: (client: IRedisQueueClient, active: () => boolean) => Promise<T>,
  ): Promise<T> {
    const client = this.#client;
    const generation = this.#scheduleConnection;
    if (client === null || !this.#ready)
      return Promise.reject(new Error('RedisQueue is not connected'));
    return run(client, () => generation === this.#scheduleConnection);
  }

  #warnSchedule(message: string): void {
    try {
      this.#reportWarning?.(message);
    } catch {
      // A warning sink cannot interrupt the store.
    }
  }
}
