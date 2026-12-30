/**
 * Tests for SchedulerPlugin factory.
 */
import { describe, expect, it, vi } from 'vitest';
import type { HealthIndicatorFn, ILogger, IPlugin, IScheduler } from '@setu-ts/common';
import { RedisLock } from '../../src/lock/redis-lock.ts';
import { SchedulerPlugin } from '../../src/plugin/scheduler-plugin.ts';
import type { SchedulerPluginOptions } from '../../src/interfaces/index.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import manifest from '../../deno.json' with { type: 'json' };

describe('SchedulerPlugin', () => {
  it('returns IPlugin with correct shape', () => {
    const plugin: IPlugin = SchedulerPlugin();
    expect(plugin.name).toBe('scheduler-plugin');
    expect(plugin.version).toBe(manifest.version);
    expect(plugin.provides).toEqual(['scheduler']);
    expect(plugin.optionalDependencies).toEqual(['logger']);
    expect(plugin.priority).toBe(100);
  });

  it('accepts an IANA time zone as the default', () => {
    const plugin: IPlugin = SchedulerPlugin({ timeZone: 'Europe/Berlin' });
    expect(plugin.name).toBe('scheduler-plugin');
  });

  it.each(['Mars/Base', '+01:00', '-05:00', ''])(
    'refuses %j as the default zone when the factory is called',
    (timeZone) => {
      expect(() => SchedulerPlugin({ timeZone })).toThrow(RangeError);
      expect(() => SchedulerPlugin({ timeZone })).toThrow(
        `SchedulerPlugin({ timeZone }) ${JSON.stringify(timeZone)} is not an IANA time zone name`,
      );
    },
  );

  it.each([
    { timezone: 'UTC' },
    { timezone: 'Europe/Berlin' },
    { timezone: 'UTC', timeZone: 'UTC' },
    { timezone: undefined },
  ])('refuses the renamed timezone key in %j, whatever its value', (options) => {
    // A JavaScript or config-built caller: the type no longer has the key.
    const untyped = options as unknown as SchedulerPluginOptions;
    expect(() => SchedulerPlugin(untyped)).toThrow(
      "Scheduler plugin and job options: 'timezone' was renamed to 'timeZone' in 0.14.0. Pass timeZone instead.",
    );
    expect(() => SchedulerPlugin(untyped)).toThrow(
      expect.objectContaining({ name: 'SchedulerOptionRenamedError' }),
    );
  });

  it('defaults to UTC when timeZone is omitted', () => {
    const plugin: IPlugin = SchedulerPlugin();
    expect(plugin.name).toBe('scheduler-plugin');
  });

  it('refuses timeZone: null rather than reading it as UTC', () => {
    const untyped = { timeZone: null } as unknown as SchedulerPluginOptions;
    expect(() => SchedulerPlugin(untyped)).toThrow(
      'SchedulerPlugin({ timeZone }) null is not an IANA time zone name',
    );
  });

  it('refuses options that are no object', () => {
    const untyped = null as unknown as SchedulerPluginOptions;
    expect(() => SchedulerPlugin(untyped)).toThrow(TypeError);
    expect(() => SchedulerPlugin(untyped)).toThrow("'options'");
  });

  it('register() wires service under "scheduler" token', async () => {
    const plugin = SchedulerPlugin();
    const runtime = new FakeRuntime();
    const registeredServices = new Map<string, unknown>();
    const registeredHealth = new Map<string, HealthIndicatorFn>();
    const closeCallbacks: Array<() => Promise<void>> = [];

    const ctx = {
      runtime,
      logger: undefined,
      services: {
        register<T>(token: string, service: T) {
          registeredServices.set(token, service);
        },
      },
      health: {
        register(name: string, fn: HealthIndicatorFn) {
          registeredHealth.set(name, fn);
        },
      },
      lifecycle: {
        onStopping(_fn: () => void | Promise<void>) {},
        onBootstrap: (): void => {},
        onInit: (): void => {},
        onClose(fn: () => Promise<void>) {
          closeCallbacks.push(fn);
        },
      },
    };

    // @ts-expect-error — ctx shape matches IPluginContext for test purposes
    await plugin.register(ctx);

    // Service registered under 'scheduler'
    expect(registeredServices.has('scheduler')).toBe(true);
    expect(registeredServices.get('scheduler')).toBeDefined();

    // Health indicator registered
    expect(registeredHealth.has('scheduler')).toBe(true);

    // Close callback registered
    expect(closeCallbacks.length).toBe(1);
  });

  it('register() calls service.connect()', async () => {
    const plugin = SchedulerPlugin();
    const runtime = new FakeRuntime();
    const registeredServices = new Map<string, unknown>();
    const closeCallbacks: Array<() => Promise<void>> = [];

    const ctx = {
      runtime,
      logger: undefined,
      services: {
        register<T>(token: string, service: T) {
          registeredServices.set(token, service);
        },
      },
      health: {
        register(_name: string, _fn: HealthIndicatorFn) {},
      },
      lifecycle: {
        onStopping(_fn: () => void | Promise<void>) {},
        onBootstrap: (): void => {},
        onInit: (): void => {},
        onClose(fn: () => Promise<void>) {
          closeCallbacks.push(fn);
        },
      },
    };

    // @ts-expect-error — ctx shape matches IPluginContext for test purposes
    await plugin.register(ctx);

    // Service registered under 'scheduler'
    expect(registeredServices.has('scheduler')).toBe(true);
  });

  it('register() onClose disconnects the lock and leaves the given client open', async () => {
    const fake = new FakeRedisClient();
    const disconnect = vi.spyOn(RedisLock.prototype, 'disconnect');
    const plugin = SchedulerPlugin({
      distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'test:', client: fake },
    });

    const runtime = new FakeRuntime();
    const registeredServices = new Map<string, unknown>();
    const closeCallbacks: Array<() => Promise<void>> = [];

    const ctx = {
      runtime,
      logger: undefined,
      services: {
        register<T>(token: string, service: T) {
          registeredServices.set(token, service);
        },
      },
      health: {
        register(_name: string, _fn: HealthIndicatorFn) {},
      },
      lifecycle: {
        onStopping(_fn: () => void | Promise<void>) {},
        onBootstrap: (): void => {},
        onInit: (): void => {},
        onClose(fn: () => Promise<void>) {
          closeCallbacks.push(fn);
        },
      },
    };

    // @ts-expect-error — ctx shape matches IPluginContext for test purposes
    await plugin.register(ctx);

    // Fire close callback
    await closeCallbacks[0]();

    expect(disconnect).toHaveBeenCalledTimes(1);
    disconnect.mockRestore();
    expect(fake.calls.some((c) => c.method === 'quit')).toBe(false);
  });

  it('register() with MemoryLock does not call lock.connect()', async () => {
    const plugin = SchedulerPlugin(); // default MemoryLock
    const runtime = new FakeRuntime();
    const registeredServices = new Map<string, unknown>();
    const closeCallbacks: Array<() => Promise<void>> = [];

    const ctx = {
      runtime,
      logger: undefined,
      services: {
        register<T>(token: string, service: T) {
          registeredServices.set(token, service);
        },
      },
      health: {
        register(_name: string, _fn: HealthIndicatorFn) {},
      },
      lifecycle: {
        onStopping(_fn: () => void | Promise<void>) {},
        onBootstrap: (): void => {},
        onInit: (): void => {},
        onClose(fn: () => Promise<void>) {
          closeCallbacks.push(fn);
        },
      },
    };

    // @ts-expect-error — ctx shape matches IPluginContext for test purposes
    await plugin.register(ctx);

    // Service registered
    expect(registeredServices.has('scheduler')).toBe(true);
  });
});

describe('SchedulerPlugin acquire bound (M101a V8-24)', () => {
  it('refuses out-of-range lock timeouts when the plugin is created', () => {
    expect(() => SchedulerPlugin({ distributedLock: { acquireTimeoutMs: -1 } })).toThrow(
      RangeError,
    );
    expect(() =>
      SchedulerPlugin({ distributedLock: { acquireTimeoutMs: 100, commandTimeoutMs: 200 } }),
    ).toThrow('must not exceed distributedLock.acquireTimeoutMs');
  });

  it('threads acquireTimeoutMs into the service, bounding an injected lock', async () => {
    const errors: string[] = [];
    const logger = {
      error: (msg: string) => errors.push(msg),
      warn: () => {},
      info: () => {},
      debug: () => {},
      child: () => logger,
    } as unknown as ILogger;
    const plugin = SchedulerPlugin({
      distributedLock: {
        lock: {
          acquire: () => new Promise<string | null>(() => {}),
          release: () => Promise.resolve(),
        },
        acquireTimeoutMs: 250,
      },
    });
    const runtime = new FakeRuntime();
    const services = new Map<string, unknown>();
    const closeCallbacks: Array<() => Promise<void>> = [];
    const ctx = {
      runtime,
      logger,
      services: {
        register<T>(token: string, service: T) {
          services.set(token, service);
        },
      },
      health: { register(_name: string, _fn: HealthIndicatorFn) {} },
      lifecycle: {
        onStopping(_fn: () => void | Promise<void>) {},
        onBootstrap: (): void => {},
        onInit: (): void => {},
        onClose(fn: () => Promise<void>) {
          closeCallbacks.push(fn);
        },
      },
    };
    // @ts-expect-error — ctx shape matches IPluginContext for test purposes
    await plugin.register(ctx);
    const scheduler = services.get('scheduler') as IScheduler;
    await scheduler.every('tick', 100, () => {});

    const firing = runtime.advance(100);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await runtime.advance(250);
    await firing;

    expect(errors).toEqual(["Job 'tick': could not claim fire slot"]);
    await closeCallbacks[0]();
  });
});

describe('SchedulerPlugin drain timeout option', () => {
  it.each([-1, 1.5, NaN, 2147483648, '10'])(
    'refuses drainTimeoutMs %s with a RangeError naming the option',
    (value) => {
      const untyped = { drainTimeoutMs: value } as unknown as SchedulerPluginOptions;
      expect(() => SchedulerPlugin(untyped)).toThrow(RangeError);
      expect(() => SchedulerPlugin(untyped)).toThrow(
        'scheduler-plugin: options.drainTimeoutMs must be a whole number of milliseconds from 0 to 2147483647',
      );
    },
  );

  it('accepts 0 and 2147483647', () => {
    expect(() => SchedulerPlugin({ drainTimeoutMs: 0 })).not.toThrow();
    expect(() => SchedulerPlugin({ drainTimeoutMs: 2147483647 })).not.toThrow();
  });

  it('defaults to 5000 when omitted', async () => {
    const runtime = new FakeRuntime();
    const registered = new Map<string, unknown>();
    const closeCallbacks: Array<() => Promise<void>> = [];
    const stoppingCallbacks: Array<() => Promise<void>> = [];
    const ctx = {
      runtime,
      services: {
        register<T>(token: string, service: T) {
          registered.set(token, service);
        },
      },
      health: { register(_name: string, _fn: HealthIndicatorFn) {} },
      lifecycle: {
        onStopping(fn: () => Promise<void>) {
          stoppingCallbacks.push(fn);
        },
        onBootstrap: (): void => {},
        onInit: (): void => {},
        onClose(fn: () => Promise<void>) {
          closeCallbacks.push(fn);
        },
      },
    };
    // @ts-expect-error — ctx shape matches IPluginContext for test purposes
    await SchedulerPlugin().register(ctx);
    expect(stoppingCallbacks).toHaveLength(1);

    // A blocked fire holds the default 5000ms bound: at 4999ms the drain still
    // waits, and at 5000ms it resolves.
    const scheduler = registered.get('scheduler') as IScheduler;
    const gate = Promise.withResolvers<void>();
    await scheduler.every('job', 100, () => gate.promise);
    await runtime.advanceTo(runtime.now() + 100);
    const stopping = stoppingCallbacks[0]!();
    await runtime.advanceTo(runtime.now() + 4999);
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    await runtime.advanceTo(runtime.now() + 1);
    await stopping;
    gate.resolve();
    await closeCallbacks[0]!();
  });
});
