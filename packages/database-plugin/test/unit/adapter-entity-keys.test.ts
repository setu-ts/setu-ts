/**
 * `IDatabaseAdapter.entityKey` — every shipped adapter names one physical
 * table with one key, however the entity is spelled or mapped.
 *
 * Per-entity features (field encryption, data-change hooks, write stamps) compare entity
 * names through this key, so the table iterated here is the contract: names
 * grouped in one row reach ONE table and MUST return equal keys; names in
 * different rows reach different tables and MUST differ. Every adapter is
 * asked BEFORE `connect()`, which the members with a ready check refuse data
 * access behind — the key must not be.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  IAdapterTransaction,
  IDataSource,
  IDatabaseAdapter,
  TransactionOptions,
} from '@setu-ts/common';
import { createFieldKeyring } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import {
  BigtableAdapter,
  CosmosAdapter,
  DatabasePlugin,
  DrizzleAdapter,
  DynamoAdapter,
  MemoryAdapter,
  MongoAdapter,
  PrismaAdapter,
} from '../../src/index.ts';
import type { IDatabaseService } from '../../src/index.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import { DataChangeHooks } from '../../src/services/data-change-hooks.ts';
import { createFakePrismaClient } from '../fixtures/fake-prisma-client.ts';

/**
 * A drizzle-orm-shaped table object: carries the SQL name and optional
 * schema under the very symbols drizzle-orm registers (`Symbol.for`), which
 * `DrizzleAdapter.entityKey` reads without importing drizzle-orm.
 */
function drizzleTable(name: string, schema?: string): Record<symbol, unknown> {
  const table: Record<symbol, unknown> = { [Symbol.for('drizzle:Name')]: name };
  return schema === undefined ? table : { ...table, [Symbol.for('drizzle:Schema')]: schema };
}

describe('MemoryAdapter.entityKey', () => {
  it('keys every entity to itself, before connect()', () => {
    const adapter = new MemoryAdapter();
    expect(adapter.entityKey('Post')).toBe('Post');
    expect(adapter.entityKey('post')).toBe('post');
  });

  it('keeps two case spellings apart — the memory store is exact-name', () => {
    const adapter = new MemoryAdapter();
    expect(adapter.entityKey('Post')).not.toBe(adapter.entityKey('post'));
  });
});

describe('PrismaAdapter.entityKey', () => {
  it('keys Post and post to one delegate — Prisma lowercases the first letter', () => {
    const adapter = new PrismaAdapter();
    // Asked BEFORE connect(): a ready-checked adapter still answers.
    expect(adapter.isReady()).toBe(false);
    expect(adapter.entityKey('Post')).toBe('post');
    expect(adapter.entityKey('post')).toBe('post');
  });

  it('keys Post and Comment to different delegates', () => {
    const adapter = new PrismaAdapter();
    expect(adapter.entityKey('Post')).not.toBe(adapter.entityKey('Comment'));
  });

  it('agrees with the data-source factory: the source for post writes the delegate Post keys to', async () => {
    const client = createFakePrismaClient();
    const adapter = new PrismaAdapter({ prismaClient: client });
    await adapter.connect();
    // A source created for 'post' (through createPrismaDataSourceInner)…
    const source = adapter.createDataSource('post');
    await source.create({ id: 'p1', title: 'a' });
    // …wrote exactly the delegate the key for 'Post' names.
    const keyed = client.stores[adapter.entityKey('Post')];
    expect(keyed).toBeDefined();
    expect(keyed?.records.get('p1')).toMatchObject({ title: 'a' });
    // Both spellings read the same delegate back.
    expect(await adapter.createDataSource('Post').findById('p1')).toMatchObject({ title: 'a' });
    expect(await adapter.createDataSource('post').findById('p1')).toMatchObject({ title: 'a' });
  });
});

describe('DrizzleAdapter.entityKey', () => {
  it('keys every entity to itself on an adapter built with no options', () => {
    // No options at all: `resolveTables` must not throw reading a property
    // off `undefined` — an adapter without a registry keys by exact name.
    const adapter = new DrizzleAdapter();
    expect(adapter.entityKey('Post')).toBe('Post');
    expect(adapter.entityKey('post')).toBe('post');
  });

  it('keys two registry names on one table object equal — before connect()', () => {
    const table = drizzleTable('post');
    const adapter = new DrizzleAdapter({ drizzleTables: { post: table, Post: table } });
    expect(adapter.isReady()).toBe(false);
    expect(adapter.entityKey('post')).toBe('["public","post"]');
    expect(adapter.entityKey('Post')).toBe('["public","post"]');
  });

  it('keys two different tables apart', () => {
    const adapter = new DrizzleAdapter({
      drizzleTables: { user: drizzleTable('user'), post: drizzleTable('post') },
    });
    expect(adapter.entityKey('user')).toBe('["public","user"]');
    expect(adapter.entityKey('post')).toBe('["public","post"]');
    expect(adapter.entityKey('user')).not.toBe(adapter.entityKey('post'));
  });

  it('keys a schema-bearing table by its schema and name and a schemaless one to public', () => {
    const adapter = new DrizzleAdapter({
      drizzleTables: { order: drizzleTable('orders', 'sales'), post: drizzleTable('post') },
    });
    expect(adapter.entityKey('order')).toBe('["sales","orders"]');
    expect(adapter.entityKey('post')).toBe('["public","post"]');
  });

  it('keys a dotted schema apart from a dotted table name', () => {
    // PostgreSQL quoted identifiers may contain `.`, so a dotted join of schema
    // and name would collide: schema `a.b` + table `c` and schema `a` + table
    // `b.c` are DIFFERENT tables and must key differently. The key carries the
    // two as a JSON pair instead, so no `.` can read as a separator.
    const adapter = new DrizzleAdapter({
      drizzleTables: { split: drizzleTable('c', 'a.b'), merged: drizzleTable('b.c', 'a') },
    });
    expect(adapter.entityKey('split')).toBe('["a.b","c"]');
    expect(adapter.entityKey('merged')).toBe('["a","b.c"]');
    expect(adapter.entityKey('split')).not.toBe(adapter.entityKey('merged'));
  });

  it('keys an entity outside the registry to itself', () => {
    const adapter = new DrizzleAdapter({ drizzleTables: { post: drizzleTable('post') } });
    expect(adapter.entityKey('missing')).toBe('missing');
  });

  it('keys an entity whose registry entry is not a table definition to itself', () => {
    const adapter = new DrizzleAdapter({
      drizzleTables: { broken: null, post: drizzleTable('post') },
    });
    expect(adapter.entityKey('broken')).toBe('broken');
    // Still the table key for a registered table beside the broken one.
    expect(adapter.entityKey('post')).toBe('["public","post"]');
  });

  it('keys two plain-object entries to themselves — no shared placeholder key', () => {
    // An entry that is an object but carries no drizzle table name under the
    // name symbol is not refused by connect(); without the string name the
    // entity keys to itself, so two such entries can never collide on one
    // key.
    const adapter = new DrizzleAdapter({
      drizzleTables: { Alpha: {}, Beta: {} },
    });
    expect(adapter.entityKey('Alpha')).toBe('Alpha');
    expect(adapter.entityKey('Beta')).toBe('Beta');
    expect(adapter.entityKey('Alpha')).not.toBe(adapter.entityKey('Beta'));
  });
});

describe('MongoAdapter.entityKey', () => {
  const adapter = (): MongoAdapter =>
    new MongoAdapter({
      url: 'mongodb://localhost:27017/db',
      collections: { Post: { collection: 'posts' } },
    });

  it('keys a mapped entity and its collection to one collection — before connect()', () => {
    expect(adapter().isReady()).toBe(false);
    expect(adapter().entityKey('Post')).toBe('posts');
    expect(adapter().entityKey('posts')).toBe('posts');
  });

  it('keeps Post and post apart — collection names are case-sensitive', () => {
    expect(adapter().entityKey('Post')).not.toBe(adapter().entityKey('post'));
    expect(adapter().entityKey('post')).toBe('post');
  });
});

describe('DynamoAdapter.entityKey', () => {
  const adapter = (): DynamoAdapter =>
    new DynamoAdapter({
      region: 'us-east-1',
      entities: { Post: { table: 'posts', partitionKey: 'id' } },
    });

  it('keys a mapped entity and its table to one table — before connect()', () => {
    expect(adapter().isReady()).toBe(false);
    expect(adapter().entityKey('Post')).toBe('posts');
    expect(adapter().entityKey('posts')).toBe('posts');
  });

  it('keeps Post and post apart — table names are case-sensitive', () => {
    expect(adapter().entityKey('Post')).not.toBe(adapter().entityKey('post'));
    expect(adapter().entityKey('post')).toBe('post');
  });

  it('keys an entity whose mapping createDataSource refuses to itself instead of throwing', () => {
    const refused = new DynamoAdapter({
      region: 'us-east-1',
      entities: { Post: { table: '  ', partitionKey: 'id' } },
    });
    expect(refused.entityKey('Post')).toBe('Post');
  });
});

describe('CosmosAdapter.entityKey', () => {
  const adapter = (): CosmosAdapter =>
    new CosmosAdapter({
      endpoint: 'https://x/',
      key: 'k',
      database: 'db',
      containers: { Post: { container: 'posts' } },
    });

  it('keys a mapped entity and its container to one container — before connect()', () => {
    expect(adapter().isReady()).toBe(false);
    expect(adapter().entityKey('Post')).toBe('posts');
    expect(adapter().entityKey('posts')).toBe('posts');
  });

  it('keeps Post and post apart — container names are case-sensitive', () => {
    expect(adapter().entityKey('Post')).not.toBe(adapter().entityKey('post'));
    expect(adapter().entityKey('post')).toBe('post');
  });

  it('keys an entity whose mapping target resolution refuses to itself instead of throwing', () => {
    const refused = new CosmosAdapter({
      endpoint: 'https://x/',
      key: 'k',
      database: 'db',
      // A JavaScript caller can pass what the type forbids.
      containers: { Post: { container: 'posts', partitionKey: null as unknown as string } },
    });
    expect(() => refused.entityKey('Post')).not.toThrow();
    expect(refused.entityKey('Post')).toBe('Post');
    expect(refused.entityKey('Other')).toBe('Other');
  });
});

describe('BigtableAdapter.entityKey', () => {
  const adapter = (): BigtableAdapter =>
    new BigtableAdapter({ projectId: 'p', instance: 'i', tables: { Post: { table: 'posts' } } });

  it('keys a mapped entity and its table to one table — before connect()', () => {
    expect(adapter().isReady()).toBe(false);
    expect(adapter().entityKey('Post')).toBe('posts');
    expect(adapter().entityKey('posts')).toBe('posts');
  });

  it('keeps Post and post apart — table names are case-sensitive', () => {
    expect(adapter().entityKey('Post')).not.toBe(adapter().entityKey('post'));
    expect(adapter().entityKey('post')).toBe('post');
  });

  it('keys an entity whose mapping createDataSource refuses to itself instead of throwing', () => {
    const refused = new BigtableAdapter({
      projectId: 'p',
      instance: 'i',
      tables: { Post: { table: 'posts', columnFamily: ' ' } },
    });
    expect(refused.entityKey('Post')).toBe('Post');
  });
});

/**
 * A custom adapter WITHOUT `entityKey` — the out-of-repo precedent. Delegates
 * everything to a memory adapter, which stores by exact name, and omits the
 * optional member entirely.
 */
class ExactNameAdapter implements IDatabaseAdapter {
  readonly #inner = new MemoryAdapter();

  connect(): Promise<void> {
    return this.#inner.connect();
  }

  disconnect(): Promise<void> {
    return this.#inner.disconnect();
  }

  isReady(): boolean {
    return this.#inner.isReady();
  }

  createDataSource(entity: string): IDataSource {
    return this.#inner.createDataSource(entity);
  }

  async beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction> {
    return await this.#inner.beginTransaction(options);
  }

  rawQuery<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.#inner.rawQuery<T>(sql, params);
  }
}

describe('an adapter without entityKey keeps exact matching', () => {
  const SECRET = 'plaintext-title-canary';

  it('omits the member, so hook matching stays by exact name', async () => {
    const adapter = new ExactNameAdapter();
    const port: IDatabaseAdapter = adapter;
    expect(port.entityKey).toBeUndefined();
    const hooks = new DataChangeHooks();
    const seen: string[] = [];
    hooks.subscribe({ entities: ['Post'] }, (event) => {
      seen.push(event.entity);
      return Promise.resolve();
    });
    const service = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'custom',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      hooks,
    );
    await adapter.connect();
    // 'post' is a DIFFERENT store from 'Post', and without a key function it
    // is a different ENTITY too: the subscription is not told about it.
    await service.getRepository('post').create({ id: 'p1', title: 'a' });
    expect(seen).toEqual([]);
    // The same-spelling control still matches.
    await service.getRepository('Post').create({ id: 'p2', title: 'b' });
    expect(seen).toEqual(['Post']);
    expect(await service.getRepository('post').findById('p1')).toMatchObject({ title: 'a' });
  });

  it('leaves a write through an unlisted name unplanned, and starts', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'custom',
          adapter: new ExactNameAdapter(),
          encryption: {
            entities: { Post: { fields: { title: true } } },
            keyring: createFieldKeyring(globalThis.crypto.subtle, {
              current: 'v1',
              keys: { v1: 'k1-secret-0123456789-0123456789-0123' },
              blindIndex: 'blind-secret-0123456789-0123456789-01',
            }),
          },
        }),
      ],
    });
    await app.start();
    try {
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      // Written through 'post' — a name no plan lists, and one the identity
      // key cannot map onto 'Post': the row is stored as it was written.
      await db.getRepository<Record<string, unknown>>('post').create({ id: 'p1', title: SECRET });
      expect(await db.getRepository<Record<string, unknown>>('post').findAll({})).toMatchObject([
        { id: 'p1', title: SECRET },
      ]);
      // The 'Post' store is a different store entirely, and it is empty.
      expect(await db.getRepository<Record<string, unknown>>('Post').findAll({})).toEqual([]);
    } finally {
      await app.stop();
    }
  });
});
