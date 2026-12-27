/* eslint-disable require-await -- async facade fakes model IDynamoClient promises. */
import { describe, expect, it } from 'vitest';
import { DuplicateKeyError } from '@setu-ts/common';
import type { IDynamoClient } from '../../src/adapters/dynamo/dynamo-client-types.ts';
import { createDynamoDataSource } from '../../src/adapters/dynamo/dynamo-data-source.ts';
import { createDynamoTransactionBuffer } from '../../src/adapters/dynamo/dynamo-transaction-buffer.ts';
describe('DynamoDB data source writes', () => {
  it('plain transaction pre-reads are strongly consistent; outer writes never pre-read', async () => {
    const reads: unknown[] = [];
    const client: IDynamoClient = {
      query: async () => ({}),
      scan: async () => ({}),
      getItem: async (input) => {
        reads.push(input);
        return { Item: { ...input.Key, value: { N: '1' } } };
      },
      putItem: async () => ({}),
      updateItem: async () => ({ Attributes: { pk: { S: 'outside' } } }),
      deleteItem: async () => ({ Attributes: { pk: { S: 'outside' } } }),
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const mappings = { Item: { partitionKey: 'pk' } };
    const scoped = createDynamoDataSource(
      client,
      'Item',
      mappings,
      undefined,
      createDynamoTransactionBuffer(),
    );
    await scoped.update('update', { value: 2 });
    await scoped.delete('delete');
    expect(reads).toEqual([
      { TableName: 'Item', Key: { pk: { S: 'update' } }, ConsistentRead: true },
      { TableName: 'Item', Key: { pk: { S: 'delete' } }, ConsistentRead: true },
    ]);
    reads.length = 0;
    const outer = createDynamoDataSource(client, 'Item', mappings);
    await outer.update('outside', { value: 2 });
    await outer.delete('outside');
    expect(reads).toEqual([]);
  });
  it('reports the selected primary, GSI, and scan access paths', async () => {
    const client: IDynamoClient = {
      query: async () => ({}),
      scan: async () => ({}),
      getItem: async () => ({}),
      putItem: async () => ({}),
      updateItem: async () => ({}),
      deleteItem: async () => ({}),
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const ds = createDynamoDataSource(client, 'Item', {
      Item: {
        partitionKey: 'pk',
        indexes: { byStatus: { partitionKey: 'status' } },
      },
    });

    await ds.findAll({ where: { pk: 'p' }, orderBy: {}, limit: -1, offset: 0, select: [] });
    expect(ds.getLastAccessPath()).toBe('Query');

    await ds.findAll({ where: { status: 'open' }, orderBy: {}, limit: -1, offset: 0, select: [] });
    expect(ds.getLastAccessPath()).toBe('byStatus');

    await ds.findAll({ where: { value: 1 }, orderBy: {}, limit: -1, offset: 0, select: [] });
    expect(ds.getLastAccessPath()).toBe('Scan');
  });

  it('findAll follows pages, applies limits/projection, and refuses offset', async () => {
    let calls = 0;
    const client: IDynamoClient = {
      query: async () => {
        calls++;
        return calls === 1
          ? { Items: [{ pk: { S: 'p' }, value: { N: '1' } }], LastEvaluatedKey: { pk: { S: 'p' } } }
          : { Items: [{ pk: { S: 'q' }, value: { N: '2' } }] };
      },
      scan: async () => ({}),
      getItem: async () => ({}),
      putItem: async () => ({}),
      updateItem: async () => ({}),
      deleteItem: async () => ({}),
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const ds = createDynamoDataSource(client, 'Item', { Item: { partitionKey: 'pk' } });
    expect(
      await ds.findAll({ where: { pk: 'p' }, orderBy: {}, limit: 1, offset: 0, select: ['value'] }),
    ).toStrictEqual([{ value: 1 }]);
    expect(calls).toBe(1);
    await expect(
      ds.findAll({ where: {}, orderBy: {}, limit: -1, offset: 1, select: [] }),
    ).rejects.toThrow('offset');
  });
  it('handles empty scan/findById results and count filters', async () => {
    const client: IDynamoClient = {
      query: async () => ({}),
      scan: async () => ({}),
      getItem: async () => ({}),
      putItem: async () => ({}),
      updateItem: async () => ({}),
      deleteItem: async () => ({}),
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const ds = createDynamoDataSource(client, 'Item', { Item: { partitionKey: 'pk' } });
    expect(await ds.findAll({ where: {}, orderBy: {}, limit: -1, offset: 0, select: [] })).toEqual(
      [],
    );
    expect(await ds.findById('none')).toBeNull();
    expect(await ds.count({}, { type: 'comparison', field: 'x', operator: 'eq', value: 1 })).toBe(
      0,
    );
  });
  it('refuses a key member that is not text, a number or bytes, before any call', async () => {
    const client = new Proxy({} as IDynamoClient, {
      get: () => () => Promise.reject(new Error('no call expected')),
    });
    const ds = createDynamoDataSource(client, 'Item', { Item: { partitionKey: 'pk' } });
    for (const value of [true, null]) {
      const calls: (() => Promise<unknown>)[] = [
        () => ds.findById({ pk: value } as never),
        () => ds.update({ pk: value } as never, { n: 1 }),
        () => ds.delete({ pk: value } as never),
      ];
      for (const run of calls) {
        await expect(Promise.resolve().then(run)).rejects.toMatchObject({
          name: 'InvalidFieldValueError',
        });
      }
    }
  });
  it('uses conditional create, update and ALL_OLD delete', async () => {
    const calls: unknown[] = [];
    const client: IDynamoClient = {
      query: async () => ({ Items: [] }),
      scan: async () => ({}),
      getItem: async () => ({}),
      putItem: async (input) => {
        calls.push(input);
        return {};
      },
      updateItem: async (input) => {
        calls.push(input);
        return { Attributes: { pk: { S: 'p' }, value: { N: '2' } } };
      },
      deleteItem: async (input) => {
        calls.push(input);
        return { Attributes: { pk: { S: 'p' } } };
      },
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const ds = createDynamoDataSource(client, 'Item', { Item: { partitionKey: 'pk' } });
    await ds.create({ pk: 'p', value: 1 });
    expect(await ds.update('p', { value: 2 })).toStrictEqual({ pk: 'p', value: 2 });
    expect(await ds.delete('p')).toBe(true);
    expect(calls).toMatchObject([
      { ConditionExpression: 'attribute_not_exists(#n0)' },
      {
        ConditionExpression: 'attribute_exists(#n1)',
        ReturnValues: 'ALL_NEW',
      },
      { ReturnValues: 'ALL_OLD' },
    ]);
  });
  it('buffers transaction writes without immediate mutation and leaves reads committed', async () => {
    const calls: string[] = [];
    let reads = 0;
    const client: IDynamoClient = {
      query: async () => ({}),
      scan: async () => ({}),
      getItem: async () => {
        calls.push('get');
        reads += 1;
        return reads === 2
          ? { Item: { pk: { S: 'updated' }, value: { N: '1' }, status: { S: 'open' } } }
          : { Item: { pk: { S: 'p' }, value: { N: '1' } } };
      },
      putItem: async () => {
        calls.push('put');
        return {};
      },
      updateItem: async () => {
        calls.push('update');
        return {};
      },
      deleteItem: async () => {
        calls.push('delete');
        return {};
      },
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const buffer = createDynamoTransactionBuffer();
    const ds = createDynamoDataSource(
      client,
      'Item',
      { Item: { partitionKey: 'pk' } },
      undefined,
      buffer,
    );

    expect(await ds.create({ pk: 'created', value: 1 })).toStrictEqual({ pk: 'created', value: 1 });
    expect(await ds.findById('created')).toStrictEqual({ pk: 'p', value: 1 });
    expect(await ds.update('updated', { value: 2 })).toStrictEqual({
      pk: 'updated',
      value: 2,
      status: 'open',
    });
    expect(await ds.delete('p')).toBe(true);
    expect(calls).toEqual(['get', 'get', 'get']);
    expect(buffer.getWrites()).toStrictEqual([
      {
        Put: {
          TableName: 'Item',
          Item: { pk: { S: 'created' }, value: { N: '1' } },
          ConditionExpression: 'attribute_not_exists(#n0)',
          ExpressionAttributeNames: { '#n0': 'pk' },
        },
      },
      {
        Update: {
          TableName: 'Item',
          Key: { pk: { S: 'updated' } },
          UpdateExpression: 'SET #n0 = :v0',
          ConditionExpression: 'attribute_exists(#n1)',
          ExpressionAttributeNames: { '#n0': 'value', '#n1': 'pk' },
          ExpressionAttributeValues: { ':v0': { N: '2' } },
        },
      },
      { Delete: { TableName: 'Item', Key: { pk: { S: 'p' } } } },
    ]);
  });
  it('translates conditional write failures', async () => {
    const failure = new Error('no');
    failure.name = 'ConditionalCheckFailedException';
    const client: IDynamoClient = {
      query: async () => ({}),
      scan: async () => ({}),
      getItem: async () => ({}),
      putItem: async () => Promise.reject(failure),
      updateItem: async () => Promise.reject(failure),
      deleteItem: async () => ({}),
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const ds = createDynamoDataSource(client, 'Item', { Item: { partitionKey: 'pk' } });
    const duplicate = await ds.create({ pk: 'p' }).catch((error: unknown) => error);
    expect(duplicate).toBeInstanceOf(DuplicateKeyError);
    expect((duplicate as DuplicateKeyError).entity).toBe('Item');
    expect((duplicate as Error).message).toContain('already exists');
    expect((duplicate as Error).cause).toBe(failure);
    // A failed update guard means the row is MISSING, not duplicated.
    const missing = await ds.update('p', { x: 1 }).catch((error: unknown) => error);
    expect(missing).not.toBeInstanceOf(DuplicateKeyError);
    expect((missing as Error).message).toContain('does not exist');
  });
  it('preserves non-conditional errors and refuses empty updates', async () => {
    const failure = new Error('network');
    const client: IDynamoClient = {
      query: async () => ({}),
      scan: async () => ({}),
      getItem: async () => ({}),
      putItem: async () => Promise.reject(failure),
      updateItem: async () => ({}),
      deleteItem: async () => ({}),
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const ds = createDynamoDataSource(client, 'Item', { Item: { partitionKey: 'pk' } });
    await expect(ds.create({ pk: 'p' })).rejects.toBe(failure);
    await expect(ds.update('p', { pk: 'p' })).rejects.toThrow('non-key');
    await expect(ds.update('p', { value: 1 })).rejects.toThrow('returned no row');
  });
  it('counts every server page', async () => {
    let calls = 0;
    const client: IDynamoClient = {
      query: async () => {
        calls++;
        return calls === 1 ? { Count: 2, LastEvaluatedKey: { pk: { S: 'p' } } } : { Count: 3 };
      },
      scan: async () => ({}),
      getItem: async () => ({}),
      putItem: async () => ({}),
      updateItem: async () => ({}),
      deleteItem: async () => ({}),
      transactWriteItems: async () => ({}),
      destroy() {},
    };
    const ds = createDynamoDataSource(client, 'Item', { Item: { partitionKey: 'pk' } });
    expect(await ds.count({ pk: 'p' })).toBe(5);
    expect(calls).toBe(2);
  });
});

describe('DynamoDB data source (Qodo review)', () => {
  it('counts with Select COUNT rather than transferring every item', async () => {
    const inputs: { Select?: string }[] = [];
    const client: IDynamoClient = {
      query: (input) => {
        inputs.push(input as { Select?: string });
        return Promise.resolve({ Count: 3 });
      },
      scan: () => Promise.resolve({}),
      getItem: () => Promise.resolve({}),
      putItem: () => Promise.resolve({}),
      updateItem: () => Promise.resolve({}),
      deleteItem: () => Promise.resolve({}),
      transactWriteItems: () => Promise.resolve({}),
      destroy() {},
    };
    const ds = createDynamoDataSource(client, 'Item', { Item: { partitionKey: 'pk' } });
    expect(await ds.count({ pk: 'p' })).toBe(3);
    expect(inputs[0]?.Select).toBe('COUNT');
  });

  it('returns the persisted encoding from a transactional update, not the raw input', async () => {
    // The non-transactional path returns the marshalled-then-unmarshalled row,
    // so spreading the caller's raw values here made one call answer
    // differently depending on whether a transaction was open.
    const client: IDynamoClient = {
      query: () => Promise.resolve({}),
      scan: () => Promise.resolve({}),
      getItem: () => Promise.resolve({ Item: { pk: { S: 'p' }, note: { S: 'old' } } }),
      putItem: () => Promise.resolve({}),
      updateItem: () => Promise.resolve({}),
      deleteItem: () => Promise.resolve({}),
      transactWriteItems: () => Promise.resolve({}),
      destroy() {},
    };
    const buffer = createDynamoTransactionBuffer();
    const ds = createDynamoDataSource(
      client,
      'Item',
      { Item: { partitionKey: 'pk', dateAttributes: { seenAt: 'iso' } } },
      undefined,
      buffer,
    );
    const row = await ds.update('p', { seenAt: new Date('2026-01-01T00:00:00.000Z') });
    expect(row.seenAt).toBe('2026-01-01T00:00:00.000Z');
  });
});
