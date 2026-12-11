/**
 * The BentoCache recipe for the `'custom'` store arm (M148 §3.9), against
 * the REAL library and a REAL Redis.
 *
 * Two BentoCache instances — each a memory tier, a Redis tier and BentoCache's
 * Redis bus — behind two `CachePlugin({ store: 'custom' })` apps: a `set`
 * through one app is read by the other, and once the reader holds the value
 * in its memory tier, a `delete` through the writer evicts the reader's copy
 * over the bus (polled for at most 2 s).
 *
 * Guarded on `REDIS_URL` exactly like `outage-real.test.ts`: an unset
 * variable is reported as IGNORED (skipped), never a silent pass. It skips
 * on a machine without Redis; that is expected.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BentoCache, bentostore } from 'bentocache';
import type { BentoStore } from 'bentocache';
import { memoryDriver } from 'bentocache/drivers/memory';
import { redisBusDriver, redisDriver } from 'bentocache/drivers/redis';
import { CAPABILITIES } from '@setu-ts/common';
import type { ICacheStore } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { CachePlugin } from '../../src/index.ts';

const redisUrl = process.env['REDIS_URL'];

/**
 * The README recipe: a BentoCache instance adapted to the `ICacheStore` the
 * `'custom'` arm wraps. BentoCache misses are `undefined`; `ICacheStore`
 * misses are `null`. Its TTLs are durations in MILLISECONDS, so seconds
 * convert by 1000; an omitted TTL is BentoCache's `null` — forever —
 * matching the `ICacheStore` rule for a missing TTL.
 */
function bentoCacheStore(bento: BentoCache<Record<string, BentoStore>>): ICacheStore {
  return {
    get: async <T>(key: string): Promise<T | null> => {
      const value = await bento.get<unknown>({ key });
      return value === undefined ? null : (value as T);
    },
    set: async <T>(key: string, value: T, ttlSeconds?: number): Promise<void> => {
      await bento.set({ key, value, ttl: ttlSeconds === undefined ? null : ttlSeconds * 1000 });
    },
    delete: (key: string): Promise<boolean> => bento.delete({ key }),
    has: (key: string): Promise<boolean> => bento.has({ key }),
    clear: async (): Promise<void> => {
      await bento.clear();
    },
  };
}

describe(
  'BentoCache recipe (custom store arm, M148 §3.9)',
  { skip: redisUrl === undefined },
  () => {
    function createBento(
      connection: { host: string; port: number },
      prefix: string,
    ): BentoCache<Record<string, BentoStore>> {
      const store = bentostore({ prefix })
        .useL1Layer(memoryDriver())
        .useL2Layer(redisDriver({ connection }))
        .useBus(redisBusDriver({ connection }));
      return new BentoCache<Record<string, BentoStore>>({
        default: 'main',
        stores: { main: store },
      });
    }

    let bentoA: BentoCache<Record<string, BentoStore>> | undefined;
    let bentoB: BentoCache<Record<string, BentoStore>> | undefined;
    let appA: ReturnType<typeof createApplication> | undefined;
    let appB: ReturnType<typeof createApplication> | undefined;

    beforeAll(async () => {
      const url = redisUrl!.replace(/localhost/g, '127.0.0.1');
      const parsed = new URL(url);
      const connection = {
        host: parsed.hostname,
        port: parsed.port === '' ? 6379 : Number(parsed.port),
      };
      // ONE prefix shared by BOTH instances: BentoCache namespaces bus
      // invalidations by it, so a mismatch would silence the invalidation.
      const prefix = `m148-bento-${crypto.randomUUID()}:`;
      bentoA = createBento(connection, prefix);
      bentoB = createBento(connection, prefix);
      appA = createApplication({
        plugins: [
          RuntimePlugin(),
          CachePlugin({ store: 'custom', options: { store: bentoCacheStore(bentoA) } }),
        ],
      });
      appB = createApplication({
        plugins: [
          RuntimePlugin(),
          CachePlugin({ store: 'custom', options: { store: bentoCacheStore(bentoB) } }),
        ],
      });
      await appA.start();
      await appB.start();
    });

    afterAll(async () => {
      await appA?.stop();
      await appB?.stop();
      await bentoA?.disconnect();
      await bentoB?.disconnect();
    });

    it('a set through app A is read by app B', async () => {
      const cacheA = appA!.services.get<ICacheStore>(CAPABILITIES.CACHE);
      const cacheB = appB!.services.get<ICacheStore>(CAPABILITIES.CACHE);
      await cacheA.set('shared', { hello: 'world' }, 60);
      await expect(cacheB.get('shared')).resolves.toEqual({ hello: 'world' });
    });

    it("a delete through A evicts B's memory-tier copy over the bus", async () => {
      const cacheA = appA!.services.get<ICacheStore>(CAPABILITIES.CACHE);
      const cacheB = appB!.services.get<ICacheStore>(CAPABILITIES.CACHE);
      await cacheA.set('evicted', 'value', 60);
      await expect(cacheB.get('evicted')).resolves.toBe('value'); // now in B's memory tier
      await cacheA.delete('evicted');
      // The bus invalidation is asynchronous: poll for it, at most 2 s.
      const deadline = performance.now() + 2000;
      let seen: unknown = await cacheB.get('evicted');
      while (seen !== null && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        seen = await cacheB.get('evicted');
      }
      expect(seen).toBeNull();
    });
  },
);
