/* eslint-disable require-await -- Test doubles keep the asynchronous contracts they stand in for. */
/**
 * The service validates every call before the adapter runs, and `scopeFor`
 * resolves the scope from the request's tenant or a fixed scope. The recording
 * adapter implements the full `IVectorStoreAdapter` signature, so a refused
 * call is proven to have made no adapter call at all.
 */
import { describe, expect, it } from 'vitest';
import {
  VectorCollectionUnknownError,
  VectorDimensionError,
  VectorFilterError,
  VectorOperationUnsupportedError,
  VectorRecordError,
  VectorScopeInvalidError,
  VectorScopeRequiredError,
} from '@setu-ts/common';
import type {
  IRequestContext,
  IVectorStoreAdapter,
  VectorCollectionSpec,
  VectorMatch,
  VectorQuery,
  VectorRecord,
} from '@setu-ts/common';
import { MemoryVectorStore } from '../../src/adapters/memory/memory-vector-store.ts';
import { resolveCollections } from '../../src/services/collection-spec.ts';
import { VectorStoreService } from '../../src/services/vector-store-service.ts';

type Call = { readonly method: string; readonly args: readonly unknown[] };

function recordingAdapter(versionedReplace?: boolean): IVectorStoreAdapter & {
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  return {
    name: 'recording',
    ...(versionedReplace === undefined ? {} : { versionedReplace }),
    calls,
    async open(...args) {
      calls.push({ method: 'open', args });
    },
    async ensureCollection(...args: [VectorCollectionSpec]) {
      calls.push({ method: 'ensureCollection', args });
    },
    async upsert(...args: [VectorCollectionSpec, string, readonly VectorRecord[]]) {
      calls.push({ method: 'upsert', args });
    },
    async replaceSource(
      ...args: [VectorCollectionSpec, string, string, readonly VectorRecord[], number?]
    ) {
      calls.push({ method: 'replaceSource', args });
    },
    async query(
      ...args: [VectorCollectionSpec, string, VectorQuery]
    ): Promise<readonly VectorMatch[]> {
      calls.push({ method: 'query', args });
      return [{ id: 'r1', score: 1, metadata: {} }];
    },
    async delete(...args: [VectorCollectionSpec, string, readonly string[]]) {
      calls.push({ method: 'delete', args });
    },
    async deleteScope(...args: [VectorCollectionSpec, string]) {
      calls.push({ method: 'deleteScope', args });
    },
  };
}

const collections = resolveCollections([
  { name: 'documents', dimensions: 3, filterable: { tag: 'string', year: 'number' } },
]);

function ctxWithTenant(id?: string): IRequestContext {
  return { request: id === undefined ? {} : { tenant: { id } } } as unknown as IRequestContext;
}

describe('VectorStoreService', () => {
  it('M139c keeps upsert at 500 and sends one complete 5000-record replacement', async () => {
    const adapter = recordingAdapter();
    const service = new VectorStoreService(adapter, collections, 'required');
    const records = Array.from({ length: 5000 }, (_, i) => ({
      id: `r${i}`,
      sourceId: 'source',
      vector: [1, 0, 0],
    }));
    await expect(service.upsert('documents', 'a', records.slice(0, 501))).rejects.toThrow(
      'at most 500',
    );
    expect(adapter.calls).toHaveLength(0);
    await service.replaceSource('documents', 'a', 'source', records);
    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0]!.method).toBe('replaceSource');
    expect(adapter.calls[0]!.args[3]).toEqual(records.map((r) => ({ ...r, metadata: {} })));
    await expect(
      service.replaceSource('documents', 'a', 'source', [
        ...records,
        { ...records[0]!, id: 'extra' },
      ]),
    ).rejects.toThrow('at most 5000');
    expect(adapter.calls).toHaveLength(1);
  });
  it('passes validated copies and the frozen spec to the adapter', async () => {
    const adapter = recordingAdapter();
    const service = new VectorStoreService(adapter, collections, 'required');
    await service.upsert('documents', 'tenant-a', [
      { id: 'r1', vector: [1, 0, 0], metadata: { tag: 'a' } },
    ]);
    await service.replaceSource('documents', 'tenant-a', 's1', [
      { id: 'r2', vector: [0, 1, 0], sourceId: 's1' },
    ]);
    expect(
      await service.query('documents', 'tenant-a', {
        vector: [1, 1, 0],
        topK: 5,
        minScore: 0.1,
        filter: { field: 'tag', op: 'eq', value: 'a' },
      }),
    ).toEqual([{ id: 'r1', score: 1, metadata: {} }]);
    await service.query('documents', 'tenant-a', { vector: [1, 1, 0], topK: 50 });
    await service.delete('documents', 'tenant-a', ['r1']);
    await service.deleteScope('documents', 'tenant-a');
    expect(adapter.calls.map((call) => call.method)).toEqual([
      'upsert',
      'replaceSource',
      'query',
      'query',
      'delete',
      'deleteScope',
    ]);
    const spec = collections.get('documents')!.spec;
    expect(
      adapter.calls.every((call) => call.args[0] === spec && call.args[1] === 'tenant-a'),
    ).toBe(true);
    expect(adapter.calls[2]!.args[2]).toEqual({
      vector: [1, 1, 0],
      topK: 5,
      filter: { field: 'tag', op: 'eq', value: 'a' },
      minScore: 0.1,
    });
    expect(adapter.calls[3]!.args[2]).toEqual({ vector: [1, 1, 0], topK: 50 });
  });

  it('makes no adapter call for an empty upsert or delete', async () => {
    const adapter = recordingAdapter();
    const service = new VectorStoreService(adapter, collections, 'required');
    await service.upsert('documents', 'tenant-a', []);
    await service.delete('documents', 'tenant-a', []);
    expect(adapter.calls).toEqual([]);
  });

  it.each<
    [string, (service: VectorStoreService) => Promise<unknown>, new (...args: never[]) => Error]
  >([
    [
      'an undeclared collection',
      (s) => s.query('missing', 't', { vector: [1, 0, 0], topK: 1 }),
      VectorCollectionUnknownError,
    ],
    [
      'a non-string collection',
      (s) => s.deleteScope(3 as unknown as string, 't'),
      VectorCollectionUnknownError,
    ],
    [
      'a collection whose toString throws',
      (s) =>
        s.deleteScope(
          {
            toString(): string {
              throw new Error('boom');
            },
          } as unknown as string,
          't',
        ),
      VectorCollectionUnknownError,
    ],
    ['an invalid scope', (s) => s.upsert('documents', '', []), VectorScopeInvalidError],
    [
      'a wrong-length vector',
      (s) => s.upsert('documents', 't', [{ id: 'r', vector: [1, 0] }]),
      VectorDimensionError,
    ],
    [
      'a record without its sourceId',
      (s) => s.replaceSource('documents', 't', 's1', [{ id: 'r', vector: [1, 0, 0] }]),
      VectorRecordError,
    ],
    [
      'a record with another sourceId',
      (s) =>
        s.replaceSource('documents', 't', 's1', [{ id: 'r', vector: [1, 0, 0], sourceId: 's2' }]),
      VectorRecordError,
    ],
    ['an invalid sourceId', (s) => s.replaceSource('documents', 't', '', []), VectorRecordError],
    [
      'a non-object query',
      (s) => s.query('documents', 't', null as unknown as VectorQuery),
      VectorRecordError,
    ],
    ['topK 0', (s) => s.query('documents', 't', { vector: [1, 0, 0], topK: 0 }), VectorRecordError],
    [
      'topK 51',
      (s) => s.query('documents', 't', { vector: [1, 0, 0], topK: 51 }),
      VectorRecordError,
    ],
    [
      'topK 1.5',
      (s) => s.query('documents', 't', { vector: [1, 0, 0], topK: 1.5 }),
      VectorRecordError,
    ],
    [
      'minScore NaN',
      (s) => s.query('documents', 't', { vector: [1, 0, 0], topK: 1, minScore: Number.NaN }),
      VectorRecordError,
    ],
    [
      'minScore 2',
      (s) => s.query('documents', 't', { vector: [1, 0, 0], topK: 1, minScore: 2 }),
      VectorRecordError,
    ],
    [
      'a zero query vector',
      (s) => s.query('documents', 't', { vector: [0, 0, 0], topK: 1 }),
      VectorDimensionError,
    ],
    [
      'an undeclared filter field',
      (s) =>
        s.query('documents', 't', {
          vector: [1, 0, 0],
          topK: 1,
          filter: { field: 'secret', op: 'eq', value: 'x' },
        }),
      VectorFilterError,
    ],
    [
      'too many ids',
      (s) =>
        s.delete(
          'documents',
          't',
          Array.from({ length: 1001 }, (_, i) => `r${i}`),
        ),
      VectorRecordError,
    ],
  ])('refuses %s before any adapter call', async (_label, call, error) => {
    const adapter = recordingAdapter();
    const service = new VectorStoreService(adapter, collections, 'required');
    await expect(call(service)).rejects.toThrow(error);
    expect(adapter.calls).toEqual([]);
  });
});

describe('VectorStoreService.replaceSource versions', () => {
  const record = { id: 'r1', vector: [1, 0, 0], sourceId: 's1' } as const;

  it('passes a valid version to an adapter that writes versions, and none otherwise', async () => {
    const adapter = recordingAdapter(true);
    const service = new VectorStoreService(adapter, collections, 'required');
    for (const version of [0, 7, Number.MAX_SAFE_INTEGER]) {
      await service.replaceSource('documents', 't', 's1', [record], { version });
    }
    await service.replaceSource('documents', 't', 's1', [record], {});
    await service.replaceSource('documents', 't', 's1', [record]);
    expect(adapter.calls.map((call) => call.args[4])).toEqual([
      0,
      7,
      Number.MAX_SAFE_INTEGER,
      undefined,
      undefined,
    ]);
    // An unversioned call passes four arguments, exactly as before versions.
    expect(adapter.calls.at(-1)!.args).toHaveLength(4);
  });

  it.each([
    ['NaN', { version: Number.NaN }],
    ['Infinity', { version: Number.POSITIVE_INFINITY }],
    ['-Infinity', { version: Number.NEGATIVE_INFINITY }],
    ['a negative', { version: -1 }],
    ['a fraction', { version: 1.5 }],
    ['an unsafe integer', { version: 2 ** 53 }],
    ['a string', { version: '3' }],
    ['null options', null],
    ['string options', 'v1'],
  ])('refuses %s before calling the adapter', async (_label, options) => {
    const adapter = recordingAdapter(true);
    const service = new VectorStoreService(adapter, collections, 'required');
    await expect(
      service.replaceSource('documents', 't', 's1', [record], options as never),
    ).rejects.toThrow(VectorRecordError);
    expect(adapter.calls).toEqual([]);
  });

  it('refuses a version for an adapter that does not declare versionedReplace', async () => {
    for (const flag of [undefined, false]) {
      const adapter = recordingAdapter(flag);
      const service = new VectorStoreService(adapter, collections, 'required');
      await expect(
        service.replaceSource('documents', 't', 's1', [record], { version: 1 }),
      ).rejects.toThrow(VectorOperationUnsupportedError);
      expect(adapter.calls).toEqual([]);
      // Without a version the same adapter is used as before.
      await service.replaceSource('documents', 't', 's1', [record]);
      expect(adapter.calls).toHaveLength(1);
    }
  });
});

describe('VectorStoreService.scopeFor', () => {
  it('returns the request tenant under required tenancy', () => {
    const service = new VectorStoreService(recordingAdapter(), collections, 'required');
    expect(service.scopeFor(ctxWithTenant('tenant-a'))).toBe('tenant-a');
  });

  it('throws without a tenant under required tenancy', () => {
    const service = new VectorStoreService(recordingAdapter(), collections, 'required');
    expect(() => service.scopeFor(ctxWithTenant())).toThrow(VectorScopeRequiredError);
  });

  it('refuses a tenant id that is not a valid scope', () => {
    const service = new VectorStoreService(recordingAdapter(), collections, 'required');
    expect(() => service.scopeFor(ctxWithTenant('x'.repeat(65)))).toThrow(VectorScopeInvalidError);
  });

  it('always returns the fixed scope, whatever the tenant', () => {
    const service = new VectorStoreService(recordingAdapter(), collections, { fixed: 'shared' });
    expect(service.scopeFor(ctxWithTenant())).toBe('shared');
    // A tenant whose id equals another value never selects its own rows here.
    expect(service.scopeFor(ctxWithTenant('tenant-a'))).toBe('shared');
  });

  it('refuses an invalid fixed scope', () => {
    expect(() => new VectorStoreService(recordingAdapter(), collections, { fixed: '' })).toThrow(
      VectorScopeInvalidError,
    );
  });
});

describe('VectorStoreService names the kind of a refused value', () => {
  /** Expects `attempt` to refuse the promise it is given, naming it. */
  async function expectRefused(
    attempt: (service: VectorStoreService, late: never) => unknown,
    message: string,
  ): Promise<void> {
    const adapter = recordingAdapter();
    const service = new VectorStoreService(adapter, collections, 'required');
    await expect(
      Promise.resolve().then(() => attempt(service, Promise.resolve() as never)),
    ).rejects.toThrow(message);
    expect(adapter.calls).toEqual([]);
  }

  it('names the kind of a query that is no object', async () => {
    const service = new VectorStoreService(recordingAdapter(), collections, 'required');
    await expect(service.query('documents', 't', null as never)).rejects.toThrow(
      new VectorRecordError('a query must be an object; received null'),
    );
    await expectRefused(
      (service, late) => service.query('documents', 't', late as never),
      'a query must be an object; received a promise',
    );
  });

  it('names the kind of a topK or minScore that is no number', async () => {
    await expectRefused(
      (service, late) =>
        service.query('documents', 't', { vector: [1, 1, 0], topK: late } as never),
      'topK must be an integer from 1 to 50; received a promise',
    );
    await expectRefused(
      (service, late) =>
        service.query('documents', 't', { vector: [1, 1, 0], topK: 5, minScore: late } as never),
      'minScore must be a finite number from -1 to 1; received a promise',
    );
  });

  it('names the kind of a replaceSource version of the wrong type', async () => {
    const records = [{ id: 'r1', vector: [1, 0, 0], sourceId: 's1' }];
    await expectRefused(
      (service, late) =>
        service.replaceSource('documents', 't', 's1', records, { version: late } as never),
      'a replaceSource version must be a non-negative safe integer; received a promise',
    );
  });

  it('names the kind of replaceSource options that are no object', async () => {
    const records = [{ id: 'r1', vector: [1, 0, 0], sourceId: 's1' }];
    await expectRefused(
      (service, late) => service.replaceSource('documents', 't', 's1', records, late),
      'replaceSource options must be an object; received a promise',
    );
  });
});

describe('VectorStoreService stored fields', () => {
  const storedCollections = resolveCollections([
    {
      name: 'documents',
      dimensions: 2,
      filterable: { tag: 'string' },
      stored: { title: 'string', pages: 'number', archived: 'boolean' },
    },
  ]);

  it('refuses a filter on a stored field before any adapter call', async () => {
    const adapter = recordingAdapter();
    const service = new VectorStoreService(adapter, storedCollections, 'required');
    await expect(
      service.query('documents', 't', {
        vector: [1, 0],
        topK: 1,
        filter: { field: 'title', op: 'eq', value: 'x' },
      }),
    ).rejects.toThrow(VectorFilterError);
    await expect(
      service.query('documents', 't', {
        vector: [1, 0],
        topK: 1,
        filter: { field: 'title', op: 'eq', value: 'x' },
      }),
    ).rejects.toThrow(
      "filter field 'title' is declared 'stored', which a filter cannot use; declare it in 'filterable'",
    );
    expect(adapter.calls).toEqual([]);
  });

  it('refuses a stored value over 2,048 bytes through upsert', async () => {
    const adapter = recordingAdapter();
    const service = new VectorStoreService(adapter, storedCollections, 'required');
    await expect(
      service.upsert('documents', 't', [
        { id: 'r', vector: [1, 0], metadata: { title: 'x'.repeat(2049) } },
      ]),
    ).rejects.toThrow(VectorRecordError);
    expect(adapter.calls).toEqual([]);
  });

  it('writes and queries both kinds through the memory store', async () => {
    const adapter = new MemoryVectorStore();
    await adapter.open();
    await adapter.ensureCollection(storedCollections.get('documents')!.spec);
    const service = new VectorStoreService(adapter, storedCollections, 'required');
    await service.upsert('documents', 't', [
      {
        id: 'r1',
        vector: [1, 0],
        content: 'text',
        metadata: { tag: 'x', title: 'A long title', pages: 12, archived: false },
      },
      { id: 'r2', vector: [0, 1], metadata: { tag: 'y', title: '' } },
    ]);
    const found = await service.query('documents', 't', { vector: [1, 0], topK: 5 });
    expect(found.map((m) => m.id)).toEqual(['r1', 'r2']);
    expect(found[0]).toMatchObject({
      id: 'r1',
      content: 'text',
      metadata: { tag: 'x', title: 'A long title', pages: 12, archived: false },
    });
    expect(found[1]!.metadata).toEqual({ tag: 'y', title: '' });
    const filtered = await service.query('documents', 't', {
      vector: [1, 0],
      topK: 5,
      filter: { field: 'tag', op: 'eq', value: 'y' },
    });
    expect(filtered.map((m) => m.id)).toEqual(['r2']);
  });

  it('returns stored fields written through replaceSource', async () => {
    const adapter = new MemoryVectorStore();
    await adapter.open();
    await adapter.ensureCollection(storedCollections.get('documents')!.spec);
    const service = new VectorStoreService(adapter, storedCollections, 'required');
    await service.replaceSource('documents', 't', 's1', [
      {
        id: 'r1',
        vector: [1, 0],
        sourceId: 's1',
        metadata: { tag: 'x', title: 'Source title', pages: 3 },
      },
    ]);
    const found = await service.query('documents', 't', { vector: [1, 0], topK: 5 });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: 'r1',
      sourceId: 's1',
      metadata: { tag: 'x', title: 'Source title', pages: 3 },
    });
  });
});
