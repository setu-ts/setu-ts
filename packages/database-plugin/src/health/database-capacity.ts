/**
 * Internal adapter→plugin bridge for database pool capacity (M90b).
 *
 * `DatabasePlugin` is feature-agnostic over its adapters: every built-in arm
 * and the `'custom'` arm flow through the same `IDatabaseAdapter` value, and
 * `common`'s port stays lifecycle-shaped. Pool capacity is therefore not a
 * port member — it is a symbol the Drizzle adapter attaches to itself when
 * pg counters are available or the application configured a
 * {@linkcode DatabasePoolCapacity}-producing `poolStats` callback, and the
 * plugin feature-detects that symbol. Absent, the
 * health indicator carries no capacity fields and reads saturation from the
 * probe's own acquire timeout or pool refusal, or from callers queueing in a
 * mysql2 pool (`pool-queue.ts`).
 *
 * NOT exported from `src/index.ts` — the published surface is the
 * {@linkcode DatabasePoolCapacity} type and the `DrizzleAdapterOptions.poolStats`
 * option; this module is the wiring between two files of the same package.
 *
 * @module
 * @internal
 */
import type { IDatabaseAdapter } from '@setu-ts/common';
import type { DatabasePoolCapacity } from '../interfaces/index.ts';

/**
 * Symbol key under which an adapter exposes its capacity reader.
 *
 * `Symbol.for` so two copies of the package in one process still agree on
 * the key — the same reasoning as every cross-copy brand in this repo.
 */
export const DATABASE_POOL_CAPACITY: unique symbol = Symbol.for(
  'setu-ts.database-plugin.pool-capacity',
);

/**
 * Validates a value as a {@linkcode DatabasePoolCapacity} snapshot.
 *
 * The reader returns whatever the application's `poolStats` callback, or the
 * default pg-pool counter reader, returned — application-owned code this package cannot type-check at the
 * boundary — so the plugin validates before publishing. Every field must be
 * a finite, non-negative counter, and `idle` cannot exceed `total` (the
 * published type documents `total` as idle + in use): a `NaN`, an infinite
 * or negative counter, or an `idle > total` pair is a broken reading, not a
 * capacity.
 *
 * @param value - The candidate snapshot
 * @returns `true` when `value` is a well-formed capacity snapshot
 */
export function isDatabasePoolCapacity(value: unknown): value is DatabasePoolCapacity {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.total === 'number' &&
    Number.isFinite(candidate.total) &&
    candidate.total >= 0 &&
    typeof candidate.idle === 'number' &&
    Number.isFinite(candidate.idle) &&
    candidate.idle >= 0 &&
    candidate.idle <= candidate.total &&
    typeof candidate.waiting === 'number' &&
    Number.isFinite(candidate.waiting) &&
    candidate.waiting >= 0
  );
}

/**
 * Reads the pool-capacity snapshot from an adapter that exposes the seam.
 *
 * A malformed snapshot — the application's callback returning a partial or
 * non-numeric object — is `undefined`, exactly like an adapter without the
 * seam: neither may publish a wrong number ({@linkcode hasPoolCapacitySource}
 * tells the two apart). A callback
 * that THROWS (a getter over a closed or faulty pool, a driver error) is
 * handled the same way: the failure
 * is folded into the same `undefined` answer instead of rejecting the
 * health indicator.
 *
 * @param adapter - The connected adapter
 * @returns The validated snapshot, or `undefined` when unavailable
 */
export function readPoolCapacity(adapter: IDatabaseAdapter): DatabasePoolCapacity | undefined {
  const reader = (adapter as unknown as Record<symbol, unknown>)[DATABASE_POOL_CAPACITY];
  if (typeof reader !== 'function') {
    return undefined;
  }
  try {
    const snapshot = (reader as () => unknown)();
    return isDatabasePoolCapacity(snapshot) ? snapshot : undefined;
  } catch {
    // Handled above: a throwing application callback means "capacity is
    // unavailable this poll".
    return undefined;
  }
}

/**
 * Whether the adapter has a capacity source at all.
 *
 * It separates "no `poolStats` and no default counters" from a source that
 * exists and could not be read: the second is broken evidence, and the
 * indicator reports it as `degraded` rather than guessing.
 *
 * @param adapter - The connected adapter
 * @returns `true` when the adapter exposes the capacity seam
 */
export function hasPoolCapacitySource(adapter: IDatabaseAdapter): boolean {
  return (
    typeof (adapter as unknown as Record<symbol, unknown>)[DATABASE_POOL_CAPACITY] === 'function'
  );
}

/**
 * Whether a capacity snapshot shows a saturated pool: every connection busy
 * and at least one caller waiting (M101a V8-3).
 *
 * @param capacity - A validated snapshot from {@linkcode readPoolCapacity}
 * @returns `true` when `idle === 0 && waiting > 0`
 */
export function isSaturated(capacity: DatabasePoolCapacity): boolean {
  return capacity.idle === 0 && capacity.waiting > 0;
}

/**
 * Internal rejection of a reachability probe that was deliberately not run
 * because the pool is saturated (M101a V8-3). Never exported from the
 * package barrel; the service maps any probe rejection to `undefined`.
 */
export class PoolSaturatedProbeSkipped extends Error {
  /** Creates the skip error. */
  constructor() {
    super('Reachability probe skipped: the connection pool is saturated.');
    this.name = 'PoolSaturatedProbeSkipped';
  }
}

/**
 * Symbol key under which an adapter exposes whether its last reachability
 * probe timed out waiting for a busy pool client (M139f V8-3).
 *
 * pg-pool removes the waiter before it rejects, so `waiting` reads 0 by the
 * time the indicator looks: the timeout itself is the saturation evidence.
 * Attached with {@linkcode DATABASE_QUERY_PROGRESS}, because only the progress
 * count can then tell a saturated pool from a hung database, and whether or
 * not a capacity source exists: mysql2 exposes no counters, and its refusal
 * alone says the pool was full.
 */
export const DATABASE_PROBE_ACQUIRE_TIMEOUT: unique symbol = Symbol.for(
  'setu-ts.database-plugin.probe-acquire-timeout',
);

/**
 * Reads whether the adapter's last reachability probe timed out waiting for
 * a pool client.
 *
 * @param adapter - The connected adapter
 * @returns `true` only when the adapter exposes the seam and it reports
 *   `true`; an absent or throwing reader is `false`
 */
export function probeHitAcquireTimeout(adapter: IDatabaseAdapter): boolean {
  const reader = (adapter as unknown as Record<symbol, unknown>)[DATABASE_PROBE_ACQUIRE_TIMEOUT];
  if (typeof reader !== 'function') {
    return false;
  }
  try {
    return (reader as () => unknown)() === true;
  } catch {
    return false;
  }
}

/**
 * Symbol key under which an adapter keeps the error its last reachability
 * probe answered `false` for. The plugin logs it; the health report never
 * carries it.
 */
export const DATABASE_PROBE_ERROR: unique symbol = Symbol.for(
  'setu-ts.database-plugin.probe-error',
);

/**
 * Reads the error the adapter's last reachability probe failed with.
 *
 * @param adapter - The connected adapter
 * @returns The kept error, or `undefined` when the last probe passed or the
 *   adapter exposes no seam; a throwing reader is `undefined`
 */
export function readLastProbeError(adapter: IDatabaseAdapter): unknown {
  const reader = (adapter as unknown as Record<symbol, unknown>)[DATABASE_PROBE_ERROR];
  if (typeof reader !== 'function') {
    return undefined;
  }
  try {
    return (reader as () => unknown)();
  } catch {
    return undefined;
  }
}

/**
 * Symbol key under which an adapter exposes a monotonically increasing count
 * of the queries it has seen COMPLETE (M101a V8-3 review fix): adapter calls
 * that resolved or whose statement the server refused itself and, on pg-pool,
 * client releases without an error. The two can overlap, so the count is
 * progress evidence, not a query metric. Needed because a saturated pool and a hung database both show `idle === 0 && waiting > 0`,
 * and only the second stops completing queries.
 */
export const DATABASE_QUERY_PROGRESS: unique symbol = Symbol.for(
  'setu-ts.database-plugin.query-progress',
);

/**
 * How recently a query must have been observed completing for a saturated
 * pool to read `up` rather than `degraded`, in milliseconds.
 *
 * Progress is observed per health poll, by a change in the completed-query
 * count since the previous poll, so detection of a hung database lags by at
 * most one poll interval plus this window.
 */
export const QUERY_PROGRESS_WINDOW_MS = 10_000;

/**
 * Symbol key under which an adapter says that queries run which its
 * {@linkcode DATABASE_QUERY_PROGRESS} count does not include — for the Drizzle
 * adapter, once the typed query seam has handed out the native instance. A count
 * that does not move then proves nothing; one that moves is still progress. On
 * pg-pool the plugin's release observer sees those queries and clears it.
 */
export const DATABASE_UNCOUNTED_QUERIES: unique symbol = Symbol.for(
  'setu-ts.database-plugin.uncounted-queries',
);

/**
 * Reads the completed-query count from an adapter that exposes the seam.
 *
 * @param adapter - The connected adapter
 * @returns The count, or `undefined` when the adapter does not report progress
 *   or the reader returns anything but a count
 */
export function readQueryProgress(adapter: IDatabaseAdapter): number | undefined {
  const reader = (adapter as unknown as Record<symbol, unknown>)[DATABASE_QUERY_PROGRESS];
  if (typeof reader !== 'function') {
    return undefined;
  }
  const count = (reader as () => unknown)();
  return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : undefined;
}

/**
 * Whether the adapter's completed-query count misses queries.
 *
 * @param adapter - The connected adapter
 * @returns `true` when the adapter exposes {@linkcode DATABASE_UNCOUNTED_QUERIES} and it says so
 */
export function hasUncountedQueries(adapter: IDatabaseAdapter): boolean {
  const reader = (adapter as unknown as Record<symbol, unknown>)[DATABASE_UNCOUNTED_QUERIES];
  return typeof reader === 'function' && (reader as () => unknown)() === true;
}

/**
 * Tracks when an adapter's completed-query count last moved, on the caller's
 * monotonic clock, so the health indicator can tell a saturated pool that is
 * still serving from one waiting on a database that stopped answering.
 */
export class QueryProgressTracker {
  #lastCount: number | undefined;
  #lastProgressAt: number | undefined;

  /**
   * Records one poll's reading.
   *
   * The first reading has no predecessor: a non-zero count is taken as
   * progress now, so a pool saturated at the first poll gets one window's
   * benefit of the doubt; a zero count records nothing.
   *
   * @param count - A {@linkcode readQueryProgress} reading; `undefined` records
   *   nothing
   * @param nowMs - A monotonic reading (`runtime.hrtime()`)
   */
  observe(count: ReturnType<typeof readQueryProgress>, nowMs: number): void {
    if (typeof count !== 'number') {
      return;
    }
    const previous = this.#lastCount;
    this.#lastCount = count;
    if (previous === undefined ? count > 0 : count !== previous) {
      this.#lastProgressAt = nowMs;
    }
  }

  /**
   * Whether a query was observed completing within
   * {@linkcode QUERY_PROGRESS_WINDOW_MS} of `nowMs`.
   *
   * @param nowMs - A monotonic reading on the same clock as {@link observe}
   * @returns `false` when no progress has ever been observed
   */
  progressedWithin(nowMs: number): boolean {
    return (
      this.#lastProgressAt !== undefined && nowMs - this.#lastProgressAt <= QUERY_PROGRESS_WINDOW_MS
    );
  }
}
