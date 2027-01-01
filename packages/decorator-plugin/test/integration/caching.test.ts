/**
 * `@Cacheable` and `@CacheEvict` against the REAL cache plugin: hit/miss,
 * option forwarding, named caches, key refusals, eviction after success, and
 * parity with hand-written `getOrSet`/`delete` calls.
 *
 * @module
 */
/* eslint-disable require-await -- test fixtures use sync methods matching async interface signatures */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ICacheStore, IPlugin, IPluginContext } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CachePlugin, CacheService, RedisStore } from '@setu-ts/cache-plugin';
import { createFakeIoredis } from '../../../cache-plugin/test/fixtures/fake-ioredis-client.ts';

import {
  Cacheable,
  CacheEvict,
  DecoratorPlugin,
  Injectable,
  Transactional,
} from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/** Registers one service object under one token, in the kernel registry. */
function providerPlugin(name: string, token: string, service: object): IPlugin {
  return {
    name,
    version: '0.0.0',
    provides: [token],
    register(ctx: IPluginContext): void {
      ctx.services.register(token, service);
    },
  };
}

describe('@Cacheable', () => {
  it('shares the method result without storing it during a Redis outage', async () => {
    metadataStore.clear();
    const run = vi.fn(() => Promise.resolve('report'));
    const { client } = createFakeIoredis();
    const read = client.get.bind(client);
    const get = vi
      .spyOn(client, 'get')
      .mockRejectedValue(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
    const set = vi.spyOn(client, 'set');

    @Injectable({ token: 'outage-reports' })
    class Reports {
      @Cacheable({ key: () => 'report', ttlSeconds: 60 })
      read(): Promise<string> {
        return run();
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin({ store: 'redis', options: { client } }),
        DecoratorPlugin({ services: [Reports] }),
      ],
    });
    await app.start();
    try {
      const reports = app.services.get<Reports>('outage-reports');
      expect(await Promise.all([reports.read(), reports.read(), reports.read()])).toEqual([
        'report',
        'report',
        'report',
      ]);
      expect(run).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
      get.mockImplementation(read);
      await expect(reports.read()).resolves.toBe('report');
      await expect(reports.read()).resolves.toBe('report');
      expect(run).toHaveBeenCalledTimes(2);
      expect(set).toHaveBeenCalledTimes(1);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('runs the method on a miss and stores it; a hit does not run it', async () => {
    metadataStore.clear();

    @Injectable({ token: 'latest-reports' })
    class LatestReports {
      static loads = 0;

      @Cacheable({ key: () => 'reports:latest', ttlSeconds: 60 })
      async read(): Promise<string> {
        LatestReports.loads += 1;
        return `report-${LatestReports.loads}`;
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CachePlugin(), DecoratorPlugin({ services: [LatestReports] })],
    });
    await app.start();
    try {
      const reader = app.services.get<{ read(): Promise<string> }>('latest-reports');
      expect(await reader.read()).toBe('report-1');
      expect(await reader.read()).toBe('report-1');
      expect(LatestReports.loads).toBe(1);
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      expect(await cache.get('reports:latest')).toBe('report-1');
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('forwards ttlSeconds and staleSeconds to getOrSet', async () => {
    metadataStore.clear();

    @Injectable({ token: 'ttl-reader' })
    class TtlReader {
      @Cacheable({ key: () => 'ttl:probe', ttlSeconds: 60, staleSeconds: 30 })
      async read(): Promise<string> {
        return 'v';
      }
    }

    @Injectable({ token: 'stale-only-reader' })
    class StaleOnlyReader {
      @Cacheable({ key: () => 'stale:probe', staleSeconds: 30 })
      async read(): Promise<string> {
        return 'v';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        // A default TTL backs the stale-only reader's fresh window.
        CachePlugin({ options: { defaultTtlSeconds: 60 } }),
        DecoratorPlugin({ services: [TtlReader, StaleOnlyReader] }),
      ],
    });
    await app.start();
    try {
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE) as CacheService;
      const spy = vi.spyOn(cache, 'getOrSet');
      const reader = app.services.get<{ read(): Promise<string> }>('ttl-reader');
      await expect(reader.read()).resolves.toBe('v');
      expect(spy).toHaveBeenCalledTimes(1);
      const [key, factory, options] = spy.mock.calls[0] ?? [];
      expect(key).toBe('ttl:probe');
      expect(options).toEqual({ ttlSeconds: 60, staleSeconds: 30 });
      expect(typeof factory).toBe('function');
      // A staleSeconds-only declaration forwards exactly the stale window;
      // the TTL comes from the service's default, not from the decorator.
      const staleReader = app.services.get<{ read(): Promise<string> }>('stale-only-reader');
      await expect(staleReader.read()).resolves.toBe('v');
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[1]?.[0]).toBe('stale:probe');
      expect(spy.mock.calls[1]?.[2]).toEqual({ staleSeconds: 30 });
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('uses cache.sessions for cache: "sessions"', async () => {
    metadataStore.clear();

    @Injectable({ token: 'session-reader' })
    class SessionReader {
      @Cacheable({ cache: 'sessions', key: () => 'who' })
      async read(): Promise<string> {
        return 'ada';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin(),
        CachePlugin({ name: 'sessions' }),
        DecoratorPlugin({ services: [SessionReader] }),
      ],
    });
    await app.start();
    try {
      const reader = app.services.get<{ read(): Promise<string> }>('session-reader');
      await expect(reader.read()).resolves.toBe('ada');
      const sessions = app.services.get<ICacheStore>('cache.sessions');
      const fallback = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      expect(await sessions.get('who')).toBe('ada');
      expect(await fallback.get('who')).toBeNull();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('re-runs a method returning null, and one returning undefined, on the memory store', async () => {
    metadataStore.clear();

    @Injectable({ token: 'nullable-reader' })
    class NullableReader {
      static returns: string | null | undefined = null;
      static loads = 0;

      @Cacheable({ key: () => 'maybe:null' })
      async read(): Promise<string | null> {
        NullableReader.loads += 1;
        // A lying annotation, on purpose: the decorator refuses `undefined`
        // in the DECLARED result type at compile time, so a method that
        // returns it anyway can only exist behind a cast — exactly the
        // case of untyped code.
        return NullableReader.returns as string | null;
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CachePlugin(), DecoratorPlugin({ services: [NullableReader] })],
    });
    await app.start();
    try {
      const reader = app.services.get<{ read(): Promise<string | null> }>('nullable-reader');
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      // A stored null is a miss: the method runs again on the next call.
      NullableReader.returns = null;
      await expect(reader.read()).resolves.toBeNull();
      await expect(reader.read()).resolves.toBeNull();
      expect(NullableReader.loads).toBe(2);
      // An undefined result has no JSON form: it is returned but not cached,
      // so the method runs again on the next call.
      NullableReader.returns = undefined;
      await expect(reader.read()).resolves.toBeUndefined();
      expect(await cache.get('maybe:null')).toBeNull();
      await expect(reader.read()).resolves.toBeUndefined();
      expect(NullableReader.loads).toBe(4);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('re-runs a method returning null when staleSeconds is set, on the memory store', async () => {
    metadataStore.clear();

    @Injectable({ token: 'stale-nullable-reader' })
    class StaleNullableReader {
      static loads = 0;

      @Cacheable({ key: () => 'maybe:stale-null', ttlSeconds: 60, staleSeconds: 300 })
      async read(): Promise<string | null> {
        StaleNullableReader.loads += 1;
        return null;
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin(),
        DecoratorPlugin({ services: [StaleNullableReader] }),
      ],
    });
    await app.start();
    try {
      const reader = app.services.get<{ read(): Promise<string | null> }>('stale-nullable-reader');
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      // A stale window changes nothing for null: it is a miss, never stored.
      await expect(reader.read()).resolves.toBeNull();
      await expect(reader.read()).resolves.toBeNull();
      expect(StaleNullableReader.loads).toBe(2);
      expect(await cache.has('maybe:stale-null')).toBe(false);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it(
    're-runs a method returning null on Redis too (guarded)',
    { skip: process.env['REDIS_URL'] === undefined },
    async () => {
      metadataStore.clear();
      const url = process.env['REDIS_URL'];
      if (url === undefined) throw new Error('Backend guard failed');

      @Injectable({ token: 'redis-nulls' })
      class RedisNulls {
        static returns: string | null | undefined = null;
        static loads = 0;

        @Cacheable({ key: () => 'redis:maybe' })
        async read(): Promise<string | null> {
          RedisNulls.loads += 1;
          // A lying annotation for the store's runtime backstop — the
          // decorator refuses `undefined` in the declared type (see the
          // memory-store twin).
          return RedisNulls.returns as string | null;
        }
      }

      const prefix = `decorated_cache:${crypto.randomUUID()}:`;
      const store = new RedisStore(prefix, { url });
      await store.connect();
      try {
        const service = new CacheService(store, '', 60);
        const app = createApplication({
          plugins: [
            RuntimePlugin(),
            providerPlugin('redis-cache', CAPABILITIES.CACHE, service),
            DecoratorPlugin({ services: [RedisNulls] }),
          ],
        });
        await app.start();
        try {
          const reader = app.services.get<{ read(): Promise<string | null> }>('redis-nulls');
          // Null: stored and read back as a miss, so the method runs again.
          await expect(reader.read()).resolves.toBeNull();
          await expect(reader.read()).resolves.toBeNull();
          expect(RedisNulls.loads).toBe(2);
          // Undefined: returned but not cached there either.
          RedisNulls.returns = undefined;
          await expect(reader.read()).resolves.toBeUndefined();
          await expect(reader.read()).resolves.toBeUndefined();
          expect(RedisNulls.loads).toBe(4);
        } finally {
          await app.stop();
        }
      } finally {
        await store.disconnect();
        metadataStore.clear();
      }
    },
  );

  it('propagates a throwing method and caches nothing', async () => {
    metadataStore.clear();

    @Injectable({ token: 'boom-reader' })
    class BoomReader {
      static attempts = 0;

      @Cacheable({ key: () => 'boom' })
      async read(): Promise<string> {
        BoomReader.attempts += 1;
        throw new Error(`boom ${BoomReader.attempts}`);
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CachePlugin(), DecoratorPlugin({ services: [BoomReader] })],
    });
    await app.start();
    try {
      const reader = app.services.get<{ read(): Promise<string> }>('boom-reader');
      await expect(reader.read()).rejects.toThrow('boom 1');
      // Nothing was cached: the second call runs the method again.
      await expect(reader.read()).rejects.toThrow('boom 2');
      expect(BoomReader.attempts).toBe(2);
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      expect(await cache.get('boom')).toBeNull();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('refuses an empty or non-string key before the method runs, and propagates a throwing key', async () => {
    metadataStore.clear();

    @Injectable({ token: 'key-probe' })
    class KeyProbe {
      static key: unknown = 'k1';
      static runs = 0;

      @Cacheable({ key: () => KeyProbe.key as string })
      async read(): Promise<string> {
        KeyProbe.runs += 1;
        return 'v';
      }
    }

    @Injectable({ token: 'throwing-key' })
    class ThrowingKey {
      static runs = 0;

      @Cacheable({
        key: () => {
          throw new Error('key exploded');
        },
      })
      async read(): Promise<string> {
        ThrowingKey.runs += 1;
        return 'v';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin(),
        DecoratorPlugin({ services: [KeyProbe, ThrowingKey] }),
      ],
    });
    await app.start();
    try {
      const probe = app.services.get<{ read(): Promise<string> }>('key-probe');
      // Every refusal is a REJECTED promise, never a synchronous throw —
      // `read().catch(...)` attaches before anything rejects.
      const refusalViaCatch = async (key: unknown): Promise<string | undefined> => {
        KeyProbe.key = key;
        let caught: unknown;
        const handled = probe.read().catch((error: unknown): void => {
          caught = error;
        });
        await handled;
        return caught instanceof Error ? caught.message : undefined;
      };
      // Empty string: refused with a TypeError, before the method can run.
      KeyProbe.key = '';
      const emptyMessage = await refusalViaCatch('');
      expect(emptyMessage).toContain('non-empty string');
      expect(KeyProbe.runs).toBe(0);
      // A number: the same refusal, naming the shape it got.
      const numberMessage = await refusalViaCatch(42);
      expect(numberMessage).toContain('a number');
      expect(numberMessage).toContain('non-empty string');
      expect(KeyProbe.runs).toBe(0);
      // A key function that throws propagates its OWN error, as a rejection.
      const thrower = app.services.get<{ read(): Promise<string> }>('throwing-key');
      let throwerCaught: unknown;
      const throwerHandled = thrower.read().catch((error: unknown): void => {
        throwerCaught = error;
      });
      await throwerHandled;
      expect((throwerCaught as Error).message).toBe('key exploded');
      expect(ThrowingKey.runs).toBe(0);
      // And a good key still works afterwards.
      KeyProbe.key = 'k1';
      await expect(probe.read()).resolves.toBe('v');
      expect(KeyProbe.runs).toBe(1);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('never shares a value between two different keys', async () => {
    metadataStore.clear();

    @Injectable({ token: 'greeter' })
    class Greeter {
      @Cacheable({ key: (name: string) => `greeting:${name}` })
      async greet(name: string): Promise<string> {
        return `hello ${name}`;
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CachePlugin(), DecoratorPlugin({ services: [Greeter] })],
    });
    await app.start();
    try {
      const greeter = app.services.get<{ greet(name: string): Promise<string> }>('greeter');
      expect(await greeter.greet('ada')).toBe('hello ada');
      expect(await greeter.greet('grace')).toBe('hello grace');
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      expect(await cache.get('greeting:ada')).toBe('hello ada');
      expect(await cache.get('greeting:grace')).toBe('hello grace');
      // Evicting one key never leaks the other key's value into it.
      await cache.delete('greeting:ada');
      expect(await greeter.greet('ada')).toBe('hello ada');
      expect(await cache.get('greeting:grace')).toBe('hello grace');
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('matches a hand-written getOrSet on a named cache with staleSeconds', async () => {
    metadataStore.clear();

    @Injectable({ token: 'parity-reader' })
    class ParityReader {
      static loads = 0;

      @Cacheable({
        cache: 'deco-side',
        key: () => 'parity',
        ttlSeconds: 60,
        staleSeconds: 30,
      })
      async read(): Promise<string> {
        ParityReader.loads += 1;
        return `v${ParityReader.loads}`;
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin({ name: 'deco-side' }),
        CachePlugin({ name: 'hand-side' }),
        DecoratorPlugin({ services: [ParityReader] }),
      ],
    });
    await app.start();
    try {
      const reader = app.services.get<{ read(): Promise<string> }>('parity-reader');
      // The hand-written side drives the SAME CacheService method through a
      // named instance, so both sides run one implementation.
      const handCache = app.services.get<ICacheStore>('cache.hand-side') as CacheService;
      let handLoads = 0;
      const handLoader = (): Promise<string> => {
        handLoads += 1;
        return Promise.resolve(`v${handLoads}`);
      };
      const options = { ttlSeconds: 60, staleSeconds: 30 };

      // Both sides drive the same sequence: miss, hit, hit.
      const decorated = [await reader.read(), await reader.read(), await reader.read()];
      const hand = [
        await handCache.getOrSet('parity', handLoader, options),
        await handCache.getOrSet('parity', handLoader, options),
        await handCache.getOrSet('parity', handLoader, options),
      ];
      expect(decorated).toEqual(['v1', 'v1', 'v1']);
      expect(hand).toEqual(['v1', 'v1', 'v1']);
      expect(ParityReader.loads).toBe(1);
      expect(handLoads).toBe(1);
      // Identical store contents: getOrSet unwraps the SWR envelope on both.
      const decoCache = app.services.get<ICacheStore>('cache.deco-side');
      expect(await decoCache.get('parity')).toBe(await handCache.get('parity'));
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });
});

describe('@CacheEvict', () => {
  it('evicts after the method resolves and returns its result', async () => {
    metadataStore.clear();

    @Injectable({ token: 'profile-writer' })
    class ProfileWriter {
      // The key mirrors the method's WHOLE argument tuple.
      @CacheEvict({ key: (id: string, _next: string) => `profile:${id}` })
      async write(_id: string, next: string): Promise<string> {
        return next;
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CachePlugin(), DecoratorPlugin({ services: [ProfileWriter] })],
    });
    await app.start();
    try {
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      await cache.set('profile:ada', 'old', 60);
      const writer = app.services.get<{
        write(id: string, next: string): Promise<string>;
      }>('profile-writer');
      await expect(writer.write('ada', 'new')).resolves.toBe('new');
      expect(await cache.get('profile:ada')).toBeNull();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('evicts nothing when the method throws', async () => {
    metadataStore.clear();

    @Injectable({ token: 'failing-writer' })
    class FailingWriter {
      @CacheEvict({ key: (id: string) => `profile:${id}` })
      async write(_id: string): Promise<never> {
        throw new Error('write failed');
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CachePlugin(), DecoratorPlugin({ services: [FailingWriter] })],
    });
    await app.start();
    try {
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      await cache.set('profile:ada', 'old', 60);
      const writer = app.services.get<{ write(id: string): Promise<never> }>('failing-writer');
      await expect(writer.write('ada')).rejects.toThrow('write failed');
      expect(await cache.get('profile:ada')).toBe('old');
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('clears exactly the named cache with allEntries: true', async () => {
    metadataStore.clear();

    @Injectable({ token: 'broom' })
    class Broom {
      @CacheEvict({ allEntries: true, cache: 'evict-side' })
      async sweep(): Promise<string> {
        return 'swept';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin({ name: 'evict-side' }),
        CachePlugin({ name: 'keep-side' }),
        DecoratorPlugin({ services: [Broom] }),
      ],
    });
    await app.start();
    try {
      const evictSide = app.services.get<ICacheStore>('cache.evict-side');
      const keepSide = app.services.get<ICacheStore>('cache.keep-side');
      await evictSide.set('a', '1', 60);
      await keepSide.set('a', '1', 60);
      const broom = app.services.get<{ sweep(): Promise<string> }>('broom');
      await expect(broom.sweep()).resolves.toBe('swept');
      expect(await evictSide.get('a')).toBeNull();
      expect(await keepSide.get('a')).toBe('1');
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  describe('when the eviction fails', () => {
    /** A cache whose every mutation refuses, so the eviction fails after the method succeeded. */
    function brokenCache(): CacheService {
      const refuse = (): Promise<never> =>
        Promise.reject(
          Object.assign(new Error('DEL report:ada refused'), { code: 'ECONNREFUSED' }),
        );
      // The store SPI (`CacheStore`) is not part of the cache-plugin barrel;
      // the double satisfies it structurally.
      const backend = {
        get: () => Promise.resolve(null),
        set: () => Promise.resolve(undefined),
        has: () => Promise.resolve(false),
        delete: refuse,
        clear: refuse,
      };
      return new CacheService(backend as never, '', 60);
    }

    function warnings(): { readonly plugin: IPlugin; readonly lines: unknown[][] } {
      const lines: unknown[][] = [];
      const logger = Object.fromEntries(
        ['fatal', 'error', 'info', 'debug', 'trace'].map((level) => [level, () => undefined]),
      );
      Object.assign(logger, { warn: (...line: unknown[]) => lines.push(line) });
      return { plugin: providerPlugin('logger', CAPABILITIES.LOGGER, logger), lines };
    }

    interface Reports {
      save(id: string): Promise<string>;
      reset(): Promise<string>;
      badKey(id: string): Promise<string>;
    }

    async function withReports(
      plugins: readonly IPlugin[],
      run: (reports: Reports) => Promise<void>,
    ): Promise<void> {
      metadataStore.clear();

      @Injectable({ token: 'reports' })
      class ReportWriter implements Reports {
        @CacheEvict({ key: (id: string) => `report:${id}` })
        async save(id: string): Promise<string> {
          return `saved ${id}`;
        }

        @CacheEvict({ allEntries: true })
        async reset(): Promise<string> {
          return 'reset';
        }

        @CacheEvict({ key: (_id: string) => '' })
        async badKey(id: string): Promise<string> {
          return id;
        }
      }

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          ...plugins,
          providerPlugin('broken-cache', CAPABILITIES.CACHE, brokenCache()),
          DecoratorPlugin({ services: [ReportWriter] }),
        ],
      });
      await app.start();
      try {
        await run(app.services.get<Reports>('reports'));
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    }

    it('returns the result and logs one warning without the key', async () => {
      const { plugin, lines } = warnings();
      await withReports([plugin], async (reports) => {
        await expect(reports.save('ada')).resolves.toBe('saved ada');
        await expect(reports.reset()).resolves.toBe('reset');
      });
      const fault = { class: 'ReportWriter', error: 'Error', code: 'ECONNREFUSED' };
      expect(lines).toEqual([
        [expect.stringContaining('eviction failed'), { ...fault, method: 'save' }],
        [expect.stringContaining('eviction failed'), { ...fault, method: 'reset' }],
      ]);
      expect(JSON.stringify(lines)).not.toContain('ada');
    });

    it('returns the result when the logger throws', async () => {
      const logger = {
        warn: () => {
          throw new Error('logger down');
        },
        info: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      };
      const plugin = providerPlugin('logger', CAPABILITIES.LOGGER, logger);
      await withReports([plugin], async (reports) => {
        await expect(reports.save('ada')).resolves.toBe('saved ada');
      });
    });

    it('returns the result without a logger', async () => {
      await withReports([], async (reports) => {
        await expect(reports.save('ada')).resolves.toBe('saved ada');
      });
    });

    it('still rejects for a key function that gives no key', async () => {
      const { plugin, lines } = warnings();
      await withReports([plugin], async (reports) => {
        await expect(reports.badKey('ada')).rejects.toThrow(TypeError);
      });
      expect(lines).toEqual([]);
    });

    it('does not roll back the transaction around the call', async () => {
      const outcomes: string[] = [];
      const database = {
        transaction: async (work: () => Promise<unknown>) => {
          try {
            const result = await work();
            outcomes.push('commit');
            return result;
          } catch (error) {
            outcomes.push('rollback');
            throw error;
          }
        },
      };
      metadataStore.clear();

      @Injectable({ token: 'orders' })
      class Orders {
        @Transactional()
        @CacheEvict({ key: (id: string) => `order:${id}` })
        async place(id: string): Promise<string> {
          return id;
        }
      }

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          providerPlugin('database', CAPABILITIES.DATABASE, database),
          providerPlugin('broken-cache', CAPABILITIES.CACHE, brokenCache()),
          DecoratorPlugin({ services: [Orders] }),
        ],
      });
      await app.start();
      try {
        const orders = app.services.get<{ place(id: string): Promise<string> }>('orders');
        await expect(orders.place('o-1')).resolves.toBe('o-1');
        expect(outcomes).toEqual(['commit']);
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    });
  });

  it('refuses both key and allEntries, or neither, at start with the class and method named', async () => {
    metadataStore.clear();
    const cases: readonly {
      readonly title: string;
      readonly build: () => IPlugin[];
      readonly label: string;
    }[] = [
      {
        title: 'both key and allEntries',
        build: () => {
          class BothEvict {
            // @ts-expect-error -- both arms is a type error; the start walk
            // refuses it for JavaScript callers.
            @CacheEvict({ key: () => 'k', allEntries: true })
            async go(): Promise<void> {}
          }
          return [CachePlugin(), DecoratorPlugin({ services: [BothEvict] })];
        },
        label: 'BothEvict.go',
      },
      {
        title: 'neither key nor allEntries',
        build: () => {
          class NeitherEvict {
            // @ts-expect-error -- `{}` matches neither union arm; the runtime
            // walk is the refusal JS callers (and this test) exercise.
            @CacheEvict({})
            async go(): Promise<void> {}
          }
          return [CachePlugin(), DecoratorPlugin({ services: [NeitherEvict] })];
        },
        label: 'NeitherEvict.go',
      },
    ];
    try {
      for (const testCase of cases) {
        const app = createApplication({ plugins: [RuntimePlugin(), ...testCase.build()] });
        const outcome = await app.start().then(
          () => 'started',
          (error: unknown) => error,
        );
        expect(outcome, testCase.title).toBeInstanceOf(Error);
        const message = (outcome as Error).message;
        expect(message, testCase.title).toContain(testCase.label);
        expect(message, testCase.title).toContain('@CacheEvict');
        expect(message, testCase.title).toContain("'key' and 'allEntries'");
      }
    } finally {
      metadataStore.clear();
    }
  });

  it('matches a hand-written delete against the same named cache', async () => {
    metadataStore.clear();

    @Injectable({ token: 'single-evictor' })
    class SingleEvictor {
      @CacheEvict({ cache: 'deco-side', key: () => 'same' })
      async evict(): Promise<void> {}
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin({ name: 'deco-side' }),
        CachePlugin({ name: 'hand-side' }),
        DecoratorPlugin({ services: [SingleEvictor] }),
      ],
    });
    await app.start();
    try {
      const decoSide = app.services.get<ICacheStore>('cache.deco-side');
      const handSide = app.services.get<ICacheStore>('cache.hand-side');
      await decoSide.set('same', 'v', 60);
      await handSide.set('same', 'v', 60);
      const evictor = app.services.get<{ evict(): Promise<void> }>('single-evictor');
      await expect(evictor.evict()).resolves.toBeUndefined();
      await expect(handSide.delete('same')).resolves.toBe(true);
      expect(await decoSide.get('same')).toBeNull();
      expect(await handSide.get('same')).toBeNull();
      expect(await decoSide.has('same')).toBe(false);
      expect(await handSide.has('same')).toBe(false);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });
});
