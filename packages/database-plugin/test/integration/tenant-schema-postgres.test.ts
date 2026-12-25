/**
 * Tenant schema isolation over Drizzle on node-postgres: two tenants,
 * two REAL schemas, one unqualified `note` table in each. Each tenant's
 * operations run in a transaction whose first statement is
 * `SET LOCAL search_path TO "<schema>"`, so the same table name resolves to
 * the tenant's own schema and nothing else — proven with the SAME primary key
 * written in both schemas.
 *
 * The leak proof: after tenant operations, every pooled connection reads the
 * database default `search_path` again — `SET LOCAL` ended with each
 * transaction, so no connection carries a tenant's path to the next request.
 *
 * The injection proof: a request-derived tenant id that resolves to a name
 * outside the identifier grammar is refused with a `TypeError` BEFORE any
 * database call, the refusal never echoes the name, and the schema it named
 * still exists.
 *
 * The concurrent-conflict proof: two tenants' operations running at once on
 * one unit of work cannot both bind — the first records its schema binding
 * before its statement is awaited, and the second is refused with
 * `TenantSchemaConflictError`; the refused unit of work rolls back with
 * nothing written and the stack still serves both tenants afterwards.
 *
 * Guarded on `POSTGRES_URL` exactly like `nested-transaction-postgres.test.ts`
 * — `skip:` on each case, never an early return, so an unset variable is
 * reported as IGNORED (the M70c trap).
 *
 * @module
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle as nodePostgresDrizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import {
  createDrizzleDatabase,
  DatabaseService,
  DatabaseTenantDataStore,
  TenantSchemaConflictError,
} from '../../src/index.ts';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

const livePgUrl = process.env['POSTGRES_URL'];
const skipLivePg = livePgUrl === undefined;

/**
 * The schema names are unique per run, so a case never adopts, empties or
 * drops a pre-existing schema in whatever database `POSTGRES_URL` names — and
 * both stay inside the identifier grammar the tenant store enforces.
 */
const runSuffix = crypto.randomUUID().replaceAll('-', '');
const schemaA = `m148_ts_${runSuffix}_a`;
const schemaB = `m148_ts_${runSuffix}_b`;

/** One row per schema, identified by `id` — the SAME id is written in both. */
const table = pgTable('note', {
  id: text('id').primaryKey(),
  note: text('note'),
});

/** The admin pool that creates and drops the schemas; set in `beforeAll`. */
let adminPool: Pool | undefined;
/** The database default `search_path`, read before any tenant operation. */
let defaultSearchPath = '';

beforeAll(async () => {
  if (skipLivePg) return;
  adminPool = new Pool({ connectionString: livePgUrl! });
  const setting = await adminPool.query<{ sp: string }>(
    `SELECT current_setting('search_path') AS sp`,
  );
  defaultSearchPath = setting.rows[0]!.sp;
  // No IF NOT EXISTS: the names are fresh, so creating them fails loudly
  // rather than adopting someone else's schema.
  await adminPool.query(`CREATE SCHEMA "${schemaA}"`);
  await adminPool.query(`CREATE TABLE "${schemaA}"."note" (id text primary key, note text)`);
  await adminPool.query(`CREATE SCHEMA "${schemaB}"`);
  await adminPool.query(`CREATE TABLE "${schemaB}"."note" (id text primary key, note text)`);
});

// Each test starts from empty tables: the tests share the two schemas.
beforeEach(async () => {
  if (adminPool === undefined) return;
  await adminPool.query(`TRUNCATE "${schemaA}"."note", "${schemaB}"."note"`);
});

afterAll(async () => {
  if (adminPool === undefined) return;
  await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaA}" CASCADE`);
  await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaB}" CASCADE`);
  await adminPool.end();
});

/**
 * Builds the live stack one case drives: a pool, the Drizzle adapter over it,
 * the service, and the tenant store in the schema arm. The unqualified table
 * resolves through each transaction's `search_path`, never through a
 * schema-qualified table name.
 *
 * @returns The store, a `searchPath` reader over the case's OWN pool (two
 *   concurrent reads cover both of its connections), and the teardown
 */
const tenantStack = async (): Promise<{
  store: DatabaseTenantDataStore;
  service: DatabaseService;
  searchPath: () => Promise<[string, string]>;
  close: () => Promise<void>;
}> => {
  const pool = new Pool({ connectionString: livePgUrl!, max: 2 });
  const adapter = new DrizzleAdapter({
    drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (db, work) =>
      db.transaction(work),
    ),
    drizzleTables: { Note: table },
  });
  await adapter.connect();
  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'drizzle',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    <T>() => createAsyncContext<T>(),
  );
  const store = new DatabaseTenantDataStore(service);
  store.useIsolation({
    kind: 'schema',
    resolveSchema: (tenantId: string): string =>
      tenantId === 'a' ? schemaA : tenantId === 'b' ? schemaB : tenantId,
  });
  return {
    store,
    service,
    searchPath: (): Promise<[string, string]> => {
      const read = async (): Promise<string> => {
        const result = await pool.query<{ sp: string }>(
          `SELECT current_setting('search_path') AS sp`,
        );
        return result.rows[0]!.sp;
      };
      // Two concurrent reads so the pool's second connection is read too.
      return Promise.all([read(), read()]);
    },
    close: async () => {
      await adapter.disconnect();
      await pool.end();
    },
  };
};

describe('tenant schema isolation over live PostgreSQL', () => {
  it(
    'keeps every tenant inside its own schema, even on the same key',
    { skip: skipLivePg },
    async () => {
      const { store, close } = await tenantStack();
      try {
        await store.create('a', 'Note', { id: '1', note: 'A' });
        await store.create('b', 'Note', { id: '1', note: 'B' });
        expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', note: 'A' }]);
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '1', note: 'B' }]);
        expect(await store.findById('a', 'Note', '1')).toMatchObject({ note: 'A' });
        expect(await store.findById('b', 'Note', '1')).toMatchObject({ note: 'B' });
        // Writes and deletes stay inside the tenant's own schema.
        await store.update('a', 'Note', '1', { note: 'A2' });
        expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', note: 'A2' }]);
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '1', note: 'B' }]);
        expect(await store.delete('a', 'Note', '1')).toBe(true);
        expect(await store.findAll('a', 'Note')).toEqual([]);
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '1', note: 'B' }]);
      } finally {
        await close();
      }
    },
  );

  it(
    'answers null for an unknown id, and a transaction it joined still commits',
    { skip: skipLivePg },
    async () => {
      const { store, service, close } = await tenantStack();
      try {
        await store.create('b', 'Note', { id: '2', note: 'B' });
        expect(await store.update('a', 'Note', '2', { note: 'x' })).toBeNull();
        await service.transaction(async () => {
          await store.create('a', 'Note', { id: '1', note: 'A' });
          expect(await store.update('a', 'Note', '2', { note: 'x' })).toBeNull();
        });
        expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', note: 'A' }]);
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '2', note: 'B' }]);
      } finally {
        await close();
      }
    },
  );

  it(
    'leaves no search_path on any pooled connection after a tenant operation',
    { skip: skipLivePg },
    async () => {
      const { store, searchPath, close } = await tenantStack();
      try {
        await store.create('a', 'Note', { id: '1', note: 'A' });
        expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', note: 'A' }]);
        await store.create('b', 'Note', { id: '2', note: 'B' });
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '2', note: 'B' }]);
        // `SET LOCAL` ended with each transaction: both of the pool's
        // connections read the database default again.
        const [first, second] = await searchPath();
        expect(first).toBe(defaultSearchPath);
        expect(second).toBe(defaultSearchPath);
      } finally {
        await close();
      }
    },
  );

  it(
    'refuses two tenants in one unit of work even when both operations run concurrently',
    { skip: skipLivePg },
    async () => {
      const { store, service, close } = await tenantStack();
      try {
        // Both operations join the ONE transaction below: the first records
        // its schema binding synchronously, and the second meets it before
        // any statement of its own — the refused unit of work rolls back, so
        // neither schema holds the row the transaction would have written,
        // and the stack still serves both tenants afterwards.
        await expect(
          service.transaction(async () => {
            await Promise.all([
              store.create('a', 'Note', { id: '1', note: 'A' }),
              store.create('b', 'Note', { id: '1', note: 'B' }),
            ]);
          }),
        ).rejects.toBeInstanceOf(TenantSchemaConflictError);
        expect(await store.findAll('a', 'Note')).toEqual([]);
        expect(await store.findAll('b', 'Note')).toEqual([]);
        await store.create('a', 'Note', { id: '2', note: 'A2' });
        expect(await store.findAll('a', 'Note')).toEqual([{ id: '2', note: 'A2' }]);
      } finally {
        await close();
      }
    },
  );

  it(
    'refuses a schema name outside the identifier grammar before any database call',
    { skip: skipLivePg },
    async () => {
      const { store, close } = await tenantStack();
      try {
        const crafted = `a"; drop schema ${schemaB}; --`;
        const error = await store
          .create(crafted, 'Note', { id: '1', note: 'x' })
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(TypeError);
        // The refusal names the grammar rule and never echoes the
        // request-derived name.
        expect((error as Error).message).not.toContain('drop schema');
        // The schema the name attacked is untouched.
        const schemata = await adminPool!.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = $1',
          [schemaB],
        );
        expect(schemata.rows[0]!.n).toBe(1);
        // And the legitimate tenants still work.
        await store.create('b', 'Note', { id: '1', note: 'B' });
        expect(await store.findAll('b', 'Note')).toEqual([{ id: '1', note: 'B' }]);
      } finally {
        await close();
      }
    },
  );
});
