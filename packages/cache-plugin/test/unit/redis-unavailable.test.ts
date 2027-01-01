import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, httpStatusHintOf } from '@setu-ts/common';
import type { ILogger, ICacheStore, IPlugin, ITransactionScope } from '@setu-ts/common';
import { errorHandler, notFound } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { registeredLogger } from '../../../../test/fixtures/registered-logger.ts';
import type { CachePluginOptions } from '../../src/index.ts';
import {
  cacheMiddleware,
  CachePlugin,
  CacheService,
  CacheStoreUnavailableError,
  MemoryStore,
  RecursiveCacheLoadError,
  RedisStore,
} from '../../src/index.ts';
import { createFakeIoredis } from '../fixtures/fake-ioredis-client.ts';

const refused = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });

function log(warn: ILogger['warn']): ILogger {
  const discard = (): void => {};
  const logger: ILogger = {
    level: 'warn',
    warn,
    fatal: discard,
    error: discard,
    info: discard,
    debug: discard,
    trace: discard,
    child: () => logger,
  };
  return logger;
}

function application(cachePlugin: IPlugin, logger: ILogger, other: readonly IPlugin[] = []) {
  const app = createApplication({
    plugins: [RuntimePlugin(), registeredLogger(logger), cachePlugin, ...other],
  });
  app.middleware.add(errorHandler(), { priority: 0, name: 'errors' });
  return app;
}

function harness(whenUnavailable?: CachePluginOptions['whenUnavailable']) {
  const { client, data } = createFakeIoredis();
  const read = client.get.bind(client);
  const get = vi.spyOn(client, 'get');
  const set = vi.spyOn(client, 'set');
  const warn = vi.fn();
  const app = application(
    CachePlugin({
      store: 'redis',
      options: { client, defaultTtlSeconds: 30 },
      ...(whenUnavailable === undefined ? {} : { whenUnavailable }),
    }),
    log(warn),
  );
  return {
    app,
    client,
    read,
    get,
    set,
    warn,
    data,
    cache: () => app.services.get(CAPABILITIES.CACHE) as CacheService,
    request: (url: string, headers?: Record<string, string>) =>
      app.inject({ method: 'GET', url, ...(headers === undefined ? {} : { headers }) }),
  };
}

describe('RedisStore connection faults', () => {
  for (const operation of ['get', 'set', 'delete', 'has', 'clear'] as const) {
    for (const fault of [true, false]) {
      it(`${operation} ${fault ? 'wraps connection faults' : 'preserves command errors'}`, async () => {
        const original = Object.freeze(
          Object.assign(
            new Error(fault ? 'outage' : 'WRONGTYPE'),
            fault ? { code: 'ECONNRESET' } : {},
          ),
        );
        const { client } = createFakeIoredis();
        const reject = (): Promise<never> => Promise.reject(original);
        client.get = reject;
        client.set = reject;
        client.del = reject;
        client.exists = reject;
        client.scan = reject;
        const store = new RedisStore('m113b:', { client });
        await store.connect();
        const run = () =>
          operation === 'get'
            ? store.get('k')
            : operation === 'set'
              ? store.set('k', 1)
              : operation === 'delete'
                ? store.delete('k')
                : operation === 'has'
                  ? store.has('k')
                  : store.clear();
        try {
          const error = await run().catch((caught: unknown) => caught);
          if (fault) {
            expect(error).toBeInstanceOf(CacheStoreUnavailableError);
            expect((error as Error).cause).toBe(original);
            expect(httpStatusHintOf(error)).toEqual({
              status: 503,
              title: 'Service Unavailable',
              detail: 'The cache is temporarily unavailable.',
            });
          } else expect(error).toBe(original);
        } finally {
          await store.disconnect();
        }
      });
    }
  }
});

describe('cache read outages', () => {
  it('shares one loader and one public response, logs once, and caches again after recovery', async () => {
    const { app, cache, get, read, request, set, warn } = harness();
    const load = vi.fn(() => Promise.resolve('loaded'));
    const handler = vi.fn();
    const gate = Promise.withResolvers<void>();
    app.router.get('/response', {
      middleware: [cacheMiddleware()],
      handler: async (ctx) => {
        handler();
        await gate.promise;
        return ctx.response.text('answered');
      },
    });
    await app.start();
    try {
      get.mockRejectedValue(refused);
      await expect(cache().get('private-key')).rejects.toBeInstanceOf(CacheStoreUnavailableError);
      expect(warn).not.toHaveBeenCalled();
      const values = await Promise.all(
        Array.from({ length: 4 }, () => cache().getOrSet('private-key', load)),
      );
      expect(values).toEqual(['loaded', 'loaded', 'loaded', 'loaded']);
      expect(load).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(2);
      const waiting = Promise.all(Array.from({ length: 4 }, () => request('/response')));
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(6));
      gate.resolve();
      for (const response of await waiting) {
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe('answered');
        expect(response.headers.get('x-cache')).toBe('MISS');
      }
      expect(handler).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining('Cache read failed'),
          { operation: 'get', error: 'CacheStoreUnavailableError' },
        ],
      ]);

      get.mockImplementation(read);
      await expect(cache().getOrSet('private-key', load)).resolves.toBe('loaded');
      await expect(cache().getOrSet('private-key', load)).resolves.toBe('loaded');
      expect(load).toHaveBeenCalledTimes(2);
      expect((await request('/response')).headers.get('x-cache')).toBe('MISS');
      expect((await request('/response')).headers.get('x-cache')).toBe('HIT');
      expect(handler).toHaveBeenCalledTimes(2);
      expect(set).toHaveBeenCalledTimes(2);

      get.mockRejectedValue(refused);
      expect((await request('/response')).headers.get('x-cache')).toBe('MISS');
      expect(warn).toHaveBeenCalledTimes(2);
      expect(set).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve();
      await app.stop();
    }
  });

  it('propagates both read errors with refuse, and errorHandler answers 503', async () => {
    const { app, cache, get, request, set } = harness('refuse');
    const work = vi.fn(() => Promise.resolve('loaded'));
    const caught = vi.fn();
    app.middleware.add(
      async (_ctx, next) => {
        try {
          await next();
        } catch (error) {
          caught(error);
          throw error;
        }
      },
      { priority: 1, name: 'record-error' },
    );
    app.router.get('/value', async (ctx) => ctx.response.text(await cache().getOrSet('k', work)));
    app.router.get('/response', {
      middleware: [cacheMiddleware()],
      handler: async (ctx) => ctx.response.text(await work()),
    });
    await app.start();
    try {
      get.mockRejectedValue(refused);
      await expect(cache().getOrSet('k', work)).rejects.toBeInstanceOf(CacheStoreUnavailableError);
      expect((await request('/value')).statusCode).toBe(503);
      expect((await request('/response')).statusCode).toBe(503);
      expect(caught.mock.calls).toEqual([
        [expect.any(CacheStoreUnavailableError)],
        [expect.any(CacheStoreUnavailableError)],
      ]);
      expect(work).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    } finally {
      await app.stop();
    }
  });

  it('replaces a cancelled outage loader without repeating the failed read', async () => {
    const { app, cache, get, set } = harness();
    await app.start();
    try {
      get.mockRejectedValue(refused);
      const gate = Promise.withResolvers<string>();
      const load = vi.fn(() => gate.promise);
      const replacement = vi.fn(() => Promise.resolve('loaded'));
      const first = cache().getOrSet('k', load);
      const cancelled = expect(first).rejects.toMatchObject({ name: 'AbortError' });
      const waiting = Promise.all([
        cache().getOrSet('k', replacement),
        cache().getOrSet('k', replacement),
      ]);
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
      gate.reject(new DOMException('cancelled', 'AbortError'));
      await cancelled;
      await expect(waiting).resolves.toEqual(['loaded', 'loaded']);
      expect(replacement).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
    } finally {
      await app.stop();
    }
  });

  it('logs a failed placement read once across both cache entry points', async () => {
    const { app, cache, get, request, set, warn } = harness();
    app.router.get('/response', {
      middleware: [cacheMiddleware()],
      handler: (ctx) => ctx.response.text('page'),
    });
    await app.start();
    try {
      get.mockResolvedValueOnce(null).mockRejectedValue(refused);
      expect((await request('/response')).headers.get('x-cache')).toBe('MISS');
      await expect(cache().getOrSet('k', () => Promise.resolve('loaded'))).resolves.toBe('loaded');
      expect(get).toHaveBeenCalledTimes(3);
      expect(set).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining('Cache read failed'),
          { operation: 'get', error: 'CacheStoreUnavailableError' },
        ],
      ]);
    } finally {
      await app.stop();
    }
  });

  it('does not end a write outage when a placement stops at its read', async () => {
    const { app, cache, get, request, set, warn } = harness();
    app.router.get('/response', {
      middleware: [cacheMiddleware()],
      handler: (ctx) => ctx.response.text('page'),
    });
    await app.start();
    try {
      set.mockRejectedValue(refused);
      const loaded = () => Promise.resolve('loaded');
      await expect(cache().getOrSet('a', loaded)).resolves.toBe('loaded');
      get.mockResolvedValueOnce(null).mockRejectedValueOnce(refused);
      expect((await request('/response')).headers.get('x-cache')).toBe('MISS');
      await expect(cache().getOrSet('b', loaded)).resolves.toBe('loaded');
      const lines = warn.mock.calls.map(([message]) => String(message).split(';')[0]);
      expect(lines).toEqual(['Cache write failed', 'Cache read failed']);
    } finally {
      await app.stop();
    }
  });

  it('does not end a write outage when the key was deleted before its placement', async () => {
    const { app, cache, get, request, set, warn } = harness();
    app.router.get('/response', {
      middleware: [cacheMiddleware()],
      handler: async (ctx) => {
        // The first read of this request is the middleware's own look-up of the response.
        const looked = String(get.mock.calls[before]?.[0]).replace('cache:default:', '');
        await cache().delete(looked);
        return ctx.response.text('page');
      },
    });
    let before = 0;
    await app.start();
    try {
      set.mockRejectedValue(refused);
      const loaded = () => Promise.resolve('loaded');
      await expect(cache().getOrSet('a', loaded)).resolves.toBe('loaded');
      set.mockClear();
      before = get.mock.calls.length;
      expect((await request('/response')).headers.get('x-cache')).toBe('MISS');
      expect(set).not.toHaveBeenCalled();
      await expect(cache().getOrSet('b', loaded)).resolves.toBe('loaded');
      const lines = warn.mock.calls.map(([message]) => String(message).split(';')[0]);
      expect(lines).toEqual(['Cache write failed']);
    } finally {
      await app.stop();
    }
  });

  it('skips a second read and the write for a stale-window miss in both transaction states', async () => {
    const { client } = createFakeIoredis();
    const get = vi.spyOn(client, 'get').mockRejectedValue(refused);
    const set = vi.spyOn(client, 'set');
    const store = new RedisStore('app:', { client });
    await store.connect();
    let open = true;
    let settle: ((committed: boolean) => void) | undefined;
    const cache = new CacheService(store, 'app:', 30, {
      now: () => 0,
      uuid: () => 'id',
      isOpen: () => open,
      onSettled: (callback) => {
        if (open) settle = callback;
        return open;
      },
    });
    try {
      await expect(
        cache.getOrSet('k', () => Promise.resolve(open), { staleSeconds: 20 }),
      ).resolves.toBe(true);
      open = false;
      settle?.(true);
      await expect(
        cache.getOrSet('k', () => Promise.resolve(open), { staleSeconds: 20 }),
      ).resolves.toBe(false);
      expect(get).toHaveBeenCalledTimes(2);
      expect(set).not.toHaveBeenCalled();
    } finally {
      await store.disconnect();
    }
  });

  /** A service on a Redis whose reads fail after 15 seconds, with callers that wait 5. */
  async function hanging(whenUnavailable: 'load' | 'refuse') {
    vi.useFakeTimers();
    const { client } = createFakeIoredis();
    const get = vi.spyOn(client, 'get').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('Command timed out')), 15_000);
        }),
    );
    const set = vi.spyOn(client, 'set');
    const store = new RedisStore('app:', { client });
    await store.connect();
    const cache = new CacheService(store, 'app:', undefined, {
      now: () => 0,
      uuid: () => 'id',
      whenUnavailable,
      joinTimeoutMs: 5_000,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    return { cache, get, set, store };
  }

  it('loads without the store when a waiter overtakes a load still reading it', async () => {
    const { cache, get, set, store } = await hanging('load');
    const load = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return 'loaded';
    });
    const done: number[] = [];
    try {
      const all = Promise.all(
        Array.from({ length: 5 }, async (_, caller) => {
          const value = await cache.getOrSet('k', load);
          done.push(caller);
          return value;
        }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(done.sort()).toEqual([0, 1, 2, 3, 4]);
      expect(get).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(all).resolves.toEqual(Array.from({ length: 5 }, () => 'loaded'));
      expect(load).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
    } finally {
      await store.disconnect();
      vi.useRealTimers();
    }
  });

  it('keeps skipping the store when the loader is slow too', async () => {
    const { cache, get, store } = await hanging('load');
    const load = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return 'loaded';
    });
    try {
      const all = Promise.all(Array.from({ length: 3 }, () => cache.getOrSet('k', load)));
      await vi.runAllTimersAsync();
      await expect(all).resolves.toEqual(['loaded', 'loaded', 'loaded']);
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      await store.disconnect();
      vi.useRealTimers();
    }
  });

  it("reads again after a takeover with whenUnavailable: 'refuse'", async () => {
    const { cache, get, store } = await hanging('refuse');
    const load = vi.fn(() => Promise.resolve('loaded'));
    try {
      const all = Promise.allSettled([cache.getOrSet('k', load), cache.getOrSet('k', load)]);
      await vi.runAllTimersAsync();
      expect((await all).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
      expect(get).toHaveBeenCalledTimes(2);
      expect(load).not.toHaveBeenCalled();
    } finally {
      await store.disconnect();
      vi.useRealTimers();
    }
  });

  it('shares a run only within one variant when the variant read fails', async () => {
    const { app, get, read, request } = harness();
    let outage = false;
    const gate = Promise.withResolvers<void>();
    app.router.get('/pages', {
      middleware: [cacheMiddleware()],
      handler: async (ctx) => {
        const language = ctx.request.headers.get('accept-language') ?? '';
        if (outage) await gate.promise;
        else ctx.response.header('Vary', 'Accept-Language');
        return ctx.response.text(language);
      },
    });
    await app.start();
    try {
      await request('/pages', { 'accept-language': 'en' });
      const indexKey = get.mock.calls[0]?.[0];
      outage = true;
      get.mockClear();
      get.mockImplementation((key) => (key === indexKey ? read(key) : Promise.reject(refused)));
      const both = Promise.all(
        ['en', 'de'].map((language) => request('/pages', { 'accept-language': language })),
      );
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(4));
      gate.resolve();
      expect((await both).map((response) => response.body)).toEqual(['en', 'de']);
    } finally {
      gate.resolve();
      await app.stop();
    }
  });

  it('answers an HTTP request after a single timed-out Redis read', async () => {
    const { app, get, request, set } = harness();
    app.router.get('/response', {
      middleware: [cacheMiddleware()],
      handler: (ctx) => ctx.response.text('page'),
    });
    await app.start();
    vi.useFakeTimers();
    const started = Promise.withResolvers<void>();
    get.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('Command timed out')), 15_000);
          started.resolve();
        }),
    );
    try {
      const pending = request('/response');
      await started.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(get).toHaveBeenCalledTimes(1);
      const response = await pending;
      expect(response.statusCode).toBe(200);
      expect(response.headers.get('x-cache')).toBe('MISS');
      expect(set).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await app.stop();
    }
  });

  it.each(['cookie', 'vary', 'variant-read'] as const)(
    'does not pass on a %s response during a failed lookup',
    async (kind) => {
      const { app, request, get, read, set } = harness();
      const handler = vi.fn();
      const gate = Promise.withResolvers<void>();
      let outage = false;
      app.router.get('/pages', {
        middleware: [cacheMiddleware()],
        handler: async (ctx) => {
          handler();
          if (outage) await gate.promise;
          if (kind !== 'cookie') ctx.response.header('Vary', 'Accept-Language');
          else ctx.response.header('Cache-Control', 'public');
          return ctx.response.text('page');
        },
      });
      await app.start();
      try {
        if (kind === 'variant-read') {
          await request('/pages');
          expect((await request('/pages')).headers.get('x-cache')).toBe('HIT');
        }
        handler.mockClear();
        set.mockClear();
        outage = true;
        // A successful index read followed by an unavailable variant must also skip placement.
        const indexKey = get.mock.calls[0]?.[0];
        get.mockClear();
        get.mockImplementation((key) =>
          kind === 'variant-read' && key === indexKey ? read(key) : Promise.reject(refused),
        );
        const headers = kind === 'cookie' ? { cookie: 'session=mine' } : undefined;
        const waiting = Promise.all([request('/pages', headers), request('/pages', headers)]);
        await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(kind === 'variant-read' ? 4 : 2));
        gate.resolve();
        for (const response of await waiting) expect(response.headers.get('x-cache')).toBe('MISS');
        expect(handler).toHaveBeenCalledTimes(2);
        expect(set).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
        await app.stop();
      }
    },
  );

  it('propagates command and application errors and leaves invalid keys and recursive loads as errors', async () => {
    const { app, cache, client, data, get, read, request, set } = harness();
    const wrongType = new Error('WRONGTYPE');
    const load = vi.fn(() => Promise.resolve('value'));
    const own = vi.fn();
    app.middleware.add(
      async (_ctx, next) => {
        try {
          await next();
        } catch (error) {
          own(error);
          throw error;
        }
      },
      { priority: 1, name: 'record-error' },
    );
    app.router.get('/response', {
      middleware: [cacheMiddleware()],
      handler: async (ctx) => ctx.response.text((await cache().get<string>('nested')) ?? 'ok'),
    });
    await app.start();
    try {
      await expect(cache().getOrSet('', load)).rejects.toBeInstanceOf(TypeError);
      expect(get).not.toHaveBeenCalled();
      data.set('cache:default:raw', 'raw redis string');
      await expect(cache().getOrSet('raw', load)).resolves.toBe('raw redis string');
      get.mockResolvedValueOnce('"not a cached response"');
      expect((await request('/response')).headers.get('x-cache')).toBe('MISS');
      expect(set).toHaveBeenCalledTimes(1);
      set.mockClear();
      get.mockRejectedValue(wrongType);
      await expect(cache().getOrSet('k', load)).rejects.toBe(wrongType);
      expect((await request('/response')).statusCode).toBe(500);
      expect(own).toHaveBeenCalledWith(wrongType);
      expect(load).not.toHaveBeenCalled();

      get.mockImplementation(read);
      await expect(cache().getOrSet('k', () => cache().getOrSet('k', load))).rejects.toBeInstanceOf(
        RecursiveCacheLoadError,
      );
      const applicationError = new Error('application failed');
      await expect(cache().getOrSet('k', () => Promise.reject(applicationError))).rejects.toBe(
        applicationError,
      );
      get.mockRejectedValue(refused);
      await expect(cache().getOrSet('k', () => cache().get('nested'))).rejects.toBeInstanceOf(
        CacheStoreUnavailableError,
      );
      expect((await request('/response')).statusCode).toBe(503);
      expect(own).toHaveBeenLastCalledWith(expect.any(CacheStoreUnavailableError));
      expect(set).not.toHaveBeenCalled();

      vi.spyOn(client, 'del').mockRejectedValue(refused);
      vi.spyOn(client, 'scan').mockRejectedValue(refused);
      set.mockRejectedValue(refused);
      for (const call of [
        () => cache().get('k'),
        () => cache().set('k', 'value'),
        () => cache().setNow('k', 'value'),
        () => cache().has('k'),
        () => cache().delete('k'),
        () => cache().clear(),
      ]) {
        await expect(call()).rejects.toBeInstanceOf(CacheStoreUnavailableError);
      }
    } finally {
      await app.stop();
    }
  });

  it('caches a sent 404 and runs the handler for each thrown 404', async () => {
    const { app, request } = harness();
    const sent = vi.fn();
    const thrown = vi.fn();
    app.router.get('/sent', {
      middleware: [cacheMiddleware({ cacheableStatuses: [200, 404] })],
      handler: (ctx) => {
        sent();
        return ctx.response.status(404).text('missing');
      },
    });
    app.router.get('/thrown', {
      middleware: [cacheMiddleware({ cacheableStatuses: [200, 404] })],
      handler: () => {
        thrown();
        throw notFound('missing');
      },
    });
    await app.start();
    try {
      await request('/sent');
      expect((await request('/sent')).headers.get('x-cache')).toBe('HIT');
      expect(sent).toHaveBeenCalledTimes(1);
      for (let call = 0; call < 2; call++) expect((await request('/thrown')).statusCode).toBe(404);
      expect(thrown).toHaveBeenCalledTimes(2);
    } finally {
      await app.stop();
    }
  });
});

describe('outage policy with application stores', () => {
  it('does not share from an open transaction', async () => {
    const backend = new MemoryStore('');
    const outage = new CacheStoreUnavailableError(refused);
    const get = vi.spyOn(backend, 'get').mockRejectedValue(outage);
    const set = vi.spyOn(backend, 'set');
    const callbacks: ((committed: boolean) => void)[] = [];
    let open = true;
    const scope: ITransactionScope = {
      isOpen: () => open,
      onSettled: (callback) => {
        if (open) callbacks.push(callback);
        return open;
      },
    };
    const scopePlugin: IPlugin = {
      name: 'scope',
      version: '1',
      provides: [CAPABILITIES.TRANSACTION_SCOPE],
      register: (ctx) => void ctx.services.register(CAPABILITIES.TRANSACTION_SCOPE, scope),
    };
    const app = application(
      CachePlugin({ store: 'custom', options: { store: backend } }),
      log(vi.fn()),
      [scopePlugin],
    );
    const gate = Promise.withResolvers<void>();
    const handler = vi.fn();
    app.router.get('/pages', {
      middleware: [cacheMiddleware()],
      handler: async (ctx) => {
        const call = handler.mock.calls.length + 1;
        handler();
        await gate.promise;
        return ctx.response.text(String(call));
      },
    });
    await app.start();
    try {
      const both = Promise.all([1, 2].map(() => app.inject({ method: 'GET', url: '/pages' })));
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      gate.resolve();
      expect((await both).map((response) => response.body)).toEqual(['1', '2']);
      open = false;
      for (const callback of callbacks) callback(true);
      await app.inject({ method: 'GET', url: '/pages' });
      expect(set).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await app.stop();
    }
  });

  it('allows a bare store to recover and warns again on the next outage', async () => {
    const backend = new MemoryStore('');
    const get = vi.spyOn(backend, 'get');
    const warn = vi.fn();
    const app = application(
      {
        name: 'bare-cache',
        version: '1',
        provides: [CAPABILITIES.CACHE],
        register: (ctx) => void ctx.services.register<ICacheStore>(CAPABILITIES.CACHE, backend),
      },
      log(warn),
    );
    app.router.get('/pages', {
      middleware: [cacheMiddleware()],
      handler: (ctx) => ctx.response.text('page'),
    });
    await app.start();
    const request = () => app.inject({ method: 'GET', url: '/pages' });
    try {
      const outage = new CacheStoreUnavailableError(refused);
      get.mockRejectedValueOnce(outage).mockRejectedValueOnce(outage);
      expect((await request()).headers.get('x-cache')).toBe('MISS');
      expect((await request()).headers.get('x-cache')).toBe('MISS');
      expect(warn).toHaveBeenCalledTimes(1);
      expect((await request()).headers.get('x-cache')).toBe('MISS');
      expect((await request()).headers.get('x-cache')).toBe('HIT');
      get.mockRejectedValueOnce(outage);
      expect((await request()).headers.get('x-cache')).toBe('MISS');
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      await app.stop();
    }
  });
});

describe('cache startup settings', () => {
  it('rejects an unknown whenUnavailable policy at construction', () => {
    expect(() => CachePlugin({ whenUnavailable: 'ignore' as 'load' })).toThrow('whenUnavailable');
  });

  it.each(['memory', 'noop', 'redis'] as const)(
    'warns once about defined options that %s ignores',
    async (store) => {
      const { client } = createFakeIoredis();
      const warn = vi.fn();
      const url = 'redis://user:password@localhost';
      const options =
        store === 'redis'
          ? { client, maxSize: 0, maxBytes: -456 }
          : { client, url, commandTimeoutMs: 123, maxSize: 456, maxBytes: 789 };
      const app = application(CachePlugin({ store, options }), log(warn));
      await app.start();
      try {
        const message = String(warn.mock.calls[0]?.[0]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(message).toContain(`uses the '${store}' store`);
        if (store !== 'redis') {
          for (const option of ['url', 'client', 'commandTimeoutMs']) {
            expect(message).toContain(`options.${option} needs store: 'redis'`);
          }
        }
        for (const option of ['maxSize', 'maxBytes']) {
          if (store === 'memory') expect(message).not.toContain(option);
          else expect(message).toContain(`options.${option} needs store: 'memory'`);
        }
        expect(message).not.toContain('password');
        expect(message).not.toMatch(/123|456|789|\b0\b/);
      } finally {
        await app.stop();
      }
    },
  );

  it('omits undefined options and keeps starting with a throwing warning logger', async () => {
    const warn = vi.fn(() => {
      throw new Error('logger failed');
    });
    const omitted = application(
      CachePlugin({
        options: { url: undefined } as CachePluginOptions['options'] & object,
      }),
      log(warn),
    );
    await omitted.start();
    try {
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await omitted.stop();
    }
    const ignored = application(CachePlugin({ options: { url: 'redis://localhost' } }), log(warn));
    await ignored.start();
    try {
      expect(warn).toHaveBeenCalledTimes(1);
      const cache = ignored.services.get(CAPABILITIES.CACHE) as CacheService;
      await expect(cache.getOrSet('working', () => Promise.resolve('memory'))).resolves.toBe(
        'memory',
      );
    } finally {
      await ignored.stop();
    }
  });
});
