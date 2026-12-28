/** Configured-column cases shared by both D1 bindings. @module */
import { expect } from 'vitest';
import {
  CAPABILITIES,
  createFieldKeyring,
  httpStatusHintOf,
  UnknownPayloadFieldError,
} from '@setu-ts/common';
import type { ITenantDataStore } from '@setu-ts/common';
import {
  DatabasePlugin,
  DatabaseService,
  DatabaseTenantDataStore,
  FieldEncryptionConfigError,
  TenantColumnUnresolvedError,
} from '@setu-ts/database-plugin';
import type { DatabaseEncryptionOptions, IDatabaseService } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { D1Adapter } from '../src/index.ts';
import type { ID1Database } from '../src/index.ts';

const TABLE_COLUMNS = Symbol.for('setu.database.table-columns');
const METADATA = 'PRAGMA table_xinfo("configured_notes")';
const TABLE = 'configured_notes';

async function open(db: ID1Database, withColumn = true, rejectMetadataOnce = false) {
  await db.prepare(`DROP TABLE IF EXISTS "${TABLE}"`).run();
  if (withColumn) {
    await db.prepare(`CREATE TABLE "${TABLE}" (id TEXT PRIMARY KEY, title TEXT, Org TEXT)`).run();
    await db.prepare(`INSERT INTO "${TABLE}" VALUES ('one', 'title', 'a')`).run();
  }
  const statements: string[] = [];
  const batches: number[] = [];
  const binding: ID1Database = {
    prepare(sql) {
      statements.push(sql);
      if (sql === METADATA && rejectMetadataOnce) {
        rejectMetadataOnce = false;
        throw new Error('Metadata unavailable');
      }
      return db.prepare(sql);
    },
    batch(batch) {
      batches.push(batch.length);
      return db.batch(batch);
    },
  };
  const adapter = new D1Adapter(binding, { tables: { Note: { table: TABLE } } });
  await adapter.connect();
  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'custom',
  );
  return { adapter, service, statements, batches };
}

const tenantCalls: Readonly<Record<string, (store: ITenantDataStore) => Promise<unknown>>> = {
  findAll: (store) => store.findAll('a', 'Note'),
  find: (store) => store.find('a', 'Note', {}),
  findById: (store) => store.findById('a', 'Note', 'one'),
  create: (store) => store.create('a', 'Note', { id: 'new', title: 'new' }),
  update: (store) => store.update('a', 'Note', 'one', { title: 'new' }),
  delete: (store) => store.delete('a', 'Note', 'one'),
  updateWhere: (store) =>
    store.updateWhere!('a', 'Note', 'one', { title: 'title' }, { title: 'new' }),
  deleteWhere: (store) => store.deleteWhere!('a', 'Note', 'one', { title: 'title' }),
};

async function expectTenantFault(
  call: Promise<unknown>,
  column: string,
  spelling?: string,
): Promise<void> {
  const error = await call.catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(TenantColumnUnresolvedError);
  expect(httpStatusHintOf(error)).toBeUndefined();
  expect((error as Error).message).toContain('tenantColumn');
  expect((error as Error).message).toContain(`"${column}"`);
  if (spelling !== undefined) expect((error as Error).message).toContain(`"${spelling}"`);
}

export const D1_CONFIGURED_COLUMN_CASES: Readonly<
  Record<string, (db: ID1Database) => Promise<void>>
> = {
  'exposes the mapped column names on the shared symbol': async (db) => {
    const { adapter, statements } = await open(db);
    const reader = (
      adapter as unknown as {
        [TABLE_COLUMNS](entity: string): Promise<readonly string[]>;
      }
    )[TABLE_COLUMNS];
    expect(typeof reader).toBe('function');
    expect(await reader.call(adapter, 'Note')).toEqual(['id', 'title', 'Org']);
    expect(statements).toEqual([METADATA]);
  },

  ...Object.fromEntries(
    Object.entries(tenantCalls).map(([method, call]) => [
      `refuses a missing tenant column before ${method} in either scope`,
      async (db: ID1Database): Promise<void> => {
        const { service, statements, batches } = await open(db);
        const store = new DatabaseTenantDataStore(service, 'missing');
        await expectTenantFault(call(store), 'missing');
        expect(statements).toEqual([METADATA]);
        await service.transaction(async (work) => {
          await expectTenantFault(call(store.withUnitOfWork(work)), 'missing');
          expect(statements).toEqual([METADATA, METADATA]);
        });
        expect(batches).toEqual([]);
        expect(await db.prepare(`SELECT * FROM "${TABLE}"`).all()).toMatchObject({
          results: [{ id: 'one', title: 'title', Org: 'a' }],
        });
      },
    ]),
  ),

  'names the table spelling and accepts a column added after a miss': async (db) => {
    const { service, statements } = await open(db);
    const store = new DatabaseTenantDataStore(service, 'org');
    await expectTenantFault(store.findById('a', 'Note', 'one'), 'org', 'Org');
    const extra = new DatabaseTenantDataStore(service, 'orgExtra');
    await expectTenantFault(extra.findById('a', 'Note', 'one'), 'orgExtra');
    await db.prepare(`ALTER TABLE "${TABLE}" ADD COLUMN orgExtra TEXT`).run();
    await db.prepare(`UPDATE "${TABLE}" SET orgExtra = 'a'`).run();
    expect(await extra.findById('a', 'Note', 'one')).toMatchObject({ orgExtra: 'a' });
    expect(statements.filter((sql) => sql === METADATA)).toHaveLength(3);
  },

  'a missing table keeps its statement error and the next call checks again': async (db) => {
    const { service, statements } = await open(db, false);
    const store = new DatabaseTenantDataStore(service, 'Org');
    await expect(store.findById('a', 'Note', 'one')).rejects.toThrow(/no such table/i);
    await expect(store.findById('a', 'Note', 'one')).rejects.toThrow(/no such table/i);
    expect(statements.filter((sql) => sql === METADATA)).toHaveLength(2);
  },

  'a cold burst reads the columns at most once per call, and later calls not at all': async (
    db,
  ) => {
    const { service, statements } = await open(db);
    const store = new DatabaseTenantDataStore(service, 'Org');
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.findById(i === 0 ? 'a' : String(i), i % 2 === 0 ? 'Note' : TABLE, 'one'),
      ),
    );
    expect(replies[0]).toMatchObject({ Org: 'a' });
    expect(replies.slice(1)).toEqual(Array(7).fill(null));
    const reads = () => statements.filter((sql) => sql === METADATA).length;
    const cold = reads();
    expect(cold).toBeGreaterThan(0);
    expect(cold).toBeLessThanOrEqual(8);
    expect(statements[0]).toBe(METADATA);
    await store.findById('b', TABLE, 'one');
    expect(reads()).toBe(cold);
  },

  'a rejected metadata query leaves the read alone and the next call checks again': async (db) => {
    const { service, statements } = await open(db, true, true);
    const store = new DatabaseTenantDataStore(service, 'Org');
    expect(await store.findById('a', 'Note', 'one')).toMatchObject({ Org: 'a' });
    expect(await store.findById('a', 'Note', 'one')).toMatchObject({ Org: 'a' });
    expect(statements.filter((sql) => sql === METADATA)).toHaveLength(2);
  },

  'an application-chosen name still answers 400 with a valid tenant column': async (db) => {
    const { service } = await open(db);
    const store = new DatabaseTenantDataStore(service, 'Org');
    const error = await store
      .find('a', 'Note', { missing: 'x' })
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(UnknownPayloadFieldError);
    expect(httpStatusHintOf(error)?.status).toBe(400);
  },

  'a configured spelling is checked before checking create payload spelling': async (db) => {
    const { service, statements } = await open(db);
    const store = new DatabaseTenantDataStore(service, 'org');
    await expectTenantFault(store.create('a', 'Note', { id: 'new', Org: 'a' }), 'org', 'Org');
    expect(statements).toEqual([METADATA]);
  },

  'unconfigured repository writes issue no metadata query': async (db) => {
    const { service, statements } = await open(db);
    await service.getRepository('Note').create({ id: 'new', title: 'new' });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^INSERT INTO/);
  },

  ...Object.fromEntries(
    [
      ['tenantColumn', { tenantColumn: 'org', fields: { title: true } }],
      ['blindIndex.column', { fields: { title: { blindIndex: { column: 'missingIndex' } } } }],
    ].map(([option, config]) => [
      `checks the encryption ${String(option)} before a repository call`,
      async (db: ID1Database): Promise<void> => {
        const { adapter, statements, batches } = await open(db);
        const keyring = createFieldKeyring(crypto.subtle, {
          current: 'v1',
          keys: { v1: 'k1-secret-0123456789-0123456789-0123' },
          blindIndex: 'blind-secret-0123456789-0123456789-01',
        });
        const app = createApplication({
          plugins: [
            RuntimePlugin(),
            DatabasePlugin({
              type: 'custom',
              adapter,
              encryption: {
                keyring,
                entities: {
                  Note: {
                    ...(config as DatabaseEncryptionOptions['entities'][string]),
                    keyFields: ['id'],
                  },
                },
              },
            }),
          ],
        });
        await app.start();
        try {
          const service = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
          const error = await service
            .getRepository('Note')
            .findById('one')
            .catch((failure: unknown) => failure);
          expect(error).toBeInstanceOf(FieldEncryptionConfigError);
          expect(httpStatusHintOf(error)).toBeUndefined();
          expect((error as Error).message).toContain(String(option));
          if (option === 'tenantColumn') expect((error as Error).message).toContain('"Org"');
          await service.transaction(async (work) => {
            await expect(
              work.getRepository('Note').create({ id: 'new', title: 'new' }),
            ).rejects.toBeInstanceOf(FieldEncryptionConfigError);
          });
          expect(batches).toEqual([]);
          expect(statements).toEqual([METADATA, METADATA]);
        } finally {
          await app.stop();
        }
      },
    ]),
  ),
};
