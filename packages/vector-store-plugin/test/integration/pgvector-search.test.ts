/**
 * The pgvector adapter's two search paths against real PostgreSQL, with the
 * memory adapter as the oracle. Runs only when `PGVECTOR_URL` is set. A small
 * scope takes the exact path at the default limit; a larger scope beside it
 * takes the index path on a store with `exactSearchLimit: 0`; and a filter
 * that keeps three records of that scope shows the redo-exactly rule: the
 * index collects fewer candidates than it looks for, so the query is redone
 * exactly instead of losing matches. Every scope is queried beside another
 * tenant's rows in the same table.
 */
import { expect, it } from 'vitest';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { IRuntimeServices, IVectorStoreAdapter, VectorRecord } from '@setu-ts/common';
import { MemoryVectorStore } from '../../src/adapters/memory/memory-vector-store.ts';
import { PgVectorStore } from '../../src/adapters/pgvector/pgvector-store.ts';
import { resolveCollections } from '../../src/services/collection-spec.ts';
import { VectorStoreService } from '../../src/services/vector-store-service.ts';

const PGVECTOR_URL = process.env['PGVECTOR_URL'];
// `subtle` for ids, `hrtime` for the readiness probe's progress rule.
const runtime = {
  subtle: globalThis.crypto.subtle,
  hrtime: () => performance.now(),
  platform: () => 'node',
} as IRuntimeServices;

const RUN = Math.floor(Math.random() * 1e9).toString(36);
const COLLECTION = `search_${RUN}`;
const SPEC = { name: COLLECTION, dimensions: 4, filterable: { tag: 'string' as const } };
const SMALL = 'tenant-small';
const LARGE = 'tenant-large';
const BESIDE = 'tenant-beside';

let seed = 7;
const random = (): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
/** Three topics far apart in the 4-dimensional sphere. */
const topic = (index: number): number[] =>
  Array.from({ length: 4 }, (_, d) => Math.sin(index * 1.7 + d * 2.3));
const near = (base: readonly number[]): number[] =>
  base.map((component) => component + (random() * 2 - 1) * 0.05);

function records(scope: string, count: number, keepEvery: number): VectorRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${scope}-${i}`,
    vector: near(topic(i % 3)),
    metadata: {
      tag: keepEvery > 0 ? (i % keepEvery === 0 ? 'keep' : 'skip') : 'all',
    },
  }));
}

const SMALL_RECORDS = records(SMALL, 40, 0);
const LARGE_RECORDS = records(LARGE, 300, 100);
const BESIDE_RECORDS = records(BESIDE, 8, 0);

const collections = resolveCollections([SPEC]);

async function storeFor(adapter: IVectorStoreAdapter): Promise<VectorStoreService> {
  await adapter.open(runtime);
  await adapter.ensureCollection(collections.get(COLLECTION)!.spec);
  return new VectorStoreService(adapter, collections, 'required');
}

it.skipIf(!PGVECTOR_URL)(
  'pgvector finds the memory oracle matches on the exact path, the index path and a narrow filter',
  async () => {
    const pool = new pg.Pool({ connectionString: PGVECTOR_URL });
    const memoryAdapter = new MemoryVectorStore();
    const exactAdapter = new PgVectorStore({ db: drizzle(pool) });
    const indexAdapter = new PgVectorStore({ db: drizzle(pool), exactSearchLimit: 0 });
    try {
      const oracle = await storeFor(memoryAdapter);
      const exact = await storeFor(exactAdapter);
      const indexed = await storeFor(indexAdapter);
      for (const store of [oracle, exact, indexed]) {
        await store.upsert(COLLECTION, SMALL, SMALL_RECORDS);
        await store.upsert(COLLECTION, LARGE, LARGE_RECORDS);
        await store.upsert(COLLECTION, BESIDE, BESIDE_RECORDS);
      }
      const cases = [
        {
          label: 'a small scope searches exactly at the default limit',
          store: exact,
          scope: SMALL,
          query: { vector: near(topic(0)), topK: 5 },
        },
        {
          label: 'a scope searched through the index with exactSearchLimit 0',
          store: indexed,
          scope: LARGE,
          query: { vector: near(topic(1)), topK: 10 },
        },
        {
          label: 'a narrow filter with exactSearchLimit 0',
          store: indexed,
          scope: LARGE,
          query: {
            vector: near(topic(2)),
            topK: 10,
            filter: { field: 'tag', op: 'eq', value: 'keep' },
          },
        },
      ] as const;
      for (const { label, store, scope, query } of cases) {
        const expected = await oracle.query(COLLECTION, scope, query);
        const found = await store.query(COLLECTION, scope, query);
        expect(
          found.map((m) => m.id),
          label,
        ).toEqual(expected.map((m) => m.id));
        // The ids of the scope beside it never appear, and scores agree.
        expect(
          found.every((m) => m.id.startsWith(scope)),
          label,
        ).toBe(true);
        found.forEach((match, i) => {
          expect(Math.abs(match.score - expected[i]!.score), label).toBeLessThan(1e-4);
          expect(match.metadata, label).toEqual(expected[i]!.metadata);
        });
      }
    } finally {
      try {
        await Promise.allSettled([memoryAdapter, exactAdapter, indexAdapter].map((a) => a.close()));
        await pool.query(`DROP TABLE IF EXISTS "vs_${COLLECTION}"`);
      } finally {
        await pool.end();
      }
    }
  },
);
