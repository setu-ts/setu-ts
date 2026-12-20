/**
 * Per-entity features against every spelling an adapter sends to one model.
 * Prisma finds a model's delegate by lowercasing the first letter of the
 * entity name, so `getRepository('Post')` and `getRepository('post')` write
 * the same rows. Field encryption and data-change hooks configured for one
 * spelling must apply to writes through the other.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { DataChangeEvent, IDataChangeSource } from '@setu-ts/common';
import { CAPABILITIES, createFieldKeyring } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { DatabasePlugin, FieldEncryptionConfigError } from '../../src/index.ts';
import type { DatabaseEncryptionOptions } from '../../src/interfaces/index.ts';
import type { IDatabaseService } from '../../src/index.ts';
import { createFakePrismaClient } from '../fixtures/fake-prisma-client.ts';

const KEY = 'k1-secret-0123456789-0123456789-0123';
const BLIND = 'blind-secret-0123456789-0123456789-01';
const SECRET = 'plaintext-title-canary';

/**
 * The two spellings of one Prisma model, each as listed and as written; the
 * first row is the same-spelling control, which passes without the fix.
 */
const SPELLINGS: ReadonlyArray<readonly [listed: string, written: string]> = [
  ['Post', 'Post'],
  ['Post', 'post'],
  ['post', 'Post'],
];

/**
 * Boots a Prisma-fake application with the named encryption configuration
 * (or none), for the per-spelling proofs below.
 */
async function bootPrisma(
  encryption: DatabaseEncryptionOptions | undefined,
): Promise<{ app: ReturnType<typeof createApplication>; db: IDatabaseService }> {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({
        type: 'prisma',
        options: { prismaClient: createFakePrismaClient() },
        ...(encryption === undefined ? {} : { encryption }),
      }),
    ],
  });
  await app.start();
  return { app, db: app.services.get<IDatabaseService>(CAPABILITIES.DATABASE) };
}

describe('per-entity features on every Prisma spelling of a model', () => {
  it.each(SPELLINGS)(
    'encrypts fields of a model listed as %s when written through %s',
    async (listed, written) => {
      const client = createFakePrismaClient();
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({
            type: 'prisma',
            options: { prismaClient: client },
            encryption: {
              entities: { [listed]: { fields: { title: true } } },
              keyring: createFieldKeyring(globalThis.crypto.subtle, {
                current: 'v1',
                keys: { v1: KEY },
                blindIndex: BLIND,
              }),
            },
          }),
        ],
      });
      await app.start();
      try {
        const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        await db
          .getRepository<Record<string, unknown>>(written)
          .create({ id: 'p1', title: SECRET });
        const stored = client.stores['post']!.records.get('p1');
        expect(stored).toBeDefined();
        expect(stored!['title']).not.toBe(SECRET);
        // Read back through the listed spelling: the layer decrypts it.
        const read = await db.getRepository<Record<string, unknown>>(listed).findById('p1');
        expect(read?.['title']).toBe(SECRET);
      } finally {
        await app.stop();
      }
    },
  );

  it.each(SPELLINGS)(
    'delivers data-change events for a model listed as %s when written through %s',
    async (listed, written) => {
      const client = createFakePrismaClient();
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({ type: 'prisma', options: { prismaClient: client } }),
        ],
      });
      await app.start();
      try {
        const events: DataChangeEvent[] = [];
        const hooks = app.services.get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES);
        hooks.subscribe({ entities: [listed], before: true }, (event) => {
          events.push(event);
          return Promise.resolve();
        });
        const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        const repo = db.getRepository<Record<string, unknown>>(written);
        await repo.create({ id: 'p1', title: 'a' });
        await repo.update('p1', { title: 'b' });
        expect(events.map((event) => event.operation)).toEqual(['create', 'update']);
        expect(events[1]?.before).toMatchObject({ title: 'a' });
      } finally {
        await app.stop();
      }
    },
  );
});

/**
 * Boots a memory-adapter application listing BOTH spellings of one entity.
 * The memory adapter's key is the identity, so the two names are two stores
 * and two keys: the same configuration the Prisma arm refuses starts here.
 */
async function doubledOnMemory(): Promise<{
  app: ReturnType<typeof createApplication>;
  db: IDatabaseService;
}> {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({
        type: 'memory',
        encryption: {
          entities: {
            Post: { fields: { title: true } },
            post: { fields: { title: true } },
          },
          keyring: createFieldKeyring(globalThis.crypto.subtle, {
            current: 'v1',
            keys: { v1: KEY },
            blindIndex: BLIND,
          }),
        },
      }),
    ],
  });
  await app.start();
  return { app, db: app.services.get<IDatabaseService>(CAPABILITIES.DATABASE) };
}

describe('field encryption through every Prisma spelling of a model', () => {
  const KEYRING = (): DatabaseEncryptionOptions => ({
    entities: { Post: { fields: { title: { blindIndex: { column: 'title_biv' } } } } },
    keyring: createFieldKeyring(globalThis.crypto.subtle, {
      current: 'v1',
      keys: { v1: KEY },
      blindIndex: BLIND,
    }),
  });

  it.each(SPELLINGS)(
    'stores ciphertext for a model listed as %s when written through %s, and reads it back through both spellings',
    async (listed, written) => {
      const client = createFakePrismaClient();
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({
            type: 'prisma',
            options: { prismaClient: client },
            encryption: KEYRING(),
          }),
        ],
      });
      await app.start();
      try {
        const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        await db
          .getRepository<Record<string, unknown>>(written)
          .create({ id: 'p1', title: SECRET });
        // The raw store — the delegate both spellings reach — holds
        // ciphertext and the blind-index column, never the plaintext.
        const stored = client.stores['post']!.records.get('p1');
        expect(stored).toBeDefined();
        expect(stored!['title']).not.toBe(SECRET);
        expect(stored!['title_biv']).toBeTruthy();
        expect(stored!['title_biv']).not.toContain(SECRET);
        // A read through the OTHER spelling decrypts the same row.
        expect(
          await db.getRepository<Record<string, unknown>>(listed).findById('p1'),
        ).toMatchObject({ id: 'p1', title: SECRET });
      } finally {
        await app.stop();
      }
    },
  );

  it.each(SPELLINGS)(
    'finds a blind-indexed row written through %s by a findAll through the other spellings',
    async (listed, written) => {
      const client = createFakePrismaClient();
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({
            type: 'prisma',
            options: { prismaClient: client },
            encryption: KEYRING(),
          }),
        ],
      });
      await app.start();
      try {
        const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        await db
          .getRepository<Record<string, unknown>>(written)
          .create({ id: 'p1', title: SECRET });
        // The blind-index equality reaches the row through either spelling.
        expect(
          await db
            .getRepository<Record<string, unknown>>(listed)
            .findAll({ where: { title: SECRET } }),
        ).toHaveLength(1);
        expect(
          await db
            .getRepository<Record<string, unknown>>(written)
            .findAll({ where: { title: SECRET } }),
        ).toHaveLength(1);
      } finally {
        await app.stop();
      }
    },
  );

  it('refuses to start when encryption.entities lists two spellings of one model', async () => {
    const doubled: DatabaseEncryptionOptions = {
      entities: {
        Post: { fields: { title: true } },
        post: { fields: { title: true } },
      },
      keyring: createFieldKeyring(globalThis.crypto.subtle, {
        current: 'v1',
        keys: { v1: KEY },
        blindIndex: BLIND,
      }),
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'prisma',
          options: { prismaClient: createFakePrismaClient() },
          encryption: doubled,
        }),
      ],
    });
    // Both names key to one delegate: applying the plans refuses, naming both.
    const failure = await app.start().catch((error: unknown): unknown => error);
    expect(failure).toBeInstanceOf(FieldEncryptionConfigError);
    expect((failure as Error).message).toMatch(/'Post' and 'post'/);
  });

  it('refuses the duplicate-table configuration before the adapter connects', async () => {
    const client = createFakePrismaClient();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'prisma',
          options: { prismaClient: client },
          encryption: {
            entities: {
              Post: { fields: { title: true } },
              post: { fields: { title: true } },
            },
            keyring: createFieldKeyring(globalThis.crypto.subtle, {
              current: 'v1',
              keys: { v1: KEY },
              blindIndex: BLIND,
            }),
          },
        }),
      ],
    });
    const failure = await app.start().catch((error: unknown): unknown => error);
    expect(failure).toBeInstanceOf(FieldEncryptionConfigError);
    expect((failure as Error).message).toMatch(/'Post' and 'post'/);
    // The duplicate check runs BEFORE adapter.connect(): the fake client was
    // never contacted, so a refused configuration opens no connection.
    expect(client.connected).toBe(false);
  });

  it('starts on the memory adapter with the same two-spelling configuration — two stores, two keys', async () => {
    const { app, db } = await doubledOnMemory();
    try {
      // 'Post' and 'post' are different memory stores and different keys:
      // both plans apply, one per store.
      await db.getRepository<Record<string, unknown>>('Post').create({ id: 'a1', title: SECRET });
      await db.getRepository<Record<string, unknown>>('post').create({ id: 'a2', title: SECRET });
      expect(await db.getRepository<Record<string, unknown>>('Post').findById('a1')).toMatchObject({
        title: SECRET,
      });
      expect(await db.getRepository<Record<string, unknown>>('post').findById('a2')).toMatchObject({
        title: SECRET,
      });
    } finally {
      await app.stop();
    }
  });
});

describe('data-change hooks through every Prisma spelling of a model, in and out of a transaction', () => {
  it.each(SPELLINGS)(
    'delivers create, update with before, and delete outside db.transaction for %s listed, %s written',
    async (listed, written) => {
      const { app, db } = await bootPrisma(undefined);
      try {
        const events: DataChangeEvent[] = [];
        app.services
          .get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES)
          .subscribe({ entities: [listed], before: true }, (event) => {
            events.push(event);
            return Promise.resolve();
          });
        // The OUTER write path: each write opens its own transaction.
        const repo = db.getRepository<Record<string, unknown>>(written);
        await repo.create({ id: 'p1', title: 'a' });
        await repo.update('p1', { title: 'b' });
        await repo.delete('p1');
        expect(events.map((event) => event.operation)).toEqual(['create', 'update', 'delete']);
        expect(events[1]?.before).toMatchObject({ title: 'a' });
        // The event keeps the name the caller wrote.
        expect(events.every((event) => event.entity === written)).toBe(true);
      } finally {
        await app.stop();
      }
    },
  );

  it.each(SPELLINGS)(
    'delivers create, update with before, and delete inside db.transaction for %s listed, %s written',
    async (listed, written) => {
      const { app, db } = await bootPrisma(undefined);
      try {
        const events: DataChangeEvent[] = [];
        app.services
          .get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES)
          .subscribe({ entities: [listed], before: true }, (event) => {
            events.push(event);
            return Promise.resolve();
          });
        // The SCOPED write path: every write through the unit of work.
        await db.transaction(async (uow) => {
          const repo = uow.getRepository<Record<string, unknown>>(written);
          await repo.create({ id: 'p1', title: 'a' });
          await repo.update('p1', { title: 'b' });
          await repo.delete('p1');
        });
        expect(events.map((event) => event.operation)).toEqual(['create', 'update', 'delete']);
        expect(events[1]?.before).toMatchObject({ title: 'a' });
        expect(events.every((event) => event.entity === written)).toBe(true);
      } finally {
        await app.stop();
      }
    },
  );
});
