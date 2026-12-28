import { describe, expect, it } from 'vitest';
import {
  encodeCursor,
  httpStatusHintOf,
  InvalidCursorError,
  sortFingerprint,
} from '@setu-ts/common';
import type { CursorValue, NormalizedQuery } from '@setu-ts/common';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { applyOrderBy } from '../../src/query/query-builder.ts';
import { sources } from '../fixtures/conditional-sources.ts';
import { pagingCases, walkPagingCase } from '../fixtures/paging-cases.ts';

for (const fixture of sources) {
  const order =
    fixture.name === 'memory' ? 'last' : fixture.name === 'prisma' ? 'highest' : 'lowest';
  const missing =
    fixture.name === 'memory' || fixture.name === 'cosmos'
      ? 'distinct'
      : fixture.name === 'mongodb'
        ? 'equal'
        : 'none';
  const keyOnly = !['memory', 'd1', 'mongodb', 'drizzle', 'drizzle-mysql'].includes(fixture.name);
  describe(`${fixture.name} paging boundaries`, () => {
    const scenarios =
      fixture.name === 'cosmos'
        ? []
        : pagingCases(order, missing).filter((item) => !keyOnly || item.keyOnly);
    for (const scenario of scenarios)
      it(scenario.name, async () => {
        const actual =
          fixture.name === 'dynamodb'
            ? {
                ...scenario,
                orderBy: {},
                rows: [...scenario.rows].sort((a, b) => String(a.id).localeCompare(String(b.id))),
              }
            : scenario;
        expect((await walkPagingCase(fixture.make(), actual)).ids).toEqual(scenario.expected);
      });

    const orderBy = fixture.name === 'dynamodb' ? {} : { id: 'asc' as const };
    const entity = fixture.name.startsWith('drizzle')
      ? 'user'
      : fixture.name === 'd1'
        ? 'users'
        : 'User';
    const badKeys: CursorValue[] = [
      null,
      true,
      false,
      { t: 'U' },
      { t: 'X', v: '2026-12-26 10:00:00.000001' },
    ];
    it.each(badKeys.map((value) => ({ value })))(
      'refuses a forged key $value',
      async ({ value }) => {
        const source = fixture.make();
        const cursor = encodeCursor({
          orderedValues: Object.keys(orderBy).map(() => value),
          keyValues: [value],
          sortFingerprint: sortFingerprint(orderBy, { entity, keyColumns: ['id'] }),
        });
        const query: NormalizedQuery = {
          orderBy,
          where: {},
          offset: 0,
          limit: 1,
          select: [],
          cursor,
        };
        const error = await source.findPage!(query).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(InvalidCursorError);
        expect(httpStatusHintOf(error)?.status).toBe(400);
      },
    );
  });
}

it('compares the next sort field when distinct Date objects hold the same instant', async () => {
  const source = new MemoryAdapter().createDataSource('Event');
  const rows = [
    { id: 'a', instant: new Date(0), rank: 2 },
    { id: 'z', instant: new Date(0), rank: 1 },
  ];
  const orderBy = { instant: 'desc', rank: 'asc' } as const;
  expect(applyOrderBy(rows, orderBy).map((entry) => entry.id)).toEqual(['z', 'a']);
  expect(
    (await walkPagingCase(source, { name: 'equal dates', orderBy, rows, expected: ['z', 'a'] }))
      .ids,
  ).toEqual(['z', 'a']);
});

it('matches a Date by its instant in where, eq, in and count', async () => {
  const source = new MemoryAdapter().createDataSource('Event');
  await source.create({ id: 'a', at: new Date(1000) });
  await source.create({ id: 'b', at: new Date(2000) });
  const base = { orderBy: {}, where: {}, offset: 0, limit: -1, select: ['id'] };
  const at = (): Date => new Date(1000);
  const reads = [
    { ...base, where: { at: at() } },
    { ...base, filter: { type: 'comparison', field: 'at', operator: 'eq', value: at() } },
    { ...base, filter: { type: 'comparison', field: 'at', operator: 'in', value: [at()] } },
  ] as const;
  for (const read of reads) expect(await source.findAll(read)).toEqual([{ id: 'a' }]);
  expect(await source.count({ at: at() })).toBe(1);
});

it('breaks equal values with both columns of a composite key', async () => {
  const adapter = new MemoryAdapter();
  const source = adapter.createDataSource('Event', ['group', 'id']);
  const rows = [
    { id: 'b', group: 'b', rank: 1 },
    { id: 'a', group: 'b', rank: 1 },
    { id: 'z', group: 'a', rank: 1 },
  ];
  expect(
    (
      await walkPagingCase(source, {
        name: 'composite key',
        orderBy: { rank: 'asc' },
        rows,
        expected: ['z', 'a', 'b'],
      })
    ).ids,
  ).toEqual(['z', 'a', 'b']);
});

it('makes one Prisma delegate read for a key-only page', async () => {
  const calls: string[] = [];
  const source = sources.find((fixture) => fixture.name === 'prisma')!.make(calls);
  await source.create({ id: 'a', name: 'first' });
  await source.create({ id: 'b', name: 'second' });
  calls.length = 0;
  const query: NormalizedQuery = {
    orderBy: { id: 'asc' },
    where: {},
    offset: 0,
    limit: 1,
    select: ['id'],
  };
  const first = await source.findPage!(query);
  expect(first.nextCursor).not.toBeNull();
  expect(calls).toEqual(['findMany']);
  calls.length = 0;
  expect((await source.findPage!({ ...query, cursor: first.nextCursor! })).rows).toEqual([
    { id: 'b' },
  ]);
  expect(calls).toEqual(['findMany']);
});

it('walks a boolean sort field through the Prisma source', async () => {
  for (const [direction, expected] of [
    ['asc', 'bcad'],
    ['desc', 'adbc'],
  ] as const) {
    const source = sources.find((fixture) => fixture.name === 'prisma')!.make();
    const scenario = {
      name: `boolean ${direction}`,
      orderBy: { active: direction } as NormalizedQuery['orderBy'],
      rows: [
        { id: 'd', name: 'match', active: true },
        { id: 'b', name: 'match', active: false },
        { id: 'a', name: 'match', active: true },
        { id: 'c', name: 'match', active: false },
      ],
      expected: expected.split(''),
    };
    expect((await walkPagingCase(source, scenario)).ids).toEqual(scenario.expected);
  }
});

it('reports a stored boolean key cursor value as a plain error', async () => {
  const source = new MemoryAdapter().createDataSource('Event');
  await source.create({ id: true });
  await source.create({ id: false });
  const error = await source.findPage!({
    orderBy: { id: 'asc' },
    where: {},
    offset: 0,
    limit: 1,
    select: [],
  }).catch((error: unknown) => error);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(error).toHaveProperty(
    'message',
    expect.stringContaining("field 'id', which holds boolean"),
  );
  expect(httpStatusHintOf(error)).toBeUndefined();
});

it('reports a dotted MongoDB sort field without an own value as unmintable', async () => {
  const source = sources.find((fixture) => fixture.name === 'mongodb')!.make();
  await source.create({ id: 'a', profile: { age: 20 } });
  await source.create({ id: 'b', profile: { age: 21 } });
  const error = await source.findPage!({
    orderBy: { 'profile.age': 'asc' },
    where: {},
    offset: 0,
    limit: 1,
    select: [],
  }).catch((error: unknown) => error);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(error).toHaveProperty(
    'message',
    expect.stringContaining("field 'profile.age', which holds undefined"),
  );
  expect(httpStatusHintOf(error)).toBeUndefined();
});

it.each([
  ['asc', [8, 6, 0, 2, 3, 4, 5, 1, 7]],
  ['desc', [1, 7, 4, 5, 3, 0, 2, 6, 8]],
] as const)('returns every row of a field with numbers and text once, %s', async (rank, order) => {
  const values = [2, 'a', 2, 3, '10', '10', new Date(1), 'a', -1];
  const rows = values.map((value, index) => ({ id: `${index}`, rank: value }));
  const expected = order.map(String);
  const orderBy = { rank };
  const source = new MemoryAdapter().createDataSource('Tile');
  expect(applyOrderBy(rows, orderBy).map(({ id }) => id)).toEqual(expected);
  expect(
    (await walkPagingCase(source, { name: 'two kinds', orderBy, rows, expected })).ids,
  ).toEqual(expected);
});

it('sorts NaN before the numbers, and any other object after text', () => {
  const rows = [{ rank: {} }, { rank: 1 }, { rank: 'a' }, { rank: Number.NaN }, { rank: 0 }];
  expect(applyOrderBy(rows, { rank: 'asc' }).map(({ rank }) => rank)).toEqual([
    Number.NaN,
    0,
    1,
    'a',
    {},
  ]);
});

it('sorts plain objects and lists last, by the key, whatever they hold', async () => {
  const source = new MemoryAdapter().createDataSource('Tile');
  const ranks: unknown[] = [
    { toString: 1 },
    [{ toString: 1 }],
    5,
    { toString: 1, valueOf: 1 },
    [2],
    'a',
    [1],
  ];
  for (const [id, rank] of ranks.entries()) await source.create({ id: `${id}`, rank });
  const query = { where: {}, orderBy: { rank: 'asc' }, offset: 0, limit: 10, select: [] } as const;
  const { rows, nextCursor } = await source.findPage!(query);
  expect(rows.map((row) => row['id'])).toEqual(['2', '5', '0', '1', '3', '4', '6']);
  expect(nextCursor).toBeNull();
});
