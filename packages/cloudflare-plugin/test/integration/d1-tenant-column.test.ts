/**
 * The tenant store of `@setu-ts/database-plugin` over a D1 table: a tenant column
 * the table lacks is the configuration's fault, a field of the caller is the
 * caller's. Runs the real plugin over `node:sqlite`.
 *
 * @module
 */
import { CAPABILITIES, httpStatusHintOf, UnknownPayloadFieldError } from '@setu-ts/common';
import type { IApplication } from '@setu-ts/common';
import {
  DatabasePlugin,
  DatabaseTenantDataStore,
  TenantColumnUnresolvedError,
} from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { describe, expect, it } from 'vitest';

import { D1Adapter } from '../../src/index.ts';
import { SqliteD1 } from '../d1-fakes.ts';

async function withStore(
  tenantColumn: string,
  run: (store: DatabaseTenantDataStore, db: IDatabaseService) => Promise<void>,
): Promise<void> {
  const d1 = new SqliteD1('CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, tenant TEXT)');
  await d1.prepare("INSERT INTO notes VALUES ('n1', 'one', 't1'), ('n2', 'two', 't2')").run();
  const adapter = new D1Adapter(d1, { tables: { Note: { table: 'notes' } } });
  const app: IApplication = createApplication({
    plugins: [RuntimePlugin(), DatabasePlugin({ type: 'custom', adapter })],
  });
  await app.start();
  try {
    const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    await run(new DatabaseTenantDataStore(db, tenantColumn), db);
  } finally {
    await app.stop();
  }
}

const failure = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    (value) => ({ answered: value }),
    (error: unknown) => error,
  );

type Call = (
  store: Pick<
    DatabaseTenantDataStore,
    'findAll' | 'findById' | 'find' | 'create' | 'update' | 'delete' | 'updateWhere' | 'deleteWhere'
  >,
) => Promise<unknown>;

/** Every call of the store in the column arm. */
const CALLS: Readonly<Record<string, Call>> = {
  findAll: (store) => store.findAll('t1', 'Note'),
  findById: (store) => store.findById('t1', 'Note', 'n1'),
  find: (store) => store.find('t1', 'Note', { title: 'one' }),
  create: (store) => store.create('t1', 'Note', { id: 'n3', title: 'three' }),
  update: (store) => store.update('t1', 'Note', 'n1', { title: 'new' }),
  delete: (store) => store.delete('t1', 'Note', 'n1'),
  updateWhere: (store) => store.updateWhere('t1', 'Note', 'n1', { title: 'one' }, { title: 'new' }),
  deleteWhere: (store) => store.deleteWhere('t1', 'Note', 'n1', { title: 'one' }),
};

const titles = async (db: IDatabaseService): Promise<unknown[]> =>
  (await db.getRepository<{ id: string; title: string }>('Note').findAll()).map((row) => row.title);

describe('the tenant column on D1', () => {
  // `tenant-id` is a name no column can have.
  for (const column of ['tenantId', 'tenant-id']) {
    it.each(Object.entries(CALLS))(
      `answers ${column}, which the table lacks, as a configuration error in %s`,
      async (_name, call) => {
        await withStore(column, async (store, db) => {
          const error = await failure(call(store));
          expect(error).toBeInstanceOf(TenantColumnUnresolvedError);
          expect((error as Error).message).toContain(`tenant column "${column}"`);
          expect((error as Error).cause).toBeInstanceOf(UnknownPayloadFieldError);
          expect(httpStatusHintOf(error)).toBeUndefined();
          expect(await titles(db)).toEqual(['one', 'two']);
        });
      },
    );
  }

  it('answers no row for a key that finds none, and for a row without a tenant', async () => {
    await withStore('tenantId', async (store) => {
      expect(await store.findById('t1', 'Note', 'absent')).toBeNull();
    });
    await withStore('tenant', async (store, db) => {
      await db.getRepository('Note').create({ id: 'n4', title: 'four' });
      expect(await store.findById('t1', 'Note', 'n4')).toBeNull();
      expect(await store.findById('t1', 'Note', 'n2')).toBeNull();
    });
  });

  it('does so for a read in a unit of work', async () => {
    await withStore('tenantId', async (store, db) => {
      const error = await failure(
        db.transaction((unitOfWork) => store.withUnitOfWork(unitOfWork).findAll('t1', 'Note')),
      );
      expect(error).toBeInstanceOf(TenantColumnUnresolvedError);
      const write = await failure(
        db.transaction((unitOfWork) =>
          store.withUnitOfWork(unitOfWork).update('t1', 'Note', 'n1', { title: 'new' }),
        ),
      );
      expect(write).toBeInstanceOf(TenantColumnUnresolvedError);
    });
  });

  it('leaves an unknown field of the caller a 400', async () => {
    await withStore('tenant', async (store, db) => {
      for (const field of ['nope', 'tenantId', 'no-column']) {
        for (const run of [
          store.find('t1', 'Note', { [field]: 'x' }),
          store.create('t1', 'Note', { id: 'n3', [field]: 'x' }),
          store.update('t1', 'Note', 'n1', { [field]: 'x' }),
          store.updateWhere('t1', 'Note', 'n1', { [field]: 'x' }, { title: 'new' }),
          store.updateWhere('t1', 'Note', 'n1', { title: 'one' }, { [field]: 'x' }),
          store.deleteWhere('t1', 'Note', 'n1', { [field]: 'x' }),
        ]) {
          const error = await failure(run);
          expect(error).toBeInstanceOf(UnknownPayloadFieldError);
          expect(httpStatusHintOf(error)?.status).toBe(400);
        }
      }
      expect(await titles(db)).toEqual(['one', 'two']);
      expect(await store.findAll('t1', 'Note')).toEqual([{ id: 'n1', title: 'one', tenant: 't1' }]);
      expect(await store.update('t1', 'Note', 'n1', { title: 'new' })).toMatchObject({
        title: 'new',
      });
      expect(await store.delete('t1', 'Note', 'n2')).toBe(false);
      expect(await store.delete('t1', 'Note', 'n1')).toBe(true);
    });
  });
});
