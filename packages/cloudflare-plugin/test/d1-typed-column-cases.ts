/**
 * What a D1 data source does with declared column types, as one list of cases
 * for `node:sqlite` and for wrangler's local D1, whose engines differ.
 *
 * A mapping can declare a column `boolean`, `date` or `json`; the data source
 * then converts every declared column between the application value and the
 * stored one, in both directions. A write also leaves its `undefined` fields
 * out, and refuses a value no statement can store, before any statement runs.
 *
 * @module
 */
import { httpStatusHintOf, InvalidFieldValueError } from '@setu-ts/common';
import type { FilterExpression, IDataSource, NormalizedQuery } from '@setu-ts/common';
import { expect } from 'vitest';

import { CloudflareUnsupportedError, D1Adapter } from '../src/index.ts';
import type { ID1Database } from '../src/index.ts';

const SCHEMA = [
  'DROP TABLE IF EXISTS typed_notes',
  [
    'CREATE TABLE typed_notes (',
    '  id INTEGER PRIMARY KEY,',
    '  flag INTEGER,',
    '  moment TEXT,',
    '  epoch INTEGER,',
    '  payload TEXT,',
    '  plain TEXT',
    ')',
  ].join(''),
];

const MOMENT_A = Date.UTC(2024, 0, 2, 3, 4, 5);
const MOMENT_B = Date.UTC(2025, 6, 8, 9, 10, 11);
const ISO_A = new Date(MOMENT_A).toISOString();
const ISO_B = new Date(MOMENT_B).toISOString();

const ALL: NormalizedQuery = {
  where: {},
  orderBy: {},
  limit: -1,
  offset: 0,
  select: [],
};

const noFilter: FilterExpression = {
  type: 'comparison',
  field: 'plain',
  operator: 'eq',
  value: 'raw',
};

/** A write or read answered with its error instead of throwing. */
const outcome = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    (value) => ({ answered: value }),
    (error: unknown) => error,
  );

interface Harness {
  readonly adapter: D1Adapter;
  readonly notes: IDataSource;
  /** Every row as it is stored, read without the adapter. */
  rows(): Promise<unknown>;
  /** The SQL the adapter sent, in order. */
  sent(): readonly string[];
}

async function open(db: ID1Database): Promise<Harness> {
  for (const ddl of SCHEMA) await db.prepare(ddl).run();
  const statements: string[] = [];
  const binding: ID1Database = {
    prepare(sql) {
      statements.push(sql);
      return db.prepare(sql);
    },
    batch: (batch) => db.batch(batch),
  };
  const adapter = new D1Adapter(binding, {
    tables: {
      Note: {
        table: 'typed_notes',
        types: { flag: 'boolean', moment: 'date', epoch: 'date', payload: 'json' },
      },
    },
  });
  await adapter.connect();
  return {
    adapter,
    notes: adapter.createDataSource('Note'),
    rows: async () => (await db.prepare('SELECT * FROM typed_notes ORDER BY id').all()).results,
    sent: () => [...statements],
  };
}

export const D1_TYPED_COLUMN_CASES: Readonly<Record<string, (db: ID1Database) => Promise<void>>> = {
  'create converts declared columns, and reads them back': async (db) => {
    const { notes, rows } = await open(db);
    const payload = { tags: ['a', 'b'], nested: { deep: 1, none: null } };
    const created = await notes.create({
      id: 1,
      flag: true,
      moment: new Date(MOMENT_A),
      payload,
      plain: 'raw',
    });
    expect(created).toEqual({
      id: 1,
      flag: true,
      moment: new Date(MOMENT_A),
      epoch: null,
      payload,
      plain: 'raw',
    });
    expect(await notes.findById(1)).toEqual(created);
    expect(await rows()).toEqual([
      {
        id: 1,
        flag: 1,
        moment: ISO_A,
        epoch: null,
        payload: JSON.stringify(payload),
        plain: 'raw',
      },
    ]);
  },

  'false, the stored 0 and 1, and null come back as written': async (db) => {
    const { notes, rows } = await open(db);
    await notes.create({ id: 2, flag: false });
    await notes.create({ id: 3, flag: 1, moment: MOMENT_B });
    await notes.create({ id: 4, flag: 0, moment: null, payload: null });
    expect(await notes.findAll(ALL)).toEqual([
      { id: 2, flag: false, moment: null, epoch: null, payload: null, plain: null },
      { id: 3, flag: true, moment: new Date(MOMENT_B), epoch: null, payload: null, plain: null },
      { id: 4, flag: false, moment: null, epoch: null, payload: null, plain: null },
    ]);
    expect(await rows()).toEqual([
      { id: 2, flag: 0, moment: null, epoch: null, payload: null, plain: null },
      { id: 3, flag: 1, moment: ISO_B, epoch: null, payload: null, plain: null },
      { id: 4, flag: 0, moment: null, epoch: null, payload: null, plain: null },
    ]);
  },

  'update and updateWhere convert their data and their preconditions': async (db) => {
    const { notes, rows } = await open(db);
    await notes.create({ id: 1, flag: true, moment: new Date(MOMENT_A), payload: { v: 1 } });
    const updated = await notes.update(1, { flag: false, epoch: MOMENT_B, payload: { v: 2 } });
    expect(updated).toEqual({
      id: 1,
      flag: false,
      moment: new Date(MOMENT_A),
      epoch: new Date(MOMENT_B),
      payload: { v: 2 },
      plain: null,
    });
    expect(await rows()).toEqual([
      { id: 1, flag: 0, moment: ISO_A, epoch: ISO_B, payload: '{"v":2}', plain: null },
    ]);
    // The precondition compares against the stored 0 the row now carries.
    await expect(notes.updateWhere!(1, { flag: 1 }, { plain: 'kept' })).resolves.toBeNull();
    await expect(notes.updateWhere!(1, { flag: 0 }, { plain: 'kept' })).resolves.toMatchObject({
      plain: 'kept',
    });
    // A date precondition is converted to the stored ISO text and matches it.
    await expect(
      notes.updateWhere!(1, { moment: ISO_A }, { plain: 'dated' }),
    ).resolves.toMatchObject({
      plain: 'dated',
    });
    expect(await rows()).toEqual([
      { id: 1, flag: 0, moment: ISO_A, epoch: ISO_B, payload: '{"v":2}', plain: 'dated' },
    ]);
  },

  'findAll filters, orders, counts and projects declared columns': async (db) => {
    const { notes } = await open(db);
    await notes.create({ id: 1, flag: true, moment: new Date(MOMENT_A) });
    await notes.create({ id: 2, flag: false, moment: new Date(MOMENT_B) });
    await notes.create({ id: 3, flag: true, moment: new Date(MOMENT_B) });
    const idsOf = (run: Promise<readonly Record<string, unknown>[]>): Promise<unknown[]> =>
      run.then((rows) => rows.map((row) => row['id']));
    expect(
      await idsOf(notes.findAll({ ...ALL, where: { flag: true }, orderBy: { id: 'asc' } })),
    ).toEqual([1, 3]);
    // A Date orders against a declared `date` column by the stored text.
    expect(
      await idsOf(
        notes.findAll({
          ...ALL,
          orderBy: { id: 'asc' },
          filter: {
            type: 'comparison',
            field: 'moment',
            operator: 'gt',
            value: new Date(MOMENT_A),
          },
        }),
      ),
    ).toEqual([2, 3]);
    expect(
      await idsOf(
        notes.findAll({
          ...ALL,
          orderBy: { id: 'asc' },
          filter: {
            type: 'comparison',
            field: 'moment',
            operator: 'gte',
            value: new Date(MOMENT_A),
          },
        }),
      ),
    ).toEqual([1, 2, 3]);
    expect(await notes.count({ flag: false })).toBe(1);
    expect(await notes.findAll({ ...ALL, where: { flag: true }, select: ['moment'] })).toEqual([
      { moment: new Date(MOMENT_A) },
      { moment: new Date(MOMENT_B) },
    ]);
  },

  'in and contains work on the values a declared column stores': async (db) => {
    const { notes } = await open(db);
    await notes.create({ id: 1, flag: true, moment: new Date(MOMENT_A), payload: 'alpha beta' });
    await notes.create({ id: 2, flag: false, payload: { word: 'alpha' } });
    await notes.create({ id: 3, moment: null });
    const idsOf = (run: Promise<readonly Record<string, unknown>[]>): Promise<unknown[]> =>
      run.then((rows) => rows.map((row) => row['id']));
    expect(
      await idsOf(
        notes.findAll({
          ...ALL,
          orderBy: { id: 'asc' },
          filter: { type: 'comparison', field: 'flag', operator: 'in', value: [true, null] },
        }),
      ),
    ).toEqual([1, 3]);
    // `contains` keeps its value and works on the stored text of any declared column.
    expect(
      await idsOf(
        notes.findAll({
          ...ALL,
          orderBy: { id: 'asc' },
          filter: { type: 'comparison', field: 'payload', operator: 'contains', value: 'alpha' },
        }),
      ),
    ).toEqual([1, 2]);
    expect(
      await idsOf(
        notes.findAll({
          ...ALL,
          orderBy: { id: 'asc' },
          filter: { type: 'comparison', field: 'moment', operator: 'contains', value: '2024' },
        }),
      ),
    ).toEqual([1]);
  },

  'pages walk a declared boolean and a declared date column in both directions': async (db) => {
    const { notes } = await open(db);
    await notes.create({ id: 1, flag: true, moment: new Date(MOMENT_A) });
    await notes.create({ id: 2, flag: false, moment: new Date(MOMENT_B) });
    await notes.create({ id: 3, flag: true, moment: new Date(MOMENT_A) });
    await notes.create({ id: 4, flag: false });
    // The walk ends when the source answers no next cursor, so every page is
    // one row and the loop runs once per row.
    const walk = async (orderBy: Record<string, 'asc' | 'desc'>): Promise<unknown[]> => {
      const seen: unknown[] = [];
      let cursor: string | null = null;
      for (;;) {
        const page = await notes.findPage!({
          ...ALL,
          orderBy,
          limit: 1,
          select: ['id'],
          ...(cursor === null ? {} : { cursor }),
        });
        seen.push(...page.rows.map((row) => row.id));
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      return seen;
    };
    expect(await walk({ flag: 'asc', id: 'asc' })).toEqual([2, 4, 1, 3]);
    expect(await walk({ flag: 'desc', id: 'desc' })).toEqual([3, 1, 4, 2]);
    expect(await walk({ moment: 'desc', id: 'asc' })).toEqual([2, 1, 3, 4]);
    expect(await walk({ moment: 'asc', id: 'desc' })).toEqual([4, 3, 1, 2]);
  },

  'a transaction converts its writes, and its reads of committed rows': async (db) => {
    const { adapter, notes, rows } = await open(db);
    await notes.create({
      id: 1,
      flag: true,
      moment: new Date(MOMENT_A),
      payload: { v: 1 },
      plain: 'origin',
    });
    const tx = await adapter.beginTransaction();
    const source = tx.createDataSource('Note');
    const created = await source.create({ id: 2, flag: false, epoch: MOMENT_B, payload: [1, 2] });
    expect(created).toEqual({ id: 2, flag: false, epoch: new Date(MOMENT_B), payload: [1, 2] });
    await source.update(1, { flag: false, payload: { v: 2 } });
    // Reads observe committed state, converted like any other read.
    expect(await source.findById(1)).toMatchObject({
      flag: true,
      moment: new Date(MOMENT_A),
      payload: { v: 1 },
    });
    // The condition names a column this transaction does not write, so the
    // check at the commit still matches the committed row.
    await expect(
      source.updateWhere!(1, { plain: 'origin' }, { plain: 'kept' }),
    ).resolves.toMatchObject({ plain: 'kept' });
    await tx.commit();
    expect(await notes.findById(1)).toMatchObject({
      flag: false,
      payload: { v: 2 },
      plain: 'kept',
    });
    expect(await notes.findById(2)).toEqual({
      id: 2,
      flag: false,
      moment: null,
      epoch: new Date(MOMENT_B),
      payload: [1, 2],
      plain: null,
    });
    expect(await rows()).toEqual([
      { id: 1, flag: 0, moment: ISO_A, epoch: null, payload: '{"v":2}', plain: 'kept' },
      { id: 2, flag: 0, moment: null, epoch: ISO_B, payload: '[1,2]', plain: null },
    ]);
  },

  'stored text that is no date and no JSON, and stored non-standard booleans, come back as stored':
    async (db) => {
      const { notes } = await open(db);
      for (const sql of [
        'INSERT INTO typed_notes (id, flag, moment, epoch, payload, plain) ' +
          "VALUES (1, 2, 'not a date', 'tomorrow', 'no json {', 'raw')",
        'INSERT INTO typed_notes (id, flag, moment, epoch, payload, plain) ' +
          "VALUES (2, 'yes', '2024-06-01 12:30:45', 1700000000000, '123', 'raw')",
        'INSERT INTO typed_notes (id, flag, moment, epoch, payload, plain) ' +
          "VALUES (3, 1, '2024-06-01T12:30:45Z', 1700000000000.5, '\"text\"', 'raw')",
        'INSERT INTO typed_notes (id, flag, moment, epoch, payload, plain) ' +
          "VALUES (4, 0, '2024-06-01', 1700000000000, '[1,2]', 'raw')",
      ]) {
        await db.prepare(sql).run();
      }
      // SQLite's own datetime text is UTC, not the process's local time.
      const afternoon = Date.UTC(2024, 5, 1, 12, 30, 45);
      expect(await notes.findById(1)).toEqual({
        id: 1,
        flag: 2,
        moment: 'not a date',
        epoch: 'tomorrow',
        payload: 'no json {',
        plain: 'raw',
      });
      expect(await notes.findById(2)).toEqual({
        id: 2,
        flag: 'yes',
        moment: new Date(afternoon),
        epoch: new Date(1_700_000_000_000),
        payload: 123,
        plain: 'raw',
      });
      expect(await notes.findById(3)).toEqual({
        id: 3,
        flag: true,
        moment: new Date(afternoon),
        epoch: new Date(1_700_000_000_000.5),
        payload: 'text',
        plain: 'raw',
      });
      expect(await notes.findById(4)).toEqual({
        id: 4,
        flag: false,
        moment: new Date(Date.UTC(2024, 5, 1)),
        epoch: new Date(1_700_000_000_000),
        payload: [1, 2],
        plain: 'raw',
      });
    },

  'undefined fields are left out of a write, and an emptied write answers 400': async (db) => {
    const { notes, rows } = await open(db);
    await notes.create({ id: 8, plain: 'kept' });
    const before = await rows();
    await expect(
      notes.create({
        id: 9,
        flag: undefined,
        moment: undefined,
        payload: undefined,
        plain: 'kept',
      }),
    ).resolves.toEqual({
      id: 9,
      flag: null,
      moment: null,
      epoch: null,
      payload: null,
      plain: 'kept',
    });
    await expect(notes.update(9, { flag: undefined, plain: 'moved' })).resolves.toMatchObject({
      plain: 'moved',
    });
    expect(await rows()).toEqual([
      ...(before as unknown[]),
      { id: 9, flag: null, moment: null, epoch: null, payload: null, plain: 'moved' },
    ]);
    for (const emptied of [
      (): Promise<unknown> => notes.create({}),
      (): Promise<unknown> => notes.create({ id: undefined }),
      (): Promise<unknown> => notes.update(9, { plain: undefined }),
      (): Promise<unknown> => notes.updateWhere!(9, { plain: 'moved' }, { plain: undefined }),
    ]) {
      const failure = (await outcome(emptied())) as Error;
      expect(httpStatusHintOf(failure)).toEqual({
        status: 400,
        title: 'Bad Request',
        detail: 'The write has no fields.',
      });
    }
    // Outside a transaction an undefined key is left out, so the key is generated.
    const generated = await notes.create({ id: undefined, plain: 'generated' });
    expect(generated).toMatchObject({ plain: 'generated' });
    expect(typeof generated['id']).toBe('number');
  },

  'a transaction keeps its refusal for a required key left undefined': async (db) => {
    const { adapter, rows } = await open(db);
    const before = await rows();
    const tx = await adapter.beginTransaction();
    const source = tx.createDataSource('Note');
    const failure = (await outcome(source.create({ id: undefined, plain: 'kept' }))) as Error;
    expect(httpStatusHintOf(failure)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'The write has no value for its key.',
    });
    await tx.commit();
    expect(await rows()).toEqual(before);
  },

  'a transaction leaves an undefined field out of its writes': async (db) => {
    const { adapter, notes, rows } = await open(db);
    await notes.create({ id: 1, flag: true, plain: 'origin' });
    const tx = await adapter.beginTransaction();
    const source = tx.createDataSource('Note');
    await expect(
      source.create({ id: 2, flag: undefined, moment: undefined, plain: 'kept' }),
    ).resolves.toEqual({ id: 2, plain: 'kept' });
    await expect(source.update(1, { flag: undefined, plain: 'moved' })).resolves.toMatchObject({
      flag: true,
      plain: 'moved',
    });
    await expect(
      source.updateWhere!(1, { plain: 'origin' }, { plain: undefined }),
    ).rejects.toMatchObject({
      name: 'CloudflareUnsupportedError',
    });
    await tx.commit();
    expect(await notes.findById(1)).toMatchObject({ flag: true, plain: 'moved' });
    expect(await rows()).toEqual([
      { id: 1, flag: 1, moment: null, epoch: null, payload: null, plain: 'moved' },
      { id: 2, flag: null, moment: null, epoch: null, payload: null, plain: 'kept' },
    ]);
  },

  'a value no statement can store is refused before any statement': async (db) => {
    const { notes, rows, sent } = await open(db);
    await notes.create({ id: 1, plain: 'kept' });
    const before = await rows();
    const marked = sent().length;
    for (const data of [
      { id: 10, plain: { nested: true } },
      { id: 10, plain: ['in a list'] },
    ]) {
      const failure = (await outcome(notes.create(data))) as Error;
      expect(failure).toBeInstanceOf(InvalidFieldValueError);
      expect(httpStatusHintOf(failure)?.status).toBe(400);
      expect(JSON.stringify(failure)).not.toContain('nested');
    }
    await expect(notes.update(1, { plain: { nested: true } })).rejects.toBeInstanceOf(
      InvalidFieldValueError,
    );
    await expect(
      notes.updateWhere!(1, { flag: 1 }, { plain: { nested: true } }),
    ).rejects.toBeInstanceOf(InvalidFieldValueError);
    expect(await rows()).toEqual(before);
    expect(sent().length).toBe(marked);
  },

  'a transaction refuses an unstorable value at the call, and saves nothing': async (db) => {
    const { adapter, notes, rows } = await open(db);
    await notes.create({ id: 1, plain: 'kept' });
    const before = await rows();
    const tx = await adapter.beginTransaction();
    const source = tx.createDataSource('Note');
    for (const call of [
      (): Promise<unknown> => source.create({ id: 10, plain: { nested: true } }),
      (): Promise<unknown> => source.update(1, { plain: { nested: true } }),
      (): Promise<unknown> => source.updateWhere!(1, { flag: 1 }, { plain: { nested: true } }),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(InvalidFieldValueError);
    }
    await tx.commit();
    expect(await rows()).toEqual(before);
  },

  'a where or filter value no statement can store is refused with a 400': async (db) => {
    const { notes, rows } = await open(db);
    await notes.create({ id: 1, plain: 'text' });
    const before = await rows();
    const date = new Date(0);
    for (const read of [
      (): Promise<unknown> => notes.findAll({ ...ALL, where: { plain: date } }),
      (): Promise<unknown> => notes.findAll({ ...ALL, where: { plain: { object: 1 } } }),
      (): Promise<unknown> => notes.findAll({ ...ALL, filter: { ...noFilter, value: date } }),
      (): Promise<unknown> =>
        notes.findAll({ ...ALL, filter: { ...noFilter, operator: 'gt', value: date } }),
      (): Promise<unknown> =>
        notes.findAll({ ...ALL, filter: { ...noFilter, operator: 'in', value: ['text', date] } }),
      (): Promise<unknown> =>
        notes.findAll({
          ...ALL,
          // A `contains` takes text; a Date is a refused value at runtime.
          filter: {
            type: 'comparison',
            field: 'plain',
            operator: 'contains',
            value: date as unknown as string,
          },
        }),
      (): Promise<unknown> => notes.count({ plain: date }),
      (): Promise<unknown> => notes.findPage!({ ...ALL, limit: 1, where: { plain: date } }),
    ]) {
      const failure = (await outcome(read())) as Error;
      expect(failure).toBeInstanceOf(CloudflareUnsupportedError);
      expect(httpStatusHintOf(failure)).toEqual({
        status: 400,
        title: 'Bad Request',
        detail: 'The query options are not valid.',
      });
      expect(failure.message).not.toContain('1970');
    }
    expect(await rows()).toEqual(before);
  },
};
