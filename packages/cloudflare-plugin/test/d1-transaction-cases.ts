/**
 * What a conditional write inside a D1 transaction must do, as one list of
 * cases. The unit suite runs it on {@linkcode SqliteD1} and the e2e suite on
 * wrangler's local D1, so the two engines cannot drift apart unseen.
 *
 * @module
 */
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';
import { CAPABILITIES, SerializationConflictError } from '@setu-ts/common';
import type { IAdapterTransaction, IDataSource, ITenantDataStore } from '@setu-ts/common';
import { createDatabaseTenantDataStore, DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { expect } from 'vitest';

import { D1Adapter } from '../src/index.ts';
import type { ID1Database } from '../src/index.ts';

const SCHEMA = [
  'DROP TABLE IF EXISTS tasks',
  'DROP TABLE IF EXISTS projects',
  'DROP TABLE IF EXISTS seats',
  'DROP TABLE IF EXISTS audit',
  'CREATE TABLE projects (id INTEGER PRIMARY KEY, tenant_id TEXT)',
  'CREATE TABLE tasks (id INTEGER PRIMARY KEY, tenant_id TEXT COLLATE NOCASE, body TEXT, ' +
    'version INTEGER, account INTEGER, ' +
    'project_id INTEGER REFERENCES projects (id) ON DELETE CASCADE)',
  'CREATE TABLE seats ("row" TEXT, no INTEGER, holder TEXT, note TEXT, PRIMARY KEY ("row", no))',
  'CREATE TABLE audit (id TEXT PRIMARY KEY)',
  "INSERT INTO projects VALUES (1, 'a')",
  "INSERT INTO tasks VALUES (7, 'a', 'mine', 1, 5, 1)",
  "INSERT INTO seats VALUES ('A', 1, 'a', NULL), ('A', 2, 'a', NULL)",
];

const TASK = { id: 7, tenant_id: 'a', body: 'mine', version: 1, account: 5, project_id: 1 };
const OWNED = { tenant_id: 'a' };

/** One transaction over the seeded tables, and direct access beside it. */
interface Harness {
  readonly tx: IAdapterTransaction;
  readonly tasks: IDataSource;
  /** Runs one statement as another request would. */
  sql(query: string): Promise<void>;
  rows(table: string): Promise<readonly Record<string, unknown>[]>;
}

/** Creates the tables and the rows every case starts from. */
async function seed(db: ID1Database): Promise<void> {
  for (const ddl of SCHEMA) await db.prepare(ddl).run();
}

const adapterOver = (db: ID1Database): D1Adapter =>
  new D1Adapter(db, { tables: { seats: { table: 'seats', primaryKey: ['row', 'no'] } } });

async function open(db: ID1Database): Promise<Harness> {
  await seed(db);
  const adapter = adapterOver(db);
  await adapter.connect();
  const tx = await adapter.beginTransaction();
  return {
    tx,
    tasks: tx.createDataSource('tasks'),
    sql: async (query) => {
      await db.prepare(query).run();
    },
    rows: async (table) => (await db.prepare(`SELECT * FROM ${table}`).all()).results,
  };
}

/** The commit is refused as a conflict, with D1's own error kept for the log. */
async function expectConflict(tx: IAdapterTransaction): Promise<void> {
  const error = await tx.commit().then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(SerializationConflictError);
  expect((error as SerializationConflictError).reason).toBe('write-conflict');
  expect((error as Error).cause).toBeInstanceOf(Error);
}

const FOREIGN_ROW = "INSERT INTO tasks VALUES (7, 'b', 'theirs', 1, 5, NULL)";
const THEIRS = { ...TASK, tenant_id: 'b', body: 'theirs', project_id: null };

/** The cases, by name. Each starts from freshly created tables. */
export const D1_TRANSACTION_CASES: Readonly<Record<string, (db: ID1Database) => Promise<void>>> = {
  'answers match, miss and missing rows at the call, and saves the matches': async (db) => {
    const { tx, tasks, rows } = await open(db);
    expect(await tasks.updateWhere!(7, { tenant_id: 'b' }, { body: 'x' })).toBeNull();
    expect(await tasks.updateWhere!(8, OWNED, { body: 'x' })).toBeNull();
    expect(await tasks.deleteWhere!(7, { tenant_id: 'b' })).toBe(false);
    expect(await tasks.deleteWhere!(8, OWNED)).toBe(false);
    expect(await tasks.updateWhere!(7, OWNED, { body: 'new' })).toEqual({ ...TASK, body: 'new' });
    expect(await rows('tasks')).toEqual([TASK]);
    await tx.commit();
    expect(await rows('tasks')).toEqual([{ ...TASK, body: 'new' }]);
  },

  "refuses the commit when the row is another tenant's by then": async (db) => {
    for (const write of [
      (tasks: IDataSource) => tasks.updateWhere!(7, OWNED, { body: 'new' }),
      (tasks: IDataSource) => tasks.deleteWhere!(7, OWNED),
    ]) {
      const { tx, tasks, sql, rows } = await open(db);
      await tx.createDataSource('audit').create({ id: 'e1' });
      await write(tasks);
      await sql('DELETE FROM tasks');
      await sql(FOREIGN_ROW);
      await expectConflict(tx);
      expect(await rows('tasks')).toEqual([THEIRS]);
      expect(await rows('audit')).toEqual([]);
    }
  },

  'refuses the commit when the row changed or is gone by then': async (db) => {
    const changed = await open(db);
    await changed.tasks.updateWhere!(7, { version: 1 }, { version: 2, body: 'new' });
    await changed.sql('UPDATE tasks SET version = 5');
    await expectConflict(changed.tx);
    expect(await changed.rows('tasks')).toEqual([{ ...TASK, version: 5 }]);

    const gone = await open(db);
    await gone.tasks.deleteWhere!(7, OWNED);
    await gone.sql('DELETE FROM tasks');
    await expectConflict(gone.tx);
  },

  'compares by exact characters on a column that ignores case': async (db) => {
    const { tx, tasks, sql, rows } = await open(db);
    await tasks.updateWhere!(7, OWNED, { body: 'new' });
    await sql("UPDATE tasks SET tenant_id = 'A'");
    await expectConflict(tx);
    expect(await rows('tasks')).toEqual([{ ...TASK, tenant_id: 'A' }]);
  },

  'lets one of two transactions consume a one-time row': async (db) => {
    const first = await open(db);
    const adapter = adapterOver(db);
    await adapter.connect();
    const second = await adapter.beginTransaction();
    expect(await first.tasks.deleteWhere!(7, { version: 1 })).toBe(true);
    expect(await second.createDataSource('tasks').deleteWhere!(7, { version: 1 })).toBe(true);
    await first.tx.commit();
    await expectConflict(second);
  },

  'checks a composite key': async (db) => {
    const { tx, sql, rows } = await open(db);
    const seats = tx.createDataSource('seats');
    expect(
      await seats.updateWhere!({ row: 'A', no: 1 }, { holder: 'a' }, { note: 'x' }),
    ).toMatchObject({ no: 1, note: 'x' });
    await sql("UPDATE seats SET holder = 'b' WHERE no = 1");
    await expectConflict(tx);
    expect(await rows('seats')).toEqual([
      { row: 'A', no: 1, holder: 'b', note: null },
      { row: 'A', no: 2, holder: 'a', note: null },
    ]);
  },

  'saves several writes of one row': async (db) => {
    const { tx, tasks, rows } = await open(db);
    await tasks.updateWhere!(7, OWNED, { body: 'one' });
    await tasks.updateWhere!(7, OWNED, { version: 2 });
    await tx.commit();
    expect(await rows('tasks')).toEqual([{ ...TASK, body: 'one', version: 2 }]);

    const removed = await open(db);
    await removed.tasks.updateWhere!(7, OWNED, { body: 'one' });
    // The same row under both spellings of its key, one after the other and at once.
    await removed.tasks.deleteWhere!(7, OWNED);
    await Promise.all([
      removed.tasks.deleteWhere!('7', OWNED),
      removed.tasks.deleteWhere!(7, OWNED),
    ]);
    await removed.tx.commit();
    expect(await removed.rows('tasks')).toEqual([]);
  },

  'saves a delete of a row its own transaction removed by a cascade': async (db) => {
    const { tx, tasks, rows } = await open(db);
    await tx.createDataSource('projects').deleteWhere!(1, OWNED);
    expect(await tasks.deleteWhere!(7, OWNED)).toBe(true);
    await tx.commit();
    expect(await rows('tasks')).toEqual([]);
  },

  'updates the new row after a delete and a create of one key': async (db) => {
    const { tx, tasks, rows } = await open(db);
    await tasks.deleteWhere!(7, OWNED);
    await tasks.create({ id: 7, tenant_id: 'a', body: 'second' });
    await tasks.updateWhere!(7, OWNED, { body: 'third' });
    await tx.commit();
    expect(await rows('tasks')).toMatchObject([{ id: 7, body: 'third', version: null }]);
  },

  'does not see a row the transaction created': async (db) => {
    const { tx, tasks, rows } = await open(db);
    await tasks.create({ id: 8, tenant_id: 'a', body: 'made' });
    expect(await tasks.updateWhere!(8, OWNED, { body: 'x' })).toBeNull();
    await tx.commit();
    expect(await rows('tasks')).toMatchObject([TASK, { id: 8, body: 'made' }]);
  },

  "refuses the commit when the transaction's own write ended the condition": async (db) => {
    const sequence = await open(db);
    await sequence.tasks.updateWhere!(7, { version: 1 }, { version: 2, body: 'first' });
    await sequence.tasks.updateWhere!(7, { version: 1 }, { version: 2, body: 'second' });
    await expectConflict(sequence.tx);
    expect(await sequence.rows('tasks')).toEqual([TASK]);

    const parallel = await open(db);
    await Promise.all([
      parallel.tasks.updateWhere!(7, { version: 1 }, { version: 2, body: 'first' }),
      parallel.tasks.updateWhere!(7, { version: 1 }, { version: 2, body: 'second' }),
    ]);
    await expectConflict(parallel.tx);
    expect(await parallel.rows('tasks')).toEqual([TASK]);
  },

  'refuses the commit when a trigger ended the condition': async (db) => {
    const { tx, tasks, sql, rows } = await open(db);
    await sql(
      'CREATE TRIGGER bump AFTER UPDATE OF body ON tasks ' +
        'BEGIN UPDATE tasks SET version = version + 1 WHERE id = NEW.id; END',
    );
    await tasks.update(7, { body: 'new' });
    await tasks.updateWhere!(7, { version: 1 }, { account: 6 });
    await expectConflict(tx);
    expect(await rows('tasks')).toEqual([TASK]);
  },

  'saves a condition D1 reads back in another form': async (db) => {
    const { tx, tasks, sql, rows } = await open(db);
    // D1 answers an integer above 2^53 rounded. SQLite ignores case in a column
    // name, and this column ignores it in its values too.
    await sql("UPDATE tasks SET account = 9007199254740993, tenant_id = 'A'");
    await tasks.updateWhere!(7, { account: '9007199254740993' }, { body: 'one' });
    await tasks.updateWhere!(7, { TENANT_ID: 'a' }, { version: 2 });
    await tx.commit();
    expect(await rows('tasks')).toMatchObject([{ body: 'one', version: 2 }]);
  },

  "leaves an application's own JSON errors alone": async (db) => {
    for (const [index, message] of [
      ["json_extract(body, '$.a')", /malformed JSON/],
      ["json_extract('{}', 'other:path')", /other:path/],
    ] as const) {
      const { tx, tasks, sql, rows } = await open(db);
      await sql(
        'CREATE TRIGGER own AFTER UPDATE OF body ON tasks ' +
          `BEGIN UPDATE tasks SET version = ${index} WHERE id = NEW.id; END`,
      );
      await tasks.updateWhere!(7, OWNED, { body: 'not json' });
      const error = await tx.commit().then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).not.toBeInstanceOf(SerializationConflictError);
      expect((error as Error).message).toMatch(message);
      expect(await rows('tasks')).toEqual([TASK]);
    }
  },

  "serves 409 when the tenant store's row is re-created before the commit": async (db) => {
    await seed(db);
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'custom', adapter: adapterOver(db) })],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457' }), { name: 'errors', priority: 1000 });
    const database = (): IDatabaseService => app.services.get(CAPABILITIES.DATABASE);
    const reset = async (): Promise<void> => {
      await db.prepare('DELETE FROM tasks').run();
      await db.prepare("INSERT INTO tasks VALUES (7, 'a', 'mine', 1, 5, NULL)").run();
    };
    const steal = async (): Promise<void> => {
      await db.prepare('DELETE FROM tasks').run();
      await db.prepare(FOREIGN_ROW).run();
    };
    const write = async (store: ITenantDataStore, operation: string | undefined): Promise<void> => {
      if (operation === 'delete') await store.delete('a', 'tasks', 7);
      else await store.update('a', 'tasks', 7, { body: 'new' });
    };
    app.router.post('/unit/:operation', async (ctx) => {
      const store = createDatabaseTenantDataStore()(app.services);
      await database().transaction(async (uow) => {
        await write(store.withUnitOfWork!(uow), ctx.params['operation']);
        await steal();
      });
      return ctx.response.json({ saved: true });
    });
    app.router.post('/watched/:operation', async (ctx) => {
      const store = createDatabaseTenantDataStore()(app.services);
      await write(store, ctx.params['operation']);
      return ctx.response.json({ saved: true });
    });
    await app.start();
    try {
      const post = async (url: string): Promise<void> => {
        await reset();
        const response = await app.inject({ method: 'POST', url });
        expect(response.statusCode, url).toBe(409);
        expect(response.json(), url).toEqual({
          type: 'https://setu-ts.dev/errors/write-conflict',
          title: 'Write Conflict',
          status: 409,
          detail: 'The write conflicted with a concurrent transaction.',
          instance: url,
        });
        expect((await db.prepare('SELECT * FROM tasks').all()).results, url).toEqual([THEIRS]);
      };
      await post('/unit/update');
      await post('/unit/delete');
      // A listener runs between a watched write and its commit.
      app.services.get(CAPABILITIES.DATA_CHANGES).subscribe({ entities: ['tasks'] }, steal);
      await post('/watched/update');
      await post('/watched/delete');
    } finally {
      await app.stop();
    }
  },
};
