/**
 * The notification store bridge against real PostgreSQL (M149 §3.11), over
 * Drizzle and `npm:pg`: write, read back, mark read, the cross-recipient
 * rule, and a cursor page — the five the memory adapter cannot prove about a
 * real database.
 *
 * Guarded on `OUTBOX_POSTGRES_URL` with `skip`, as `outbox-store-real.test.ts`
 * does — never an early return. Each test creates a throwaway schema and drops
 * it afterwards; nothing outlives the file.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import type { IDatabaseService } from '../../src/interfaces/index.ts';
import { createDrizzleDatabase, DatabaseService } from '../../src/index.ts';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { DatabaseNotificationStore } from '../../src/notifications/database-notification-store.ts';

const postgresUrl = process.env['OUTBOX_POSTGRES_URL'];
const skipPostgres = postgresUrl === undefined;

/** The Drizzle table over the notification columns the store writes. */
const notificationTable = pgTable('setu_notification', {
  id: text('id').primaryKey(),
  recipient: text('recipient').notNull(),
  subject: text('subject'),
  body: text('body').notNull(),
  data: text('data'),
  createdAt: text('created_at').notNull(),
  readAt: text('read_at'),
});

/**
 * A throwaway schema with the notification table, connected.
 *
 * Every acquisition sits right behind its disposal boundary, so a failed
 * setup releases what it took: the admin pool ends whether the schema create
 * succeeds or fails, and a failed table create or connect drops the schema and
 * ends the pool before the error leaves.
 *
 * @param schema - The schema to create; a fresh random name by default. A
 *   test passes an explicit name so it can assert on cleanup.
 */
async function postgres(schema?: string): Promise<{
  service: IDatabaseService;
  dispose: () => Promise<void>;
}> {
  const name = schema ?? `notification_${crypto.randomUUID().replaceAll('-', '')}`;
  const dropSchema = `DROP SCHEMA ${name} CASCADE`;

  // 1. The schema, through an admin pool that exists only for it: the finally
  //    ends the pool whether the create succeeds or fails, so a rejected
  //    create never leaves its connection behind.
  const admin = new Pool({ connectionString: postgresUrl!, max: 1 });
  try {
    await admin.query(`CREATE SCHEMA ${name}`);
  } finally {
    await admin.end();
  }

  // 2. The per-test pool, pinned to the schema, and the table in it.
  const pool = new Pool({
    connectionString: postgresUrl!,
    max: 4,
    options: `-c search_path=${name}`,
  });
  try {
    await pool.query(
      'CREATE TABLE setu_notification (id text PRIMARY KEY, recipient text NOT NULL, ' +
        'subject text, body text NOT NULL, data text, created_at text NOT NULL, read_at text)',
    );
  } catch (error) {
    await release(pool, dropSchema, error);
    throw error;
  }

  // 3. The adapter, connected. A rejected connect releases the schema and the
  //    pool the same way.
  const adapter = new DrizzleAdapter({
    drizzleInstance: createDrizzleDatabase(drizzle(pool), (db, work) => db.transaction(work)),
    drizzleTables: { Notification: notificationTable },
  });
  try {
    await adapter.connect();
  } catch (error) {
    await release(pool, dropSchema, error);
    throw error;
  }

  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'drizzle',
  );
  return {
    service,
    dispose: async () => {
      await adapter.disconnect();
      await pool.query(dropSchema);
      await pool.end();
    },
  };
}

/**
 * Drops the schema and ends the pool after a failed setup step. The pool ends
 * even when the drop fails; a drop failure rides alongside the error that
 * caused the failure, so neither is silently lost.
 */
async function release(pool: Pool, dropSchema: string, causedBy: unknown): Promise<void> {
  try {
    await pool.query(dropSchema);
  } catch (dropError) {
    await pool.end();
    throw new AggregateError(
      [causedBy, dropError],
      'The PostgreSQL fixture setup failed, and so did its cleanup',
      { cause: dropError },
    );
  }
  await pool.end();
}

describe('DatabaseNotificationStore over real PostgreSQL', { skip: skipPostgres }, () => {
  it('writes, reads back, marks read, keeps the cross-recipient rule and pages a cursor', async () => {
    const { service, dispose } = await postgres();
    try {
      const store = new DatabaseNotificationStore(
        service,
        'Notification',
        createNodeRuntimeServices(),
      );
      const first = await store.insert({
        recipient: 'user-1',
        subject: 'Hi',
        body: 'One',
        data: { a: 1 },
      });
      const second = await store.insert({ recipient: 'user-1', body: 'Two' });
      await store.insert({ recipient: 'user-2', body: 'Other' });

      // Read back through list, newest first, one page at a time.
      const page = await store.list('user-1', { limit: 1 });
      expect(page.items).toEqual([second]);
      // Two rows and a page size of 1: the first page is never the last.
      const cursor = page.nextCursor;
      if (cursor === undefined) throw new Error('expected a nextCursor on the first page');
      const nextPage = await store.list('user-1', { limit: 1, cursor });
      expect(nextPage.items).toEqual([first]);
      expect(nextPage.nextCursor).toBeUndefined();

      // Mark read: the count, the count of unread, and the row itself.
      expect(await store.markRead('user-1', [first.id])).toBe(1);
      expect(await store.countUnread('user-1')).toBe(1);
      const read = (await store.list('user-1')).items.find((item) => item.id === first.id);
      expect(read?.readAt).toBeInstanceOf(Date);

      // An id belonging to another recipient is ignored and untouched.
      expect(await store.markRead('user-2', [first.id])).toBe(0);
      const other = await store.list('user-2');
      expect(other.items).toHaveLength(1);
      expect(other.items[0].readAt).toBeUndefined();
      expect(await store.delete('user-2', [first.id])).toBe(0);
      expect(await store.list('user-2')).toEqual(other);
    } finally {
      await dispose();
    }
  });

  it('drops the schema when table creation fails', async () => {
    // An event trigger that refuses CREATE TABLE makes the table step fail
    // deterministically — after the schema exists, so a failed setup must
    // drop the schema it took. (pg-pool closes the client of a failed query
    // by itself, so what leaks is the schema, not the connection.) The
    // trigger fires only in sessions whose search_path is the test schema —
    // the fixture's pool pins search_path to it — so it never refuses a
    // CREATE TABLE in another session, and a trigger left installed by a
    // killed process is inert: no live session has that dead schema in its
    // path.
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const schema = `notification_leak_${suffix}`;
    const refuse = `notification_refuse_tables_${suffix}`;
    const probe = `notification_scope_probe_${suffix}`;
    const keeper = new Pool({ connectionString: postgresUrl!, max: 1 });
    try {
      await keeper.query(
        `CREATE FUNCTION ${refuse}() RETURNS` +
          '  event_trigger AS $fn$ ' +
          'BEGIN ' +
          `IF TG_TAG = 'CREATE TABLE' AND EXISTS (SELECT 1 FROM unnest(current_schemas(false)) AS scoped(scope) WHERE scope = '${schema}') THEN ` +
          "RAISE EXCEPTION 'notification_test_refused: tables are refused by the test'; " +
          'END IF; ' +
          'RETURN; ' +
          'END $fn$ LANGUAGE plpgsql',
      );
      await keeper.query(
        `CREATE EVENT TRIGGER ${refuse} ON ddl_command_start ` + `EXECUTE FUNCTION ${refuse}()`,
      );
      // The keeper's own session has the default search_path: it can still
      // create a table while the trigger is installed. This line is the
      // scoping assertion — an unscoped trigger refuses here too.
      await keeper.query(`CREATE TABLE ${probe} (id text)`);
      await expect(postgres(schema)).rejects.toThrow('notification_test_refused');
      // The schema the failed setup took is gone.
      const left = await keeper.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1',
        [schema],
      );
      expect(left.rows[0].n).toBe(0);
    } finally {
      await keeper.query(`DROP EVENT TRIGGER IF EXISTS ${refuse}`);
      await keeper.query(`DROP FUNCTION IF EXISTS ${refuse}()`);
      await keeper.query(`DROP TABLE IF EXISTS ${probe}`);
      await keeper.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await keeper.end();
    }
  });
});
