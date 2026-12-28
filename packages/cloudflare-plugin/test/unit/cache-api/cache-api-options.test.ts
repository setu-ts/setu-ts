/** What the options of the Workers response cache and the KV store accept. */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { createTestContext } from '@setu-ts/testing';
import { refusedValues } from '../../../../common/test/fixtures/odd-values.ts';
import { cacheApiKey, purgeCacheApi } from '../../../src/cache-api/cache-api-key.ts';
import type { CacheApiMiddlewareOptions } from '../../../src/cache-api/cache-api-middleware.ts';
import { cacheApiMiddleware } from '../../../src/cache-api/cache-api-middleware.ts';
import { KvCacheStore } from '../../../src/stores/kv-cache-store.ts';
import type { KvCacheStoreOptions } from '../../../src/stores/kv-cache-store.ts';
import { FakeCacheApi, FakeClock, FakeKv } from '../../fakes.ts';

type Row = readonly [Parameters<typeof refusedValues>[0], readonly unknown[]];

function cases<T>(
  title: string,
  build: (options: T) => unknown,
  table: Record<keyof Required<T>, Row>,
) {
  describe(title, () => {
    for (const [key, [kind, controls]] of Object.entries<Row>(table)) {
      it(`${key} accepts its declared values`, () => {
        for (const { label, make } of refusedValues(kind, ['undefined'])) {
          if (key === 'prefix' && label === 'empty text') continue;
          expect(() => build({ [key]: make() } as T), label).toThrow();
        }
        for (const control of controls) expect(() => build({ [key]: control } as T)).not.toThrow();
      });
    }
    it('refuses options that are no object', () => {
      for (const { label, make } of refusedValues('object', ['undefined'])) {
        expect(() => build(make() as T), label).toThrow("'options'");
      }
    });
  });
}

cases<CacheApiMiddlewareOptions>('cacheApiMiddleware', cacheApiMiddleware, {
  cache: ['object', [new FakeCacheApi()]],
  key: ['func', [() => 'https://a.test/']],
  bypass: ['func', [() => false]],
  cacheableStatuses: ['numberList', [[], [200, 404]]],
  ttlSeconds: ['number', [-1, 0, 0.5, 60, 8_640_000_000_000]],
  credentialCookies: ['textList', [[], ['setu_session']]],
  credentialHeaders: ['textList', [[], ['x-user']]],
});

cases<KvCacheStoreOptions>(
  'KvCacheStore',
  (options) => new KvCacheStore(new FakeKv(), new FakeClock(), options),
  { prefix: ['text', ['', 'cache:']], defaultTtlSeconds: ['number', [0, 60]] },
);

describe('the values of the Workers response cache', () => {
  it('names the method a cache handle lacks', async () => {
    for (const method of ['match', 'put', 'delete']) {
      const cache = { match: () => {}, put: () => {}, delete: () => {}, [method]: 1 } as never;
      expect(() => cacheApiMiddleware({ cache })).toThrow(`'cache.${method}'`);
      await expect(purgeCacheApi({ url: 'https://a.test/' }, { cache })).rejects.toThrow(
        `'cache.${method}'`,
      );
    }
  });

  it.each([
    [60, 'max-age=60'],
    [1.9, 'max-age=1'],
    [0.5, 'max-age=0'],
    [0, 'max-age=0'],
    [-5, 'max-age=0'],
  ])('writes a lifetime of %d as %s', async (ttlSeconds, expected) => {
    const cache = new FakeCacheApi();
    const url = 'https://a.test/page';
    const ctx = createTestContext({ request: { url, method: 'GET', headers: new Headers() } });
    let stored: string | null | undefined;
    const put = cache.put.bind(cache);
    cache.put = (key, response) => {
      stored = response.headers.get('cache-control');
      return put(key, response);
    };
    await cacheApiMiddleware({ cache, ttlSeconds, key: () => Promise.resolve(url) })(ctx, () => {
      ctx.response.text('page');
      return Promise.resolve();
    });
    expect(stored).toBe(expected);
  });

  it.each([0, null, '', 'yes'])(
    'skips the cache for the bypass answer %o, with one warning',
    async (answer) => {
      const warn = vi.fn();
      const logger = { warn, debug: vi.fn() };
      const services = {
        has: (token: string) => token === CAPABILITIES.LOGGER,
        get: () => logger,
      } as never;
      const middleware = cacheApiMiddleware({
        cache: new FakeCacheApi(),
        bypass: () => answer as never,
      });
      for (let request = 0; request < 2; request++) {
        const ctx = createTestContext({
          request: { url: 'https://a.test/page', method: 'GET', headers: new Headers() },
          services,
        });
        await middleware(ctx, () => {
          ctx.response.text('page');
          return Promise.resolve();
        });
        expect(ctx.response.snapshot().headers.get('x-cache-api')).toBe('BYPASS');
      }
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['tenant', 'locale'] as const)(
    'stores nothing when the %s arrives while the key callback runs',
    async (part) => {
      const cache = new FakeCacheApi();
      const put = vi.spyOn(cache, 'put');
      const url = 'https://a.test/page';
      const ctx = createTestContext({ request: { url, method: 'GET', headers: new Headers() } });
      const key = async (): Promise<string> => {
        await Promise.resolve();
        if (part === 'tenant') ctx.request.tenant = { id: 'acme' };
        else ctx.request.locale = 'de';
        return url;
      };
      await cacheApiMiddleware({ cache, key })(ctx, () => {
        ctx.response.text('page');
        return Promise.resolve();
      });
      expect(ctx.response.snapshot().headers.get('x-cache-api')).toBe('MISS');
      expect(put).not.toHaveBeenCalled();
    },
  );

  it('purges the entry without a locale for an empty list, and refuses a wrong target', async () => {
    const deleted: unknown[] = [];
    const cache = {
      match: () => Promise.resolve(undefined),
      put: () => Promise.resolve(),
      delete: (key: unknown) => {
        deleted.push(key);
        return Promise.resolve(true);
      },
    };
    const url = 'https://a.test/page';
    expect(await purgeCacheApi({ url }, { cache })).toBe(1);
    expect(await purgeCacheApi({ url, locales: [] }, { cache })).toBe(1);
    expect(deleted[1]).toBe(deleted[0]);
    for (const [target, option] of [
      [undefined, 'target'],
      [{}, 'target.url'],
      [{ url: '' }, 'target.url'],
      [{ url, locales: 'en' }, 'target.locales'],
      [{ url, locales: ['en', 5] }, 'target.locales[1]'],
      [{ url, tenant: 5 }, 'target.tenant'],
    ] as const) {
      await expect(purgeCacheApi(target as never, { cache })).rejects.toThrow(`'${option}'`);
    }
    await expect(
      purgeCacheApi({ url, locales: 'private-value' } as never, { cache }),
    ).rejects.toThrow(
      "'target.locales' must be a list; received a string. For one entry, use [value].",
    );
    expect(deleted).toHaveLength(2);
  });

  it.each(['', 'acme ', ' '])('purges what was stored for the tenant and locale %j', async (id) => {
    const cache = new FakeCacheApi();
    const url = 'https://a.test/page';
    const key = cacheApiKey({ url, tenant: id, locale: id })!;
    await cache.put(key, new Response('page'));
    expect(await purgeCacheApi({ url, tenant: id, locales: [id] }, { cache })).toBe(1);
  });
});

describe('the values of the KV store', () => {
  it('names the method its namespace or clock lacks', () => {
    for (const method of ['get', 'put', 'delete', 'list']) {
      const kv = { get: () => {}, put: () => {}, delete: () => {}, list: () => {}, [method]: 1 };
      expect(() => new KvCacheStore(kv as never, new FakeClock())).toThrow(`'kv.${method}'`);
    }
    expect(() => new KvCacheStore(undefined as never, new FakeClock())).toThrow("'kv'");
    expect(() => new KvCacheStore(new FakeKv(), {} as never)).toThrow("'clock.now'");
  });

  it('refuses to clear without a prefix, an empty one included', async () => {
    for (const options of [undefined, {}, { prefix: '' }]) {
      const cache = new KvCacheStore(new FakeKv(), new FakeClock(), options);
      await expect(cache.clear()).rejects.toThrow('requires a key prefix');
    }
  });

  it('refuses a blank key', async () => {
    const cache = new KvCacheStore(new FakeKv(), new FakeClock());
    for (const key of ['', ' ', undefined] as string[]) {
      for (const call of [
        () => cache.get(key),
        () => cache.set(key, 1),
        () => cache.delete(key),
        () => cache.has(key),
      ]) {
        await expect(call()).rejects.toThrow('a cache key must be non-blank text');
      }
    }
  });
});
