import { describe, expect, it } from 'vitest';
import * as orm from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { date as mysqlDate, datetime, MySqlDialect, mysqlTable } from 'drizzle-orm/mysql-core';
import { int as mysqlInt, timestamp as mysqlTimestamp, varchar } from 'drizzle-orm/mysql-core';
import { bigint, boolean, date, integer, PgDialect, pgTable } from 'drizzle-orm/pg-core';
import { text, timestamp } from 'drizzle-orm/pg-core';
import { encodeCursor, InvalidCursorError, sortFingerprint } from '@setu-ts/common';
import type { CursorValue } from '@setu-ts/common';
import {
  createDrizzleDataSource,
  type DrizzleInstance,
  type DrizzleOperators,
} from '../../src/adapters/drizzle/drizzle-adapter.ts';

type Dialect = 'postgresql' | 'mysql';
type Row = Record<string, unknown>;

const pg = pgTable('events', {
  id: text().primaryKey(),
  zoned: timestamp({ withTimezone: true }).notNull(),
  local: timestamp().notNull(),
  day: date({ mode: 'date' }).notNull(),
  created: timestamp({ mode: 'string' }).notNull(),
  rank: integer().notNull(),
  big: bigint({ mode: 'bigint' }).notNull(),
  flag: boolean().notNull(),
  score: integer(),
});
const mysql = mysqlTable('events', {
  id: varchar({ length: 20 }).primaryKey(),
  local: datetime({ fsp: 6 }).notNull(),
  day: mysqlDate({ mode: 'date' }).notNull(),
  epoch: mysqlTimestamp({ fsp: 6 }).notNull(),
  score: mysqlInt(),
});

/** Records what one page query sends, and answers it with `rows` built from its own selection. */
function harness(
  dialect: Dialect,
  rows: (selection: Row) => Row[] = () => [],
  operators: Partial<DrizzleOperators> = {},
) {
  const sent: { selection: Row; where?: SQL; order: SQL[] } = { selection: {}, order: [] };
  const native = {
    select: (selection: Row) => {
      sent.selection = selection;
      const query = {
        where: (where: SQL) => {
          sent.where = where;
          return query;
        },
        orderBy: (...order: SQL[]) => {
          sent.order = order;
          return query;
        },
        limit: () => Promise.resolve(rows(selection)),
      };
      return { from: () => query };
    },
  };
  const source = createDrizzleDataSource(
    native as unknown as DrizzleInstance,
    'events',
    { events: dialect === 'mysql' ? mysql : pg },
    { ...orm, jsonDialect: dialect, ...operators } as unknown as DrizzleOperators,
  );
  const page = (
    field: string,
    value?: CursorValue,
    select: string[] = [],
    direction: 'asc' | 'desc' = 'asc',
  ) => {
    const orderBy = { [field]: direction };
    const cursor =
      value === undefined
        ? {}
        : {
            cursor: encodeCursor({
              orderedValues: [value],
              keyValues: ['a'],
              sortFingerprint: sortFingerprint(orderBy, { entity: 'events', keyColumns: ['id'] }),
            }),
          };
    return source.findPage!({ orderBy, where: {}, offset: 0, select, limit: 1, ...cursor });
  };
  const compile = (statement: SQL) =>
    (dialect === 'mysql' ? new MySqlDialect() : new PgDialect()).sqlToQuery(statement);
  return { sent, page, compile };
}

const times = [
  {
    dialect: 'postgresql',
    field: 'zoned',
    read: '"events"."zoned"::text',
    bound: 'CAST($1 AS timestamptz)',
    valid: ['2026-12-26 10:00:00.123456+00', '0044-03-15 10:00:00+05:30 BC', 'infinity'],
    invalid: ['2026-12-26 10:00:00', '2026-13-26 10:00:00+00', ' infinity', ''],
  },
  {
    dialect: 'postgresql',
    field: 'local',
    read: '"events"."local"::text',
    bound: 'CAST($1 AS timestamp)',
    valid: ['2026-12-26 10:00:00.123456', '-infinity'],
    invalid: ['2026-12-26 24:00:00', '2026-12-26 10:00:00+00', 'now()'],
  },
  {
    dialect: 'postgresql',
    field: 'day',
    read: '"events"."day"::text',
    bound: 'CAST($1 AS date)',
    valid: ['2026-12-26', '0044-03-15 BC', 'infinity', '-infinity'],
    invalid: ['2026-12-32', 'today'],
  },
  {
    dialect: 'mysql',
    field: 'local',
    read: 'CAST(`events`.`local` AS CHAR)',
    bound: 'CAST(? AS DATETIME(6))',
    valid: ['2028-02-29 10:00:00.123456', '2026-12-26 10:00:00', '0000-01-01 00:00:00'],
    invalid: ['2026-02-29 10:00:00', '2026-12-26', '0000-00-00 00:00:00', '2026-00-10 10:00:00'],
  },
  {
    dialect: 'mysql',
    field: 'day',
    read: 'CAST(`events`.`day` AS CHAR)',
    bound: 'CAST(? AS DATETIME(6))',
    valid: ['2028-02-29'],
    invalid: ['2026-02-29', '2026-12-00', '2026-13-01', 'infinity'],
  },
  {
    dialect: 'mysql',
    field: 'epoch',
    read: 'CAST(UNIX_TIMESTAMP(`events`.`epoch`) AS CHAR)',
    bound: 'CAST(? AS DECIMAL(16,6))',
    valid: ['1782468000.123456', '1'],
    invalid: ['0', '0.000000', '-1', '1782468000.1234567', '1e9'],
  },
] as const;

describe.each(times)('paging by the $dialect column $field', (time) => {
  it('reads the exact text beside the row and mints it', async () => {
    const exact = time.valid[0];
    const { sent, page, compile } = harness(time.dialect, (selection) => {
      const alias = Object.keys(selection).find((key) => key.startsWith('__setu_cursor_0'))!;
      return ['a', 'b'].map((id) => ({ id, [time.field]: new Date(0), [alias]: exact }));
    });
    const first = await page(time.field);
    // The exact text never reaches the caller.
    expect(first.rows).toEqual([{ id: 'a', [time.field]: new Date(0) }]);
    const read = Object.values(sent.selection).flatMap((column) =>
      column instanceof orm.SQL.Aliased ? [compile(column.sql as SQL).sql] : [],
    );
    expect(read).toContain(time.read);
    expect(first.nextCursor).toBe(
      encodeCursor({
        orderedValues: [{ t: 'X', v: exact }],
        keyValues: ['a'],
        sortFingerprint: sortFingerprint(
          { [time.field]: 'asc' },
          { entity: 'events', keyColumns: ['id'] },
        ),
      }),
    );
  });

  it.each(time.valid)('continues after %j as a bound value', async (value) => {
    const { sent, page, compile } = harness(time.dialect);
    expect(await page(time.field, { t: 'X', v: value })).toEqual({ rows: [], nextCursor: null });
    const query = compile(sent.where!);
    expect(query.sql).toContain(time.bound);
    expect(query.params).toContain(value);
    expect(query.sql).not.toContain(value === '1' ? 'CAST(1' : value);
  });

  it.each(time.invalid)('refuses %j without a query', async (value) => {
    const { sent, page } = harness(time.dialect);
    await expect(page(time.field, { t: 'X', v: value })).rejects.toBeInstanceOf(InvalidCursorError);
    expect(sent.where).toBeUndefined();
  });
});

it('returns only the selected fields when it pages by a time', async () => {
  const { page } = harness('postgresql', (selection) =>
    ['a', 'b'].map((id) => ({
      ...Object.fromEntries(Object.keys(selection).map((key) => [key, '2026-12-26 10:00:00+00'])),
      id,
    })),
  );
  expect((await page('zoned', undefined, ['id'])).rows).toEqual([{ id: 'a' }]);
});

it('reports a time whose exact text is absent as unmintable', async () => {
  const { page } = harness('postgresql', () => [
    { id: 'a', zoned: new Date(0) },
    { id: 'b', zoned: new Date(1) },
  ]);
  await expect(page('zoned')).rejects.toThrow("field 'zoned', which holds undefined");
});

it.each([
  { field: 'zoned', value: new Date(0), accepted: true },
  { field: 'zoned', value: 'later', accepted: false },
  { field: 'created', value: '2026-12-26 10:00:00', accepted: true },
  { field: 'created', value: 7, accepted: false },
  { field: 'rank', value: 7, accepted: true },
  { field: 'rank', value: '7', accepted: false },
  { field: 'rank', value: { t: 'X', v: '2026-12-26' }, accepted: false },
  { field: 'rank', value: { t: 'U' }, accepted: false },
  { field: 'rank', value: null, accepted: false },
  { field: 'big', value: 7, accepted: false },
  { field: 'flag', value: true, accepted: true },
  { field: 'flag', value: false, accepted: true },
  { field: 'flag', value: 1, accepted: false },
  { field: 'flag', value: 'true', accepted: false },
  { field: 'flag', value: new Date(0), accepted: false },
  { field: 'rank', value: true, accepted: false },
  { field: 'zoned', value: true, accepted: false },
  { field: 'created', value: true, accepted: false },
] as const)('takes a cursor value $value for $field: $accepted', async (row) => {
  const { page } = harness('postgresql');
  const result = page(row.field, row.value);
  if (row.accepted) await expect(result).resolves.toEqual({ rows: [], nextCursor: null });
  else await expect(result).rejects.toBeInstanceOf(InvalidCursorError);
});

it.each([
  { dialect: 'postgresql', direction: 'asc', order: ['"events"."score" asc nulls last'] },
  { dialect: 'postgresql', direction: 'desc', order: ['"events"."score" desc nulls first'] },
  { dialect: 'mysql', direction: 'asc', order: ['`events`.`score` asc'] },
] as const)('writes the null order of a $dialect page sorted $direction', async (item) => {
  const { sent, page, compile } = harness(item.dialect);
  await page('score', undefined, [], item.direction);
  const id = item.dialect === 'mysql' ? '`events`.`id` asc' : '"events"."id" asc';
  expect(sent.order.map((term) => compile(term).sql)).toEqual([...item.order, id]);
});

it('leaves the null order out for a required column', async () => {
  const { sent, page, compile } = harness('postgresql');
  await page('rank');
  expect(sent.order.map((term) => compile(term).sql)).toEqual([
    '"events"."rank" asc',
    '"events"."id" asc',
  ]);
});

it('mints a boolean sort value from a boolean column and continues with eq legs', async () => {
  const { page, sent, compile } = harness('postgresql', () => [
    { id: 'a', flag: false },
    { id: 'b', flag: true },
  ]);
  const first = await page('flag', undefined, [], 'asc');
  expect(first.rows).toEqual([{ id: 'a', flag: false }]);
  expect(first.nextCursor).toBe(
    encodeCursor({
      orderedValues: [false],
      keyValues: ['a'],
      sortFingerprint: sortFingerprint({ flag: 'asc' }, { entity: 'events', keyColumns: ['id'] }),
    }),
  );

  await page('flag', false, [], 'asc');
  const asc = compile(sent.where!);
  expect(asc.sql).toContain('"events"."flag" = $1');
  expect(asc.sql).toContain('"events"."flag" = $2');
  expect(asc.sql).not.toMatch(/"events"\."flag"\s*[<>]/);
  expect(asc.params).toEqual([true, false, 'a']);

  await page('flag', true, [], 'desc');
  const desc = compile(sent.where!);
  expect(desc.sql).toContain('"events"."flag" = $1');
  expect(desc.sql).toContain('"events"."flag" = $2');
  expect(desc.sql).not.toMatch(/"events"\."flag"\s*[<>]/);
  expect(desc.params).toEqual([false, true, 'a']);
});

it('refuses to mint a boolean read from a non-boolean column', async () => {
  const { page } = harness('postgresql', () => [
    { id: 'a', score: true },
    { id: 'b', score: false },
  ]);
  const error = await page('score', undefined, [], 'asc').catch((error: unknown) => error);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(error).toHaveProperty(
    'message',
    expect.stringContaining("field 'score', which holds a boolean but is not a boolean column"),
  );
});

it.each([
  { dialect: 'mysql', field: 'local', text: '0000-00-00 00:00:00.000000' },
  { dialect: 'mysql', field: 'epoch', text: '0.000000' },
  { dialect: 'postgresql', field: 'zoned', text: '26/12/2026 10:00:00.123456 CET' },
] as const)('mints no cursor from the $dialect time $text', async ({ dialect, field, text }) => {
  const { page } = harness(dialect, (selection) => {
    const alias = Object.keys(selection).find((key) => key.startsWith('__setu_cursor_0'))!;
    return ['a', 'b'].map((id) => ({ id, [field]: new Date(0), [alias]: text }));
  });
  const error = await page(field).catch((error: unknown) => error);
  expect(error).not.toBeInstanceOf(InvalidCursorError);
  expect((error as Error).message).toContain(`cannot mint a cursor from field '${field}'`);
  expect((error as Error).message).not.toContain(text);
});

it.each(['isNotNull', 'or', 'gt', 'sql'] as const)(
  'names the missing operators of a source built without %s',
  async (name) => {
    const { page } = harness('postgresql', () => [], { [name]: undefined });
    await expect(page('score', null, [], 'desc')).rejects.toThrow(
      'Drizzle filter operators are unavailable',
    );
  },
);
