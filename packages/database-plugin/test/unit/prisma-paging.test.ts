import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, InvalidCursorError, sortFingerprint } from '@setu-ts/common';
import type { NormalizedQuery } from '@setu-ts/common';
import { createPrismaDataSource, PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { UnsupportedQueryFeatureError } from '../../src/errors.ts';
import { precisionDate, precisionPrismaClient } from '../fixtures/precision-prisma-client.ts';

const sample = (id: string, at: number | null, extra: Record<string, unknown> = {}) => ({
  id,
  at,
  name: 'match',
  ...extra,
});

const query = (overrides: Partial<NormalizedQuery> = {}): NormalizedQuery => ({
  where: { name: 'match' },
  orderBy: { at: 'asc' },
  select: ['id'],
  limit: 1,
  offset: 0,
  ...overrides,
});

function source(
  rows: readonly Record<string, unknown>[],
  options: Parameters<typeof precisionPrismaClient>[1] = {},
  provider: 'postgresql' | 'cockroachdb' | 'mysql' | 'unknown' = 'postgresql',
) {
  const fake = precisionPrismaClient(rows, options);
  return {
    ...fake,
    data: createPrismaDataSource(
      fake.client as never,
      'Event',
      provider === 'unknown' ? undefined : provider,
      fake.keys,
      fake.keys.length > 1 ? fake.keys.join('_') : undefined,
    ),
  };
}

describe('Prisma cursor precision', () => {
  it('mints an exact time after one lookup and projects away the sort field', async () => {
    const f = source([sample('a', 0), sample('b', 1000)]);
    const first = await f.data.findPage!(query());
    expect(first.rows).toEqual([{ id: 'a' }]);
    expect(decodeCursor(first.nextCursor!)).toMatchObject({
      sortFingerprint: expect.stringMatching(/\|precision:exact$/),
      keyValues: ['a'],
      orderedValues: [precisionDate(0)],
    });
    expect(f.calls.map((call) => call.method)).toEqual(['findMany', 'findFirst']);
    expect(f.calls[0].args.select).toEqual({ id: true, at: true });
    expect((await f.data.findPage!(query({ cursor: first.nextCursor! }))).rows).toEqual([
      { id: 'b' },
    ]);
    expect(f.nativeReads()).toBe(0);
  });

  it('mints the first fractional time and trusts an adjacent native successor', async () => {
    const f = source([sample('a', 100), sample('b', 200), sample('c', 300), sample('d', null)], {
      nullable: ['at'],
    });
    const first = await f.data.findPage!(query());
    expect(first.rows).toEqual([{ id: 'a' }]);
    expect(decodeCursor(first.nextCursor!)).toMatchObject({
      sortFingerprint: expect.stringMatching(/\|precision:0$/),
      keyValues: ['a', 'b'],
    });
    const next = await f.data.findPage!(query({ cursor: first.nextCursor! }));
    expect(next.rows).toEqual([{ id: 'b' }]);
    const native = f.calls.find(({ args }) => args.cursor !== undefined)?.args;
    expect(native).toMatchObject({ cursor: { id: 'a' }, take: 3 });
    expect(native).not.toHaveProperty('skip');
    expect(decodeCursor(next.nextCursor!)?.keyValues).toEqual(['b', 'c']);
    expect(f.nativeReads()).toBe(1);
  });

  it('locates a second-field fractional time and falls back after the pinned window is empty', async () => {
    const f = source([
      sample('a', 0, { other: 500 }),
      sample('b', 0, { other: 1000 }),
      sample('c', 1000, { other: 0 }),
    ]);
    const q = query({ orderBy: { at: 'asc', other: 'asc' } });
    const first = await f.data.findPage!(q);
    expect(decodeCursor(first.nextCursor!)).toMatchObject({
      sortFingerprint: expect.stringMatching(/\|precision:1$/),
      keyValues: ['a', 'b'],
    });
    expect(f.calls.filter(({ method }) => method === 'findFirst')).toHaveLength(3);
    f.records[0].name = 'gone';
    const next = await f.data.findPage!({ ...q, cursor: first.nextCursor!, limit: 2 });
    expect(next.rows).toEqual([{ id: 'b' }, { id: 'c' }]);
    expect(f.nativeReads()).toBe(0);
    expect(f.calls.some(({ args }) => JSON.stringify(args.where).includes('"gte"'))).toBe(true);
  });

  it('refuses a cursor whose row the query does not match', async () => {
    const f = source([sample('a', 100), sample('b', 200), sample('c', 300)]);
    const first = decodeCursor((await f.data.findPage!(query())).nextCursor!)!;
    f.records.push(sample('other', 150, { name: 'outside' }));
    const answers: string[] = [];
    for (const id of ['other', 'nobody']) {
      f.calls.length = 0;
      const cursor = encodeCursor({ ...first, keyValues: [id, 'b'] });
      const error: unknown = await f.data.findPage!(query({ cursor })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidCursorError);
      answers.push((error as Error).message);
      const native = f.calls.filter(({ args }) => args.cursor !== undefined);
      expect(native.map(({ args }) => args.where)).toEqual([{ name: 'match' }]);
    }
    expect(answers[0]).toBe(answers[1]);
  });

  it.each([
    { name: 'exact', times: [0, 1_000], keys: [[1.5]], sorts: [[1.5]] },
    {
      name: 'inexact',
      times: [1, 2],
      keys: [
        [1.5, 2],
        [1, 2.5],
      ],
      sorts: [],
    },
  ])('refuses a fraction for an Int field in an $name cursor', async ({ times, keys, sorts }) => {
    const f = source([sample('a', times[0]), sample('b', times[1])]);
    Object.assign((f.client as unknown as Record<string, object>)['event'], {
      fields: { at: { typeName: 'Int' }, id: { typeName: 'Int' } },
    });
    const first = decodeCursor((await f.data.findPage!(query())).nextCursor!)!;
    f.calls.length = 0;
    for (const edited of [
      ...keys.map((keyValues) => ({ ...first, keyValues })),
      ...sorts.map((orderedValues) => ({ ...first, orderedValues })),
    ]) {
      await expect(f.data.findPage!(query({ cursor: encodeCursor(edited) }))).rejects.toThrow(
        'Prisma cannot send a value of this cursor.',
      );
    }
    expect(f.calls).toEqual([]);
  });

  it.each([
    { typeName: 'Boolean', value: true, accepted: true },
    { typeName: 'Boolean', value: 1, accepted: false },
    { typeName: 'Boolean', value: 'true', accepted: false },
    { typeName: 'Int', value: true, accepted: false },
    { typeName: 'String', value: false, accepted: false },
  ])('takes $value for a $typeName sort field: $accepted', async (row) => {
    const f = source([]);
    Object.assign((f.client as unknown as Record<string, object>)['event'], {
      fields: { other: { typeName: row.typeName }, id: { typeName: 'String' } },
    });
    const q = query({ orderBy: { other: 'asc' } });
    const cursor = encodeCursor({
      orderedValues: [row.value],
      keyValues: ['a'],
      sortFingerprint:
        sortFingerprint(q.orderBy, { entity: 'Event', keyColumns: ['id'] }) + '|precision:exact',
    });
    const result = f.data.findPage!({ ...q, cursor });
    if (row.accepted) {
      expect((await result).rows).toEqual([]);
      expect(f.calls.length).toBeGreaterThan(0);
    } else {
      await expect(result).rejects.toBeInstanceOf(InvalidCursorError);
      expect(f.calls).toEqual([]);
    }
  });

  it('bounds the digits a cursor holds for a Decimal field', async () => {
    const f = source([sample('a', 0), sample('b', 1_000)]);
    Object.assign((f.client as unknown as Record<string, object>)['event'], {
      fields: { id: { typeName: 'Decimal' } },
    });
    const first = decodeCursor((await f.data.findPage!(query())).nextCursor!)!;
    f.calls.length = 0;
    for (const id of ['1e1000', 'abc']) {
      const cursor = encodeCursor({ ...first, keyValues: [id] });
      await expect(f.data.findPage!(query({ cursor }))).rejects.toThrow(
        'Prisma cannot send a value of this cursor.',
      );
    }
    expect(f.calls).toEqual([]);
    await f.data.findPage!(query({ cursor: encodeCursor({ ...first, keyValues: ['1.5'] }) }));
    expect(f.calls.length).toBeGreaterThan(0);
  });

  it.each([
    {
      name: 'anchor no longer matching',
      edit: (rows: Record<string, unknown>[]) => {
        rows[0].name = 'gone';
      },
    },
    { name: 'anchor deleted', edit: (rows: Record<string, unknown>[]) => rows.shift() },
    {
      name: 'anchor moved past its successor',
      edit: (rows: Record<string, unknown>[]) => {
        rows[0].at = 250;
      },
    },
    { name: 'successor deleted', edit: (rows: Record<string, unknown>[]) => rows.splice(1, 1) },
    {
      name: 'successor no longer matching',
      edit: (rows: Record<string, unknown>[]) => {
        rows[1].name = 'gone';
      },
    },
    {
      name: 'row inserted between anchor and successor',
      edit: (rows: Record<string, unknown>[]) => rows.push(sample('new', 150)),
    },
  ])('refuses a changed native position with $name', async ({ edit }) => {
    const f = source([sample('a', 100), sample('b', 200), sample('c', 300)]);
    const first = await f.data.findPage!(query());
    edit(f.records);
    await expect(f.data.findPage!(query({ cursor: first.nextCursor! }))).rejects.toBeInstanceOf(
      InvalidCursorError,
    );
    expect(f.nativeReads()).toBe(1);
  });

  it.each(['asc', 'desc'] as const)(
    'refuses a backward %s move with a successor outside the time window',
    async (direction) => {
      const asc = direction === 'asc';
      const f = source([
        sample('a', asc ? 100 : 900),
        sample('b', 500),
        sample('c', asc ? 1000 : -1),
      ]);
      const q = query({ orderBy: { at: direction }, limit: 2 });
      const first = await f.data.findPage!(q);
      expect(first.rows).toEqual([{ id: 'a' }, { id: 'b' }]);
      f.records[1].at = asc ? 50 : 950;
      await expect(f.data.findPage!({ ...q, cursor: first.nextCursor! })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    },
  );

  it('uses the named composite key for native paging and checks both components', async () => {
    const f = source(
      [
        sample('a', 100, { group: 'x' }),
        sample('a', 200, { group: 'y' }),
        sample('b', 300, { group: 'x' }),
      ],
      { keys: ['group', 'id'] },
    );
    const first = await f.data.findPage!(query({ select: ['group', 'id'] }));
    expect(decodeCursor(first.nextCursor!)?.keyValues).toEqual(['x', 'a', 'y', 'a']);
    const next = await f.data.findPage!(
      query({ select: ['group', 'id'], cursor: first.nextCursor! }),
    );
    expect(next.rows).toEqual([{ group: 'y', id: 'a' }]);
    expect(f.calls.find(({ args }) => args.cursor !== undefined)?.args.cursor).toEqual({
      group_id: { group: 'x', id: 'a' },
    });
  });

  it('uses only the transaction delegate for minting and continuing', async () => {
    const f = precisionPrismaClient([sample('a', 100), sample('b', 200), sample('c', 300)]);
    const adapter = new PrismaAdapter({ prismaClient: f.client, provider: 'postgresql' });
    await adapter.connect();
    const transaction = await adapter.beginTransaction();
    try {
      const tx = transaction.createDataSource('Event');
      const first = await tx.findPage!(query());
      expect((await tx.findPage!(query({ cursor: first.nextCursor! }))).rows).toEqual([
        { id: 'b' },
      ]);
      expect(f.calls.some(({ method }) => method === 'findFirst')).toBe(true);
      expect(f.calls.every(({ scope }) => scope === 'transaction')).toBe(true);
    } finally {
      await transaction.rollback();
      await adapter.disconnect();
    }
  });

  it.each(['postgresql', 'cockroachdb', 'mysql'] as const)(
    'uses the %s null order in both directions',
    async (provider) => {
      for (const direction of ['asc', 'desc'] as const) {
        const f = source(
          [sample('a', 0), sample('b', null), sample('c', 1000), sample('d', null)],
          { provider: provider === 'postgresql' ? provider : 'mysql', nullable: ['at'] },
          provider,
        );
        const q = query({ orderBy: { at: direction } });
        const ids: unknown[] = [];
        let cursor: string | null = null;
        for (let i = 0; i < 4; i++) {
          const result = await f.data.findPage!({ ...q, ...(cursor === null ? {} : { cursor }) });
          ids.push(...result.rows.map((row) => row.id));
          cursor = result.nextCursor;
        }
        const values = direction === 'asc' ? ['a', 'c'] : ['c', 'a'];
        const nullsLast = (provider === 'postgresql') === (direction === 'asc');
        expect(ids).toEqual(nullsLast ? [...values, 'b', 'd'] : ['b', 'd', ...values]);
        expect(cursor).toBeNull();
        expect(f.calls.filter(({ args }) => args.take === 0)).toHaveLength(1);
      }
    },
  );

  it('shares successful nullability probes across adapter sources and retries other errors', async () => {
    const f = precisionPrismaClient([sample('a', 0), sample('b', 1000), sample('c', null)], {
      nullable: ['at'],
    });
    const adapter = new PrismaAdapter({ prismaClient: f.client, provider: 'postgresql' });
    await adapter.connect();
    try {
      const data = adapter.createDataSource('Event');
      const first = await data.findPage!(query());
      const query2 = query({ cursor: first.nextCursor! });
      const failure = Object.assign(new Error('Database temporarily unavailable'), {
        code: '22000',
      });
      f.failNullProbe(failure);
      await expect(data.findPage!(query2)).rejects.toBe(failure);
      const second = await adapter.createDataSource('Event').findPage!(query2);
      const third = await data.findPage!(query({ cursor: second.nextCursor! }));
      expect(third.rows).toEqual([{ id: 'c' }]);
      expect(f.calls.filter(({ args }) => args.take === 0)).toHaveLength(2);
    } finally {
      await adapter.disconnect();
    }
  });

  it('gives each page its own null probe until one has answered', async () => {
    const f = source([sample('a', 0), sample('b', null), sample('c', null)], { nullable: ['at'] });
    const first = await f.data.findPage!(query({ orderBy: { at: 'desc' } }));
    const next = query({ orderBy: { at: 'desc' }, cursor: first.nextCursor! });
    const failure = Object.assign(new Error('That transaction has ended'), { code: 'P2028' });
    f.failNullProbe(failure);
    const pages = await Promise.allSettled([f.data.findPage!(next), f.data.findPage!(next)]);
    expect(pages.map((page) => page.status)).toEqual(['rejected', 'fulfilled']);
    expect(f.calls.filter(({ args }) => args.take === 0)).toHaveLength(2);
  });

  it('keeps null answers for the fields of the model only', async () => {
    const f = precisionPrismaClient([sample('a', 0), sample('b', 1000)]);
    const adapter = new PrismaAdapter({ prismaClient: f.client, provider: 'postgresql' });
    await adapter.connect();
    const probes = async (field: string): Promise<number> => {
      f.calls.length = 0;
      const orderBy = { [field]: 'asc' } as const;
      const cursor = encodeCursor({
        orderedValues: [null],
        keyValues: ['a'],
        sortFingerprint:
          sortFingerprint(orderBy, { entity: 'Event', keyColumns: ['id'] }) + '|precision:exact',
      });
      await expect(
        adapter.createDataSource('Event').findPage!(query({ orderBy, cursor })),
      ).rejects.toBeInstanceOf(InvalidCursorError);
      return f.calls.length;
    };
    try {
      expect([await probes('at'), await probes('at')]).toEqual([2, 0]);
      expect([await probes('nope'), await probes('nope')]).toEqual([2, 2]);
    } finally {
      await adapter.disconnect();
    }
  });

  it('passes on an error of the field probe that is not a refusal', async () => {
    const f = source([sample('a', 0)]);
    const q = query();
    const cursor = encodeCursor({
      orderedValues: [null],
      keyValues: ['a'],
      sortFingerprint:
        sortFingerprint(q.orderBy, { entity: 'Event', keyColumns: ['id'] }) + '|precision:exact',
    });
    const failure = Object.assign(new Error('That transaction has ended'), { code: 'P2028' });
    const findMany = f.client.event.findMany;
    f.client.event.findMany = (args) =>
      args?.select === undefined ? findMany(args) : Promise.reject(failure);
    await expect(f.data.findPage!({ ...q, cursor })).rejects.toBe(failure);
  });

  it.each([
    ['broken text in a key', precisionDate(0), '\ud800'],
    ['a year above 9999', new Date(8.64e15), 'a'],
    ['a year below 0', new Date(-8.64e15), 'a'],
  ])('refuses %s before querying', async (_label, time, id) => {
    const f = source([]);
    const q = query();
    const cursor = encodeCursor({
      orderedValues: [time],
      keyValues: [id],
      sortFingerprint:
        sortFingerprint(q.orderBy, { entity: 'Event', keyColumns: ['id'] }) + '|precision:exact',
    });
    await expect(f.data.findPage!({ ...q, cursor })).rejects.toBeInstanceOf(InvalidCursorError);
    expect(f.calls).toEqual([]);
  });

  it('sends the largest row count Prisma keeps whole for a larger limit or offset', async () => {
    const f = source([sample('a', 0), sample('b', 1000)]);
    const most = 2_147_483_647;
    for (const limit of [2 ** 32, Number.MAX_SAFE_INTEGER]) {
      f.calls.length = 0;
      expect((await f.data.findPage!(query({ limit }))).rows).toHaveLength(2);
      expect(await f.data.findAll(query({ limit }))).toHaveLength(2);
      expect(await f.data.findAll(query({ offset: limit }))).toEqual([]);
      expect(f.calls.map(({ args }) => args.take)).toEqual([most, most, 1]);
      expect(f.calls.at(-1)?.args.skip).toBe(most);
    }
  });

  it('requires a known provider when paging a nullable field', async () => {
    const f = source([sample('a', 0), sample('b', null)], { nullable: ['at'] }, 'unknown');
    await expect(f.data.findPage!(query())).rejects.toThrow(/Set provider/);
    expect(f.calls.filter(({ args }) => args.take === 0)).toHaveLength(1);
  });

  it.each([
    '',
    '|precision:',
    '|precision:0\n',
    '|precision:00',
    '|precision:-1',
    '|precision:99',
    '|precision:1.0',
  ])('refuses the malformed or old fingerprint suffix %j before querying', async (suffix) => {
    const f = source([]);
    const q = query();
    const fingerprint = sortFingerprint(q.orderBy, { entity: 'Event', keyColumns: ['id'] });
    const cursor = encodeCursor({
      orderedValues: [precisionDate(0)],
      keyValues: ['a', 'b'],
      sortFingerprint: fingerprint + suffix,
    });
    await expect(f.data.findPage!({ ...q, cursor })).rejects.toBeInstanceOf(InvalidCursorError);
    expect(f.calls).toEqual([]);
  });

  it('refuses a missing successor, an unsupported value tag and a forged null key', async () => {
    const f = source([]);
    const q = query();
    const prefix =
      sortFingerprint(q.orderBy, { entity: 'Event', keyColumns: ['id'] }) + '|precision:';
    for (const cursor of [
      encodeCursor({
        orderedValues: [precisionDate(0)],
        keyValues: ['a'],
        sortFingerprint: prefix + '0',
      }),
      encodeCursor({
        orderedValues: [{ t: 'X', v: 'time' }],
        keyValues: ['a'],
        sortFingerprint: prefix + 'exact',
      }),
      encodeCursor({
        orderedValues: [precisionDate(0)],
        keyValues: [null],
        sortFingerprint: prefix + 'exact',
      }),
    ]) {
      await expect(f.data.findPage!({ ...q, cursor })).rejects.toBeInstanceOf(InvalidCursorError);
    }
    expect(f.calls).toEqual([]);
  });

  it('makes no precision queries on a time-free key walk', async () => {
    const f = source([sample('a', 100), sample('b', 200)]);
    const q = query({ orderBy: { id: 'asc' } });
    const first = await f.data.findPage!(q);
    const second = await f.data.findPage!({ ...q, cursor: first.nextCursor! });
    expect(second.rows).toEqual([{ id: 'b' }]);
    expect(f.calls.map(({ method }) => method)).toEqual(['findMany', 'findMany']);
  });
});

describe('Prisma time keys', () => {
  it.each(['asc', 'desc'] as const)(
    'refuses a fractional key in the %s direction',
    async (direction) => {
      const f = source([sample('exact', 0), sample('fine', 500)], { keys: ['at'] });
      await expect(f.data.findPage!(query({ orderBy: { at: direction } }))).rejects.toBeInstanceOf(
        UnsupportedQueryFeatureError,
      );
      expect(f.calls.filter(({ method }) => method === 'findFirst')).toHaveLength(1);
      expect(f.calls.at(-1)?.args.where).toEqual({
        AND: [{}, { at: { gt: precisionDate(0), lt: precisionDate(1000) } }],
      });
    },
  );

  it('never marks an exact Date key as inexact', async () => {
    const f = source([sample('a', 0), sample('b', 1000), sample('c', 2000)], { keys: ['at'] });
    const q = query({ orderBy: { at: 'asc' } });
    const first = await f.data.findPage!(q);
    expect(decodeCursor(first.nextCursor!)).toMatchObject({
      keyValues: [precisionDate(0)],
      sortFingerprint: expect.stringMatching(/precision:exact$/),
    });
    expect((await f.data.findPage!({ ...q, cursor: first.nextCursor! })).rows).toEqual([
      { id: 'b' },
    ]);
    expect(f.calls.filter(({ method }) => method === 'findFirst')).toHaveLength(2);
  });

  it('checks Date keys of the original successor before minting an inexact token', async () => {
    const f = source(
      [
        sample('a', 100, { other: 0 }),
        sample('b', 200, { other: 1250 }),
        sample('c', 300, { other: 2000 }),
      ],
      { keys: ['other'] },
    );
    await expect(f.data.findPage!(query())).rejects.toThrow(
      /Key column 'other' stores times finer/,
    );
    expect(f.calls.filter(({ method }) => method === 'findFirst')).toHaveLength(3);
  });

  it('matches the other Date key columns within their millisecond window', async () => {
    const f = source([sample('a', 500, { other: 600 }), sample('b', 1000, { other: 2000 })], {
      keys: ['at', 'other'],
    });
    await expect(f.data.findPage!(query())).rejects.toThrow(/finer than a millisecond/);
    expect(f.calls.at(-1)?.args.where).toEqual({
      AND: [
        { other: { gte: precisionDate(0), lt: precisionDate(1000) } },
        { at: { gt: precisionDate(0), lt: precisionDate(1000) } },
      ],
    });
  });
});

it('rejects null for a required field without comparing it', async () => {
  const f = source([sample('a', 0)]);
  const q = query();
  const cursor = encodeCursor({
    orderedValues: [null],
    keyValues: ['a'],
    sortFingerprint:
      sortFingerprint(q.orderBy, { entity: 'Event', keyColumns: ['id'] }) + '|precision:exact',
  });
  await expect(f.data.findPage!({ ...q, cursor })).rejects.toBeInstanceOf(InvalidCursorError);
  expect(f.calls.map(({ args }) => args)).toEqual([
    { where: { at: null }, take: 0 },
    { select: { at: true }, take: 0 },
  ]);
});

it('refuses precision metadata that names a Date-valued key', async () => {
  const f = source([sample('a', 0)], { keys: ['at'] });
  const q = query();
  const cursor = encodeCursor({
    orderedValues: [precisionDate(0)],
    keyValues: [precisionDate(0), precisionDate(1000)],
    sortFingerprint:
      sortFingerprint(q.orderBy, { entity: 'Event', keyColumns: ['at'] }) + '|precision:0',
  });
  await expect(f.data.findPage!({ ...q, cursor })).rejects.toBeInstanceOf(InvalidCursorError);
  expect(f.calls).toEqual([]);
});

it('reads the first time as inexact when the combined and individual reads disagree', async () => {
  const f = source([sample('a', 0, { other: 0 }), sample('b', 1000, { other: 1000 })]);
  const findFirst = f.client.event.findFirst;
  let first = true;
  f.client.event.findFirst = (args) => {
    if (first) {
      first = false;
      return Promise.resolve(null);
    }
    return findFirst(args);
  };
  const orderBy = { at: 'asc', other: 'asc' } as const;
  const page = await f.data.findPage!(query({ orderBy }));
  const { keyValues, sortFingerprint } = decodeCursor(page.nextCursor!)!;
  expect(keyValues).toEqual(['a', 'b']);
  expect(sortFingerprint).toMatch(/\|precision:0$/);
  const rest = await f.data.findPage!(query({ orderBy, cursor: page.nextCursor! }));
  expect(rest.rows.map((row) => row['id'])).toEqual(['b']);
});
