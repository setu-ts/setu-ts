/** Notices callers queueing in a mysql2 pool from its events. @module */
import type { IDatabaseAdapter } from '@setu-ts/common';

/** Symbol key under which an adapter exposes its {@linkcode PoolQueueReading}. */
export const DATABASE_POOL_QUEUED: unique symbol = Symbol.for(
  'setu-ts.database-plugin.pool-queued',
);

/** Whether a caller had to queue since the reading was last cleared. */
interface PoolQueueReading {
  queued: boolean;
}

/** The part of a mysql2 pool (callback or promise) the observer uses. */
interface QueueingPool {
  getConnection: unknown;
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

/**
 * Watches a mysql2 pool for callers queueing behind busy connections.
 *
 * mysql2 publishes no pool counters. It emits `enqueue` when every connection
 * is busy and a caller has to wait. A freed connection goes to the next waiter
 * silently, and `acquire` also fires for a newly opened connection while others
 * still wait. `release` does mean that nobody waits now, but the question is
 * whether the pool was full since the probe started. So neither clears the
 * reading: a starting reachability probe does, and any `enqueue` until the next
 * probe, the probe's own included, says the pool was full.
 *
 * This says the pool was full, not why: a hung database fills it too, so the
 * indicator must also see queries complete. It cannot say how many callers
 * wait, so it is no capacity snapshot, and the reachability probe still runs.
 *
 * @param database - The application-owned Drizzle instance
 * @param adapter - The connected adapter that receives the seam
 * @returns The shutdown cleanup, or undefined for a client that is not a mysql2 pool
 * @internal
 */
export function observePoolQueue(
  database: unknown,
  adapter: IDatabaseAdapter,
): (() => void) | undefined {
  const client = (database as { $client?: unknown } | null | undefined)?.$client;
  const pool = client as Partial<QueueingPool> | null | undefined;
  if (
    typeof pool?.getConnection !== 'function' ||
    typeof pool.on !== 'function' ||
    typeof pool.removeListener !== 'function'
  )
    return undefined;
  const watched = pool as QueueingPool;
  const reading: PoolQueueReading = { queued: false };
  const enqueued = (): void => {
    reading.queued = true;
  };
  watched.on('enqueue', enqueued);
  const seams = adapter as unknown as Record<symbol, unknown>;
  seams[DATABASE_POOL_QUEUED] = reading;
  return () => {
    watched.removeListener('enqueue', enqueued);
    delete seams[DATABASE_POOL_QUEUED];
  };
}

/** The adapter's reading, when {@linkcode observePoolQueue} watches its pool. */
function readingOf(adapter: IDatabaseAdapter): PoolQueueReading | undefined {
  return (adapter as unknown as Record<symbol, PoolQueueReading | undefined>)[DATABASE_POOL_QUEUED];
}

/**
 * Clears the reading; called as each reachability probe starts.
 *
 * @param adapter - The connected adapter
 */
export function clearQueuedCallers(adapter: IDatabaseAdapter): void {
  const reading = readingOf(adapter);
  if (reading !== undefined) reading.queued = false;
}

/**
 * Whether a caller had to queue in the pool since the latest probe started.
 *
 * @param adapter - The connected adapter
 * @returns `true` only when {@linkcode observePoolQueue} watches its pool and
 *   saw a caller queue
 */
export function hasQueuedCallers(adapter: IDatabaseAdapter): boolean {
  return readingOf(adapter)?.queued === true;
}
