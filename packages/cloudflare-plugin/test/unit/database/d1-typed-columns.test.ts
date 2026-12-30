/**
 * Declared column types on `node:sqlite`: the shared cases of
 * `test/d1-typed-column-cases.ts`, the `types` option a mapping takes, and
 * the values a declared column refuses.
 *
 * The same shared cases run on wrangler's local D1 in
 * `test/e2e/workerd-d1-transaction.test.ts`.
 *
 * @module
 */
import { decodeCursor, httpStatusHintOf, InvalidFieldValueError } from '@setu-ts/common';
import { describe, expect, it } from 'vitest';

import { D1Adapter } from '../../../src/index.ts';
import type { ID1Database } from '../../../src/index.ts';
import { D1_TYPED_COLUMN_CASES } from '../../d1-typed-column-cases.ts';
import { SqliteD1 } from '../../d1-fakes.ts';

const SCHEMA = 'CREATE TABLE notes (id INTEGER PRIMARY KEY, flag INTEGER, moment TEXT, meta TEXT)';

describe('declared column types on node:sqlite', () => {
  for (const [name, run] of Object.entries(D1_TYPED_COLUMN_CASES)) {
    it(name, () => run(new SqliteD1()));
  }
});

describe('the types option of a mapping', () => {
  const adapterOver = (types: unknown, primaryKey?: string | readonly string[]): D1Adapter =>
    new D1Adapter(new SqliteD1(SCHEMA), {
      tables: {
        Note: {
          table: 'notes',
          ...(primaryKey === undefined ? {} : { primaryKey }),
          ...(types === undefined
            ? {}
            : { types: types as Readonly<Record<string, 'boolean' | 'date' | 'json'>> }),
        },
      },
    });

  it('accepts the three declared words', () => {
    expect(() => adapterOver({ flag: 'boolean', moment: 'date', meta: 'json' })).not.toThrow();
  });

  it('refuses a word that is none of the three, naming the option and the three words', () => {
    expect(() => adapterOver({ flag: 'text' })).toThrow(TypeError);
    expect(() => adapterOver({ flag: 'text' })).toThrow(/'tables\.Note\.types\.flag'/);
    expect(() => adapterOver({ flag: 'text' })).toThrow(/'boolean', 'date', 'json'/);
  });

  it('refuses two spellings of one column', () => {
    expect(() => adapterOver({ Flag: 'boolean', flag: 'date' })).toThrow(TypeError);
    expect(() => adapterOver({ Flag: 'boolean', flag: 'date' })).toThrow(
      /declares 'Flag' and 'flag' for one column/,
    );
  });

  it('refuses a type on a key column, by either spelling', () => {
    expect(() => adapterOver({ id: 'boolean' })).toThrow(/key column 'id'/);
    expect(() => adapterOver({ ID: 'boolean' })).toThrow(/key column 'ID'/);
    expect(() => adapterOver({ no: 'boolean' }, ['no', 'seat'])).toThrow(/key column 'no'/);
    expect(() => adapterOver({ NO: 'boolean' }, ['no', 'seat'])).toThrow(/key column 'NO'/);
  });

  it('refuses a types value that is not a record of the three words', () => {
    expect(() => adapterOver('boolean')).toThrow(TypeError);
    expect(() => adapterOver({ flag: 1 })).toThrow(TypeError);
  });

  it('declares no type, so rows come back exactly as they are stored', async () => {
    const adapter = new D1Adapter(
      new SqliteD1(SCHEMA, "INSERT INTO notes VALUES (1, 1, '2024-06-01', '{\"a\":1}')"),
      { tables: { Note: { table: 'notes' } } },
    );
    await adapter.connect();
    expect(await adapter.createDataSource('Note').findById(1)).toEqual({
      id: 1,
      flag: 1,
      moment: '2024-06-01',
      meta: '{"a":1}',
    });
    await adapter.disconnect();
  });
});

describe('values a declared column refuses', () => {
  /** A binding that answers nothing: a statement here would mean a late check. */
  const closedDb = (): ID1Database =>
    ({
      prepare: () => {
        throw new Error('a statement was prepared');
      },
      batch: () => {
        throw new Error('a batch was sent');
      },
    }) as unknown as ID1Database;

  function sourceOver(db: ID1Database): ReturnType<D1Adapter['createDataSource']> {
    const adapter = new D1Adapter(db, {
      tables: {
        Note: { table: 'notes', types: { flag: 'boolean', moment: 'date', meta: 'json' } },
      },
    });
    adapter.connect();
    return adapter.createDataSource('Note');
  }

  // [label, column, value]
  const refused: readonly (readonly [string, string, unknown])[] = [
    ['a text on a boolean column', 'flag', 'yes'],
    ['a number a boolean column does not store', 'flag', 2],
    ['a text that is no date', 'moment', 'someday'],
    ['a date that is no instant', 'moment', Number.NaN],
    ['a number of milliseconds that is no instant', 'moment', Number.POSITIVE_INFINITY],
    ['an object on a date column', 'moment', { year: 2024 }],
    ['a function with no JSON text', 'meta', (): string => 'none'],
    ['a symbol with no JSON text', 'meta', Symbol('none')],
  ];

  it.each(refused)('refuses %s with a 400, before any statement', async (_label, column, value) => {
    const notes = sourceOver(closedDb());
    const data = { [column]: value };
    for (const call of [
      (): Promise<unknown> => notes.create({ id: 1, ...data }),
      (): Promise<unknown> => notes.update(1, data),
      (): Promise<unknown> => notes.count(data),
      (): Promise<unknown> =>
        notes.findAll({
          where: {},
          orderBy: {},
          limit: -1,
          offset: 0,
          select: [],
          filter: { type: 'comparison', field: column, operator: 'eq', value },
        }),
    ]) {
      const error = await call().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(InvalidFieldValueError);
      expect(httpStatusHintOf(error)?.status).toBe(400);
      expect(JSON.stringify(error)).not.toContain('yes');
    }
  });

  it('refuses a json value that cannot reach text', async () => {
    const notes = sourceOver(new SqliteD1(SCHEMA));
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    await expect(notes.create({ id: 1, meta: circular })).rejects.toBeInstanceOf(
      InvalidFieldValueError,
    );
  });

  it.each([
    ['a Date after the year 9999', new Date(8.64e15)],
    ['a number after the year 9999', 253_402_300_800_000],
    ['a Date before the year 0', new Date(-8.64e15)],
  ])('refuses %s in a date column', async (_name, moment) => {
    const adapter = new D1Adapter(new SqliteD1(SCHEMA), {
      tables: { Note: { table: 'notes', types: { moment: 'date' } } },
    });
    await adapter.connect();
    const notes = adapter.createDataSource('Note');
    await expect(notes.create({ id: 1, moment })).rejects.toBeInstanceOf(InvalidFieldValueError);
    const edge = new Date('9999-12-31T23:59:59.999Z');
    expect((await notes.create({ id: 2, moment: edge })).moment).toEqual(edge);
  });

  it.each([[null], [[]], [new Uint8Array(0)], ['text']])(
    'answers data that is no record of fields as an entity without types does: %s',
    async (data) => {
      const refusal = async (types?: { readonly flag: 'boolean' }): Promise<unknown[]> => {
        const adapter = new D1Adapter(new SqliteD1(SCHEMA), {
          tables: { Note: { table: 'notes', ...(types === undefined ? {} : { types }) } },
        });
        await adapter.connect();
        const notes = adapter.createDataSource('Note');
        const caught = (run: () => Promise<unknown>): Promise<string> =>
          run().then(
            () => 'accepted',
            (error: Error) => `${error.name}: ${error.message}`,
          );
        return [
          await caught(() => notes.create(data as never)),
          await caught(() => notes.update(1, data as never)),
        ];
      };
      const typed = await refusal({ flag: 'boolean' });
      expect(typed).toEqual(await refusal());
      expect(typed[0]).toContain('must be an object of fields');
    },
  );

  it('leaves an undefined field out instead of refusing it', async () => {
    const notes = sourceOver(new SqliteD1(SCHEMA));
    await expect(notes.create({ id: 1, meta: undefined, flag: true })).resolves.toMatchObject({
      flag: true,
    });
  });

  it('keeps a contains value and a nested path untouched', async () => {
    const notes = sourceOver(
      new SqliteD1(SCHEMA, "INSERT INTO notes VALUES (1, 1, '2024-06-01 12:00:00', '{\"a\":1}')"),
    );
    const query = { where: {}, orderBy: {}, limit: -1, offset: 0, select: [] };
    expect(
      await notes.findAll({
        ...query,
        filter: { type: 'comparison', field: 'meta', operator: 'contains', value: '"a"' },
      }),
    ).toEqual([{ id: 1, flag: true, moment: new Date(Date.UTC(2024, 5, 1, 12)), meta: { a: 1 } }]);
    // A nested path matches no declared column; the builder refuses it by name.
    await expect(
      notes.findAll({
        ...query,
        filter: { type: 'comparison', field: ['meta', 'a'], operator: 'eq', value: 1 },
      }),
    ).rejects.toBeInstanceOf(Error);
  });

  it('mints a page cursor from the stored values, and walks with it unchanged', async () => {
    const adapter = new D1Adapter(new SqliteD1(SCHEMA), {
      tables: {
        Note: { table: 'notes', types: { flag: 'boolean', moment: 'date', meta: 'json' } },
      },
    });
    await adapter.connect();
    const notes = adapter.createDataSource('Note');
    await notes.create({ id: 1, flag: true, moment: new Date(Date.UTC(2024, 0, 1)) });
    await notes.create({ id: 2, flag: false, moment: new Date(Date.UTC(2025, 0, 1)) });
    const query = {
      where: {},
      orderBy: { moment: 'asc' as const },
      limit: 1,
      offset: 0,
      select: [],
    };
    const page = await notes.findPage!(query);
    // `nextCursor` is null only on the last page, so the walk below can rely on it.
    expect(page.nextCursor).not.toBeNull();
    const decoded = decodeCursor(page.nextCursor!);
    // The cursor carries the stored ISO text and the stored key, not the
    // application values, so the next page compares stored values.
    expect(decoded?.orderedValues).toEqual([new Date(Date.UTC(2024, 0, 1)).toISOString()]);
    expect(decoded?.keyValues).toEqual([1]);
    const next = await notes.findPage!({ ...query, cursor: page.nextCursor! });
    expect(next.rows).toEqual([
      { id: 2, flag: false, moment: new Date(Date.UTC(2025, 0, 1)), meta: null },
    ]);
    expect(next.nextCursor).toBeNull();
    await adapter.disconnect();
  });
});
