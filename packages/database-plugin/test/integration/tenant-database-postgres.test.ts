/**
 * Tenant database isolation over Drizzle on node-postgres: two tenants,
 * two REAL databases, each with its own `note` table. Every tenant operation
 * runs on the tenant's own connected service — built through the ONE
 * construction path (`constructDatabaseService`, the one `DatabasePlugin.register`
 * uses) from the application's `databases(tenantId)` option — so the same
 * primary key written in both databases never crosses a tenant boundary.
 *
 * The second case proves the LRU bound against real connect/disconnect: with
 * `maxOpen: 1` the least recently used IDLE service is closed, and the evicted
 * tenant's next use builds a fresh service that reads its own database again.
 *
 * Guarded on `POSTGRES_URL` exactly like `nested-transaction-postgres.test.ts`
 * — `skip:` on each case, never an early return, so an unset variable is
 * reported as IGNORED (the M70c trap). The maintenance connection for
 * `CREATE DATABASE` is the same URL pointed at the `postgres` database.
 *
 * @module
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle as nodePostgresDrizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { DatabasePluginOptions, IDatabaseService } from '../../src/interfaces/index.ts';
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry, IRuntimeServices } from '@setu-ts/common';
import {
  createDatabaseTenantDataStore,
  createDrizzleDatabase,
  type DatabaseTenantDataStore,
} from '../../src/index.ts';

const livePgUrl = process.env['POSTGRES_URL'];
const skipLivePg = livePgUrl === undefined;

/**
 * The database names are unique per run, so a case never adopts, empties or
 * drops a pre-existing database in whatever server `POSTGRES_URL` names.
 */
const runSuffix = crypto.randomUUID().replaceAll('-', '');
const dbNameA = `m148_tdb_${runSuffix}_a`;
const dbNameB = `m148_tdb_${runSuffix}_b`;

/** One row per database, identified by `id` — the SAME id is written in both. */
const table = pgTable('note', {
  id: text('id').primaryKey(),
  note: text('note'),
});

/**
 * Points `POSTGRES_URL` at one database name — the maintenance connection
 * reads the `postgres` database, the tenant pools read their own.
 *
 * @param dbName - The database to point at
 * @returns The connection string
 */
const withDatabase = (dbName: string): string => {
  const url = new URL(livePgUrl!);
  url.pathname = `/${dbName}`;
  return url.toString();
};

/** Every tenant pool built so far, per tenant; ended at teardown. */
const tenantPools = new Map<string, Pool[]>();

/** The maintenance pool that creates and drops the databases. */
let adminPool: Pool | undefined;

/** The primary service the factory resolves but the database arm never uses. */
const fakePrimaryService = (): IDatabaseService => {
  return {
    getRepository: (): never => {
      throw new Error('not used');
    },
    // eslint-disable-next-line require-await
    transaction: async (): Promise<never> => {
      throw new Error('not used');
    },
    // eslint-disable-next-line require-await
    query: async (): Promise<never[]> => {
      throw new Error('not used');
    },

    migrate: async (): Promise<void> => {},
    // eslint-disable-next-line require-await
    isHealthy: async (): Promise<boolean> => true,

    close: async (): Promise<void> => {},
  } as IDatabaseService;
};

/** The runtime the per-tenant services' timers would ride; never detached. */
const fakeRuntime = (): IRuntimeServices => {
  return {
    hrtime: (): number => performance.now(),
    setTimeout: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => setTimeout(fn, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>): void => clearTimeout(handle),
    platform: () => 'node',
    env: {},
  } as unknown as IRuntimeServices;
};

/** The registry the factory reads the database capability, runtime and logger from. */
const registry = {
  get: (token: string): unknown => {
    if (token === CAPABILITIES.DATABASE) return fakePrimaryService();
    if (token === CAPABILITIES.RUNTIME) return fakeRuntime();
    throw new Error(`unexpected token: ${token}`);
  },
  has: (token: string): boolean =>
    token === CAPABILITIES.DATABASE || token === CAPABILITIES.RUNTIME,
  register: (): void => {},
  registerFactory: (): void => {},
  getAll: (): unknown[] => [],
} as unknown as IServiceRegistry;

/**
 * The application's per-tenant options: one pool and one Drizzle instance per
 * tenant database, built on first use. Every pool is tracked so teardown can
 * end it — `DrizzleAdapter.disconnect()` drops the reference but never the
 * pool, and `DROP DATABASE` needs the connections gone.
 *
 * @param tenantId - The resolved tenant
 * @returns The drizzle plugin options for this tenant's database
 */
const databases = (tenantId: string): DatabasePluginOptions => {
  const pool = new Pool({
    connectionString: withDatabase(tenantId === 'a' ? dbNameA : dbNameB),
    max: 2,
  });
  const pools = tenantPools.get(tenantId);
  if (pools === undefined) tenantPools.set(tenantId, [pool]);
  else pools.push(pool);
  return {
    type: 'drizzle',
    options: {
      drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (db, work) =>
        db.transaction(work),
      ),
      drizzleTables: { Note: table },
    },
  };
};

/**
 * Builds the store in the database arm.
 *
 * @param maxOpen - The LRU bound; absent means the default
 * @returns The store serving the database isolation strategy
 */
const storeFor = (maxOpen?: number): DatabaseTenantDataStore => {
  const store = createDatabaseTenantDataStore(
    maxOpen === undefined ? { databases } : { databases, maxOpen },
  )(registry) as DatabaseTenantDataStore;
  store.useIsolation({
    kind: 'database',
    resolveDatabase: (tenantId: string): string => `db_${tenantId}`,
  });
  return store;
};

beforeAll(async () => {
  if (skipLivePg) return;
  adminPool = new Pool({ connectionString: withDatabase('postgres') });
  // No IF NOT EXISTS: the names are fresh, so creating them fails loudly
  // rather than adopting someone else's database.
  await adminPool.query(`CREATE DATABASE "${dbNameA}"`);
  await adminPool.query(`CREATE DATABASE "${dbNameB}"`);
  for (const dbName of [dbNameA, dbNameB]) {
    const seed = new Pool({ connectionString: withDatabase(dbName) });
    await seed.query(`CREATE TABLE "note" (id text primary key, note text)`);
    await seed.end();
  }
});

// Each test starts from empty tables: the tests share the two databases.
beforeEach(async () => {
  if (adminPool === undefined) return;
  for (const dbName of [dbNameA, dbNameB]) {
    const seed = new Pool({ connectionString: withDatabase(dbName) });
    await seed.query(`TRUNCATE "note"`);
    await seed.end();
  }
});

afterAll(async () => {
  if (adminPool === undefined) return;
  for (const pools of tenantPools.values()) {
    await Promise.all(pools.map((pool) => pool.end()));
  }
  tenantPools.clear();
  await adminPool.query(`DROP DATABASE IF EXISTS "${dbNameA}"`);
  await adminPool.query(`DROP DATABASE IF EXISTS "${dbNameB}"`);
  await adminPool.end();
});

describe('tenant database isolation over live PostgreSQL', () => {
  it(
    'keeps every tenant inside its own database, even on the same key',
    { skip: skipLivePg },
    async () => {
      const store = storeFor();
      try {
        await store.create('a', 'Note', { id: '1', note: 'A' });
        await store.create('b', 'Note', { id: '1', note: 'B' });
        expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', note: 'A' }]);
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '1', note: 'B' }]);
        expect(await store.findById('a', 'Note', '1')).toMatchObject({ note: 'A' });
        expect(await store.findById('b', 'Note', '1')).toMatchObject({ note: 'B' });
        // Writes and deletes stay inside the tenant's own database.
        await store.update('a', 'Note', '1', { note: 'A2' });
        expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', note: 'A2' }]);
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '1', note: 'B' }]);
        expect(await store.delete('a', 'Note', '1')).toBe(true);
        expect(await store.findAll('a', 'Note')).toEqual([]);
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '1', note: 'B' }]);
      } finally {
        await store.close();
      }
    },
  );

  it(
    'closes the least recently used idle service and rebuilds it on next use',
    { skip: skipLivePg },
    async () => {
      const store = storeFor(1);
      try {
        await store.create('a', 'Note', { id: '1', note: 'A' });
        // `b`'s first use exceeds the bound: `a` is idle and least recently
        // used, so its service is closed.
        await store.create('b', 'Note', { id: '1', note: 'B' });
        // The evicted tenant builds a fresh service on its next use — and the
        // database it reconnects to still holds its rows.
        await store.create('a', 'Note', { id: '2', note: 'A2' });
        expect(await store.findById('a', 'Note', '1')).toMatchObject({ note: 'A' });
        expect(await store.findById('a', 'Note', '2')).toMatchObject({ note: 'A2' });
        expect(await store.findById('b', 'Note', '1')).toMatchObject({ note: 'B' });
      } finally {
        await store.close();
      }
    },
  );
});
