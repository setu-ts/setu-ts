/**
 * One table over every store the plugin builds: the same calls through `CacheService` give the same
 * answers. The real Redis runs when `REDIS_URL` is set.
 *
 * @module
 */
import type { ICacheService, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { describe, expect, it } from 'vitest';

import type { CachePluginOptions } from '../../src/index.ts';
import { cacheMiddleware, CachePlugin } from '../../src/index.ts';
import { createFakeIoredis } from '../fixtures/fake-ioredis-client.ts';

const url = process.env['REDIS_URL'];
const run = crypto.randomUUID().slice(0, 8);

/** Each store, and what opens a fresh pair of caches that share it. */
const STORES: [string, boolean, () => CachePluginOptions][] = [
  ['memory', true, () => ({ store: 'memory' })],
  [
    'redis (fake)',
    true,
    () => ({ store: 'redis', options: { client: createFakeIoredis().client } }),
  ],
  [
    'redis (real)',
    url !== undefined,
    () => ({ store: 'redis', options: { url: url!, prefix: `conformance-${run}:` } }),
  ],
];

async function withCache(
  options: CachePluginOptions,
  work: (cache: ICacheService, app: ReturnType<typeof createApplication>) => Promise<void>,
): Promise<void> {
  let runs = 0;
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      CachePlugin(options),
      {
        name: 'routes',
        version: '1.0.0',
        register(ctx: IPluginContext): void {
          ctx.router.get('/page', {
            middleware: [cacheMiddleware({ ttlSeconds: 30 })],
            handler: (c) => {
              const accept = c.request.headers.get('accept');
              return c.response.header('vary', 'Accept').text(`${accept} #${++runs}`);
            },
          });
        },
      },
    ],
  });
  await app.start();
  const cache = app.services.get(CAPABILITIES.CACHE) as ICacheService;
  try {
    await work(cache, app);
    await cache.clear();
  } finally {
    await app.stop();
  }
}

for (const [name, available, options] of STORES) {
  describe.skipIf(!available)(`the ${name} store`, () => {
    it('gives back what JSON keeps of a value, and null for nothing', async () => {
      await withCache(options(), async (cache) => {
        for (const value of [0, '', false, [], {}, 'ü☃', { a: [1, { b: null }] }]) {
          await cache.set('k', value);
          expect(await cache.get('k')).toEqual(value);
          expect(await cache.has('k')).toBe(true);
        }
        await cache.set('k', { at: new Date(0), skipped: undefined });
        expect(await cache.get('k')).toEqual({ at: '1970-01-01T00:00:00.000Z' });
        await cache.set('k', null);
        expect([await cache.get('k'), await cache.has('k')]).toEqual([null, true]);
        expect([await cache.delete('k'), await cache.delete('k')]).toEqual([true, false]);
        expect([await cache.get('k'), await cache.has('k')]).toEqual([null, false]);
      });
    });

    it('refuses the same values and lifetimes', async () => {
      await withCache(options(), async (cache) => {
        await expect(cache.set('k', undefined)).rejects.toBeInstanceOf(TypeError);
        for (const ttl of [NaN, Infinity, 1e300]) {
          await expect(cache.set('k', 1, ttl)).rejects.toBeInstanceOf(RangeError);
        }
        await cache.set('k', 1);
        await cache.set('k', 2, -1);
        expect(await cache.has('k')).toBe(false);
      });
    });

    it('loads once for callers together, and keeps the value', async () => {
      await withCache(options(), async (cache) => {
        let loads = 0;
        const load = async (): Promise<{ n: number }> => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { n: ++loads };
        };
        const values = await Promise.all(
          Array.from({ length: 5 }, () => cache.getOrSet('k', load)),
        );
        expect(values).toEqual(Array.from({ length: 5 }, () => ({ n: 1 })));
        expect(await cache.getOrSet('k', load)).toEqual({ n: 1 });
      });
    });

    it('clears all of its keys', async () => {
      await withCache(options(), async (cache) => {
        const keys = Array.from({ length: 1_200 }, (_, i) => `k${i}*[?]`);
        await Promise.all(keys.map((key) => cache.set(key, 1, 60)));
        await cache.clear();
        const left = await Promise.all(keys.map((key) => cache.has(key)));
        expect(left.filter(Boolean)).toEqual([]);
      });
    });

    it('keeps the variants of a response apart', async () => {
      await withCache(options(), async (_cache, app) => {
        const seen: string[] = [];
        for (const accept of ['a', 'b', 'a', 'b']) {
          const response = await app.inject({
            method: 'GET',
            url: 'http://localhost/page',
            headers: { accept },
          });
          seen.push(`${response.headers.get('x-cache')} ${response.body}`);
        }
        expect(seen).toEqual(['MISS a #1', 'MISS b #2', 'HIT a #1', 'HIT b #2']);
      });
    });
  });
}

describe('two caches on one Redis', () => {
  it.each<[string, CachePluginOptions['options'], string]>([
    ['the default cache', {}, 'cache:default:k'],
    ['a prefix', { prefix: 'mine:' }, 'mine:k'],
    ['no prefix', { prefix: '' }, 'k'],
  ])('%s keeps its keys under its own prefix', async (_label, given, key) => {
    const { client, data } = createFakeIoredis({ initialData: { 'jobs:1': 'x' } });
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin({ store: 'redis', options: { client, ...given } }),
        CachePlugin({ name: 'other', store: 'redis', options: { client } }),
      ],
    });
    await app.start();
    const [cache, other] = [CAPABILITIES.CACHE, 'cache.other'].map(
      (token) => app.services.get(token) as ICacheService,
    );
    await cache!.set('k', 1);
    await other!.set('k', 2);
    expect([...data.keys()]).toEqual(['jobs:1', key, 'cache:other:k']);
    if (given?.prefix === '') await expect(cache!.clear()).rejects.toThrow(/needs a key prefix/);
    else await cache!.clear();
    expect([...data.keys()]).toEqual(
      given?.prefix === '' ? ['jobs:1', 'k', 'cache:other:k'] : ['jobs:1', 'cache:other:k'],
    );
    await app.stop();
  });
});

describe('the options of CachePlugin', () => {
  it.each([
    ['maxBytes', 0],
    ['maxBytes', '1mb'],
    ['joinTimeoutMs', 0],
    ['joinTimeoutMs', NaN],
    ['joinTimeoutMs', 3_000_000_000],
  ])('refuses %s: %s at the start', async (name, value) => {
    const start = async (): Promise<void> => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          CachePlugin(
            (name === 'maxBytes'
              ? { options: { [name]: value } }
              : { [name]: value }) as CachePluginOptions,
          ),
        ],
      });
      await app.start();
    };
    await expect(start()).rejects.toThrow(name);
  });
});
