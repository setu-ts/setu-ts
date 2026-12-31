/**
 * The topic notice — a warning at register when a `redis` or `messaging`
 * transport runs on the default topic. Every application on the same server
 * that also stays on the default topic shares its rooms and channels with
 * this one, so a shared server needs a topic of its own. A topic set by hand
 * is a deliberate choice and stays silent, as do the `memory` and `custom`
 * transports, which have nothing shared to warn about.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { HealthCheckResult, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRedisBackplaneClient } from '../../../src/interfaces/index.ts';
import { DEFAULT_TOPIC } from '../../../src/interfaces/index.ts';
import { RealtimeBackplanePlugin } from '../../../src/plugin/realtime-backplane-plugin.ts';

interface Harness {
  readonly ctx: IPluginContext;
  readonly warnings: string[];
  readonly infos: string[];
  readonly registered: Map<string, unknown>;
}

/** An `ioredis`-shaped pair that answers every command at once. */
function redisClient(): IRedisBackplaneClient {
  return {
    publish: () => Promise.resolve(1),
    subscribe: () => Promise.resolve(1),
    unsubscribe: () => Promise.resolve(0),
    on: (): void => {},
    off: (): void => {},
    quit: () => Promise.resolve('OK'),
    status: 'ready',
  };
}

function createContext(broker?: object): Harness {
  const registered = new Map<string, unknown>();
  const health = new Map<string, () => Promise<HealthCheckResult>>();
  const warnings: string[] = [];
  const infos: string[] = [];
  let counter = 0;

  const ctx = {
    runtime: {
      platform: () => 'node',
      uuid: (): string => `uuid-${++counter}`,
      hrtime: (): number => performance.now(),
      setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
      clearTimeout: (handle: unknown): void =>
        clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    logger: {
      info: (message: string): void => {
        infos.push(message);
      },
      warn: (message: string): void => {
        warnings.push(message);
      },
      error: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      fatal: (): void => {},
    },
    services: {
      has: (token: string): boolean => registered.has(token),
      get: <T>(token: string): T => registered.get(token) as T,
      register: <T>(token: string, service: T): void => {
        registered.set(token, service);
      },
    },
    health: {
      register: (name: string, check: () => Promise<HealthCheckResult>): void => {
        health.set(name, check);
      },
    },
    lifecycle: {
      onClose: (): void => {},
    },
  } as unknown as IPluginContext;

  if (broker !== undefined) registered.set(CAPABILITIES.MESSAGING, broker);
  return { ctx, warnings, infos, registered };
}

/** A broker whose subscription fan-out is confirmed at once. */
function fakeBroker(): object {
  return {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ fanOut: true, unsubscribe: () => Promise.resolve() }),
    isHealthy: () => Promise.resolve(true),
  };
}

describe('RealtimeBackplanePlugin default-topic notice', () => {
  it('warns once for a redis transport without a topic', async () => {
    const harness = createContext();
    await RealtimeBackplanePlugin({
      transport: 'redis',
      client: redisClient(),
      subscriber: redisClient(),
    }).register(harness.ctx);

    expect(harness.warnings).toHaveLength(1);
    expect(harness.warnings[0]).toContain('no topic');
    expect(harness.warnings[0]).toContain(`'${DEFAULT_TOPIC}'`);
    expect(harness.warnings[0]).toContain('rooms and channels');
    expect(harness.warnings[0]).toContain('topic');
  });

  it('warns once for a messaging transport without a topic', async () => {
    const harness = createContext(fakeBroker());
    await RealtimeBackplanePlugin({ transport: 'messaging' }).register(harness.ctx);

    expect(harness.warnings).toHaveLength(1);
    expect(harness.warnings[0]).toContain(`'${DEFAULT_TOPIC}'`);
  });

  it('stays silent when a topic is set by hand, even to the default text', async () => {
    const harness = createContext();
    await RealtimeBackplanePlugin({
      transport: 'redis',
      topic: DEFAULT_TOPIC,
      client: redisClient(),
      subscriber: redisClient(),
    }).register(harness.ctx);

    expect(harness.warnings).toEqual([]);
  });

  it('stays silent for the memory transport', async () => {
    const harness = createContext();
    await RealtimeBackplanePlugin({ bus: 'topic-notice-memory' }).register(harness.ctx);

    expect(harness.warnings).toEqual([]);
    expect(harness.infos.some((message) => message.includes("'memory'"))).toBe(true);
  });

  it('stays silent for a custom transport', async () => {
    const harness = createContext();
    await RealtimeBackplanePlugin({
      transport: 'custom',
      instance: {
        origin: 'custom',
        connect: () => Promise.resolve(),
        publish: () => Promise.resolve(),
        subscribe: () => Promise.resolve(() => {}),
        close: () => Promise.resolve(),
      },
    }).register(harness.ctx);

    expect(harness.warnings).toEqual([]);
    expect(harness.infos).toEqual([]);
  });

  it('names the default topic it warns about', () => {
    expect(DEFAULT_TOPIC).toBe('setu-ts.realtime');
  });
});
