import { expect, it } from 'vitest';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { MySqlDialect, mysqlTable, timestamp, varchar } from 'drizzle-orm/mysql-core';
import { encodeCursor, httpStatusHintOf, sortFingerprint } from '@setu-ts/common';
import {
  createDrizzleDataSource,
  type DrizzleInstance,
  type DrizzleOperators,
} from '../../src/adapters/drizzle/drizzle-adapter.ts';
import {
  createFakeDrizzleInstance,
  createFakeDrizzleTable,
} from '../fixtures/fake-drizzle-instance.ts';
import { operators } from '../fixtures/conditional-sources.ts';

it.each([
  { direction: 'asc', exact: '>', bound: '>=', outside: 0 },
  { direction: 'desc', exact: '<', bound: '<=', outside: 21_601 },
] as const)(
  'adds a bare timestamp range to the exact $direction continuation',
  async ({ direction, exact, bound, outside }) => {
    const table = mysqlTable('events', {
      id: varchar({ length: 20 }).primaryKey(),
      stamp: timestamp({ fsp: 6 }).notNull(),
    });
    let predicate: SQL | undefined;
    const native = {
      select: () => ({
        from: () => ({
          where: (where: SQL) => {
            predicate = where;
            return { orderBy: () => ({ limit: () => [] }) };
          },
        }),
      }),
    };
    const source = createDrizzleDataSource(
      native as unknown as DrizzleInstance,
      'events',
      { events: table },
      {
        and,
        asc,
        count,
        desc,
        eq,
        gt,
        isNull,
        isNotNull,
        lt,
        or,
        sql,
        jsonDialect: 'mysql',
      } as unknown as DrizzleOperators,
    );
    const orderBy = { stamp: direction };
    const value = direction === 'asc' ? '100.000000' : '10801.000000';
    const cursor = encodeCursor({
      orderedValues: [{ t: 'X', v: value }],
      keyValues: ['a'],
      sortFingerprint: sortFingerprint(orderBy, { entity: 'events', keyColumns: ['id'] }),
    });
    expect(
      await source.findPage!({ orderBy, where: {}, offset: 0, select: [], limit: 2, cursor }),
    ).toEqual({ rows: [], nextCursor: null });
    const compiled = new MySqlDialect().sqlToQuery(predicate!);
    expect(compiled.sql).toContain(
      `\`events\`.\`stamp\` ${bound} FROM_UNIXTIME(?) and UNIX_TIMESTAMP(\`events\`.\`stamp\`) ${exact} CAST(? AS DECIMAL(16,6))`,
    );
    expect(compiled.params.slice(0, 2)).toEqual([outside, value]);
    expect(compiled.sql).toContain('UNIX_TIMESTAMP(`events`.`stamp`) = CAST(? AS DECIMAL(16,6))');
    expect(compiled.params.slice(2)).toEqual([
      direction === 'asc' ? 0 : 1,
      direction === 'asc' ? 10_900 : 21_601,
      value,
      'a',
    ]);
  },
);

it('accepts a boolean sort value when the dialect is unknown', async () => {
  const { jsonDialect, ...unknownDialect } = operators;
  expect(jsonDialect).toBeDefined();
  const table = createFakeDrizzleTable('user');
  const source = createDrizzleDataSource(
    createFakeDrizzleInstance(),
    'user',
    { user: table },
    unknownDialect,
  );
  await source.create({ id: 'a', active: false });
  await source.create({ id: 'b', active: true });
  const page = await source.findPage!({
    orderBy: { active: 'asc' },
    where: {},
    offset: 0,
    select: [],
    limit: 1,
  });
  expect(page.rows).toEqual([{ id: 'a', active: false }]);
  expect(page.nextCursor).not.toBeNull();
});

it('refuses to mint a boolean from a JSON column as a plain error', async () => {
  const base = createFakeDrizzleTable('user');
  const table = {
    ...base,
    role: { ...(base.role as Record<string, unknown>), dataType: 'json' },
  };
  const source = createDrizzleDataSource(
    createFakeDrizzleInstance(),
    'user',
    { user: table },
    operators,
  );
  await source.create({ id: 'a', role: true });
  await source.create({ id: 'b', role: false });
  const error = await source.findPage!({
    orderBy: { role: 'asc' },
    where: {},
    offset: 0,
    select: [],
    limit: 1,
  }).catch((error: unknown) => error);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(error).toHaveProperty(
    'message',
    expect.stringContaining("field 'role', which holds a boolean but is not a boolean column"),
  );
  expect(httpStatusHintOf(error)).toBeUndefined();
});

it('reports a null sort field on a table without column metadata as a plain error', async () => {
  const { jsonDialect, ...unknownDialect } = operators;
  expect(jsonDialect).toBeDefined();
  const table = createFakeDrizzleTable('user');
  const source = createDrizzleDataSource(
    createFakeDrizzleInstance(),
    'user',
    { user: table },
    unknownDialect,
  );
  await source.create({ id: 'a', version: null });
  await source.create({ id: 'b', version: 1 });
  const error = await source.findPage!({
    orderBy: { version: 'asc' },
    where: {},
    offset: 0,
    select: [],
    limit: 1,
  }).catch((error: unknown) => error);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(error).toHaveProperty(
    'message',
    expect.stringContaining("field 'version', which holds null"),
  );
  expect(httpStatusHintOf(error)).toBeUndefined();
});
