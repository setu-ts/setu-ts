/**
 * Every built-in data source reports its key columns, which is what lets
 * field encryption refuse an encrypted key field. The data is a table, one row
 * per arm, so a new arm that forgets to report fails here; a custom adapter
 * (D1 included) reports nothing and its entity declares `keyFields`.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import { createCosmosDataSource } from '../../src/adapters/cosmos/cosmos-data-source.ts';
import { resolveCosmosTarget } from '../../src/adapters/cosmos/cosmos-mapping.ts';
import { PartitionKeyResolver } from '../../src/adapters/cosmos/cosmos-partition-key.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { reportedKeyColumns } from '../../src/encryption/key-columns.ts';
import { sources } from '../fixtures/conditional-sources.ts';
import { createFakeCosmosClient } from '../fixtures/fake-cosmos-client.ts';

const EXPECTED: Readonly<Record<string, readonly string[] | undefined>> = {
  dynamodb: ['id'],
  memory: ['id'],
  prisma: ['id'],
  'prisma-mysql': ['id'],
  'prisma-undetermined': ['id'],
  'drizzle-mysql': ['id'],
  drizzle: ['id'],
  mongodb: ['id'],
  cosmos: ['id'],
  bigtable: ['id'],
  d1: undefined,
};

describe('KEY_COLUMNS conformance', () => {
  it('covers every fixture arm', () => {
    expect(sources.map((source) => source.name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(sources.map((source) => [source.name, source] as const))(
    '%s reports its key columns',
    (name, source) => {
      expect(reportedKeyColumns(source.make())).toEqual(EXPECTED[name]);
    },
  );

  it.each([
    ['a top-level partition key', 'tenantId', ['id', 'tenantId']],
    ['a nested partition-key path, by its top-level field', ['address', 'zip'], ['id', 'address']],
    ['a partition key on the id itself, once', 'id', ['id']],
  ] as const)('cosmos reports %s as a key column', (_label, partitionKey, expected) => {
    const database = createFakeCosmosClient({ containers: {} }).client.database('db');
    const source = createCosmosDataSource({
      database,
      target: resolveCosmosTarget('Order', { Order: { partitionKey } }),
      partitionKeys: new PartitionKeyResolver(database),
    });
    expect(reportedKeyColumns(source)).toEqual(expected);
  });

  it("reports the memory adapter's key inside a transaction too", async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    adapter.createDataSource('User', ['org', 'id']);
    const tx = await adapter.beginTransaction();
    expect(reportedKeyColumns(tx.createDataSource('User'))).toEqual(['org', 'id']);
    await tx.rollback();
  });
});
