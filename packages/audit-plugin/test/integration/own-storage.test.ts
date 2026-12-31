import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuditLogger, IServiceRegistry, IRuntimeServices } from '@setu-ts/common';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  AuditPlugin,
  AuditRecordingUnavailableError,
  MemoryAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';
import type { AuditPluginOptions, AuditQuery, IAuditStorage } from '../../src/index.ts';
import { audit as examplePlugin, createAuditStorage } from '../fixtures/own-storage-example.ts';

const entry = {
  action: 'manual',
  resource: 'orders',
  result: 'success',
  metadata: { source: 'operator' },
} as const;

describe('application-owned audit storage', () => {
  it('orders the database before the README factory even without recording', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), examplePlugin, DatabasePlugin({ type: 'memory' })],
    });
    await app.start();
    try {
      await app.services.get<IAuditLogger>(CAPABILITIES.AUDIT).log(entry);
      expect(await createAuditStorage(app.services).query()).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('queries signed writes, joins transactions and records application writes', async () => {
    const keys = { current: 'integration-key-that-is-long-enough-to-sign-entries' };
    const factory = vi.fn(function (this: AuditPluginOptions, services: IServiceRegistry) {
      expect(this).toBe(options);
      return createAuditStorage(services);
    });
    const options: AuditPluginOptions = {
      storage: factory,
      integrity: { current: 'current', keys },
      record: { dataChanges: { entities: ['orders'] } },
    };
    const app = createApplication({
      plugins: [RuntimePlugin(), AuditPlugin(options), DatabasePlugin({ type: 'memory' })],
    });
    expect(factory).not.toHaveBeenCalled();
    await app.start();
    const clock = vi.spyOn(app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME), 'now');
    try {
      expect(factory).toHaveBeenCalledExactlyOnceWith(app.services);
      const audit = app.services.get<IAuditLogger>(CAPABILITIES.AUDIT);
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const store = createAuditStorage(app.services);
      clock.mockReturnValue(100);
      await audit.log(entry);
      clock.mockReturnValue(200);
      const rollback = new Error('roll back');
      await expect(
        db.transaction(async (scope) => {
          await audit.log({ ...entry, action: 'rolled-back' }, { scope });
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect(await store.query()).toHaveLength(1);
      await db.transaction((scope) => audit.log({ ...entry, action: 'committed' }, { scope }));
      clock.mockReturnValue(300);
      await db.getRepository('orders').create({ id: 'order' });
      clock.mockReturnValue(400);
      await audit.log({ ...entry, action: 'latest' });

      const rows = await store.query();
      expect(rows.map(({ action, timestamp }) => [action, timestamp])).toEqual([
        ['manual', 100],
        ['committed', 200],
        ['create', 300],
        ['latest', 400],
      ]);
      expect(rows[0]?.metadata).toEqual(entry.metadata);
      expect(rows[2]).toMatchObject({ resource: 'orders', resourceId: 'order' });
      expect(await verifyAuditEntries(rows, keys)).toEqual({ valid: true, failures: [] });
      expect(await store.query({ from: 200, to: 300 })).toEqual(rows.slice(1, 3));
      expect(await store.query({ from: 100, to: 300, limit: 2 })).toEqual(rows.slice(1, 3));
      expect(await store.query({ action: 'committed' })).toEqual(rows.slice(1, 2));
      expect(await store.query({ userId: undefined } as unknown as AuditQuery)).toEqual(rows);
      expect(await store.isHealthy?.()).toBe(true);
    } finally {
      clock.mockRestore();
      await app.stop();
    }
  });

  it('verifies entries whose unset columns come back as null and whose time is text', async () => {
    const keys = { current: 'integration-key-that-is-long-enough-to-sign-entries' };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        AuditPlugin({ storage: createAuditStorage, integrity: { current: 'current', keys } }),
      ],
    });
    await app.start();
    try {
      await app.services.get<IAuditLogger>(CAPABILITIES.AUDIT).log(entry);
      const rows = app.services
        .get<IDatabaseService>(CAPABILITIES.DATABASE)
        .getRepository<Record<string, unknown>>('auditEvents');
      const [row] = await rows.findAll();
      await rows.update(String(row?.id), {
        userId: null,
        before: null,
        timestamp: String(row?.timestamp),
      });
      const read = await createAuditStorage(app.services).query();
      expect(await verifyAuditEntries(read, keys)).toEqual({ valid: true, failures: [] });
      const raw = (await rows.findAll()) as unknown as typeof read;
      expect((await verifyAuditEntries(raw, keys)).valid).toBe(false);
    } finally {
      await app.stop();
    }
  });

  it('records a plain audit write to a listed store entity exactly once', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        AuditPlugin({
          storage: createAuditStorage,
          record: { dataChanges: { entities: ['auditEvents'] } },
        }),
      ],
    });
    await app.start();
    try {
      await app.services.get<IAuditLogger>(CAPABILITIES.AUDIT).log(entry);
      const store = createAuditStorage(app.services);
      expect(await store.query()).toHaveLength(2);
      expect(await store.query({ action: 'manual' })).toHaveLength(1);
      expect(await store.query({ action: 'create', resource: 'auditEvents' })).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('refuses automatic recording when the supplied store has no appendIn', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        AuditPlugin({
          storage: new MemoryAuditStorage(),
          record: { dataChanges: { entities: ['orders'] } },
        }),
      ],
    });
    await expect(app.start()).rejects.toBeInstanceOf(AuditRecordingUnavailableError);
  });

  it('does not call the factory when a named key refuses startup', async () => {
    const storage = vi.fn<() => IAuditStorage>();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        AuditPlugin({
          storage,
          integrity: {
            current: 'active',
            keys: { active: { secretName: 'SETU_TEST_ABSENT_KEY' } },
          },
        }),
      ],
    });
    await expect(app.start()).rejects.toThrow('SETU_TEST_ABSENT_KEY');
    expect(storage).not.toHaveBeenCalled();
  });
});
