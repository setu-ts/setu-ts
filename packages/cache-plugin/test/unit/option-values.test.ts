/** What each option of this package accepts, member by member. */
import { describe, expect, it, vi } from 'vitest';
import type { ICacheStore, ILogger } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  cachedResponseKey,
  cacheMiddleware,
  CachePlugin,
  CacheService,
  MemoryStore,
  RedisStore,
} from '../../src/index.ts';
import type {
  CachedResponseKeyOptions,
  CacheMiddlewareOptions,
  CachePluginOptions,
  CacheStoreOptions,
  IRedisClient,
} from '../../src/index.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept?: readonly string[];
      controls: readonly unknown[];
      build?: (value: unknown) => unknown;
    }
  | { skip: string };

function cases<T>(
  title: string,
  build: (options: T) => unknown,
  table: Record<keyof Required<T>, Case>,
): void {
  describe(title, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      const make = row.build ?? ((value: unknown) => build({ [key]: value } as T));
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, ['undefined', ...(row.accept ?? [])])) {
          expect(() => make(input.make()), input.label).toThrow();
        }
        for (const control of row.controls) expect(() => make(control)).not.toThrow();
      });
    }
  });
}

const done = (): Promise<void> => Promise.resolve();
const store: ICacheStore = {
  get: () => Promise.resolve(null),
  set: done,
  delete: () => Promise.resolve(false),
  has: () => Promise.resolve(false),
  clear: done,
};
const client = Object.fromEntries(
  ['get', 'set', 'del', 'exists', 'scan', 'quit', 'ping'].map((name) => [name, done]),
) as unknown as IRedisClient;

cases<CachePluginOptions>('CachePlugin', (options) => CachePlugin(options), {
  store: { kind: 'oneOf', controls: ['memory', 'redis', 'noop'] },
  name: { kind: 'text', accept: ['path with control character'], controls: ['pages'] },
  options: { kind: 'object', controls: [{}] },
  transactionScope: {
    kind: 'text',
    accept: ['path with control character'],
    controls: ['transaction-scope.orders'],
  },
  joinTimeoutMs: { kind: 'timerMs', controls: [1, 2_147_483_647] },
  whenUnavailable: { kind: 'oneOf', controls: ['load', 'refuse'] },
  diagnostics: { skip: 'cache-observations.test.ts has its values.' },
});

const inStore =
  (key: keyof CacheStoreOptions, type: CachePluginOptions['store'] = 'memory') =>
  (value: unknown) =>
    CachePlugin({ store: type!, options: { [key]: value } as CacheStoreOptions });

cases<CacheStoreOptions>('the store options', (options) => CachePlugin({ options }), {
  url: { kind: 'text', controls: ['redis://cache:6379'], build: inStore('url', 'redis') },
  client: { kind: 'object', controls: [client], build: inStore('client', 'redis') },
  prefix: {
    kind: 'text',
    accept: ['empty text', 'blank text', 'text with trailing format character'],
    controls: ['', 'shop:'],
  },
  defaultTtlSeconds: { kind: 'number', controls: [0, 60] },
  maxSize: { kind: 'number', accept: ['Infinity'], controls: [1, Infinity] },
  maxBytes: { kind: 'number', accept: ['Infinity'], controls: [1, Infinity] },
  commandTimeoutMs: {
    kind: 'number',
    controls: [0, 2_147_483_647],
    build: inStore('commandTimeoutMs', 'redis'),
  },
  store: { kind: 'object', controls: [store], build: inStore('store', 'custom') },
});

cases<CacheMiddlewareOptions>('cacheMiddleware', (options) => cacheMiddleware(options), {
  ttlSeconds: { kind: 'number', controls: [0, 60] },
  key: { kind: 'func', controls: [() => 'k'] },
  vary: { kind: 'func', controls: [() => []] },
  bypass: { kind: 'func', controls: [() => false] },
  store: { kind: 'text', controls: ['cache.pages'] },
  cacheableStatuses: { kind: 'numberList', controls: [[], [200, 404]] },
  credentialCookies: { kind: 'textList', controls: [[], ['setu_session']] },
  credentialHeaders: { kind: 'textList', controls: [[], ['x-user']] },
});

const anyText = ['empty text', 'blank text', 'text with trailing format character'];
cases<CachedResponseKeyOptions>(
  'cachedResponseKey',
  (options) => cachedResponseKey('https://shop.test/', options),
  {
    method: { kind: 'oneOf', controls: ['GET', 'HEAD'] },
    tenantId: { kind: 'text', accept: anyText, controls: ['', 'acme'] },
    locale: { kind: 'text', accept: anyText, controls: ['', 'de'] },
    vary: {
      kind: 'textList',
      accept: [
        'empty text entry',
        'entry with leading space',
        'hole',
        'undefined entry',
        'marked invalid entry',
      ],
      controls: [[], ['a', 1, true, undefined]],
    },
  },
);

describe('the values of the stores', () => {
  it('refuses numbers outside their ranges', () => {
    for (const maxSize of [0, -1, 1.5, NaN]) {
      expect(() => CachePlugin({ options: { maxSize } })).toThrow(RangeError);
      expect(() => new MemoryStore('', { maxSize })).toThrow(RangeError);
    }
  });

  it('refuses options that are no object', () => {
    for (const { label, make } of refusedValues('object', ['undefined'])) {
      const options = make() as never;
      expect(() => CachePlugin(options), label).toThrow("'options'");
      expect(() => cacheMiddleware(options), label).toThrow("'options'");
      expect(() => cachedResponseKey('k', options), label).toThrow("'options'");
    }
  });

  it('refuses a Redis client that lacks a method, when it is given', () => {
    const shape = 'does not match the required structural shape';
    for (const method of Object.keys(client)) {
      const partial = { ...client, [method]: undefined } as never;
      expect(() => CachePlugin({ store: 'redis', options: { client: partial } })).toThrow(shape);
      expect(() => new RedisStore('p:', { client: partial })).toThrow(shape);
    }
  });

  it('reads the Redis options only for the Redis store', () => {
    expect(() => CachePlugin({ options: { url: '' } })).not.toThrow();
    expect(() => CachePlugin({ store: 'redis', options: { url: '' } })).toThrow("'options.url'");
    expect(() => new RedisStore('p:', { url: '' })).toThrow("'options.url'");
  });

  it('checks what the exported stores and the service are built from', () => {
    for (const { label, make } of refusedValues('object', ['undefined'])) {
      const options = make() as never;
      expect(() => new MemoryStore('', options), label).toThrow("'options'");
      expect(() => new RedisStore('', options), label).toThrow("'options'");
      expect(() => new CacheService(options, ''), label).toThrow("'backend'");
    }
    for (const prefix of [undefined, null, 5] as never[]) {
      expect(() => new MemoryStore(prefix)).toThrow("'prefix'");
      expect(() => new RedisStore(prefix)).toThrow("'prefix'");
      expect(() => new CacheService(store as never, prefix)).toThrow("'prefix'");
    }
    expect(() => new MemoryStore('', { clock: 5 as never })).toThrow("'options.clock'");
    expect(() => new MemoryStore('', { timers: 5 as never })).toThrow("'options.timers'");
  });

  it('runs the service on a store that is a function carrying the methods', async () => {
    const kept = new Map<string, unknown>();
    const callable = Object.assign((): void => {}, store, {
      get: (key: string) => Promise.resolve(kept.get(key) ?? null),
      set: (key: string, value: unknown) => {
        kept.set(key, value);
        return Promise.resolve();
      },
    }) as never;
    const service = new CacheService(callable, '');
    await service.set('a', 1);
    await expect(service.get('a')).resolves.toBe(1);
    const build = (given: unknown) =>
      CachePlugin({ store: 'custom', options: { store: given as never } });
    expect(() => build(callable)).not.toThrow();
    expect(() => build(() => {})).toThrow("'options.store.get'");
  });

  it('names the method a custom store lacks', () => {
    for (const method of ['get', 'set', 'delete', 'has', 'clear', 'isHealthy', 'setNow']) {
      const partial = { ...store, [method]: 1 } as never;
      expect(() => CachePlugin({ store: 'custom', options: { store: partial } })).toThrow(
        `'options.store.${method}'`,
      );
    }
  });
});

describe('the arguments of the service', () => {
  it('refuses a blank key before the store is asked', async () => {
    const get = vi.fn(store.get);
    const cache = new CacheService({ ...store, get } as never, 'p:');
    for (const key of ['', ' ', undefined, null, 5] as string[]) {
      for (const call of [
        () => cache.get(key),
        () => cache.set(key, 1),
        () => cache.setNow(key, 1),
        () => cache.getOrSet(key, () => Promise.resolve(1)),
        () => cache.delete(key),
        () => cache.has(key),
      ]) {
        await expect(call()).rejects.toThrow('a cache key must be non-blank text');
      }
    }
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses a wrong loader or lifetime before the store is asked', async () => {
    const get = vi.fn(store.get);
    const cache = new CacheService({ ...store, get } as never, '');
    await expect(cache.getOrSet('k', 5 as never)).rejects.toThrow("'factory'");
    const load = (): Promise<number> => Promise.resolve(1);
    for (const { label, make } of refusedValues('object', ['undefined'])) {
      const value = make();
      if (typeof value === 'number' && Number.isFinite(value)) continue;
      await expect(cache.getOrSet('k', load, value as never), label).rejects.toThrow();
    }
    expect(get).not.toHaveBeenCalled();
  });
});

describe('the health answer of a custom store', () => {
  it.each([
    [true, 'up', 0],
    [false, 'down', 0],
    ['ok', 'down', 1],
    [{ status: 'up' }, 'down', 1],
    [undefined, 'down', 1],
  ] as const)('reads %o', async (answer, status, warnings) => {
    const warn = vi.fn();
    const logger = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn } as unknown as ILogger;
    const custom = { ...store, isHealthy: () => answer } as unknown as ICacheStore;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          name: 'test-logger',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
        },
        CachePlugin({ store: 'custom', options: { store: custom } }),
      ],
    });
    await app.start();
    try {
      const [indicator] = app.services.getAll<{ check(): Promise<unknown> }>(
        CAPABILITIES.HEALTH_INDICATOR,
      );
      expect(await indicator.check()).toMatchObject({ status });
      expect(warn).toHaveBeenCalledTimes(warnings);
    } finally {
      await app.stop();
    }
  });
});

describe('the callbacks of cacheMiddleware', () => {
  async function serve(options: CacheMiddlewareOptions) {
    let runs = 0;
    const app = createApplication({ plugins: [RuntimePlugin(), CachePlugin()] });
    app.router.get('/page', {
      middleware: [cacheMiddleware(options)],
      handler: (ctx) => ctx.response.json({ run: ++runs }),
    });
    await app.start();
    const get = (query = '') => app.inject({ method: 'GET', url: `http://localhost/page${query}` });
    return { app, get, runs: () => runs };
  }

  it('waits for an async key, vary and bypass', async () => {
    const { app, get, runs } = await serve({
      key: () => Promise.resolve('page'),
      vary: (ctx) => Promise.resolve([ctx.request.url.includes('b')]),
      bypass: (ctx) => Promise.resolve(ctx.request.url.includes('skip')),
    });
    await get('?a');
    expect((await get('?a2')).headers.get('x-cache')).toBe('HIT');
    expect((await get('?b')).headers.get('x-cache')).toBe('MISS');
    expect((await get('?skip')).headers.get('x-cache')).toBeNull();
    expect(runs()).toBe(3);
    await app.stop();
  });

  it('tells a number and a boolean from their texts', async () => {
    const { app, get, runs } = await serve({
      key: () => 'page',
      vary: (ctx) => [new URL(ctx.request.url).searchParams.get('beta') ?? false],
    });
    await get('?beta=false');
    expect((await get()).headers.get('x-cache')).toBe('MISS');
    expect((await get()).headers.get('x-cache')).toBe('HIT');
    expect(runs()).toBe(2);
    await app.services.get(CAPABILITIES.CACHE).delete(cachedResponseKey('page', { vary: [false] }));
    expect((await get()).headers.get('x-cache')).toBe('MISS');
    expect((await get('?beta=false')).headers.get('x-cache')).toBe('HIT');
    await app.stop();
  });

  it('never serves a response across tenants, whenever the tenant arrives', async () => {
    for (let ticks = 0; ticks <= 20; ticks++) {
      const app = createApplication({ plugins: [RuntimePlugin(), CachePlugin()] });
      app.router.get('/page', {
        middleware: [
          async (ctx, next) => {
            const id = ctx.request.headers.get('x-tenant')!;
            // Not awaited: the mistake the middleware has to notice.
            void (async () => {
              for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
              ctx.request.tenant = { id };
            })();
            await next();
          },
          cacheMiddleware({ vary: () => Promise.resolve([]) }),
        ],
        handler: async (ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return ctx.response.text(ctx.request.tenant!.id);
        },
      });
      await app.start();
      for (const id of ['acme', 'globex']) {
        const headers = { 'x-tenant': id };
        const answer = await app.inject({ method: 'GET', url: 'http://localhost/page', headers });
        expect(answer.body, `${ticks} ticks`).toBe(id);
      }
      await app.stop();
    }
  });

  it('keeps the URL when the key callback gives nothing', async () => {
    const { app, get, runs } = await serve({ key: () => undefined });
    await get('?a');
    await get('?a');
    await get('?b');
    expect(runs()).toBe(2);
    await app.stop();
  });

  it('fails a request whose key cannot be used, without running the handler', async () => {
    for (const options of [{ key: () => ' ' }, { vary: () => [{}] }] as never[]) {
      const { app, get, runs } = await serve(options);
      expect((await get()).statusCode).toBe(500);
      expect(runs()).toBe(0);
      await app.stop();
    }
  });
});

it('refuses defaultTtl even when defaultTtlSeconds is set', () => {
  const options = { defaultTtlSeconds: 60, defaultTtl: undefined };
  expect(() => CachePlugin({ options })).toThrow(/defaultTtl.*defaultTtlSeconds/);
});
