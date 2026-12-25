/**
 * Conditional writes inside a memory-adapter transaction: the condition is
 * checked on the transaction's own view at the call, and against the stored
 * rows at the commit, where a changed row refuses the whole transaction.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { DuplicateKeyError, PrimaryKeyChangeError } from '@setu-ts/common';
import type { EntityKey, IAdapterTransaction, IDataSource } from '@setu-ts/common';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { SerializationConflictError, UnsupportedQueryFeatureError } from '../../src/errors.ts';
import { normalizeQuery } from '../../src/query/query-builder.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';

const all = (source: IDataSource): Promise<Record<string, unknown>[]> =>
  source.findAll(normalizeQuery());

interface Harness {
  readonly adapter: MemoryAdapter;
  /** Another request: writes straight to the stored rows. */
  readonly stored: IDataSource;
  readonly tx: IAdapterTransaction;
  readonly source: IDataSource;
}

const MINE = { id: 'n1', tenant_id: 'a', status: 'pending', body: 'mine' };
const THEIRS = { id: 'n1', tenant_id: 'b', status: 'pending', body: 'theirs' };

async function open(row: Record<string, unknown> = MINE): Promise<Harness> {
  const adapter = new MemoryAdapter();
  await adapter.connect();
  const stored = adapter.createDataSource('Note');
  await stored.create({ ...row });
  const tx = await adapter.beginTransaction();
  return { adapter, stored, tx, source: tx.createDataSource('Note') };
}

async function recreate(stored: IDataSource): Promise<void> {
  await stored.delete('n1');
  await stored.create({ ...THEIRS });
}

describe('memory transaction: conditional writes at the call', () => {
  it('match, miss and missing rows', async () => {
    const { stored, tx, source } = await open();
    expect(await source.updateWhere!('n1', { tenant_id: 'b' }, { body: 'x' })).toBeNull();
    expect(await source.updateWhere!('n2', { tenant_id: 'a' }, { body: 'x' })).toBeNull();
    expect(await source.deleteWhere!('n1', { tenant_id: 'b' })).toBe(false);
    expect(await source.deleteWhere!('n2', { tenant_id: 'a' })).toBe(false);
    expect(await source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' })).toEqual({
      ...MINE,
      body: 'new',
    });
    expect(await stored.findById('n1')).toEqual(MINE);
    await tx.commit();
    expect(await stored.findById('n1')).toEqual({ ...MINE, body: 'new' });
  });

  it('sees its created row, not one another request stored under the same key', async () => {
    const { stored, tx, source } = await open({ ...MINE, id: 'other' });
    await source.create({ ...MINE });
    await stored.create({ ...THEIRS });
    expect(await source.findById('n1')).toEqual(MINE);
    expect(await all(source)).toEqual([{ ...MINE, id: 'other' }, MINE]);
    expect(await source.updateWhere!('n1', { tenant_id: 'b' }, { body: 'x' })).toBeNull();
    expect(await source.deleteWhere!('n1', { tenant_id: 'b' })).toBe(false);
    expect(await source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' })).toEqual({
      ...MINE,
      body: 'new',
    });
    expect(await source.update('n1', { status: 'sent' })).toMatchObject({ tenant_id: 'a' });
    await stored.delete('n1');
    await tx.commit();
    expect(await stored.findById('n1')).toEqual({ ...MINE, body: 'new', status: 'sent' });
  });

  it('keeps rows apart whatever the type of the key', async () => {
    const bodies = async (source: IDataSource) => (await all(source)).map((row) => row.body);
    const keys: readonly (readonly [unknown, unknown, unknown])[] = [
      ['1', 1, '2'],
      [1n, 2n, 3n],
      [true, false, 'true'],
      [null, 'null', 0],
      [new Date(1000), new Date(1500), new Date(1750)],
      [new Date(1000), new Date(2000), new Date(1000)],
    ];
    for (const [first, second, third] of keys) {
      const { stored, tx, source } = await open({ id: first, body: 'first' });
      await stored.create({ id: second, body: 'second' });
      await source.create({ id: third, body: 'third' });
      expect(await bodies(source)).toEqual(['first', 'second', 'third']);
      await source.update(first as EntityKey, { body: 'updated' });
      expect(await bodies(source)).toEqual(['updated', 'second', 'third']);
      expect(await source.delete(second as EntityKey)).toBe(true);
      expect(await bodies(source)).toEqual(['updated', 'third']);
      await tx.commit();
      expect(await bodies(stored)).toEqual(['updated', 'third']);
    }
  });

  it('refuses the commit while another request holds a created key', async () => {
    const { stored, tx, source } = await open({ ...MINE, id: 'other' });
    await source.create({ ...MINE });
    await stored.create({ ...THEIRS });
    await source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' });
    await expect(tx.commit()).rejects.toBeInstanceOf(DuplicateKeyError);
    expect(await stored.findById('n1')).toEqual(THEIRS);
  });

  it('refuses a malformed condition and a changed primary key', async () => {
    const { tx, source } = await open();
    await expect(source.updateWhere!('n1', {}, { body: 'x' })).rejects.toBeInstanceOf(
      UnsupportedQueryFeatureError,
    );
    await expect(source.deleteWhere!('n1', {})).rejects.toBeInstanceOf(
      UnsupportedQueryFeatureError,
    );
    await expect(
      source.updateWhere!('n1', { tenant_id: 'a' }, { id: 'n2' }),
    ).rejects.toBeInstanceOf(PrimaryKeyChangeError);
    await tx.rollback();
  });

  it("sees the transaction's own writes, created rows included", async () => {
    const { stored, tx, source } = await open({ id: 'n1', version: 1 });
    expect(await source.updateWhere!('n1', { version: 1 }, { version: 2 })).not.toBeNull();
    expect(await source.updateWhere!('n1', { version: 1 }, { version: 9 })).toBeNull();
    expect(await source.updateWhere!('n1', { version: 2 }, { version: 3 })).not.toBeNull();
    await source.create({ id: 'n2', version: 1 });
    expect(await source.updateWhere!('n2', { version: 1 }, { version: 2 })).not.toBeNull();
    await source.create({ id: 'n3', version: 1 });
    expect(await source.deleteWhere!('n3', { version: 1 })).toBe(true);
    await tx.commit();
    expect(await all(stored)).toEqual([
      { id: 'n1', version: 3 },
      { id: 'n2', version: 2 },
    ]);
  });
});

type Write = (source: IDataSource) => Promise<unknown>;

/** Every way to write `n1` under a condition; each must lose to a row re-created after it. */
const WRITES: Readonly<Record<string, Write>> = {
  updateWhere: (source) => source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' }),
  deleteWhere: (source) => source.deleteWhere!('n1', { tenant_id: 'a' }),
  'updateWhere, then a plain update': async (source) => {
    await source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' });
    await source.update('n1', { status: 'used' });
  },
  'updateWhere, then a plain delete': async (source) => {
    await source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' });
    await source.delete('n1');
  },
  'a plain update, then updateWhere': async (source) => {
    await source.update('n1', { status: 'used' });
    await source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' });
  },
  'a full-row update that repeats the condition, then updateWhere': async (source) => {
    await source.update('n1', { ...MINE, body: 'draft' });
    await source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' });
  },
  'a full-row update that repeats the condition, then deleteWhere': async (source) => {
    await source.update('n1', { ...MINE, body: 'draft' });
    await source.deleteWhere!('n1', { tenant_id: 'a' });
  },
};

describe('memory transaction: conditional writes at the commit', () => {
  for (const [name, write] of Object.entries(WRITES)) {
    it(`${name}: a row re-created for another tenant refuses the whole commit`, async () => {
      const { adapter, stored, tx, source } = await open();
      await tx.createDataSource('Audit').create({ id: 'e1' });
      await write(source);
      await recreate(stored);
      await expect(tx.commit()).rejects.toBeInstanceOf(SerializationConflictError);
      expect(await all(stored)).toEqual([THEIRS]);
      expect(await all(adapter.createDataSource('Audit'))).toEqual([]);
      // The refused transaction is over: a second commit writes nothing.
      expect(() => tx.commit()).toThrow('already finalized');
      expect(await all(stored)).toEqual([THEIRS]);
    });

    it(`${name}: a row deleted meanwhile refuses the commit`, async () => {
      const { stored, tx, source } = await open();
      await write(source);
      await stored.delete('n1');
      await expect(tx.commit()).rejects.toBeInstanceOf(SerializationConflictError);
      expect(await all(stored)).toEqual([]);
    });
  }

  // The other request commits BETWEEN the calls: the last call sees a stored row that is
  // no longer the one the transaction began with.
  const LATER: Readonly<Record<string, readonly [Write, Write]>> = {
    'a full-row update, then updateWhere': [
      (source) => source.update('n1', { ...MINE, body: 'draft' }),
      (source) => source.updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' }),
    ],
    'a full-row update, then deleteWhere': [
      (source) => source.update('n1', { ...MINE, body: 'draft' }),
      (source) => source.deleteWhere!('n1', { tenant_id: 'a' }),
    ],
    'updateWhere twice': [
      (source) => source.updateWhere!('n1', { tenant_id: 'a' }, { tenant_id: 'b', body: 'moved' }),
      (source) => source.updateWhere!('n1', { tenant_id: 'b' }, { body: 'new' }),
    ],
    'updateWhere, then deleteWhere on the value it wrote': [
      (source) => source.updateWhere!('n1', { tenant_id: 'a' }, { tenant_id: 'b' }),
      (source) => source.deleteWhere!('n1', { tenant_id: 'b' }),
    ],
  };
  for (const [name, [before, after]] of Object.entries(LATER)) {
    it(`${name}: a row re-created between the two calls refuses the commit`, async () => {
      const { stored, tx, source } = await open();
      await before(source);
      await recreate(stored);
      expect(await after(source)).toBeTruthy();
      await expect(tx.commit()).rejects.toBeInstanceOf(SerializationConflictError);
      expect(await all(stored)).toEqual([THEIRS]);
    });
  }

  it('refuses a condition on its own plain write when the row changed or is gone', async () => {
    for (const meanwhile of [
      (stored: IDataSource) => stored.delete('n1'),
      (stored: IDataSource) => stored.update('n1', { status: 'used' }),
    ]) {
      const { stored, tx, source } = await open({ id: 'n1', status: 'pending' });
      await source.update('n1', { status: 'held' });
      expect(await source.updateWhere!('n1', { status: 'held' }, { status: 'done' })).toBeTruthy();
      await meanwhile(stored);
      const left = await all(stored);
      await expect(tx.commit()).rejects.toBeInstanceOf(SerializationConflictError);
      expect(await all(stored)).toEqual(left);
    }
  });

  it('commits a condition on its own write over a column that held NaN', async () => {
    const { stored, tx, source } = await open({ id: 'n1', score: Number.NaN });
    await source.update('n1', { score: 1 });
    await source.updateWhere!('n1', { score: 1 }, { score: 2 });
    await tx.commit();
    expect(await stored.findById('n1')).toEqual({ id: 'n1', score: 2 });
  });

  it('refuses a second versioned write after another request took the version', async () => {
    const { stored, tx, source } = await open({ id: 'n1', version: 1, balance: 100 });
    await source.updateWhere!('n1', { version: 1 }, { version: 2, balance: 90 });
    await stored.updateWhere!('n1', { version: 1 }, { version: 2, balance: 50 });
    await source.updateWhere!('n1', { version: 2 }, { version: 3 });
    await expect(tx.commit()).rejects.toBeInstanceOf(SerializationConflictError);
    expect(await stored.findById('n1')).toEqual({ id: 'n1', version: 2, balance: 50 });
  });

  it('keeps the key of each write when the caller reuses its key object', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const stored = adapter.createDataSource('Seat', ['row', 'no']);
    for (const no of [1, 2, 3]) await stored.create({ row: 'A', no, holder: 'a' });
    const tx = await adapter.beginTransaction();
    const seats = tx.createDataSource('Seat');
    const key = { row: 'A', no: 1 };
    await seats.updateWhere!(key, { holder: 'a' }, { holder: 'b' });
    key.no = 2;
    await seats.deleteWhere!(key, { holder: 'a' });
    key.no = 3;
    await tx.commit();
    expect(await all(stored)).toEqual([
      { row: 'A', no: 1, holder: 'b' },
      { row: 'A', no: 3, holder: 'a' },
    ]);
  });

  it('lets only one of two transactions consume a one-time row', async () => {
    const { adapter, stored, tx, source } = await open();
    const other = await adapter.beginTransaction();
    for (const each of [source, other.createDataSource('Note')]) {
      await each.update('n1', { ...MINE });
      expect(
        await each.updateWhere!('n1', { status: 'pending' }, { status: 'used' }),
      ).toMatchObject({ status: 'used' });
    }
    await tx.commit();
    await expect(other.commit()).rejects.toBeInstanceOf(SerializationConflictError);
    expect(await stored.findById('n1')).toEqual({ ...MINE, status: 'used' });
  });

  it('checks a composite key', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const stored = adapter.createDataSource('Seat', ['row', 'no']);
    await stored.create({ row: 'A', no: 1, holder: 'a' });
    await stored.create({ row: 'A', no: 2, holder: 'a' });
    const tx = await adapter.beginTransaction();
    const id: EntityKey = { row: 'A', no: 1 };
    await tx.createDataSource('Seat').updateWhere!(id, { holder: 'a' }, { note: 'new' });
    await stored.update(id, { holder: 'b' });
    await expect(tx.commit()).rejects.toBeInstanceOf(SerializationConflictError);
    expect(await stored.findById(id)).toEqual({ row: 'A', no: 1, holder: 'b' });
  });

  it("keeps another request's change of a column the transaction did not write", async () => {
    const { stored, tx, source } = await open();
    await source.update('n1', { body: 'new' });
    await stored.update('n1', { status: 'read' });
    await tx.commit();
    expect(await stored.findById('n1')).toEqual({ ...MINE, body: 'new', status: 'read' });
  });

  it('frees the serializable slot of a refused commit', async () => {
    const { adapter, stored, tx: first } = await open();
    await first.rollback();
    const tx = await adapter.beginTransaction({ isolation: 'serializable' });
    await tx.createDataSource('Note').updateWhere!('n1', { tenant_id: 'a' }, { body: 'new' });
    await recreate(stored);
    await expect(tx.commit()).rejects.toBeInstanceOf(SerializationConflictError);
    const next = await adapter.beginTransaction({ isolation: 'serializable' });
    await next.rollback();
  });
});

describe('memory transaction: the tenant store in a unit of work', () => {
  it("never writes a row that became another tenant's before the commit", async () => {
    const { adapter, stored, tx } = await open();
    await tx.rollback();
    const service = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'memory',
    );
    const store = new DatabaseTenantDataStore(service);
    for (const write of ['update', 'delete'] as const) {
      await recreate(stored);
      await stored.update('n1', { tenant_id: 'a' });
      const work = service.transaction(async (uow) => {
        const bound = store.withUnitOfWork(uow);
        if (write === 'update') await bound.update('a', 'Note', 'n1', { body: 'new' });
        else expect(await bound.delete('a', 'Note', 'n1')).toBe(true);
        await recreate(stored);
      });
      await expect(work).rejects.toBeInstanceOf(SerializationConflictError);
      expect(await all(stored)).toEqual([THEIRS]);
    }
  });
});
