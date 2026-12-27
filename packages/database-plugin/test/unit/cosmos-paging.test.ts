import { expect, it } from 'vitest';
import { decodeCursor, encodeCursor, InvalidCursorError } from '@setu-ts/common';
import type { NormalizedQuery } from '@setu-ts/common';
import { createCosmosDataSource } from '../../src/adapters/cosmos/cosmos-data-source.ts';
import { resolveCosmosTarget } from '../../src/adapters/cosmos/cosmos-mapping.ts';
import { PartitionKeyResolver } from '../../src/adapters/cosmos/cosmos-partition-key.ts';
import { createFakeCosmosClient } from '../fixtures/fake-cosmos-client.ts';

it.each([
  {
    direction: 'asc',
    row: { id: 'a' },
    tag: { t: 'U' },
    terms: [
      'IS_NULL(c["rank"])',
      'IS_DEFINED(c["rank"]) AND NOT IS_NULL',
      'NOT IS_DEFINED(c["rank"]) AND c["id"] >',
    ],
  },
  {
    direction: 'desc',
    row: { id: 'a', rank: null },
    tag: null,
    terms: ['NOT IS_DEFINED(c["rank"])', 'IS_NULL(c["rank"]) AND c["id"] >'],
  },
] as const)(
  'distinguishes missing and null on a $direction continuation',
  async ({ direction, row, tag, terms }) => {
    const next = { id: 'b', rank: direction === 'asc' ? 1 : undefined };
    const fixture = createFakeCosmosClient({
      containers: { Tile: { partitionKeyPaths: ['/id'] } },
      queryResults: [[row, next], [next]],
    });
    const database = fixture.client.database('db');
    const source = createCosmosDataSource({
      database,
      target: resolveCosmosTarget('Tile', undefined),
      partitionKeys: new PartitionKeyResolver(database),
    });
    const query: NormalizedQuery = {
      orderBy: { rank: direction },
      where: { zone: 'test' },
      select: ['id'],
      limit: 1,
      offset: 0,
    };
    const page = await source.findPage!(query);
    expect(page.rows).toEqual([{ id: 'a' }]);
    expect(decodeCursor(page.nextCursor!)?.orderedValues).toEqual([tag]);
    expect((await source.findPage!({ ...query, cursor: page.nextCursor! })).rows).toEqual([
      { id: 'b' },
    ]);
    for (const term of terms) expect(fixture.recorder.queries[1].query).toContain(term);
    expect(fixture.recorder.queries[1].parameters).toContainEqual({ name: '@p0', value: 'test' });
  },
);

it.each([{ t: 'U' }, { t: 'X', v: '2026-12-26 10:00:00.000123' }])(
  'refuses to continue after the stored object %j',
  async (rank) => {
    const fixture = createFakeCosmosClient({
      containers: { Tile: { partitionKeyPaths: ['/id'] } },
      queryResults: [[{ id: 'a', rank }, { id: 'b' }]],
    });
    const database = fixture.client.database('db');
    const source = createCosmosDataSource({
      database,
      target: resolveCosmosTarget('Tile', undefined),
      partitionKeys: new PartitionKeyResolver(database),
    });
    await expect(
      source.findPage!({ orderBy: { rank: 'asc' }, where: {}, select: [], limit: 1, offset: 0 }),
    ).rejects.toThrow("field 'rank', which holds object");
  },
);

it.each([
  {
    field: '_ts',
    primaryKey: 'id',
    rows: [
      { id: 'a', _ts: 2 },
      { id: 'b', _ts: 1 },
    ],
  },
  {
    field: '_etag',
    primaryKey: 'id',
    rows: [
      { id: 'a', _etag: 'x' },
      { id: 'b', _etag: 'y' },
    ],
  },
  { field: 'id', primaryKey: 'key', rows: [{ id: 'a' }, { id: 'b' }] },
])(
  'refuses a cursor on $field, which the row does not carry',
  async ({ field, primaryKey, rows }) => {
    const fixture = createFakeCosmosClient({
      containers: { Tile: { partitionKeyPaths: ['/id'] } },
      queryResults: [rows],
    });
    const database = fixture.client.database('db');
    const source = createCosmosDataSource({
      database,
      target: resolveCosmosTarget('Tile', { Tile: { primaryKey } }),
      partitionKeys: new PartitionKeyResolver(database),
    });
    await expect(
      source.findPage!({
        orderBy: { [field]: 'desc' },
        where: {},
        select: [],
        limit: 1,
        offset: 0,
      }),
    ).rejects.toThrow(`cannot mint a cursor from field '${field}'`);
  },
);

it('refuses a cursor whose text is not valid before querying', async () => {
  const fixture = createFakeCosmosClient({
    containers: { Tile: { partitionKeyPaths: ['/id'] } },
    queryResults: [[{ id: 'a' }, { id: 'b' }]],
  });
  const database = fixture.client.database('db');
  const source = createCosmosDataSource({
    database,
    target: resolveCosmosTarget('Tile', undefined),
    partitionKeys: new PartitionKeyResolver(database),
  });
  const query: NormalizedQuery = { orderBy: {}, where: {}, select: [], limit: 1, offset: 0 };
  const payload = decodeCursor((await source.findPage!(query)).nextCursor!)!;
  const cursor = encodeCursor({ ...payload, keyValues: ['\ud800'] });
  await expect(source.findPage!({ ...query, cursor })).rejects.toBeInstanceOf(InvalidCursorError);
  expect(fixture.recorder.queries).toHaveLength(1);
});
