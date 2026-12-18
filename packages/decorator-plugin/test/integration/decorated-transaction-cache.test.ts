/**
 * The decorators against the REAL database and cache plugins together:
 * `@Cacheable` inside `@Transactional` caches only what committed, and
 * `@CacheEvict` inside `@Transactional` runs its follow-up delete after the
 * transaction settles.
 *
 * @module
 */
/* eslint-disable require-await -- test fixtures use sync methods matching async interface signatures */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ICacheStore } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CachePlugin, MemoryStore } from '@setu-ts/cache-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';

import {
  Cacheable,
  CacheEvict,
  DecoratorPlugin,
  Inject,
  Injectable,
  Transactional,
} from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/** Lets the cache service's serial after-commit queue drain. */
function settleQueue(): Promise<void> {
  return new Promise((resolve): void => {
    globalThis.setTimeout(resolve, 0);
  });
}

describe('@Cacheable inside @Transactional', () => {
  it('caches nothing on a rollback, and caches after a commit', async () => {
    metadataStore.clear();

    @Injectable({ token: 'pipeline' })
    @Inject(CAPABILITIES.DATABASE, CAPABILITIES.CACHE)
    class Pipeline {
      static loads = 0;
      /** What the cache held DURING the open transaction, read inside the work. */
      static cachedDuring: unknown = 'unread';

      constructor(
        readonly db: IDatabaseService,
        readonly cache: ICacheStore,
      ) {}

      @Transactional()
      async outer(id: string, fail: boolean): Promise<void> {
        const value = await this.cached(id);
        await this.db.transaction(async (uow) => {
          await uow.getRepository('Note').create({ id, value });
          // Mid-flight: the loader's value is NOT cached while the
          // transaction is open — the write waits for the commit.
          Pipeline.cachedDuring = await this.cache.get(`note:${id}`);
        });
        if (fail) {
          throw new Error('outer failed');
        }
      }

      @Cacheable({ key: (id: string) => `note:${id}` })
      async cached(id: string): Promise<string> {
        Pipeline.loads += 1;
        return `value-${id}`;
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        CachePlugin(),
        DecoratorPlugin({ services: [Pipeline] }),
      ],
    });
    await app.start();
    try {
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const pipeline = app.services.get<{
        outer(id: string, fail: boolean): Promise<void>;
      }>('pipeline');

      // Rollback: the loader ran inside the transaction, the transaction
      // rolled back, and the joined write was dropped.
      await expect(pipeline.outer('r1', true)).rejects.toThrow('outer failed');
      await settleQueue();
      expect(await cache.get('note:r1')).toBeNull();
      expect(await db.getRepository('Note').findById('r1')).toBeNull();

      // Commit: the value is cached only once the transaction has committed.
      await pipeline.outer('c1', false);
      expect(Pipeline.cachedDuring).toBeNull();
      await settleQueue();
      expect(await cache.get('note:c1')).toBe('value-c1');
      expect(await db.getRepository('Note').findById('c1')).not.toBeNull();
      // One loader run per attempt: the rollback's run cached nothing, so
      // the committed attempt ran the loader again.
      expect(Pipeline.loads).toBe(2);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });
});

describe('@CacheEvict inside @Transactional', () => {
  it('deletes immediately and runs the follow-up delete after the transaction settles', async () => {
    metadataStore.clear();
    // The custom store arm hands the plugin a store this test owns, so the
    // spy counts BOTH deletes: the immediate one and the follow-up.
    const store = new MemoryStore('decorated_tx_evict:');
    const deleteSpy = vi.spyOn(store, 'delete');

    @Injectable({ token: 'evicting-pipeline' })
    @Inject(CAPABILITIES.DATABASE)
    class EvictingPipeline {
      constructor(readonly db: IDatabaseService) {}

      @Transactional()
      async outer(id: string): Promise<void> {
        await this.evict(id);
        await this.db.transaction(async (uow) => {
          await uow.getRepository('Note').create({ id });
        });
      }

      @CacheEvict({ key: (id: string) => `note:${id}` })
      async evict(_id: string): Promise<void> {}
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        CachePlugin({ store: 'custom', options: { store } }),
        DecoratorPlugin({ services: [EvictingPipeline] }),
      ],
    });
    await app.start();
    try {
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      await cache.set('note:e1', 'old', 60);
      const pipeline = app.services.get<{ outer(id: string): Promise<void> }>('evicting-pipeline');
      await pipeline.outer('e1');
      // The immediate delete already removed the key.
      expect(await cache.get('note:e1')).toBeNull();
      // The follow-up delete runs after the transaction settles.
      await settleQueue();
      expect(deleteSpy).toHaveBeenCalledTimes(2);
      expect(await cache.get('note:e1')).toBeNull();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });
});
