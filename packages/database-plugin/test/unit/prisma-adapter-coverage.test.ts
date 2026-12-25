/**
 * Coverage tests for PrismaAdapter real CRUD data-source paths.
 *
 * Exercises create→findById read-back, findAll, update→read-back,
 * delete→findById-null, P2025 handling, count, and transaction bridge
 * commit/rollback with data persistence.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EntityNotFoundError } from '@setu-ts/common';
import { createPrismaDataSource, PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { createFakePrismaClient } from '../fixtures/fake-prisma-client.ts';
import type { RecordedCall } from '../fixtures/fake-prisma-client.ts';
import type { IAdapterTransaction } from '@setu-ts/common';
import type { DataSource } from '../../src/repositories/base-repository.ts';
import { normalizeQuery } from '../../src/query/query-builder.ts';
import type { NormalizedQuery } from '../../src/query/query-builder.ts';

describe('PrismaAdapter — CRUD data-source coverage', () => {
  let fakeClient: ReturnType<typeof createFakePrismaClient>;
  let adapter: PrismaAdapter;

  beforeEach(() => {
    fakeClient = createFakePrismaClient();
    adapter = new PrismaAdapter({ prismaClient: fakeClient });
  });

  describe('createPrismaDataSource CRUD read-back', () => {
    let ds: DataSource;

    beforeEach(async () => {
      await adapter.connect();
      ds = createPrismaDataSource(fakeClient, 'User');
    });

    it('create() then findById() returns the created row', async () => {
      const created = await ds.create({ id: '100', name: 'Alice' });
      expect(created.name).toBe('Alice');

      const found = await ds.findById('100');
      expect(found).not.toBeNull();
      expect(found!.name).toBe('Alice');
    });

    it('findAll() returns rows after inserts', async () => {
      await ds.create({ id: '101', name: 'A' });
      await ds.create({ id: '102', name: 'B' });

      const q: NormalizedQuery = normalizeQuery();
      const all = await ds.findAll(q);
      expect(all.length).toBeGreaterThanOrEqual(2);
      const names = all.map((r) => r.name as string);
      expect(names).toContain('A');
      expect(names).toContain('B');
    });

    it('update() then findById() returns changed field', async () => {
      await ds.create({ id: '103', name: 'Original' });
      const updated = await ds.update('103', { name: 'Updated' });
      expect(updated.name).toBe('Updated');

      const found = await ds.findById('103');
      expect(found).not.toBeNull();
      expect(found!.name).toBe('Updated');
    });

    it('delete() then findById() returns null', async () => {
      await ds.create({ id: '104', name: 'To Delete' });
      const deleted = await ds.delete('104');
      expect(deleted).toBe(true);

      const found = await ds.findById('104');
      expect(found).toBeNull();
    });

    it('delete() returns false for P2025 (not found)', async () => {
      const deleted = await ds.delete('999');
      expect(deleted).toBe(false);
    });

    it('update() throws descriptive error for P2025 (not found)', async () => {
      await expect(ds.update('999', { name: 'X' })).rejects.toThrow(
        "The 'User' record does not exist.",
      );
    });

    it('count() returns correct count', async () => {
      await ds.create({ id: '105', name: 'X' });
      await ds.create({ id: '106', name: 'Y' });

      const total = await ds.count({});
      expect(total).toBeGreaterThanOrEqual(2);

      const filtered = await ds.count({ name: 'X' });
      expect(filtered).toBe(1);
    });

    it('findAll() with limit/offset/select', async () => {
      await ds.create({ id: '107', name: 'A', email: 'a@b.c' });
      await ds.create({ id: '108', name: 'B', email: 'b@b.c' });
      await ds.create({ id: '109', name: 'C', email: 'c@b.c' });

      const pagedQ = normalizeQuery({ offset: 1, limit: 1 });
      const paged = await ds.findAll(pagedQ);
      expect(paged.length).toBe(1);

      const projQ = normalizeQuery({ select: ['name'] });
      const projected = await ds.findAll(projQ);
      for (const row of projected) {
        expect(row).not.toHaveProperty('email');
        expect(row).toHaveProperty('name');
      }
    });
  });

  describe('transaction bridge commit read-back', () => {
    it('data created in tx is visible after commit', async () => {
      await adapter.connect();
      const txn = await adapter.beginTransaction();
      const adapterTxn = txn as IAdapterTransaction;
      const txDs = adapterTxn.createDataSource('User');

      await txDs.create({ id: 'tx1', name: 'InTx' });
      await txn.commit();

      // Read back through main client
      const mainDs = createPrismaDataSource(fakeClient, 'User');
      const found = await mainDs.findById('tx1');
      expect(found).not.toBeNull();
      expect(found!.name).toBe('InTx');
    });
  });

  describe('transaction bridge rollback', () => {
    it('rollback resolves without error', async () => {
      await adapter.connect();
      const txn = await adapter.beginTransaction();
      await txn.rollback();
      // Rollback completed without throwing — the two-deferred bridge works.
    });
  });

  describe('rawQuery not-connected', () => {
    it('throws when adapter is not connected', () => {
      expect(() => adapter.rawQuery('SELECT 1')).toThrow('not connected');
    });
  });

  describe('createDataSourceForEntity not-connected', () => {
    it('throws when adapter is not connected', () => {
      expect(() => adapter.createDataSourceForEntity('User')).toThrow('not connected');
    });
  });

  describe('validateClient rejection', () => {
    it('rejects client missing $connect', async () => {
      const bad = { $disconnect: () => {}, $transaction: () => {} };
      const a = new PrismaAdapter({ prismaClient: bad });
      await expect(a.connect()).rejects.toThrow('missing');
    });

    it('rejects client missing $disconnect', async () => {
      const bad = { $connect: () => {}, $transaction: () => {} };
      const a = new PrismaAdapter({ prismaClient: bad });
      await expect(a.connect()).rejects.toThrow('missing');
    });

    it('rejects client missing $transaction', async () => {
      const bad = { $connect: () => {}, $disconnect: () => {} };
      const a = new PrismaAdapter({ prismaClient: bad });
      await expect(a.connect()).rejects.toThrow('missing');
    });
  });

  describe('disconnect branches', () => {
    it('disconnect when not connected does not throw', async () => {
      await adapter.disconnect();
    });

    it('disconnect when connected works', async () => {
      await adapter.connect();
      await adapter.disconnect();
      expect(adapter.isReady()).toBe(false);
    });
  });

  describe('beginTransaction not-connected', () => {
    it('throws when adapter is not connected', async () => {
      await expect(adapter.beginTransaction()).rejects.toThrow('not connected');
    });
  });

  describe('createDataSourceForEntity connected', () => {
    it('returns a DataSource after connect', async () => {
      await adapter.connect();
      const ds = adapter.createDataSourceForEntity('User');
      expect(ds).toBeDefined();
      expect(typeof ds.findById).toBe('function');
    });
  });

  describe('createPrismaDataSource missing model', () => {
    it('throws when model does not exist on client', async () => {
      await adapter.connect();
      // Fake client has no model 'NonExistent'
      expect(() => createPrismaDataSource(fakeClient, 'NonExistent')).toThrow(
        "no model 'NonExistent'",
      );
    });
  });

  describe('data-source update failures', () => {
    const failingUpdate = (error: unknown, findUnique: () => Promise<unknown>) =>
      createPrismaDataSource(
        { user: { update: () => Promise.reject(error), findUnique } } as unknown as Parameters<
          typeof createPrismaDataSource
        >[0],
        'User',
      ).update('1', { name: 'X' });
    const p2025 = Object.assign(new Error('a required record was not found'), { code: 'P2025' });

    it('rethrows every other error without a second read', async () => {
      const read = vi.fn(() => Promise.resolve(null));
      for (const error of [Object.assign(new Error('x'), { code: 'P2039' }), null, 'text']) {
        await expect(failingUpdate(error, read)).rejects.toBe(error);
      }
      expect(read).not.toHaveBeenCalled();
    });

    it('rethrows P2025 when the row is there, or when the second read fails', async () => {
      await expect(failingUpdate(p2025, () => Promise.resolve({ id: '1' }))).rejects.toBe(p2025);
      await expect(
        failingUpdate(p2025, () => Promise.reject(new Error('connection lost'))),
      ).rejects.toBe(p2025);
      await expect(failingUpdate(p2025, () => Promise.resolve(null))).rejects.toBeInstanceOf(
        EntityNotFoundError,
      );
    });
  });

  describe('data-source delete branches', () => {
    it('returns true for existing entity', async () => {
      const ds = createPrismaDataSource(fakeClient, 'User');
      await ds.create({ id: 'del1', name: 'A' });
      expect(await ds.delete('del1')).toBe(true);
    });
  });

  describe('resolveClient generated-client requirement', () => {
    it('throws descriptive error when no client is injected', async () => {
      const noClient = new PrismaAdapter({
        url: 'postgresql://localhost/test',
      } as import('../../src/interfaces/index.ts').PrismaAdapterOptions);
      await expect(noClient.connect()).rejects.toThrow('requires options.prismaClient');
    });
  });
});

describe('PrismaAdapter reachability probe (M95b §3.5)', () => {
  const rawCalls = (client: ReturnType<typeof createFakePrismaClient>): RecordedCall[] =>
    client.recordedCalls.filter((call) => call.model === '_queryRawUnsafe');

  it('answers true when the SELECT 1 round trip succeeds, through the same funnel as rawQuery', async () => {
    // The probe the release notes advertise as shipped. It goes through the
    // client's `$queryRawUnsafe`, which is what `rawQuery` uses, so the probe
    // cannot diverge from the query path.
    const client = createFakePrismaClient();
    const adapter = new PrismaAdapter({ prismaClient: client });
    await adapter.connect();

    expect(await adapter.isHealthy()).toBe(true);
    const raw = rawCalls(client);
    expect(raw.length).toBe(1);
    expect(raw[0].args.sql).toBe('SELECT 1');
  });

  it('answers false when the round trip is refused, so an outage reads as a fact', async () => {
    const client = createFakePrismaClient();
    (client as unknown as { $queryRawUnsafe: () => Promise<unknown[]> }).$queryRawUnsafe = () =>
      Promise.reject(new Error('ECONNREFUSED'));
    const adapter = new PrismaAdapter({ prismaClient: client });
    await adapter.connect();

    expect(await adapter.isHealthy()).toBe(false);
  });

  it('answers false before connect, without reaching the client', async () => {
    const client = createFakePrismaClient();
    const adapter = new PrismaAdapter({ prismaClient: client });
    expect(await adapter.isHealthy()).toBe(false);
    expect(rawCalls(client)).toHaveLength(0);
  });
});
