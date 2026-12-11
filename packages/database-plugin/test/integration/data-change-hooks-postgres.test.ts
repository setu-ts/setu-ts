/**
 * Data-change hooks (M148) over Drizzle on node-postgres: an
 * outside-transaction create whose listener writes a second row through
 * `event.scope` and then rejects leaves NEITHER row — the write and the
 * listener's write share one real transaction, and a listener failure rolls
 * both back.
 *
 * Guarded on `POSTGRES_URL` exactly like `nested-transaction-postgres.test.ts`
 * — `skip:` on each case, never an early return, so an unset variable is
 * reported as IGNORED (the M70c trap).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle as nodePostgresDrizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createDrizzleDatabase, DatabaseService } from '../../src/index.ts';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { DataChangeHooks } from '../../src/services/data-change-hooks.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

const livePgUrl = process.env['POSTGRES_URL'];
const skipLivePg = livePgUrl === undefined;

/** One row, identified by `id` — the shape the case here writes. */
interface Row {
  id: string;
  note: string | null;
}

/**
 * The table name is unique per run, so the case never adopts, empties or
 * drops a pre-existing table in whatever database `POSTGRES_URL` names.
 */
const tableName = `m148_hooks_${crypto.randomUUID().replaceAll('-', '')}`;
const table = pgTable(tableName, {
  id: text('id').primaryKey(),
  note: text('note'),
});

/**
 * Builds the live stack the case drives — pool, adapter, the service wired
 * with the runtime's real `createAsyncContext` and one hook registry — plus
 * the teardown.
 *
 * @returns The service, the registry to subscribe through, and a `close`
 *   that drops the table and ends the pool
 */
const liveStack = async (): Promise<{
  service: DatabaseService;
  hooks: DataChangeHooks;
  close: () => Promise<void>;
}> => {
  const pool = new Pool({ connectionString: livePgUrl!, max: 5 });
  const adapter = new DrizzleAdapter({
    drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (db, work) =>
      db.transaction(work),
    ),
    drizzleTables: { Row: table },
  });
  // No IF NOT EXISTS and no DROP first: the name is fresh, so creating it
  // fails loudly rather than adopting someone else's table.
  await pool.query(`CREATE TABLE "${tableName}" (id text primary key, note text)`);
  await adapter.connect();
  const hooks = new DataChangeHooks();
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
    hooks,
  );
  return {
    service,
    hooks,
    close: async () => {
      await adapter.disconnect();
      await pool.query(`DROP TABLE IF EXISTS "${tableName}"`);
      await pool.end();
    },
  };
};

describe('data-change hooks over live PostgreSQL (M148)', () => {
  it(
    'an outside-transaction create whose listener writes through event.scope and rejects leaves neither row',
    { skip: skipLivePg },
    async () => {
      const { service, hooks, close } = await liveStack();
      try {
        hooks.subscribe({ entities: ['Row'] }, async (event) => {
          await event.scope.getRepository('Row').create({ id: 'second', note: 'via-listener' });
          throw new Error('listener failed');
        });
        await expect(
          service.getRepository<Row>('Row').create({ id: 'first', note: 'outer' }),
        ).rejects.toThrow('listener failed');
        const repo = service.getRepository<Row>('Row');
        expect(await repo.findById('first')).toBeNull();
        expect(await repo.findById('second')).toBeNull();
      } finally {
        await close();
      }
    },
  );
});
