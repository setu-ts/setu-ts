/**
 * Nested `transaction()` calls through the plugin-built service: a kernel
 * app composed with the real `RuntimePlugin()` and `DatabasePlugin({ type:
 * 'memory' })` hands the service the runtime's `createAsyncContext`, so a
 * nested call JOINS the caller — one begin/commit pair for the whole nest,
 * and the nested write commits with the outer transaction.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin } from '../../src/plugin/database-plugin.ts';
import { adapterInfoOf } from '../../src/services/database-service.ts';
import type { IDatabaseService } from '../../src/interfaces/index.ts';

describe('nested transactions through DatabasePlugin', () => {
  it('a kernel app whose runtime provides createAsyncContext joins a nested call into one begin/commit pair', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'memory' })],
    });
    await app.start();
    try {
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      // The plugin built the service over a MemoryAdapter; the spy watches
      // the very adapter the service holds.
      const adapter = adapterInfoOf(db)?.adapter;
      expect(adapter).toBeDefined();
      if (adapter === undefined) throw new Error('the plugin did not register a database service');
      let commits = 0;
      const originalBegin = adapter.beginTransaction.bind(adapter);
      const begin = vi.spyOn(adapter, 'beginTransaction').mockImplementation(async (options) => {
        const txn = await originalBegin(options);
        const commit = txn.commit.bind(txn);
        txn.commit = (): Promise<void> => {
          commits += 1;
          return commit();
        };
        return txn;
      });
      await db.transaction(async (uow) => {
        await db.transaction(async (inner) => {
          // The nested call joined: the SAME unit of work, no second
          // beginTransaction of its own.
          expect(inner).toBe(uow);
          await inner.getRepository('User').create({ id: 'u1' });
        });
      });
      expect(begin).toHaveBeenCalledTimes(1);
      expect(commits).toBe(1);
      // The nested write committed with the outer transaction.
      expect(await db.getRepository('User').findById('u1')).not.toBeNull();
    } finally {
      await app.stop();
    }
  });
});
