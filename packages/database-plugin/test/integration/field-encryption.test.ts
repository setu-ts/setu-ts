/**
 * Field encryption through `DatabasePlugin` on a real kernel: a repository
 * writes and reads back plaintext while the store holds ciphertext, read
 * through a second, unencrypted `DatabaseService` on the same adapter; a unit
 * of work, a versioned write, the tenant data store and a key rotation go
 * through the same layer; a missing keyring fails start by name.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { IFieldKeyring, IPlugin } from '@setu-ts/common';
import { CAPABILITIES, createFieldKeyring } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import {
  DatabasePlugin,
  DatabaseService,
  DatabaseTenantDataStore,
  updateVersioned,
} from '../../src/index.ts';
import type { DatabaseEncryptionOptions, IDatabaseService } from '../../src/index.ts';

const subtle = globalThis.crypto.subtle;
const K1 = 'k1-secret-0123456789-0123456789-0123';
const K2 = 'k2-secret-0123456789-0123456789-0123';
const BLIND = 'blind-secret-0123456789-0123456789-01';

const ENTITIES: DatabaseEncryptionOptions['entities'] = {
  identityDocuments: {
    tenantColumn: 'tenantId',
    fields: {
      documentNumber: {
        blindIndex: { column: 'documentNumberIndex', normalize: (v) => String(v).toUpperCase() },
      },
      fullName: true,
      dateOfBirth: true,
    },
  },
};

function keyring(current = 'v1', keys: Record<string, string> = { v1: K1 }): IFieldKeyring {
  return createFieldKeyring(subtle, { current, keys, blindIndex: BLIND });
}

async function makeApp(adapter: MemoryAdapter, ring: IFieldKeyring) {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({
        type: 'custom',
        adapter,
        encryption: { entities: ENTITIES, keyring: ring },
      }),
    ],
  });
  await app.start();
  return { app, db: app.services.get<IDatabaseService>(CAPABILITIES.DATABASE) };
}

/** An unencrypted view of the same store. */
function rawView(adapter: MemoryAdapter): IDatabaseService {
  return new DatabaseService(adapter, (entity) => adapter.createDataSource(entity), 'memory');
}

describe('DatabasePlugin field encryption', () => {
  it('should write ciphertext, read plaintext, and find by the blind index', async () => {
    const adapter = new MemoryAdapter();
    const { app, db } = await makeApp(adapter, keyring());
    try {
      const repo = db.getRepository<Record<string, unknown>>('identityDocuments');
      const created = await repo.create({
        id: 'd1',
        tenantId: 't1',
        documentNumber: 'c01x00t47',
        fullName: 'Erika Mustermann',
        dateOfBirth: '1964-08-12',
        version: 0,
      });
      expect(created).toMatchObject({ documentNumber: 'c01x00t47', fullName: 'Erika Mustermann' });
      expect(created).not.toHaveProperty('documentNumberIndex');

      const stored = (await rawView(adapter)
        .getRepository<Record<string, unknown>>('identityDocuments')
        .findById('d1'))!;
      for (const field of ['documentNumber', 'fullName', 'dateOfBirth']) {
        expect(stored[field]).toMatch(/^sfe1:v1:/);
      }
      expect(JSON.stringify(stored)).not.toMatch(/Erika|C01X00T47|c01x00t47|1964/);

      expect(await repo.findById('d1')).toMatchObject({ fullName: 'Erika Mustermann' });
      // The blind index normalizes, so a lookup in another case finds the row.
      const found = await repo.findAll({ where: { tenantId: 't1', documentNumber: 'C01X00T47' } });
      expect(found.map((row) => row['id'])).toEqual(['d1']);
      expect(await repo.count({ where: { tenantId: 't1', documentNumber: 'c01x00t47' } })).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('keeps the ciphertext and index for an undefined update and clears both with null', async () => {
    const adapter = new MemoryAdapter();
    const { app, db } = await makeApp(adapter, keyring());
    try {
      const repo = db.getRepository<Record<string, unknown>>('identityDocuments');
      const raw = rawView(adapter).getRepository<Record<string, unknown>>('identityDocuments');
      await repo.create({
        id: 'd3',
        tenantId: 't1',
        documentNumber: 'Doc Number',
        fullName: undefined,
      });
      const stored = await raw.findById('d3');
      expect(stored).toHaveProperty('fullName', undefined);
      await repo.update('d3', { documentNumber: undefined });
      expect(await raw.findById('d3')).toEqual(stored);
      expect(await repo.findById('d3')).toMatchObject({ documentNumber: 'Doc Number' });
      await repo.update('d3', { documentNumber: null });
      expect(await raw.findById('d3')).toMatchObject({
        documentNumber: null,
        documentNumberIndex: null,
      });
    } finally {
      await app.stop();
    }
  });

  it('should encrypt inside a unit of work and through a versioned write', async () => {
    const adapter = new MemoryAdapter();
    const { app, db } = await makeApp(adapter, keyring());
    try {
      await db.transaction(async (uow) => {
        await uow
          .getRepository<Record<string, unknown>>('identityDocuments')
          .create({ id: 'd2', tenantId: 't1', fullName: 'In Tx', version: 0 });
      });
      const raw = rawView(adapter).getRepository<Record<string, unknown>>('identityDocuments');
      expect((await raw.findById('d2'))!['fullName']).toMatch(/^sfe1:/);

      const repo = db.getRepository<Record<string, unknown>>('identityDocuments');
      const updated = await updateVersioned(repo, 'd2', 0, { fullName: 'Versioned' });
      expect(updated).toMatchObject({ fullName: 'Versioned', version: 1 });
      expect((await raw.findById('d2'))!['fullName']).toMatch(/^sfe1:/);
      expect((await repo.findById('d2'))!['fullName']).toBe('Versioned');
    } finally {
      await app.stop();
    }
  });

  it('should bind values to their tenant through the tenant data store', async () => {
    const adapter = new MemoryAdapter();
    const { app, db } = await makeApp(adapter, keyring());
    try {
      const store = new DatabaseTenantDataStore(db, 'tenantId');
      await store.create('acme', 'identityDocuments', {
        id: 'a1',
        documentNumber: 'X1',
        fullName: 'A',
      });
      await store.create('globex', 'identityDocuments', {
        id: 'g1',
        documentNumber: 'X1',
        fullName: 'G',
      });
      expect(await store.findById('acme', 'identityDocuments', 'a1')).toMatchObject({
        fullName: 'A',
      });
      expect(
        await store.update('acme', 'identityDocuments', 'a1', { fullName: 'A2' }),
      ).toMatchObject({
        fullName: 'A2',
      });

      const raw = rawView(adapter).getRepository<Record<string, unknown>>('identityDocuments');
      const a = (await raw.findById('a1'))!;
      const g = (await raw.findById('g1'))!;
      // Equal values in two tenants index differently.
      expect(a['documentNumberIndex']).not.toBe(g['documentNumberIndex']);
      // A value copied into another tenant's row does not decrypt there.
      await raw.update('g1', { fullName: a['fullName'] });
      await expect(store.findById('globex', 'identityDocuments', 'g1')).rejects.toMatchObject({
        name: 'FieldDecryptionError',
        reason: 'tampered',
      });
    } finally {
      await app.stop();
    }
  });

  it('should decrypt old values after rotating to a new current key', async () => {
    const adapter = new MemoryAdapter();
    const before = await makeApp(adapter, keyring('v1', { v1: K1 }));
    await before.db
      .getRepository<Record<string, unknown>>('identityDocuments')
      .create({ id: 'r1', tenantId: 't1', fullName: 'Old', documentNumber: 'R1' });

    // The same store, now read by an application whose current key is v2.
    const after = await makeApp(adapter, keyring('v2', { v1: K1, v2: K2 }));
    try {
      const repo = after.db.getRepository<Record<string, unknown>>('identityDocuments');
      expect((await repo.findById('r1'))!['fullName']).toBe('Old');
      await repo.update('r1', { fullName: 'New' });
      const raw = rawView(adapter).getRepository<Record<string, unknown>>('identityDocuments');
      const row = (await raw.findById('r1'))!;
      expect(row['fullName']).toMatch(/^sfe1:v2:/);
      expect(row['documentNumber']).toMatch(/^sfe1:v1:/);
      expect(await repo.findAll({ where: { tenantId: 't1', documentNumber: 'r1' } })).toHaveLength(
        1,
      );
    } finally {
      await after.app.stop();
      await before.app.stop();
    }
  });

  it('should fail start by name when encryption has no keyring and nothing provides one', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory', encryption: { entities: ENTITIES } }),
      ],
    });
    await expect(app.start()).rejects.toThrow(
      /depends on capability 'field-keyring', but no registered plugin provides it/,
    );
  });

  it('should resolve the field-keyring capability when no keyring is given', async () => {
    const provider: IPlugin = {
      name: 'test-keyring',
      version: '1.0.0',
      provides: [CAPABILITIES.FIELD_KEYRING],
      register(ctx) {
        ctx.services.register(CAPABILITIES.FIELD_KEYRING, keyring());
      },
    };
    const adapter = new MemoryAdapter();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'custom', adapter, encryption: { entities: ENTITIES } }),
        provider,
      ],
    });
    await app.start();
    try {
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await db
        .getRepository('identityDocuments')
        .create({ id: 'k1', tenantId: 't', fullName: 'K' });
      const raw = rawView(adapter).getRepository<Record<string, unknown>>('identityDocuments');
      expect((await raw.findById('k1'))!['fullName']).toMatch(/^sfe1:/);
    } finally {
      await app.stop();
    }
  });

  it('should refuse a malformed encryption option when the plugin is constructed', () => {
    expect(() =>
      DatabasePlugin({ type: 'memory', encryption: { entities: { e: { fields: {} } } } }),
    ).toThrow(/names no field/);
  });
});
