/**
 * Per-entity database features against every spelling D1 sends to one table.
 * SQLite ignores ASCII case in table names, and an entity mapped through
 * `tables` also reaches its table under the table's own name, so field
 * encryption and data-change hooks configured for one spelling must apply to
 * writes through every other. Runs the REAL `DatabasePlugin` over a real
 * SQLite database (`node:sqlite`).
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES, createFieldKeyring } from '@setu-ts/common';
import type { DataChangeEvent, IApplication, IDataChangeSource } from '@setu-ts/common';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import type { DatabasePluginOptions, IDatabaseService } from '@setu-ts/database-plugin';

import { D1Adapter } from '../../src/index.ts';
import { SqliteD1 } from '../d1-fakes.ts';

const KEY = 'k1-secret-0123456789-0123456789-0123';
const BLIND = 'blind-secret-0123456789-0123456789-01';
const SECRET = 'plaintext-title-canary';

/**
 * One table reached by several entity names: `[listed, written, mapped]`,
 * where `mapped` says whether the adapter maps `Post` to the `posts` table.
 * The first row is the same-spelling control, which passes without the fix.
 */
const SPELLINGS: ReadonlyArray<readonly [listed: string, written: string, mapped: boolean]> = [
  ['Post', 'Post', false],
  ['Post', 'post', false],
  ['post', 'POST', false],
  ['Post', 'posts', true],
  ['Post', 'POSTS', true],
];

async function boot(
  mapped: boolean,
  extra: Partial<DatabasePluginOptions>,
): Promise<{ app: IApplication; db: IDatabaseService; d1: SqliteD1; table: string }> {
  const table = mapped ? 'posts' : 'Post';
  // `title_biv` is the blind-index column the encryption rows below fill.
  const d1 = new SqliteD1(
    `CREATE TABLE ${table} (id TEXT PRIMARY KEY, title TEXT, title_biv TEXT)`,
  );
  const adapter = new D1Adapter(d1, mapped ? { tables: { Post: { table: 'posts' } } } : {});
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({ type: 'custom', adapter, ...extra } as DatabasePluginOptions),
    ],
  });
  await app.start();
  return { app, db: app.services.get<IDatabaseService>(CAPABILITIES.DATABASE), d1, table };
}

describe('D1 per-entity features on every spelling of one table', () => {
  it.each(SPELLINGS)(
    'encrypts fields of an entity listed as %s when written through %s (mapped: %s)',
    async (listed, written, mapped) => {
      const { app, db, d1, table } = await boot(mapped, {
        encryption: {
          entities: { [listed]: { keyFields: ['id'], fields: { title: true } } },
          keyring: createFieldKeyring(globalThis.crypto.subtle, {
            current: 'v1',
            keys: { v1: KEY },
            blindIndex: BLIND,
          }),
        },
      });
      try {
        await db
          .getRepository<Record<string, unknown>>(written)
          .create({ id: 'p1', title: SECRET });
        const stored = await d1
          .prepare(`SELECT title FROM ${table} WHERE id = ?`)
          .bind('p1')
          .first<{ title: string }>();
        expect(stored).not.toBeNull();
        expect(stored!.title).not.toBe(SECRET);
      } finally {
        await app.stop();
      }
    },
  );

  it.each(SPELLINGS)(
    'delivers data-change events for an entity listed as %s when written through %s (mapped: %s)',
    async (listed, written, mapped) => {
      const { app, db } = await boot(mapped, {});
      try {
        const events: DataChangeEvent[] = [];
        app.services
          .get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES)
          .subscribe({ entities: [listed] }, (event) => {
            events.push(event);
            return Promise.resolve();
          });
        await db.getRepository<Record<string, unknown>>(written).create({ id: 'p1', title: 'a' });
        expect(events.map((event) => event.operation)).toEqual(['create']);
      } finally {
        await app.stop();
      }
    },
  );

  it.each(SPELLINGS)(
    'finds a blind-indexed row written through %s with a findAll through %s (mapped: %s)',
    async (listed, written, mapped) => {
      const { app, db, d1, table } = await boot(mapped, {
        encryption: {
          entities: {
            [listed]: {
              keyFields: ['id'],
              fields: { title: { blindIndex: { column: 'title_biv' } } },
            },
          },
          keyring: createFieldKeyring(globalThis.crypto.subtle, {
            current: 'v1',
            keys: { v1: KEY },
            blindIndex: BLIND,
          }),
        },
      });
      try {
        await db
          .getRepository<Record<string, unknown>>(written)
          .create({ id: 'p1', title: SECRET });
        // The raw store holds ciphertext and the blind-index column.
        const stored = await d1
          .prepare(`SELECT title, title_biv FROM ${table} WHERE id = ?`)
          .bind('p1')
          .first<{ title: string; title_biv: string }>();
        expect(stored).not.toBeNull();
        expect(stored!.title).not.toBe(SECRET);
        expect(stored!.title_biv).toBeTruthy();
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

  it.each(SPELLINGS)(
    'delivers create, update with before, and delete outside db.transaction for %s listed, %s written (mapped: %s)',
    async (listed, written, mapped) => {
      const { app, db } = await boot(mapped, {});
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
    'delivers create, update with before, and delete inside db.transaction for %s listed, %s written (mapped: %s)',
    async (listed, written, mapped) => {
      const { app, db } = await boot(mapped, {});
      try {
        const events: DataChangeEvent[] = [];
        app.services
          .get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES)
          .subscribe({ entities: [listed], before: true }, (event) => {
            events.push(event);
            return Promise.resolve();
          });
        // The SCOPED write path: every write through its unit of work. One
        // transaction per operation — D1's deferred-write transaction reads
        // COMMITTED state only, so an update cannot see a row its own
        // transaction created.
        await db.transaction(async (uow) => {
          await uow
            .getRepository<Record<string, unknown>>(written)
            .create({ id: 'p1', title: 'a' });
        });
        await db.transaction(async (uow) => {
          await uow.getRepository<Record<string, unknown>>(written).update('p1', { title: 'b' });
        });
        await db.transaction(async (uow) => {
          await uow.getRepository<Record<string, unknown>>(written).delete('p1');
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
