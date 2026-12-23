/**
 * M101a V8-3 — the Drizzle reachability probe tells pool saturation from an
 * outage.
 *
 * A saturated pool (every connection busy, callers waiting) is DATA, not an
 * outage: the probe must neither queue a `SELECT 1` behind it nor answer
 * `false`. It rejects instead, so `DatabaseService.reachability()` reports
 * `undefined`, and the indicator reads the capacity snapshot to decide.
 */
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { pgTable, text } from 'drizzle-orm/pg-core';
import type { DatabasePoolCapacity } from '../../src/interfaces/index.ts';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { createDrizzleDatabase, DatabaseService } from '../../src/index.ts';
import { isUnansweredConnect } from '../../src/errors/classify.ts';
import {
  DRIZZLE_QUERY_HANDLE,
  type DrizzleQueryHandleProvider,
} from '../../src/query/drizzle-query.ts';
import {
  DATABASE_PROBE_ACQUIRE_TIMEOUT,
  DATABASE_QUERY_PROGRESS,
  hasUncountedQueries,
  isSaturated,
  hasPoolCapacitySource,
  probeHitAcquireTimeout,
  PoolSaturatedProbeSkipped,
  QUERY_PROGRESS_WINDOW_MS,
  QueryProgressTracker,
  readQueryProgress,
} from '../../src/health/database-capacity.ts';
import type { IDatabaseAdapter } from '@setu-ts/common';

const tenants = pgTable('tenants', {
  id: text('id').primaryKey(),
});

/** The exact text node-postgres rejects with when `connectionTimeoutMillis` elapses. */
const POOL_TIMEOUT = 'timeout exceeded when trying to connect';

function makeAdapter(
  respond: (sql: string) => Promise<{ rows: unknown[] }>,
  poolStats?: () => DatabasePoolCapacity,
): { adapter: DrizzleAdapter; seen: string[] } {
  const seen: string[] = [];
  const database = drizzle((sql) => {
    seen.push(sql);
    return respond(sql);
  });
  const adapter = new DrizzleAdapter({
    drizzleInstance: createDrizzleDatabase(database, (instance, work) =>
      instance.transaction(work),
    ),
    drizzleTables: { Tenant: tenants },
    ...(poolStats !== undefined && { poolStats }),
  });
  return { adapter, seen };
}

describe('DrizzleAdapter probe under pool saturation (M101a V8-3)', () => {
  it('does not queue a SELECT 1 behind a saturated pool, and rejects instead of answering false', async () => {
    const { adapter, seen } = makeAdapter(
      () => Promise.resolve({ rows: [] }),
      () => ({ total: 3, idle: 0, waiting: 4 }),
    );
    await adapter.connect();

    await expect(adapter.isHealthy!()).rejects.toBeInstanceOf(PoolSaturatedProbeSkipped);
    expect(seen).toEqual([]);
  });

  it('runs the SELECT 1 when the pool has idle capacity', async () => {
    const { adapter, seen } = makeAdapter(
      () => Promise.resolve({ rows: [] }),
      () => ({ total: 3, idle: 1, waiting: 0 }),
    );
    await adapter.connect();

    expect(await adapter.isHealthy!()).toBe(true);
    expect(seen).toContain('SELECT 1');
  });

  it('runs the SELECT 1 when every connection is busy but nobody is waiting', async () => {
    const { adapter, seen } = makeAdapter(
      () => Promise.resolve({ rows: [] }),
      () => ({ total: 3, idle: 0, waiting: 0 }),
    );
    await adapter.connect();

    expect(await adapter.isHealthy!()).toBe(true);
    expect(seen).toContain('SELECT 1');
  });

  it('rethrows a pool-exhaustion rejection rather than mapping it to false', async () => {
    // drizzle-orm 0.45 wraps the driver rejection in its own query error,
    // with the driver error as `cause` — which is why the match walks the
    // chain rather than reading the top-level message.
    const { adapter } = makeAdapter(() => Promise.reject(new Error(POOL_TIMEOUT)));
    await adapter.connect();

    const rejection = await adapter.isHealthy!().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(Error);
    expect(isUnansweredConnect(rejection)).toBe(true);
  });

  it('rethrows exhaustion wrapped in a cause chain', async () => {
    const wrapped = new Error('pool failure', { cause: new Error(POOL_TIMEOUT) });
    const { adapter } = makeAdapter(() => Promise.reject(wrapped));
    await adapter.connect();

    const rejection = await adapter.isHealthy!().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isUnansweredConnect(rejection)).toBe(true);
  });

  it('still answers false for a refused connection, so an outage reads as a fact', async () => {
    const { adapter } = makeAdapter(
      () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
      () => ({ total: 3, idle: 1, waiting: 0 }),
    );
    await adapter.connect();

    expect(await adapter.isHealthy!()).toBe(false);
  });

  it('reports a skipped probe as undefined through the service, never false', async () => {
    const { adapter } = makeAdapter(
      () => Promise.resolve({ rows: [] }),
      () => ({ total: 3, idle: 0, waiting: 2 }),
    );
    await adapter.connect();
    const service = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'drizzle',
    );

    expect(await service.reachability()).toBeUndefined();
  });
});

describe('isUnansweredConnect', () => {
  const cases: ReadonlyArray<readonly [string, unknown, boolean]> = [
    ['the anchor itself', new Error(POOL_TIMEOUT), true],
    ['the anchor one cause deep', new Error('outer', { cause: new Error(POOL_TIMEOUT) }), true],
    ['a refused connection', new Error('connect ECONNREFUSED'), false],
    ['a non-error value', 'timeout', false],
    ['null', null, false],
  ];
  for (const [label, value, expected] of cases) {
    it(`${expected ? 'matches' : 'does not match'} ${label}`, () => {
      expect(isUnansweredConnect(value)).toBe(expected);
    });
  }

  it('terminates on a cyclic cause chain', () => {
    const cyclic = new Error('loop') as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(isUnansweredConnect(cyclic)).toBe(false);
  });
});

describe('isSaturated', () => {
  const cases: ReadonlyArray<readonly [DatabasePoolCapacity, boolean]> = [
    [{ total: 3, idle: 0, waiting: 1 }, true],
    [{ total: 3, idle: 0, waiting: 0 }, false],
    [{ total: 3, idle: 1, waiting: 5 }, false],
  ];
  for (const [capacity, expected] of cases) {
    it(`${JSON.stringify(capacity)} → ${expected}`, () => {
      expect(isSaturated(capacity)).toBe(expected);
    });
  }
});

describe('DrizzleAdapter completed-query count (M101a V8-3)', () => {
  const saturated = () => ({ total: 3, idle: 0, waiting: 1 });

  it('counts without poolStats too', async () => {
    const { adapter } = makeAdapter(() => Promise.resolve({ rows: [] }));
    await adapter.connect();
    expect(readQueryProgress(adapter)).toBe(0);
    await adapter.rawQuery('SELECT 1');
    expect(readQueryProgress(adapter)).toBe(1);
  });

  it('counts resolved raw queries and data-source calls, inside a transaction too', async () => {
    const { adapter } = makeAdapter(() => Promise.resolve({ rows: [] }), saturated);
    await adapter.connect();
    expect(readQueryProgress(adapter)).toBe(0);

    await adapter.rawQuery('SELECT 1');
    await adapter.createDataSource('Tenant').count({});
    expect(readQueryProgress(adapter)).toBe(2);
  });

  it('counts a data-source call inside a transaction', async () => {
    // pg-proxy has no transactions, so the bridge runs the work on the outer
    // instance — enough to drive the transaction's data source.
    const database = drizzle(() => Promise.resolve({ rows: [] }));
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (instance, work) => work(instance as never)),
      drizzleTables: { Tenant: tenants },
      ...{ poolStats: saturated },
    });
    await adapter.connect();
    const tx = await adapter.beginTransaction();
    await tx.createDataSource('Tenant').count({});
    await tx.commit();
    expect(readQueryProgress(adapter)).toBe(1);
  });

  it('says queries go uncounted once the typed seam hands out the outer instance, and keeps counting its own', async () => {
    const { adapter } = makeAdapter(() => Promise.resolve({ rows: [] }), saturated);
    await adapter.connect();
    await adapter.rawQuery('SELECT 1');
    expect(hasUncountedQueries(adapter)).toBe(false);
    (adapter as unknown as DrizzleQueryHandleProvider)[DRIZZLE_QUERY_HANDLE]();
    expect(hasUncountedQueries(adapter)).toBe(true);
    expect(readQueryProgress(adapter)).toBe(1);
    await adapter.rawQuery('SELECT 1');
    expect(readQueryProgress(adapter)).toBe(2);
  });

  it('says queries go uncounted once the typed seam hands out a transaction', async () => {
    const database = drizzle(() => Promise.resolve({ rows: [] }));
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (instance, work) => work(instance as never)),
      drizzleTables: { Tenant: tenants },
      ...{ poolStats: saturated },
    });
    await adapter.connect();
    const tx = await adapter.beginTransaction();
    expect(hasUncountedQueries(adapter)).toBe(false);
    (tx as unknown as DrizzleQueryHandleProvider)[DRIZZLE_QUERY_HANDLE]();
    await tx.commit();
    expect(hasUncountedQueries(adapter)).toBe(true);
  });

  it('does not count a rejected query', async () => {
    const { adapter } = makeAdapter(
      () => Promise.reject(new Error('connect ECONNREFUSED')),
      saturated,
    );
    await adapter.connect();
    await expect(adapter.rawQuery('SELECT 1')).rejects.toThrow();
    await expect(adapter.createDataSource('Tenant').count({})).rejects.toThrow();
    expect(readQueryProgress(adapter)).toBe(0);
  });

  it('counts a statement the server refused, raw and through a data source', async () => {
    const { adapter } = makeAdapter(
      () => Promise.reject(Object.assign(new Error('refused'), { code: '23505' })),
      saturated,
    );
    await adapter.connect();
    await expect(adapter.rawQuery('SELECT 1')).rejects.toThrow();
    expect(readQueryProgress(adapter)).toBe(1);
    await expect(adapter.createDataSource('Tenant').count({})).rejects.toThrow();
    expect(readQueryProgress(adapter)).toBe(2);
  });
});

describe('readQueryProgress', () => {
  const withReader = (reader: unknown) =>
    ({ [DATABASE_QUERY_PROGRESS]: reader }) as unknown as IDatabaseAdapter;

  it('reads a finite non-negative count', () => {
    expect(readQueryProgress(withReader(() => 4))).toBe(4);
  });

  it('takes an adapter without the seam as one that counts every query', () => {
    expect(hasUncountedQueries({} as IDatabaseAdapter)).toBe(false);
  });

  for (const bad of [-1, Number.NaN, Infinity, '3', null]) {
    it(`refuses ${String(bad)}`, () => {
      expect(readQueryProgress(withReader(() => bad))).toBeUndefined();
    });
  }
});

describe('QueryProgressTracker', () => {
  it('has seen no progress before any reading', () => {
    expect(new QueryProgressTracker().progressedWithin(0)).toBe(false);
  });

  it('ignores an unreported count', () => {
    const tracker = new QueryProgressTracker();
    tracker.observe(undefined, 0);
    expect(tracker.progressedWithin(1)).toBe(false);
  });

  it('takes a first non-zero reading as progress now, and a first zero as none', () => {
    const busy = new QueryProgressTracker();
    busy.observe(5, 1_000);
    expect(busy.progressedWithin(1_000 + QUERY_PROGRESS_WINDOW_MS)).toBe(true);
    expect(busy.progressedWithin(1_001 + QUERY_PROGRESS_WINDOW_MS)).toBe(false);

    const idle = new QueryProgressTracker();
    idle.observe(0, 1_000);
    expect(idle.progressedWithin(1_000)).toBe(false);
  });

  it('dates progress from the last reading that moved, and lets an unchanged count age out', () => {
    const tracker = new QueryProgressTracker();
    tracker.observe(0, 0);
    tracker.observe(2, 100);
    tracker.observe(2, 5_000);
    expect(tracker.progressedWithin(100 + QUERY_PROGRESS_WINDOW_MS)).toBe(true);
    expect(tracker.progressedWithin(101 + QUERY_PROGRESS_WINDOW_MS)).toBe(false);
    tracker.observe(3, 20_000);
    expect(tracker.progressedWithin(20_000)).toBe(true);
  });
});

for (const message of ['Connection terminated due to connection timeout', 'Query read timeout']) {
  it(`reports unanswered ${message} as undefined`, async () => {
    const { adapter } = makeAdapter(() => Promise.reject(new Error(message)));
    await adapter.connect();
    await expect(adapter.isHealthy!()).rejects.toThrow();
    const service = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'drizzle',
    );
    expect(await service.reachability()).toBeUndefined();
  });
}

describe('M139f V8-3: the probe remembers a pool acquire timeout', () => {
  const idle = (): DatabasePoolCapacity => ({ total: 1, idle: 0, waiting: 0 });

  it('sets the flag on the pool anchor, rethrows, and clears it on the next probe', async () => {
    let fail = true;
    const { adapter } = makeAdapter(
      () => (fail ? Promise.reject(new Error(POOL_TIMEOUT)) : Promise.resolve({ rows: [] })),
      idle,
    );
    await adapter.connect();
    expect(probeHitAcquireTimeout(adapter)).toBe(false);

    // pg-proxy wraps the driver error as `Failed query`; the anchor is its cause.
    await expect(adapter.isHealthy!()).rejects.toThrow('Failed query');
    expect(probeHitAcquireTimeout(adapter)).toBe(true);

    fail = false;
    expect(await adapter.isHealthy!()).toBe(true);
    expect(probeHitAcquireTimeout(adapter)).toBe(false);
  });

  it('ignores an older probe that times out after a newer probe began', async () => {
    const pending: Array<(error: Error) => void> = [];
    const { adapter } = makeAdapter(
      () => new Promise((_resolve, reject) => pending.push(reject)),
      idle,
    );
    await adapter.connect();

    const older = adapter.isHealthy!();
    const newer = adapter.isHealthy!();
    await Promise.resolve();
    expect(pending).toHaveLength(2);

    pending[0]!(new Error(POOL_TIMEOUT));
    await expect(older).rejects.toThrow('Failed query');
    expect(probeHitAcquireTimeout(adapter)).toBe(false);

    pending[1]!(new Error(POOL_TIMEOUT));
    await expect(newer).rejects.toThrow('Failed query');
    expect(probeHitAcquireTimeout(adapter)).toBe(true);
  });

  it('does not set the flag for a new-connection handshake timeout', async () => {
    const { adapter } = makeAdapter(
      () => Promise.reject(new Error('Connection terminated due to connection timeout')),
      idle,
    );
    await adapter.connect();
    await expect(adapter.isHealthy!()).rejects.toThrow('Failed query');
    expect(probeHitAcquireTimeout(adapter)).toBe(false);
  });

  it('sets the flag without poolStats too, with no capacity source to read', async () => {
    const { adapter } = makeAdapter(() => Promise.reject(new Error(POOL_TIMEOUT)));
    await adapter.connect();
    await expect(adapter.isHealthy!()).rejects.toThrow('Failed query');
    expect(probeHitAcquireTimeout(adapter)).toBe(true);
    expect(hasPoolCapacitySource(adapter)).toBe(false);
    expect(readQueryProgress(adapter)).toBe(0);
  });
});

describe('probeHitAcquireTimeout', () => {
  const withReader = (reader: unknown): IDatabaseAdapter =>
    ({ [DATABASE_PROBE_ACQUIRE_TIMEOUT]: reader }) as unknown as IDatabaseAdapter;

  it('is false for an adapter without the seam', () => {
    expect(probeHitAcquireTimeout({} as IDatabaseAdapter)).toBe(false);
  });

  it('is true only for a reader returning true', () => {
    expect(probeHitAcquireTimeout(withReader(() => true))).toBe(true);
    expect(probeHitAcquireTimeout(withReader(() => 'true'))).toBe(false);
    expect(probeHitAcquireTimeout(withReader(() => false))).toBe(false);
  });

  it('is false for a reader that throws', () => {
    expect(
      probeHitAcquireTimeout(
        withReader(() => {
          throw new Error('closed');
        }),
      ),
    ).toBe(false);
  });
});
