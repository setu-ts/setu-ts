/** MYSQL_URL, like POSTGRES_URL, selects a shared backend and runs in isolation. */
import { describe, expect, it } from 'vitest';
import { createConnection } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import * as mysql from 'drizzle-orm/mysql-core';
import {
  encodeCursor,
  type FilterComparison,
  InvalidCursorError,
  InvalidFieldValueError,
  SerializationConflictError,
  sortFingerprint,
} from '@setu-ts/common';
import {
  createDrizzleDatabase,
  getDrizzleTransaction,
  DatabaseService,
  DatabaseTimeoutError,
  DrizzleAdapter,
  PrismaAdapter,
  TransactionRollbackOnlyError,
} from '../../src/index.ts';
import type { IUnitOfWork } from '../../src/index.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';
import { mysqlHarness } from '../fixtures/mysql-harness.ts';

const skip = !process.env['MYSQL_URL'];
type Row = Record<string, unknown>;

const Thing = mysql.mysqlTable('things', {
  id: mysql.varchar('id', { length: 40 }).primaryKey(),
  note: mysql.varchar('note', { length: 40 }),
  n: mysql.int('n').notNull(),
  amount: mysql.decimal('amount', { precision: 30, scale: 2 }),
  total: mysql.decimal('total', { precision: 40, scale: 20, mode: 'number' }),
  big: mysql.bigint('big', { mode: 'bigint' }),
});

async function things(connections?: number) {
  const h = await mysqlHarness('drizzle', connections);
  try {
    return { ...h, ...(await seeded(h)) };
  } catch (error) {
    await h.dispose();
    throw error;
  }
}

/** Creates the table with its rows, and what the tests read them through. */
async function seeded(h: Awaited<ReturnType<typeof mysqlHarness>>) {
  await h.pool.query(
    'CREATE TABLE things (id varchar(40) PRIMARY KEY, note varchar(40), n int NOT NULL, amount decimal(30,2), total decimal(40,20), big bigint, KEY (big), KEY (total), KEY (n), KEY (note))',
  );
  const adapter = new DrizzleAdapter({
    drizzleInstance: createDrizzleDatabase(drizzle(h.pool), (db, work) => db.transaction(work)),
    drizzleTables: { Thing },
    dialect: 'mysql',
  });
  await adapter.connect();
  const db = new DatabaseService(adapter, (entity) => adapter.createDataSource(entity), 'drizzle');
  const repo = db.getRepository<Row, string | number>('Thing');
  for (const [id, n, amount] of [
    ['abc', 0, '9007199254740992.01'],
    ['42', 42, '9007199254740992.02'],
    ['42x', 2, '1.50'],
  ] as const) {
    await repo.create({ id, note: id, n, amount });
  }
  const ids = async (options: Parameters<typeof repo.findAll>[0]): Promise<unknown[]> =>
    (await repo.findAll({ ...options, orderBy: { id: 'asc' } })).map((row) => row['id']);
  return { db, repo, ids };
}

describe('Drizzle comparisons on real MySQL', { skip }, () => {
  it('matches a number with the text it prints, and with nothing else', async () => {
    const h = await things();
    try {
      const filter = (operator: string, value: unknown): FilterComparison =>
        ({ type: 'comparison', field: 'note', operator, value }) as FilterComparison;
      for (const [value, found] of [
        [42, ['42']],
        [0, []],
        [false, []],
      ] as const) {
        expect(await h.ids({ where: { note: value } })).toEqual(found);
        expect(await h.ids({ filter: filter('eq', value) })).toEqual(found);
        expect(await h.ids({ filter: filter('in', [value, value]) })).toEqual(found);
        expect(await h.repo.count({ where: { note: value } })).toBe(found.length);
      }
      expect(await h.ids({ filter: filter('lt', 42) })).toEqual([]);
      expect(await h.repo.findById(42)).toMatchObject({ id: '42' });
      expect(await h.repo.findById(0)).toBeNull();
      expect(await h.repo.update(42, { n: 43 })).toMatchObject({ id: '42', n: 43 });
      expect(await h.repo.updateWhere!('42', { note: 0 }, { n: 1 })).toBeNull();
      expect(await h.repo.updateWhere!(0, { n: 0 }, { n: 1 })).toBeNull();
      expect(await h.repo.updateWhere!(42, { note: 42 }, { n: 42 })).toMatchObject({ n: 42 });
      expect(await h.repo.deleteWhere!('abc', { note: 0 })).toBe(false);
      expect(await h.repo.deleteWhere!(0, { n: 0 })).toBe(false);
      expect(await h.repo.delete(0)).toBe(false);
      expect(await h.ids({})).toEqual(['42', '42x', 'abc']);
      expect(await h.repo.delete(42)).toBe(true);
      expect(await h.ids({})).toEqual(['42x', 'abc']);
    } finally {
      await h.dispose();
    }
  });

  it('finds a number and a boolean it stored in a text column', async () => {
    const h = await things();
    try {
      for (const value of [7, true, false]) {
        await h.repo.create({ id: `v${String(value)}`, note: value, n: 1 });
        expect(await h.ids({ where: { note: value } })).toEqual([`v${String(value)}`]);
      }
      expect(await h.repo.create({ id: 77, n: 1 })).toMatchObject({ id: '77' });
    } finally {
      await h.dispose();
    }
  });

  it('refuses text that is not a number on a number column', async () => {
    const h = await things();
    try {
      const refused = [
        () => h.repo.findAll({ where: { n: 'abc' } }),
        () => h.repo.count({ where: { n: '' } }),
        () => h.repo.findAll({ where: { n: '1.5' } }),
        () => h.repo.findAll({ where: { n: '\u00a042' } }),
        () => h.repo.findPage({ where: { n: 'abc' }, limit: 1 }),
        () =>
          h.repo.findAll({
            filter: { type: 'comparison', field: 'n', operator: 'in', value: ['0', 'abc'] },
          }),
        () => h.repo.updateWhere!('abc', { n: 'abc' }, { note: 'x' }),
        () => h.repo.deleteWhere!('abc', { n: 'abc' }),
      ];
      for (const call of refused) await expect(call()).rejects.toThrow(InvalidFieldValueError);
      expect(await h.ids({ where: { n: '42' } })).toEqual(['42']);
      expect(await h.ids({})).toEqual(['42', '42x', 'abc']);
    } finally {
      await h.dispose();
    }
  });

  it('compares long decimals exactly, in a list and across pages', async () => {
    const h = await things();
    try {
      const value = ['9007199254740992.01', '1.5'];
      expect(
        await h.ids({ filter: { type: 'comparison', field: 'amount', operator: 'in', value } }),
      ).toEqual(['42x', 'abc']);
      const orderBy = { amount: 'asc' } as const;
      const seen: unknown[] = [];
      let cursor: string | undefined;
      do {
        const page = await h.repo.findPage({
          orderBy,
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...page.rows.map((row) => row['id']));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined && seen.length < 9);
      expect(seen).toEqual(['42x', 'abc', '42']);
      const changed = encodeCursor({
        orderedValues: ['abc'],
        keyValues: ['a'],
        sortFingerprint: sortFingerprint(orderBy, { entity: 'Thing', keyColumns: ['id'] }),
      });
      const error = await failure(h.repo.findPage({ orderBy, limit: 1, cursor: changed }));
      expect(error).toBeInstanceOf(InvalidCursorError);
      expect(error).toHaveProperty('cause.name', 'InvalidFieldValueError');
    } finally {
      await h.dispose();
    }
  });
});

describe('Drizzle numbers beyond a double on real MySQL', { skip }, () => {
  const last = '9007199254740993';
  it.each([
    ['big', 'in', [last, 5n], ['b']],
    ['big', 'in', [last, true], ['b']],
    ['big', 'in', [last, 42.4], ['b']],
    ['big', 'in', ['-129', last, '18446744073709551616'], ['b']],
    ['big', 'in', [last, '5'], ['b']],
    ['big', 'in', [9007199254740993n, 5], ['b']],
    ['big', 'eq', 42.5, []],
    ['big', 'gt', 41.5, ['a', 'b', 'c']],
    ['total', 'in', [0.1, 3], ['a']],
    ['total', 'in', ['0.10000000000000000001', '3'], ['b']],
    ['total', 'in', ['1.000000000000000000001', '3'], []],
    ['total', 'eq', true, ['c']],
  ] as const)('compares %s %s with %s exactly', async (field, operator, value, found) => {
    const h = await things();
    try {
      await h.pool.query('DELETE FROM things');
      await h.pool.query(`INSERT INTO things (id, n, big, total) VALUES
        ('a', 1, 9007199254740992, 0.1), ('b', 1, ${last}, 0.10000000000000000001), ('c', 1, 42, 1)`);
      const filter = { type: 'comparison', field, operator, value } as unknown as FilterComparison;
      expect(await h.ids({ filter })).toEqual(found);
    } finally {
      await h.dispose();
    }
  });
});

describe('a long list of numbers through Drizzle on real MySQL', { skip }, () => {
  it('is sent as one IN, not as one comparison for each value', async () => {
    const h = await things();
    try {
      const statements: string[] = [];
      const query = h.pool.query.bind(h.pool);
      h.pool.query = ((statement: { sql?: string }, ...rest: never[]) => {
        statements.push(statement.sql ?? String(statement));
        return query(statement as never, ...rest);
      }) as never;
      for (const [field, value] of [
        ['n', ['42', 0.5, ...Array.from({ length: 5000 }, (_, i) => -i - 1)]],
        ['total', Array.from({ length: 5000 }, (_, i) => `${i}.5`)],
      ] as const) {
        const filter = { type: 'comparison', field, operator: 'in', value } as FilterComparison;
        await h.ids({ filter });
      }
      const lists = statements.filter((statement) => statement.includes(' in ('));
      expect(lists).toHaveLength(2);
      expect(lists.filter((statement) => statement.includes(' or '))).toEqual([]);
    } finally {
      await h.dispose();
    }
  });
});

/** The error of a call, or `undefined`. */
const failure = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

describe('years on real MySQL', { skip }, () => {
  it('finds the same years in a list as one at a time', async () => {
    const h = await mysqlHarness('drizzle');
    try {
      await h.pool.query('CREATE TABLE years (id int AUTO_INCREMENT PRIMARY KEY, made year)');
      await h.pool.query("INSERT INTO years (made) VALUES ('0000'),(1999),(2000),(2001),(2024)");
      const Year = mysql.mysqlTable('years', {
        id: mysql.int('id').primaryKey(),
        made: mysql.year('made'),
      });
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(drizzle(h.pool), (db, work) => db.transaction(work)),
        drizzleTables: { Year },
        dialect: 'mysql',
      });
      await adapter.connect();
      const source = adapter.createDataSource('Year');
      const query = { where: {}, orderBy: {}, limit: -1, offset: 0, select: [] };
      const find = async (operator: 'eq' | 'in', value: unknown): Promise<unknown[]> =>
        (
          await source.findAll({
            ...query,
            filter: { type: 'comparison', field: 'made', operator, value } as FilterComparison,
          })
        ).map((row) => row['made']);
      const values = [
        '0',
        '0000',
        '1',
        ' 24 ',
        '+99',
        '2024',
        0,
        1,
        24,
        99n,
        2024,
        2156,
        false,
        0.1,
        23.5,
        -0.1,
        '\v24',
      ];
      for (const value of values) {
        for (const beside of ['99', 24, 0]) {
          const alone = [...(await find('eq', value)), ...(await find('eq', beside))];
          expect((await find('in', [value, beside])).sort()).toEqual([...new Set(alone)].sort());
        }
      }
    } finally {
      await h.dispose();
    }
  });
});

describe('native statements after a MySQL deadlock through Drizzle', { skip }, () => {
  it('rolls back what the work sends through the native handle', async () => {
    const h = await things();
    const database = createDrizzleDatabase(drizzle(h.pool), (db, work) => db.transaction(work));
    const adapter = new DrizzleAdapter({
      drizzleInstance: database,
      drizzleTables: { Thing },
      dialect: 'mysql',
    });
    await adapter.connect();
    const db = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'drizzle',
    );
    try {
      let ready = 0;
      let open: () => void = () => {};
      const both = new Promise<void>((resolve) => (open = resolve));
      const side = (first: string, second: string) =>
        failure(
          db.transaction(async (uow) => {
            const native = getDrizzleTransaction(uow, database);
            const repo = uow.getRepository<Row>('Thing');
            await repo.update(first, { n: 5 });
            ready += 1;
            if (ready === 2) open();
            await both;
            const error = await failure(repo.update(second, { n: 6 }));
            await native.insert(Thing).values({ id: error ? 'lost' : 'kept', n: 1 });
          }),
        );
      const errors = await Promise.all([side('abc', '42'), side('42', 'abc')]);
      expect(errors.filter((error) => error === undefined)).toHaveLength(1);
      expect(errors.find((error) => error !== undefined)).toBeInstanceOf(
        TransactionRollbackOnlyError,
      );
      expect(await h.ids({ where: { n: 1 } })).toEqual(['kept']);
    } finally {
      await h.dispose();
    }
  });

  it('stores nothing when a trigger raises the number of a deadlock', async () => {
    const h = await things();
    try {
      await h.pool.query(
        "CREATE TRIGGER refuse BEFORE UPDATE ON things FOR EACH ROW SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213",
      );
      for (const caught of [true, false]) {
        const error = await failure(
          h.db.transaction(async (uow) => {
            const repo = uow.getRepository<Row>('Thing');
            await repo.create({ id: 'first', n: 1 });
            const call = repo.update('42', { n: 6 });
            await (caught ? failure(call) : call);
          }),
        );
        expect(error).toBeInstanceOf(
          caught ? TransactionRollbackOnlyError : SerializationConflictError,
        );
        expect(await h.ids({ where: { id: 'first' } })).toEqual([]);
      }
    } finally {
      await h.dispose();
    }
  });

  it.each([
    ['the work awaits the call', false],
    ['the work fails while the call runs', true],
  ])('gives the connection back outside a transaction when %s', async (_label, beside) => {
    const h = await things(1);
    const other = await createConnection({ uri: process.env['MYSQL_URL']!, database: h.name });
    try {
      const [ids] = await h.pool.query('SELECT CONNECTION_ID() AS id');
      const id = (ids as { id: number }[])[0]!.id;
      // MySQL ends the transaction that changed fewer rows, so this one changes more.
      await other.beginTransaction();
      await other.query("UPDATE things SET n = 7 WHERE id IN ('abc', '42x')");
      const update = h.db.transaction(async (uow) => {
        const repo = uow.getRepository<Row>('Thing');
        await repo.update('42', { n: 5 });
        const waiting = repo.update('abc', { n: 5 });
        await (beside ? Promise.all([waiting, Promise.reject(new Error('beside'))]) : waiting);
      });
      let done = false;
      const settled = failure(update).finally(() => (done = true));
      for (let blocked = false; !blocked;) {
        if (done) throw new Error('The update ended before it waited.', { cause: await settled });
        // MySQL refreshes this table only when nobody read it for 100 ms.
        await new Promise((resolve) => setTimeout(resolve, 150));
        const [rows] = await other.query(
          "SELECT 1 FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = ? AND trx_state = 'LOCK WAIT'",
          [id],
        );
        blocked = (rows as unknown[]).length > 0;
      }
      await other.query("UPDATE things SET n = 7 WHERE id = '42'");
      await other.commit();
      expect(await settled).toMatchObject(
        beside ? { message: 'beside' } : { name: 'SerializationConflictError' },
      );
      await h.pool.query("INSERT INTO things (id, n) VALUES ('plain', 1)");
      const [seen] = await other.query("SELECT id FROM things WHERE id = 'plain'");
      expect(seen).toHaveLength(1);
    } finally {
      await other.end();
      await h.dispose();
    }
  });
});

describe.each(['prisma', 'drizzle'] as const)('a MySQL deadlock through %s', (type) => {
  const row = (id: string): Row => ({ id, name: id, version: 1, balance: 1 });
  const rows = (uow: IUnitOfWork) => uow.getRepository<Row>('Row');

  /** Runs two transactions into a deadlock; `after` runs in the one MySQL ended. */
  async function deadlock(
    after: (
      uow: IUnitOfWork,
      update: () => Promise<unknown>,
      db: DatabaseService,
    ) => Promise<unknown>,
  ) {
    const h = await mysqlHarness(type, 6);
    // With an async context, as the plugin builds it, a nested call joins.
    const db = new DatabaseService(
      h.adapter,
      (entity) => h.adapter.createDataSource(entity),
      type,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      <T>() => createAsyncContext<T>(),
    );
    try {
      const repo = db.getRepository<Row>('Row');
      for (const id of ['a', 'b']) await repo.create(row(id));
      let ready = 0;
      let open: () => void = () => {};
      const both = new Promise<void>((resolve) => (open = resolve));
      const side = (first: string, second: string) =>
        failure(
          db.transaction(async (uow) => {
            await rows(uow).create(row(`before-${first}`));
            await rows(uow).update(first, { balance: 2 });
            ready += 1;
            if (ready === 2) open();
            await both;
            await after(uow, () => rows(uow).update(second, { balance: 3 }), db);
          }),
        );
      const errors = await Promise.all([side('a', 'b'), side('b', 'a')]);
      const stored = (await repo.findAll({ orderBy: { id: 'asc' } })).map((item) => item['id']);
      const lost = errors[0] === undefined ? 'b' : 'a';
      return { error: errors.find((error) => error !== undefined), errors, stored, lost };
    } finally {
      await h.dispose();
    }
  }

  const expectEnded = (result: Awaited<ReturnType<typeof deadlock>>, winner: string[]): void => {
    expect(result.errors.filter((error) => error === undefined)).toHaveLength(1);
    expect(result.error).toBeInstanceOf(TransactionRollbackOnlyError);
    expect(result.error).toHaveProperty('reason', 'failed-statement');
    const kept = result.lost === 'a' ? 'b' : 'a';
    expect(result.stored).toEqual(['a', 'b', `before-${kept}`, ...winner].sort());
  };

  it('ends the transaction when the work catches it', { skip }, async () => {
    const seen: unknown[] = [];
    const result = await deadlock(async (uow, update) => {
      const error = await failure(update());
      if (error === undefined) return;
      seen.push(error, await failure(rows(uow).create(row('after'))));
      seen.push(await failure(rows(uow).findById('a')));
    });
    expectEnded(result, []);
    expect(seen[0]).toBeInstanceOf(SerializationConflictError);
    expect(seen[1]).toBeInstanceOf(TransactionRollbackOnlyError);
    expect(seen[2]).toBeInstanceOf(TransactionRollbackOnlyError);
  });

  it('refuses the calls started beside it', { skip }, async () => {
    const result = await deadlock((uow, update) =>
      Promise.allSettled([update(), rows(uow).create(row('beside'))]),
    );
    expectEnded(result, ['beside']);
  });

  it('counts a call the work did not await', { skip }, async () => {
    const result = await deadlock((_uow, update) => {
      void update().catch(() => {});
      return Promise.resolve();
    });
    expectEnded(result, []);
  });

  it.each([
    ['inside a nested call', true],
    ['around a nested call', false],
  ])('ends the outer transaction when the work catches it %s', { skip }, async (_label, inside) => {
    const seen: unknown[] = [];
    const result = await deadlock(async (_uow, update, db) => {
      const nested = db.transaction(async (uow) => {
        const error = await (inside ? failure(update()) : update());
        if (error instanceof Error) seen.push(await failure(rows(uow).create(row('after'))));
      });
      const outer = await failure(nested);
      if (outer !== undefined) seen.push(outer);
    });
    expect(result.error).toBeInstanceOf(TransactionRollbackOnlyError);
    expect(result.error).toHaveProperty('reason', inside ? 'failed-statement' : 'nested-failure');
    expect(result.stored).toHaveLength(3);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(
      inside ? TransactionRollbackOnlyError : SerializationConflictError,
    );
  });

  it('takes a call made from inside another one', { skip }, async () => {
    if (type === 'drizzle') return;
    const h = await mysqlHarness(type, 6);
    const nested: { db?: DatabaseService } = {};
    const client = h.client!.$extends({
      query: {
        row: {
          async create({
            args,
            query,
          }: {
            args: { data: Row };
            query: (args: unknown) => unknown;
          }) {
            const made = await query(args);
            if (args.data['id'] === 'a') {
              await nested.db!.transaction((uow) => rows(uow).create(row('hook')));
            }
            return made;
          },
        },
      },
    });
    const adapter = new PrismaAdapter({ prismaClient: client, provider: 'mysql' });
    await adapter.connect();
    const db = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      type,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      <T>() => createAsyncContext<T>(),
    );
    nested.db = db;
    try {
      await db.transaction((uow) => rows(uow).create(row('a')));
      expect(await db.getRepository<Row>('Row').count()).toBe(2);
    } finally {
      await h.dispose();
    }
  });

  it('reaches the caller as itself when the work lets it out', { skip }, async () => {
    const result = await deadlock((_uow, update) => update());
    expect(result.error).toBeInstanceOf(SerializationConflictError);
    expect(result.stored).toHaveLength(3);
  });

  it('leaves the transaction open after a lock wait timeout', { skip }, async () => {
    const h = await mysqlHarness(type, 6, undefined, 1);
    // Every mysql2 session waits one second, as the Prisma arm's do.
    const sessions = await Promise.all(Array.from({ length: 6 }, () => h.pool.getConnection()));
    for (const session of sessions) {
      await session.query('SET SESSION innodb_lock_wait_timeout = 1');
      session.release();
    }
    const holder = await h.pool.getConnection();
    try {
      const repo = h.database.getRepository<Row>('Row');
      await repo.create(row('a'));
      await holder.query('START TRANSACTION');
      await holder.query("UPDATE `rows` SET balance = 9 WHERE id = 'a'");
      let refused: unknown;
      await h.database.transaction(async (uow) => {
        await rows(uow).create(row('before'));
        refused = await failure(rows(uow).update('a', { balance: 2 }));
        await rows(uow).create(row('after'));
      });
      expect(refused).toBeInstanceOf(Error);
      expect(refused).not.toBeInstanceOf(DatabaseTimeoutError);
      expect(refused).not.toBeInstanceOf(TransactionRollbackOnlyError);
      expect(await repo.count({ where: { balance: 1 } })).toBe(3);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await h.dispose();
    }
  });
});
