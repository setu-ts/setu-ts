/**
 * Nested `transaction()` calls (M148) over Drizzle on node-postgres: the
 * rollback and rollback-only proofs against REAL rows, and the pool-of-one
 * case a joining nested call must complete instead of waiting on.
 *
 * Guarded on `POSTGRES_URL` exactly like `real-drizzle-adapter.test.ts` —
 * `skip:` on each case, never an early return, so an unset variable is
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
import { TransactionRollbackOnlyError } from '../../src/errors.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

const livePgUrl = process.env['POSTGRES_URL'];
const skipLivePg = livePgUrl === undefined;

/** One row, identified by `id` — the shape every case here writes. */
interface Row {
  id: string;
  note: string | null;
}

/**
 * The table name is unique per run, so a case never adopts, empties or drops
 * a pre-existing table in whatever database `POSTGRES_URL` names.
 */
const tableName = `m148_nested_${crypto.randomUUID().replaceAll('-', '')}`;
const table = pgTable(tableName, {
  id: text('id').primaryKey(),
  note: text('note'),
});

/**
 * Builds the live stack one case drives — pool, adapter, and the service
 * wired with the runtime's real `createAsyncContext` — plus the teardown.
 *
 * @param max - The pool's maximum connections (1 for the waiting case)
 * @returns The service and a `close` that drops the table and ends the pool
 */
const liveStack = async (
  max: number,
): Promise<{ service: DatabaseService; close: () => Promise<void> }> => {
  const pool = new Pool({ connectionString: livePgUrl!, max });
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
  return {
    service,
    close: async () => {
      await adapter.disconnect();
      await pool.query(`DROP TABLE IF EXISTS "${tableName}"`);
      await pool.end();
    },
  };
};

describe('nested transactions over live PostgreSQL (M148)', () => {
  it('outer rollback leaves no row from the nested create', { skip: skipLivePg }, async () => {
    const { service, close } = await liveStack(5);
    try {
      await expect(
        service.transaction(async (uow) => {
          await service.transaction(async () => {
            await uow.getRepository<Row>('Row').create({ id: 'nested-1', note: 'x' });
          });
          throw new Error('outer failed');
        }),
      ).rejects.toThrow('outer failed');
      expect(await service.getRepository<Row>('Row').findById('nested-1')).toBeNull();
    } finally {
      await close();
    }
  });

  it(
    'a nested throw the outer catches and returns from rejects the outer with TransactionRollbackOnlyError and leaves no row from either level',
    { skip: skipLivePg },
    async () => {
      const { service, close } = await liveStack(5);
      try {
        await expect(
          service.transaction(async (uow) => {
            await uow.getRepository<Row>('Row').create({ id: 'outer-1', note: 'o' });
            try {
              await service.transaction(async () => {
                await uow.getRepository<Row>('Row').create({ id: 'nested-1', note: 'n' });
                throw new Error('nested failed');
              });
            } catch {
              // Swallowed on purpose: the outer work returns from it, and the
              // unit of work is still marked rollback-only.
            }
            return 'returned';
          }),
        ).rejects.toBeInstanceOf(TransactionRollbackOnlyError);
        const repo = service.getRepository<Row>('Row');
        expect(await repo.findById('outer-1')).toBeNull();
        expect(await repo.findById('nested-1')).toBeNull();
      } finally {
        await close();
      }
    },
  );

  it(
    'a Drizzle client with a pool of max 1 connection completes a nested call instead of waiting',
    { skip: skipLivePg, timeout: 10_000 },
    async () => {
      const { service, close } = await liveStack(1);
      try {
        // The outer transaction holds the pool's ONLY connection. A nested
        // call that opened its own transaction would wait for a second one
        // that is never released — this bound is how that regression reads.
        const result = await service.transaction((uow) =>
          service.transaction(async () => {
            await uow.getRepository<Row>('Row').create({ id: 'solo', note: 'x' });
            return 'joined';
          }),
        );
        expect(result).toBe('joined');
        expect(await service.getRepository<Row>('Row').findById('solo')).not.toBeNull();
      } finally {
        await close();
      }
    },
  );
});
