/**
 * Write stamps over real PostgreSQL: through Drizzle and Prisma, the stamped
 * columns read back as timestamps, and an `update` keeps the stored
 * `createdAt` while refreshing `updatedAt`.
 *
 * Guarded on `POSTGRES_URL` exactly like `nested-transaction-postgres.test.ts`
 * and `real-prisma-adapter.test.ts` — `skip:` on each case, never an early
 * return, so an unset variable is reported as IGNORED (the M70c trap). The
 * Prisma case needs the generated fixture client (`test/fixtures/`, git-
 * ignored — setup per that file's header).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { drizzle as nodePostgresDrizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createDrizzleDatabase, DatabaseService } from '../../src/index.ts';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { entityKeyFunctionOf } from '../../src/services/database-service.ts';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { compileWriteStamps } from '../../src/services/write-stamps.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

const livePgUrl = process.env['POSTGRES_URL'];
const skipLivePg = livePgUrl === undefined;
/** The URL, narrowed for the guarded bodies; unused when `skipLivePg`. */
const url = livePgUrl ?? '';

/** The fixed epoch milliseconds the stamp clock reads first. */
const FIXED_NOW = 1_800_000_000_000;

/** The Drizzle fixture's row shape. */
interface DrizzleRow {
  id: string;
  note: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The table name is unique per run, so a case never adopts, empties or drops
 * a pre-existing table in whatever database `POSTGRES_URL` names.
 */
const tableName = `write_stamps_${crypto.randomUUID().replaceAll('-', '')}`;
const table = pgTable(tableName, {
  id: text('id').primaryKey(),
  note: text('note'),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
});

describe('write stamps over live PostgreSQL (guarded)', () => {
  it(
    'stamped columns read back as timestamps and an update keeps createdAt (Drizzle)',
    { skip: skipLivePg },
    async () => {
      const pool = new Pool({ connectionString: url, max: 5 });
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (db, work) =>
          db.transaction(work),
        ),
        drizzleTables: { Row: table },
      });
      // No IF NOT EXISTS and no DROP first: the name is fresh, so creating it
      // fails loudly rather than adopting someone else's table.
      await pool.query(
        `CREATE TABLE "${tableName}" (id text primary key, note text, created_at timestamp, updated_at timestamp)`,
      );
      await adapter.connect();
      let clock = FIXED_NOW;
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
        undefined,
        compileWriteStamps({ entities: ['Row'] }, () => clock, entityKeyFunctionOf(adapter)),
      );
      try {
        const repo = service.getRepository<DrizzleRow>('Row');
        // A forged creation timestamp never reaches storage: the create
        // overwrites it with the clock's reading.
        await repo.create({
          id: 'stamped-1',
          note: 'a',
          createdAt: new Date(0),
          updatedAt: new Date(0),
        });
        const created = await repo.findById('stamped-1');
        expect(created?.createdAt).toBeInstanceOf(Date);
        expect(created?.createdAt).toEqual(new Date(FIXED_NOW));
        expect(created?.updatedAt).toEqual(new Date(FIXED_NOW));

        clock = FIXED_NOW + 60_000;
        await repo.update('stamped-1', {
          note: 'b',
          createdAt: new Date(0),
          updatedAt: new Date(0),
        });
        const updated = await repo.findById('stamped-1');
        // The update keeps the stored creation timestamp and refreshes the
        // update one — both read back as timestamps from the real driver.
        expect(updated?.createdAt).toBeInstanceOf(Date);
        expect(updated?.createdAt).toEqual(new Date(FIXED_NOW));
        expect(updated?.updatedAt).toBeInstanceOf(Date);
        expect(updated?.updatedAt).toEqual(new Date(FIXED_NOW + 60_000));
      } finally {
        await adapter.disconnect();
        await pool.query(`DROP TABLE IF EXISTS "${tableName}"`);
        await pool.end();
      }
    },
  );

  it(
    'stamped columns read back as timestamps and an update keeps createdAt (Prisma)',
    { skip: skipLivePg },
    async () => {
      const { PrismaPg } = await import('@prisma/adapter-pg');
      const generated = (await import(
        new URL('../fixtures/prisma-client-generated/client.ts', import.meta.url).href
      )) as GeneratedClientModule;
      const client = new generated.PrismaClient({
        adapter: new PrismaPg({ connectionString: url }),
      });
      await client.$connect();
      const adapter = new PrismaAdapter({ prismaClient: client });
      await adapter.connect();
      // The fixture's `AuditEvent` model carries `createdAt` and no
      // `updatedAt` and no `*By` columns: the update timestamp is disabled
      // and the actor fields stay off, so only `createdAt` is stamped.
      const run = `write_stamps_run_${crypto.randomUUID().replaceAll('-', '')}`;
      const id = `row-${run}`;
      let clock = FIXED_NOW;
      const service = new DatabaseService(
        adapter,
        (entity) => adapter.createDataSource(entity),
        'prisma',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        <T>() => createAsyncContext<T>(),
        undefined,
        compileWriteStamps(
          { entities: ['AuditEvent'], fields: { updatedAt: false } },
          () => clock,
          entityKeyFunctionOf(adapter),
        ),
      );
      try {
        const repo = service.getRepository<AuditRow>('AuditEvent');
        await repo.create({
          id,
          run,
          userId: 'owner',
          profile: {},
          createdAt: new Date(0),
        });
        const created = await repo.findById(id);
        expect(created?.createdAt).toBeInstanceOf(Date);
        expect(created?.createdAt).toEqual(new Date(FIXED_NOW));

        clock = FIXED_NOW + 60_000;
        await repo.update(id, { userId: 'other', createdAt: new Date(0) });
        const updated = await repo.findById(id);
        expect(updated?.createdAt).toBeInstanceOf(Date);
        expect(updated?.createdAt).toEqual(new Date(FIXED_NOW));
        expect(updated?.userId).toBe('other');
      } finally {
        // Clean up the run's own rows, then the connection.
        await client.auditEvent.deleteMany({ where: { run } });
        await adapter.disconnect();
        await client.$disconnect();
      }
    },
  );
});

/** The Prisma fixture row's shape. */
interface AuditRow {
  id: string;
  run: string;
  userId: string;
  createdAt: Date;
  profile: unknown;
}

/** The structural surface of the generated model delegate this suite drives. */
interface ModelDelegate {
  deleteMany(args: { where: Record<string, unknown> }): Promise<unknown>;
}

/** The structural surface of the generated client this suite drives. */
interface GeneratedPrismaClient {
  auditEvent: ModelDelegate;
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
}

/** The generated module's export this suite constructs. */
interface GeneratedClientModule {
  PrismaClient: new (options: { adapter: unknown }) => GeneratedPrismaClient;
}
