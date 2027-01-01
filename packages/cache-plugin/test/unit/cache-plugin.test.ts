import { describe, expect, it } from 'vitest';

import type { ICacheStore, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { HttpMethod } from '@setu-ts/common';

import { CachePlugin } from '../../src/plugin/cache-plugin.ts';
import { createFakeIoredis } from '../fixtures/fake-ioredis-client.ts';
import type { CachePluginOptions } from '../../src/interfaces/index.ts';
import manifest from '../../deno.json' with { type: 'json' };

/**
 * A Redis address the test suite is deliberately NOT permitted to reach: the
 * package's own `deno.json` grants `test.permissions.net` for port 6379 only, so
 * a connect here always fails, deterministically and immediately, whatever is
 * running on the machine. Widening that grant would break this test's premise.
 * See plans/milestone-53-real-backend-ci.md §3.4 and §3.6.
 */
const UNREACHABLE_REDIS_URL = 'redis://127.0.0.1:6390';

describe('CachePlugin', () => {
  function createFakeContext(): {
    ctx: IPluginContext;
    registered: Map<string, unknown>;
    healthIndicators: Map<string, unknown>;
    onCloseHandlers: Array<() => Promise<void>>;
  } {
    const registered = new Map<string, unknown>();
    const healthIndicators = new Map<string, unknown>();
    const onCloseHandlers: Array<() => Promise<void>> = [];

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
        onClose: (fn: () => Promise<void>) => {
          onCloseHandlers.push(fn);
        },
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

    // The kernel's `ctx.logger` reads the registry at each access too.
    Object.defineProperty(ctx, 'logger', { get: () => registered.get('logger') });

    return { ctx, registered, healthIndicators, onCloseHandlers };
  }

  describe('token derivation', () => {
    it('uses CAPABILITIES.CACHE for default instance', () => {
      const plugin = CachePlugin();
      expect(plugin.provides).toContain(CAPABILITIES.CACHE);
    });

    it('uses cache.<name> for named instance', () => {
      const plugin = CachePlugin({ name: 'session' });
      expect(plugin.provides).toContain('cache.session');
    });
  });

  describe('plugin name', () => {
    it('uses "cache-plugin" for default instance', () => {
      const plugin = CachePlugin();
      expect(plugin.name).toBe('cache-plugin');
    });

    it('uses "cache-plugin.<name>" for named instance', () => {
      const plugin = CachePlugin({ name: 'session' });
      expect(plugin.name).toBe('cache-plugin.session');
    });
  });

  it('has optionalDependencies: ["logger"]', () => {
    const plugin = CachePlugin();
    expect(plugin.optionalDependencies).toEqual(['logger']);
  });

  describe('registration', () => {
    it('registers service under the correct token', async () => {
      const plugin = CachePlugin();
      const { ctx, registered } = createFakeContext();
      await plugin.register(ctx);
      expect(registered.has(CAPABILITIES.CACHE)).toBe(true);
    });

    it('registers health indicator', async () => {
      const plugin = CachePlugin();
      const { ctx, healthIndicators } = createFakeContext();
      await plugin.register(ctx);
      expect(healthIndicators.has(CAPABILITIES.CACHE)).toBe(true);
    });

    it('registers onClose handler', async () => {
      const plugin = CachePlugin();
      const { ctx, onCloseHandlers } = createFakeContext();
      await plugin.register(ctx);
      expect(onCloseHandlers.length).toBeGreaterThanOrEqual(1);
    });

    it('onClose handler disconnects backend', async () => {
      const plugin = CachePlugin();
      const { ctx, onCloseHandlers } = createFakeContext();
      await plugin.register(ctx);
      // Calling onClose should not throw
      await expect(onCloseHandlers[0]()).resolves.toBeUndefined();
    });
  });

  describe('backend selection', () => {
    it('selects memory store by default', () => {
      const plugin = CachePlugin();
      expect(plugin.name).toBe('cache-plugin');
    });

    it('accepts store: "noop"', () => {
      const plugin = CachePlugin({ store: 'noop' });
      expect(plugin.name).toBe('cache-plugin');
    });
  });

  describe('buildStoreOptions', () => {
    it('passes options through to the backend', async () => {
      const plugin = CachePlugin({
        options: { prefix: 'myapp:', defaultTtlSeconds: 300, maxSize: 500 },
      });
      const { ctx, registered } = createFakeContext();
      await plugin.register(ctx);
      expect(registered.has(CAPABILITIES.CACHE)).toBe(true);
    });
  });

  describe('the registration log line', () => {
    it('does not crash when logger is absent', async () => {
      const plugin = CachePlugin();
      const { ctx } = createFakeContext();
      await expect(plugin.register(ctx)).resolves.toBeUndefined();
    });

    it('calls logger.debug when logger is present', async () => {
      const debugCalls: Array<[string, Record<string, unknown>]> = [];
      const { ctx } = createFakeContext();
      ctx.services.register('logger', {
        debug: (msg: string, meta?: Record<string, unknown>) => {
          debugCalls.push([msg, meta ?? {}]);
        },
      });
      const plugin = CachePlugin();
      await plugin.register(ctx);
      expect(debugCalls.length).toBeGreaterThanOrEqual(1);
      expect(debugCalls[0][0]).toBe('CachePlugin registered');
    });
  });

  describe('options CachePlugin does not read', () => {
    /** Registers `plugin` with a logger that captures its warnings. */
    async function registerCapturing(plugin: ReturnType<typeof CachePlugin>): Promise<string[]> {
      const warnings: string[] = [];
      const { ctx, registered } = createFakeContext();
      registered.set('logger', {
        debug: (): void => {},
        warn: (message: string): void => {
          warnings.push(message);
        },
      });
      await plugin.register(ctx);
      return warnings;
    }

    it('warns that a top-level url is not read instead of silently ignoring it', async () => {
      const misplaced = {
        store: 'redis',
        url: 'redis://127.0.0.1:21430',
        options: { client: createFakeIoredis().client },
      } as unknown as CachePluginOptions;
      expect(await registerCapturing(CachePlugin(misplaced))).toEqual([
        "CachePlugin uses the 'redis' store and ignores these options: url (store settings go under 'options').",
      ]);
    });

    it('does not warn when the url sits under options, where the redis store reads it', async () => {
      const plugin = CachePlugin({
        store: 'redis',
        options: { client: createFakeIoredis().client, url: 'redis://127.0.0.1:21430' },
      });
      expect(await registerCapturing(plugin)).toEqual([]);
    });

    it('keeps warning that a nested url needs the redis store', async () => {
      const plugin = CachePlugin({ store: 'memory', options: { url: 'redis://127.0.0.1:21430' } });
      expect(await registerCapturing(plugin)).toEqual([
        "CachePlugin uses the 'memory' store and ignores these options: options.url needs store: 'redis'.",
      ]);
    });
  });

  describe('named instance registration', () => {
    it('registers under cache.<name> token', async () => {
      const plugin = CachePlugin({ name: 'session' });
      const { ctx, registered } = createFakeContext();
      await plugin.register(ctx);
      expect(registered.has('cache.session')).toBe(true);
    });

    it('provides the correct token for named instance', () => {
      const plugin = CachePlugin({ name: 'session' });
      expect(plugin.provides).toEqual(['cache.session']);
    });
  });

  describe('health indicator data', () => {
    it('returns up status after connect', async () => {
      const plugin = CachePlugin();
      const { ctx, healthIndicators } = createFakeContext();
      await plugin.register(ctx);
      const indicator = healthIndicators.get(CAPABILITIES.CACHE) as () => Promise<{
        status: string;
        data: Record<string, unknown>;
      }>;
      const result = await indicator();
      expect(result.status).toBe('up');
      expect(result.data.store).toBe('memory');
    });
  });

  describe('store type: memory', () => {
    it('registers memory store successfully', async () => {
      const plugin = CachePlugin({ store: 'memory' });
      const { ctx, registered } = createFakeContext();
      await plugin.register(ctx);
      expect(registered.has(CAPABILITIES.CACHE)).toBe(true);
    });
  });

  describe('store type: noop', () => {
    it('registers noop store successfully', async () => {
      const plugin = CachePlugin({ store: 'noop' });
      const { ctx, registered } = createFakeContext();
      await plugin.register(ctx);
      expect(registered.has(CAPABILITIES.CACHE)).toBe(true);
    });
  });

  describe('store type: redis', () => {
    it('throws when redis client cannot be resolved', async () => {
      // Relying on the default redis://localhost:6379 made this pass only while
      // no Redis was listening — under M53's CI, which serves a live Redis on
      // exactly that address, register() would succeed and this test would fail.
      const plugin = CachePlugin({
        store: 'redis',
        options: { url: UNREACHABLE_REDIS_URL },
      });
      const { ctx } = createFakeContext();
      await expect(plugin.register(ctx)).rejects.toThrow();
    });
  });

  describe('runtime clock injection', () => {
    it('resolves clock from runtime service when available', async () => {
      const { ctx, registered } = createFakeContext();
      // Register a fake runtime so resolveClock can find it. The double
      // carries every member the plugin reads (hrtime for the memory
      // clock, the timer pair for the M90b reachability probe) — the real
      // IRuntimeServices contract requires all of them.
      ctx.services.register(CAPABILITIES.RUNTIME, { ...ctx.runtime, hrtime: () => 12345 });
      const plugin = CachePlugin();
      await plugin.register(ctx);
      expect(registered.has(CAPABILITIES.CACHE)).toBe(true);
    });

    it('does not crash when the runtime service token is absent', async () => {
      // No runtime registered under the token — resolveClock returns
      // undefined; MemoryStore falls back to its default bound
      // performance.now. (ctx.runtime itself stays populated: it is
      // non-optional by contract, and the M90b probe builds on it.)
      const { ctx } = createFakeContext();
      const plugin = CachePlugin();
      await expect(plugin.register(ctx)).resolves.toBeUndefined();
    });
  });

  describe('priority and version', () => {
    it('has correct priority', () => {
      const plugin = CachePlugin();
      expect(plugin.priority).toBe(PLUGIN_PRIORITY.NORMAL);
    });

    it('has version 0.1.0', () => {
      const plugin = CachePlugin();
      expect(plugin.version).toBe(manifest.version);
    });
  });

  describe('health reachability (M90b)', () => {
    it('reports down with reachable: false when Redis ping fails', async () => {
      const plugin = CachePlugin({
        store: 'redis',
        options: { client: createFakeIoredis({ pingSucceeds: false }).client },
      });
      const { ctx, healthIndicators } = createFakeContext();
      await plugin.register(ctx);

      const indicator = healthIndicators.get(CAPABILITIES.CACHE) as () => Promise<{
        status: string;
        data?: Record<string, unknown>;
      }>;
      const health = await indicator();
      expect(health.status).toBe('down');
      expect(health.data?.['reachable']).toBe(false);
      expect(health.data?.['store']).toBe('redis');
    });

    it('reports up with reachable: true when Redis answers', async () => {
      const plugin = CachePlugin({
        store: 'redis',
        options: { client: createFakeIoredis().client },
      });
      const { ctx, healthIndicators } = createFakeContext();
      await plugin.register(ctx);

      const indicator = healthIndicators.get(CAPABILITIES.CACHE) as () => Promise<{
        status: string;
        data?: Record<string, unknown>;
      }>;
      const health = await indicator();
      expect(health.status).toBe('up');
      expect(health.data?.['reachable']).toBe(true);
    });

    it('coalesces concurrent checks into one ping per TTL', async () => {
      const fake = createFakeIoredis();
      let pingCalls = 0;
      const counting = Object.create(fake.client) as typeof fake.client;
      counting.ping = (): Promise<string> => {
        pingCalls++;
        return Promise.resolve('PONG');
      };
      const plugin = CachePlugin({ store: 'redis', options: { client: counting } });
      const { ctx, healthIndicators } = createFakeContext();
      await plugin.register(ctx);

      const indicator = healthIndicators.get(CAPABILITIES.CACHE) as () => Promise<{
        status: string;
        data?: Record<string, unknown>;
      }>;
      // Two back-to-back invocations land inside the probe TTL: the second
      // is served from the cached outcome, not a second backend round trip.
      await Promise.all([indicator(), indicator()]);
      expect(pingCalls).toBe(1);
    });

    it('measures the probe TTL on the INJECTED runtime clock', async () => {
      const fake = createFakeIoredis();
      let pingCalls = 0;
      const counting = Object.create(fake.client) as typeof fake.client;
      counting.ping = (): Promise<string> => {
        pingCalls++;
        return Promise.resolve('PONG');
      };
      const plugin = CachePlugin({ store: 'redis', options: { client: counting } });
      const { ctx, healthIndicators } = createFakeContext();
      // Controllable monotonic clock on the injected runtime. Set BEFORE
      // register(): resolveProbeTiming binds ctx.runtime's hrtime there.
      let now = 0;
      (ctx.runtime as { hrtime: () => number }).hrtime = (): number => now;
      await plugin.register(ctx);

      const indicator = healthIndicators.get(CAPABILITIES.CACHE) as () => Promise<{
        status: string;
      }>;
      await indicator();
      await indicator();
      expect(pingCalls).toBe(1);
      // Advance the INJECTED clock past the 5-second TTL: the next read is a
      // fresh probe even though no wall-clock time has passed. Against the
      // old ambient performance.now() fallback the third read still landed
      // inside the real-time TTL and this failed with 1 ping.
      now = 5001;
      await indicator();
      expect(pingCalls).toBe(2);
    });

    it('bounds each probe with the INJECTED runtime timers', async () => {
      const fake = createFakeIoredis();
      const timerCalls: Array<{ ms: number }> = [];
      const plugin = CachePlugin({ store: 'redis', options: { client: fake.client } });
      const { ctx, healthIndicators } = createFakeContext();
      (
        ctx.runtime as {
          setTimeout: (fn: () => void, ms: number) => unknown;
        }
      ).setTimeout = (fn: () => void, ms: number): unknown => {
        timerCalls.push({ ms });
        return setTimeout(fn, ms);
      };
      await plugin.register(ctx);

      const indicator = healthIndicators.get(CAPABILITIES.CACHE) as () => Promise<{
        status: string;
      }>;
      await indicator();
      // Exactly one bound armed, from the runtime's setTimeout — not the
      // ambient one. The old code armed an ambient timer and this saw zero.
      expect(timerCalls.length).toBe(1);
      expect(timerCalls[0]?.ms).toBe(2000);
    });
  });

  describe('stale-while-revalidate runtime wiring', () => {
    /** The registered service with getOrSet's surface, as the middleware sees it. */
    type ServiceWithGetOrSet = ICacheStore & {
      getOrSet<T>(
        key: string,
        factory: () => Promise<T>,
        options?: { ttlSeconds?: number; staleSeconds?: number },
      ): Promise<T>;
    };

    /** A fake runtime whose WALL clock, uuid and waitUntil the test controls. */
    function controlledRuntime(ctx: IPluginContext): {
      advance: (ms: number) => void;
      handed: Array<Promise<unknown>>;
    } {
      let wall = 1_000_000;
      let writes = 0;
      const handed: Array<Promise<unknown>> = [];
      const runtime = ctx.runtime as {
        now: () => number;
        uuid: () => string;
        waitUntil: (promise: Promise<unknown>) => void;
      };
      runtime.now = (): number => wall;
      // Every envelope write takes a fresh id: a counter stands in for
      // the runtime's uuid().
      runtime.uuid = (): string => `w-${++writes}`;
      runtime.waitUntil = (promise: Promise<unknown>): void => {
        handed.push(promise);
      };
      return {
        advance: (ms: number): void => {
          wall += ms;
        },
        handed,
      };
    }

    it('hands the service a runtime reading ctx.runtime.now and ctx.runtime.waitUntil', async () => {
      const { ctx, registered } = createFakeContext();
      const clock = controlledRuntime(ctx);
      const plugin = CachePlugin();
      await plugin.register(ctx);
      const cache = registered.get(CAPABILITIES.CACHE) as ServiceWithGetOrSet;
      let calls = 0;
      const factory = (): Promise<string> => {
        calls++;
        return Promise.resolve(`v${calls}`);
      };
      const options = { ttlSeconds: 60, staleSeconds: 300 };

      await expect(cache.getOrSet('k', factory, options)).resolves.toBe('v1');
      clock.advance(61_000); // past the fresh window, inside the stale window
      await expect(cache.getOrSet('k', factory, options)).resolves.toBe('v1'); // stale: old value
      expect(clock.handed).toHaveLength(1); // the plugin's waitUntil reached ctx.runtime.waitUntil
      await clock.handed[0];
      await expect(cache.getOrSet('k', factory, options)).resolves.toBe('v2'); // after the refresh
      expect(calls).toBe(2);
    });

    it('a failing background refresh never rejects the stale hit', async () => {
      const { ctx, registered } = createFakeContext();
      const clock = controlledRuntime(ctx);
      const plugin = CachePlugin();
      await plugin.register(ctx);
      const cache = registered.get(CAPABILITIES.CACHE) as ServiceWithGetOrSet;
      const options = { ttlSeconds: 60, staleSeconds: 300 };

      await expect(
        cache.getOrSet('k', (): Promise<string> => Promise.resolve('stale'), options),
      ).resolves.toBe('stale');
      clock.advance(61_000);
      await expect(
        cache.getOrSet(
          'k',
          (): Promise<string> => Promise.reject(new Error('origin unavailable')),
          options,
        ),
      ).resolves.toBe('stale'); // the stale value keeps being served
      await clock.handed[0]; // the failed refresh settles without escaping a rejection
    });
  });
});
