/* eslint-disable require-await -- test fixtures use sync methods matching async interface signatures */
/**
 * The `'custom'` store arm: `CustomStore` forwarding against a
 * recording fake, the plugin's option refusals, prefixed keys and
 * `getOrSet` through a real kernel app, and the health indicator's honest
 * `reachable: 'unknown'` for a store without a probe.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import type { ICacheStore, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import type { HttpMethod } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { CachePlugin } from '../../src/plugin/cache-plugin.ts';
import { CustomStore } from '../../src/stores/custom-store.ts';

interface RecordedCall {
  method: string;
  args: unknown[];
}

/**
 * A map-backed {@linkcode ICacheStore} that records every call — the
 * forwarding assertions read the record, the app-level assertions read the
 * values back through the same store.
 */
function createRecordingStore(): {
  store: ICacheStore;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const values = new Map<string, unknown>();
  const store: ICacheStore = {
    get: async <T>(key: string): Promise<T | null> => {
      calls.push({ method: 'get', args: [key] });
      const value = values.get(key);
      return value === undefined ? null : (value as T);
    },
    set: async <T>(key: string, value: T, ttlSeconds?: number): Promise<void> => {
      calls.push({ method: 'set', args: [key, value, ttlSeconds] });
      values.set(key, value);
    },
    delete: async (key: string): Promise<boolean> => {
      calls.push({ method: 'delete', args: [key] });
      return values.delete(key);
    },
    has: async (key: string): Promise<boolean> => {
      calls.push({ method: 'has', args: [key] });
      return values.has(key);
    },
    clear: async (): Promise<void> => {
      calls.push({ method: 'clear', args: [] });
      values.clear();
    },
  };
  return { store, calls };
}

/** A plugin context with the registries the assertions read (cache-plugin.test.ts shape). */
function createFakeContext(): {
  ctx: IPluginContext;
  registered: Map<string, unknown>;
  healthIndicators: Map<string, unknown>;
} {
  const registered = new Map<string, unknown>();
  const healthIndicators = new Map<string, unknown>();

  const ctx: IPluginContext = {
    services: {
      has: (token: string) => registered.has(token),
      get: <T>(token: string): T => registered.get(token) as T,
      getAll: <T>(token: string): readonly T[] => {
        const v = registered.get(token);
        return v ? [v as T] : [];
      },
      register: (token: string, svc: unknown) => {
        registered.set(token, svc);
      },
      registerFactory: () => {},
      unregister: () => false,
    },
    health: {
      register: (name: string, indicator: unknown) => {
        healthIndicators.set(name, indicator);
      },
    },
    lifecycle: {
      onClose: () => {},
      onRegister: () => {},
      onInit: () => {},
      onBootstrap: () => {},
      onRequest: () => {},
      onResponse: () => {},
      onError: () => {},
      onStopping: () => {},
      onShutdown: () => {},
    },
    middleware: {
      add: () => {},
    },
    router: {
      get: () => {},
      post: () => {},
      put: () => {},
      patch: () => {},
      delete: () => {},
      head: () => {},
      options: () => {},
      group: () => {},
      urlFor: () => '',
      methodFor: () => 'GET' as HttpMethod,
      prefixesVersionsInPaths: () => true,
      listRoutes: () => [],
    },
    environment: {
      validate: () => {},
    },
    metrics: {
      register: () => {},
    },
    openapi: {
      addSchema: () => {},
    },
    decorators: {
      register: () => {},
    },
    cli: {
      register: () => {},
    },
    runtime: {
      platform: () => 'node',
      env: {},
      hrtime: (): number => performance.now(),
      setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
      clearTimeout: (handle: unknown): void =>
        clearTimeout(handle as ReturnType<typeof setTimeout>),
    } as unknown as IPluginContext['runtime'],
    app: null as unknown as IPluginContext['app'],
  };

  return { ctx, registered, healthIndicators };
}

describe('CustomStore (custom store arm)', () => {
  it('every keyed method forwards to the wrapped store', async () => {
    const rec = createRecordingStore();
    const custom = new CustomStore(rec.store);
    await expect(custom.connect()).resolves.toBeUndefined();
    await expect(custom.disconnect()).resolves.toBeUndefined();
    expect(custom.isReady()).toBe(true);
    await custom.set('k', 'v', 60);
    await expect(custom.get('k')).resolves.toBe('v');
    await expect(custom.has('k')).resolves.toBe(true);
    await expect(custom.delete('k')).resolves.toBe(true);
    await custom.clear();
    expect(rec.calls.map((call) => call.method)).toEqual(['set', 'get', 'has', 'delete', 'clear']);
    expect(rec.calls[0]?.args).toEqual(['k', 'v', 60]);
    expect(rec.calls[1]?.args).toEqual(['k']);
    expect(rec.calls[2]?.args).toEqual(['k']);
    expect(rec.calls[3]?.args).toEqual(['k']);
    expect(rec.calls[4]?.args).toEqual([]);
  });

  it('a zero or negative TTL deletes through the wrapped store, a refused TTL throws, and a positive TTL forwards', async () => {
    const rec = createRecordingStore();
    const custom = new CustomStore(rec.store);
    // ttl 0: the entry is already expired — the wrapped store DELETES, never sets.
    await custom.set('k', 'v', 0);
    // ttl -1: the same rule.
    await custom.set('k', 'v', -1);
    expect(rec.calls.map((call) => call.method)).toEqual(['delete', 'delete']);
    expect(rec.calls[0]?.args).toEqual(['k']);
    expect(rec.calls[1]?.args).toEqual(['k']);
    // NaN: refused with the RangeError the memory and Redis stores throw —
    // nothing is forwarded to the wrapped store.
    await expect(custom.set('k', 'v', NaN)).rejects.toThrow(RangeError);
    expect(rec.calls).toHaveLength(2);
    // A positive TTL forwards unchanged.
    await custom.set('k', 'v', 5);
    expect(rec.calls[2]?.method).toBe('set');
    expect(rec.calls[2]?.args).toEqual(['k', 'v', 5]);
  });

  it('undefined from the wrapped get becomes null', async () => {
    const rec = createRecordingStore();
    const loose = new CustomStore({
      ...rec.store,
      get: async <T>(): Promise<T | null> => undefined as T | null,
    });
    await expect(loose.get('anything')).resolves.toBeNull();
    // A null miss passes through as null, too.
    await expect(new CustomStore(rec.store).get('missing')).resolves.toBeNull();
  });

  it('isHealthy is absent when the wrapped store has none', () => {
    const rec = createRecordingStore();
    const custom = new CustomStore(rec.store);
    expect(custom.isHealthy).toBeUndefined();
  });

  it('isHealthy forwards to the wrapped store when it has one, bound to it', async () => {
    let seenThis: unknown;
    const base = createRecordingStore().store;
    const healthy: ICacheStore & { isHealthy(): Promise<boolean> } = {
      ...base,
      isHealthy: async function (): Promise<boolean> {
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- records the receiver under test
        seenThis = this;
        return true;
      },
    };
    const custom = new CustomStore(healthy);
    expect(typeof custom.isHealthy).toBe('function');
    await expect(custom.isHealthy?.()).resolves.toBe(true);
    expect(seenThis).toBe(healthy);
  });

  it('the plugin refuses custom without options.store, and options.store with another arm', () => {
    const rec = createRecordingStore();
    expect(() => CachePlugin({ store: 'custom' })).toThrow(TypeError);
    expect(() => CachePlugin({ store: 'custom' })).toThrow(/options\.store/);
    expect(() => CachePlugin({ store: 'custom', options: {} })).toThrow(TypeError);
    expect(() => CachePlugin({ store: 'memory', options: { store: rec.store } })).toThrow(
      TypeError,
    );
    expect(() => CachePlugin({ options: { store: rec.store } })).toThrow(TypeError);
    expect(() => CachePlugin({ store: 'redis', options: { store: rec.store } })).toThrow(TypeError);
  });

  it('through a plugin app the custom store receives prefixed keys', async () => {
    const rec = createRecordingStore();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin({ store: 'custom', options: { prefix: 'app:', store: rec.store } }),
      ],
    });
    await app.start();
    try {
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      await cache.set('user:1', 'v', 60);
      await cache.get('user:1');
      await cache.has('user:1');
      await cache.delete('user:1');
      // `has` reads the value, and asks no further when there is one.
      const methods = rec.calls.map((call) => call.method);
      expect(methods).toEqual(['set', 'get', 'get', 'delete']);
      expect(new Set(rec.calls.map((call) => call.args[0]))).toEqual(new Set(['app:user:1']));
    } finally {
      await app.stop();
    }
  });

  it('getOrSet works through the custom arm', async () => {
    const rec = createRecordingStore();
    const app = createApplication({
      plugins: [RuntimePlugin(), CachePlugin({ store: 'custom', options: { store: rec.store } })],
    });
    await app.start();
    try {
      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE) as ICacheStore & {
        getOrSet<T>(key: string, factory: () => Promise<T>): Promise<T>;
      };
      let calls = 0;
      const factory = async (): Promise<string> => {
        calls++;
        return 'computed';
      };
      await expect(cache.getOrSet('k', factory)).resolves.toBe('computed');
      await expect(cache.getOrSet('k', factory)).resolves.toBe('computed');
      expect(calls).toBe(1); // the second read was served from the custom store
      expect(rec.calls.some((call) => call.method === 'set' && call.args[0] === 'k')).toBe(true);
    } finally {
      await app.stop();
    }
  });

  it('the health indicator reports reachable: unknown for a store without isHealthy', async () => {
    const rec = createRecordingStore();
    const { ctx, healthIndicators } = createFakeContext();
    await CachePlugin({ store: 'custom', options: { store: rec.store } }).register(ctx);
    const indicator = healthIndicators.get(CAPABILITIES.CACHE) as () => Promise<{
      status: string;
      data?: Record<string, unknown>;
    }>;
    const health = await indicator();
    expect(health.status).toBe('up');
    expect(health.data?.['reachable']).toBe('unknown');
    expect(health.data?.['store']).toBe('custom');
  });
});
