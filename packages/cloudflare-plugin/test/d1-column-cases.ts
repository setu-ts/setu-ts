/**
 * How a D1 data source answers a column the table does not have, as one list of
 * cases for `node:sqlite` and for wrangler's local D1, whose errors differ.
 *
 * @module
 */
import { httpStatusHintOf, UnknownPayloadFieldError } from '@setu-ts/common';
import type { FilterExpression, IDataSource, NormalizedQuery } from '@setu-ts/common';
import { expect } from 'vitest';

import { D1Adapter } from '../src/index.ts';
import type { ID1Database } from '../src/index.ts';

const SCHEMA = [
  'DROP TABLE IF EXISTS app_members',
  'DROP TABLE IF EXISTS app_places',
  'CREATE TABLE app_members (id INTEGER PRIMARY KEY, name TEXT, active INTEGER, note TEXT)',
  'CREATE TABLE app_places ("order" TEXT, no INTEGER, holder TEXT, PRIMARY KEY ("order", no))',
  "INSERT INTO app_members VALUES (1, 'b', 1, NULL), (2, 'a', 0, 'x'), (3, 'nope', 1, NULL)",
  "INSERT INTO app_places VALUES ('A', 1, 'one'), ('A', 2, 'two')",
];

const ALL: NormalizedQuery = {
  where: {},
  orderBy: {},
  limit: -1,
  offset: 0,
  select: [],
};

/** The name of no column. */
const NOPE = 'nope';
const unknownFilter: FilterExpression = {
  type: 'comparison',
  field: NOPE,
  operator: 'eq',
  value: NOPE,
};
const known: FilterExpression = {
  type: 'comparison',
  field: 'active',
  operator: 'gte',
  value: 0,
};

interface Harness {
  readonly adapter: D1Adapter;
  readonly members: IDataSource;
  readonly places: IDataSource;
  rows(): Promise<unknown>;
}

async function open(db: ID1Database): Promise<Harness> {
  for (const ddl of SCHEMA) await db.prepare(ddl).run();
  const adapter = new D1Adapter(db, {
    tables: {
      Member: { table: 'app_members' },
      Place: { table: 'app_places', primaryKey: ['order', 'no'] },
      Keyless: { table: 'app_members', primaryKey: NOPE },
    },
  });
  await adapter.connect();
  return {
    adapter,
    members: adapter.createDataSource('Member'),
    places: adapter.createDataSource('Place'),
    rows: async () => (await db.prepare('SELECT * FROM app_members ORDER BY id').all()).results,
  };
}

const failure = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    (value) => ({ answered: value }),
    (error: unknown) => error,
  );

/** The caller's name is refused with a 400 that shows neither the name nor the table. */
async function expectUnknown(run: Promise<unknown>, name = NOPE): Promise<void> {
  const error = await failure(run);
  expect(error).toBeInstanceOf(UnknownPayloadFieldError);
  expect((error as Error).message).toBe(`Entity 'Member' has no payload field "${name}".`);
  const hint = httpStatusHintOf(error);
  expect(hint?.status).toBe(400);
  expect(hint?.detail).not.toContain(name);
}

/** The clauses of a read that can name a field. */
const CLAUSES: Readonly<Record<string, Partial<NormalizedQuery>>> = {
  select: { select: ['id', NOPE] },
  orderBy: { orderBy: { [NOPE]: 'asc' } },
  where: { where: { [NOPE]: NOPE } },
  'where null': { where: { [NOPE]: null } },
  filter: { filter: unknownFilter },
  'nested filter': {
    filter: {
      type: 'and',
      filters: [known, { type: 'or', filters: [unknownFilter, known] }],
    },
  },
  'filter contains': {
    filter: { type: 'comparison', field: NOPE, operator: 'contains', value: 'op' },
  },
  'filter in': {
    filter: { type: 'comparison', field: NOPE, operator: 'in', value: [NOPE, null] },
  },
};

/** Every case, by the name the suites print. */
export const D1_COLUMN_CASES: Readonly<Record<string, (db: ID1Database) => Promise<void>>> = {
  ...Object.fromEntries(
    Object.entries(CLAUSES).flatMap(([clause, part]) => [
      [
        `findAll refuses an unknown column in ${clause}`,
        async (db: ID1Database): Promise<void> => {
          const { members } = await open(db);
          await expectUnknown(members.findAll({ ...ALL, ...part }));
        },
      ],
      [
        `findPage refuses an unknown column in ${clause}`,
        async (db: ID1Database): Promise<void> => {
          const { members } = await open(db);
          await expectUnknown(members.findPage!({ ...ALL, limit: 1, ...part }));
        },
      ],
    ]),
  ),

  'count refuses an unknown column in where and in filter': async (db) => {
    const { members } = await open(db);
    await expectUnknown(members.count({ [NOPE]: NOPE }));
    await expectUnknown(members.count({}, unknownFilter));
  },

  'a conditional write refuses an unknown condition column and changes nothing': async (db) => {
    const { members, rows } = await open(db);
    const before = await rows();
    await expectUnknown(members.updateWhere!(1, { [NOPE]: NOPE }, { name: 'z' }));
    await expectUnknown(members.deleteWhere!(1, { [NOPE]: NOPE }));
    expect(await rows()).toEqual(before);
  },

  'a name no column can have is refused the same way': async (db) => {
    const { members, rows } = await open(db);
    const before = await rows();
    for (const name of ['created-at', 'a b', '1x', 'é']) {
      const filter: FilterExpression = { ...unknownFilter, field: name };
      for (const part of [
        { select: [name] },
        { orderBy: { [name]: 'asc' as const } },
        { where: { [name]: 1 } },
        { filter },
      ]) {
        await expectUnknown(members.findAll({ ...ALL, ...part }), name);
        await expectUnknown(members.findPage!({ ...ALL, limit: 1, ...part }), name);
      }
      await expectUnknown(members.count({ [name]: 1 }), name);
      await expectUnknown(members.updateWhere!(1, { [name]: 1 }, { name: 'z' }), name);
      await expectUnknown(members.deleteWhere!(1, { [name]: 1 }), name);
    }
    expect(await rows()).toEqual(before);
  },

  'a transaction refuses an unknown condition column at the call': async (db) => {
    const { adapter, rows } = await open(db);
    const before = await rows();
    const transaction = await adapter.beginTransaction();
    const members = transaction.createDataSource('Member');
    await expectUnknown(members.updateWhere!(1, { [NOPE]: NOPE }, { name: 'z' }));
    await expectUnknown(members.deleteWhere!(1, { [NOPE]: NOPE }));
    await expectUnknown(members.findAll({ ...ALL, where: { [NOPE]: NOPE } }));
    await transaction.commit();
    expect(await rows()).toEqual(before);
  },

  'an unknown column in the data of a write is refused by name': async (db) => {
    const { members, rows } = await open(db);
    const before = await rows();
    await expectUnknown(members.create({ id: 9, [NOPE]: 'z' }));
    await expectUnknown(members.update(1, { [NOPE]: 'z' }));
    await expectUnknown(members.updateWhere!(1, { name: 'b' }, { [NOPE]: 'z' }));
    expect(await rows()).toEqual(before);
  },

  'a configured key column the table lacks fails every keyed call': async (db) => {
    const { adapter, rows } = await open(db);
    const before = await rows();
    const keyless = adapter.createDataSource('Keyless');
    for (const run of [
      () => keyless.findById(NOPE),
      () => keyless.update(NOPE, { name: 'z' }),
      () => keyless.delete(NOPE),
      () => keyless.updateWhere!(NOPE, { name: 'b' }, { name: 'z' }),
      () => keyless.deleteWhere!(NOPE, { name: 'b' }),
      () => keyless.findPage!({ ...ALL, limit: 1 }),
    ]) {
      const error = await failure(run());
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(UnknownPayloadFieldError);
      expect((error as Error).message).toContain(`app_members.${NOPE}`);
    }
    expect(await rows()).toEqual(before);
  },

  ...Object.fromEntries(
    (['create', 'update', 'updateWhere'] as const).flatMap((method) =>
      [false, true].map((deferred) => [
        `${method} refuses row number aliases in ${deferred ? 'a transaction' : 'a direct write'}`,
        async (db: ID1Database): Promise<void> => {
          const { adapter, members, rows } = await open(db);
          const before = await rows();
          const tx = deferred ? await adapter.beginTransaction() : undefined;
          const source = tx?.createDataSource('Member') ?? members;
          for (const name of [
            'rowid',
            'ROWID',
            'RoWiD',
            'oid',
            'OID',
            'oId',
            '_rowid_',
            '_ROWID_',
            '_rOwId_',
          ]) {
            const data = { [name]: 9 };
            const write =
              method === 'create'
                ? source.create({ ...data, id: 8, name: 'new' })
                : method === 'update'
                  ? source.update(1, data)
                  : source.updateWhere!(1, { active: 1 }, data);
            await expectUnknown(write, name);
          }
          await tx?.commit();
          expect(await rows()).toEqual(before);
        },
      ]),
    ),
  ),

  'actual rowid and OID columns can be written and are remembered per data source': async (db) => {
    await db.prepare('DROP TABLE IF EXISTS named_row_numbers').run();
    await db
      .prepare('CREATE TABLE named_row_numbers (id INTEGER PRIMARY KEY, rowid TEXT, OID TEXT)')
      .run();
    const statements: string[] = [];
    const binding: ID1Database = {
      prepare(sql) {
        statements.push(sql);
        return db.prepare(sql);
      },
      batch: (batch) => db.batch(batch),
    };
    const adapter = new D1Adapter(binding);
    await adapter.connect();
    const source = adapter.createDataSource('named_row_numbers');
    await source.create({ id: 1, ROWID: 'a', oid: 'b' });
    await source.update(1, { rowid: 'c' });
    await source.updateWhere!(1, { id: 1 }, { OID: 'd' });
    expect(await source.findById(1)).toMatchObject({ id: 1, rowid: 'c', OID: 'd' });
    expect(statements.filter((sql) => sql.startsWith('PRAGMA'))).toEqual([
      'PRAGMA table_xinfo("named_row_numbers")',
    ]);
    const tx = await adapter.beginTransaction();
    const deferred = tx.createDataSource('named_row_numbers');
    await deferred.update(1, { rowid: 'e' });
    await deferred.updateWhere!(1, { id: 1 }, { OID: 'f' });
    await tx.commit();
    expect(await source.findById(1)).toMatchObject({ id: 1, rowid: 'e', OID: 'f' });
    expect(statements.filter((sql) => sql.startsWith('PRAGMA'))).toHaveLength(2);
  },

  'a column found after a refusal can be written by the same data source': async (db) => {
    const { members } = await open(db);
    await expectUnknown(members.update(1, { oid: 9 }), 'oid');
    // D1 refuses to add a column of this name to an existing table.
    await db.prepare('DROP TABLE app_members').run();
    await db.prepare('CREATE TABLE app_members (id INTEGER PRIMARY KEY, OID TEXT)').run();
    await db.prepare('INSERT INTO app_members (id) VALUES (1)').run();
    await members.update(1, { oid: 'stored' });
    expect(await members.findById(1)).toMatchObject({ id: 1, OID: 'stored' });
  },

  'the exact configured row number key works as a primary key': async (db) => {
    await open(db);
    const statements: string[] = [];
    const adapter = new D1Adapter(
      {
        prepare(sql) {
          statements.push(sql);
          return db.prepare(sql);
        },
        batch: (batch) => db.batch(batch),
      },
      { tables: { Member: { table: 'app_members', primaryKey: 'rowid' } } },
    );
    await adapter.connect();
    const members = adapter.createDataSource('Member');
    expect(await members.create({ rowid: 9, name: 'new' })).toMatchObject({ id: 9 });
    await expectUnknown(members.create({ ROWID: 10, name: 'new' }), 'ROWID');
    expect(statements.some((sql) => sql.startsWith('PRAGMA'))).toBe(false);
  },

  'a normal write sends just the insert': async (db) => {
    await open(db);
    const statements: string[] = [];
    const adapter = new D1Adapter({
      prepare(sql) {
        statements.push(sql);
        return db.prepare(sql);
      },
      batch: (batch) => db.batch(batch),
    });
    await adapter.connect();
    const source = adapter.createDataSource('app_members');
    statements.length = 0;
    await source.create({ id: 9, name: 'new' });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^INSERT INTO/);
  },

  'known columns keep their names in every result': async (db) => {
    const { members, places } = await open(db);
    expect(
      await members.findAll({ ...ALL, select: ['name', 'id'], orderBy: { name: 'asc' } }),
    ).toEqual([
      { name: 'a', id: 2 },
      { name: 'b', id: 1 },
      { name: NOPE, id: 3 },
    ]);
    expect(await members.findAll({ ...ALL, where: { name: NOPE }, select: ['id'] })).toEqual([
      { id: 3 },
    ]);
    expect(await members.count({ note: null }, known)).toBe(2);
    expect(await members.updateWhere!(1, { name: 'b', active: 1 }, { name: 'c' })).toEqual({
      id: 1,
      name: 'c',
      active: 1,
      note: null,
    });
    expect(await places.findById({ order: 'A', no: 2 })).toEqual({
      order: 'A',
      no: 2,
      holder: 'two',
    });
    expect(await places.delete({ order: 'A', no: 2 })).toBe(true);
    expect(await places.delete({ order: 'A', no: 2 })).toBe(false);
  },

  'pages walk a sort and a projection in order': async (db) => {
    const { members } = await open(db);
    const seen: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = await members.findPage!({
        ...ALL,
        select: ['name'],
        orderBy: { active: 'desc', name: 'asc' },
        limit: 1,
        ...(cursor === undefined ? {} : { cursor }),
      });
      seen.push(...result.rows);
      if (result.nextCursor === null) break;
      cursor = result.nextCursor;
    }
    expect(seen).toEqual([{ name: 'b' }, { name: NOPE }, { name: 'a' }]);
  },
};
