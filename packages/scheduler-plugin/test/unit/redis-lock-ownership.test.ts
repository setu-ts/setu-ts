/**
 * A Redis client the application passes to RedisLock stays the application's:
 * the lock does not open it, never quits or disconnects it on any path, and
 * removes only the listeners it added. A factory-built adapter
 * (`fromNodeRedis(() => ...)`) and a client built from the URL are the lock's own
 * and are ended exactly once.
 */
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { describe, expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import type { NodeRedisClientLike } from '@setu-ts/common';
import { RedisLock } from '../../src/lock/redis-lock.ts';
import type { IRedisLockClient } from '../../src/interfaces/index.ts';

const { BuiltRedis, builtInstances } = vi.hoisted(() => {
  const builtInstances: Array<{ quitCount: number }> = [];
  class BuiltRedis {
    quitCount = 0;
    constructor() {
      builtInstances.push(this);
    }
    // eslint-disable-next-line require-await
    async set(): Promise<string> {
      return 'OK';
    }
    // eslint-disable-next-line require-await
    async eval(): Promise<number> {
      return 1;
    }
    // eslint-disable-next-line require-await
    async quit(): Promise<void> {
      this.quitCount++;
    }
    on(): void {}
  }
  return { BuiltRedis, builtInstances };
});

vi.mock('ioredis', () => ({ Redis: BuiltRedis }));

/** A client that behaves like ioredis: a second connect rejects, quit ends it. */
class FakeIoredis implements IRedisLockClient {
  status = 'wait';
  quitCount = 0;
  disconnectCount = 0;
  connectCount = 0;
  readonly listeners = new Map<string, Set<(value: unknown) => void>>();
  #ended = false;

  // eslint-disable-next-line require-await
  async connect(): Promise<void> {
    this.connectCount++;
    if (this.status === 'connecting' || this.status === 'ready') {
      throw new Error('Redis is already connecting/connected');
    }
    if (this.#ended) {
      throw new Error('Connection is closed.');
    }
    this.status = 'ready';
  }

  // eslint-disable-next-line require-await
  async quit(): Promise<void> {
    this.quitCount++;
    this.#ended = true;
    this.status = 'end';
  }

  disconnect(): void {
    this.disconnectCount++;
    this.#ended = true;
    this.status = 'end';
  }

  #guard(): void {
    if (this.#ended) {
      throw new Error('Connection is closed.');
    }
  }

  // eslint-disable-next-line require-await
  async ping(): Promise<string> {
    this.#guard();
    return 'PONG';
  }
  // eslint-disable-next-line require-await
  async set(): Promise<string | null> {
    this.#guard();
    return 'OK';
  }
  // eslint-disable-next-line require-await
  async eval(): Promise<number> {
    this.#guard();
    return 1;
  }

  on(event: string, listener: (value: unknown) => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: (value: unknown) => void): void {
    this.listeners.get(event)?.delete(listener);
  }
  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

function nodeFake(): NodeRedisClientLike & { closeCount: number } {
  const fake = {
    isOpen: false,
    isReady: false,
    closeCount: 0,
    // eslint-disable-next-line require-await
    async connect(): Promise<void> {
      fake.isOpen = true;
      fake.isReady = true;
    },
    // eslint-disable-next-line require-await
    async sendCommand(args: readonly string[]): Promise<unknown> {
      return args[0] === 'SET' ? 'OK' : 1;
    },
    // eslint-disable-next-line require-await
    async close(): Promise<void> {
      fake.closeCount++;
      fake.isOpen = false;
      fake.isReady = false;
    },
    destroy(): void {
      fake.isOpen = false;
      fake.isReady = false;
    },
    on(): void {},
    off(): void {},
    // eslint-disable-next-line require-await
    async subscribe(): Promise<unknown> {
      return 1;
    },
    // eslint-disable-next-line require-await
    async unsubscribe(): Promise<unknown> {
      return 0;
    },
  };
  return fake;
}

describe('RedisLock client ownership', () => {
  it.each(['connecting', 'ready', 'wait'])(
    'starts with a given client whose status is %s and leaves it open on disconnect',
    async (status) => {
      const client = new FakeIoredis();
      client.status = status;
      const lock = new RedisLock({
        runtime: new FakeRuntime(),
        url: 'redis://localhost:6379',
        client,
      });
      await lock.connect();
      // The lock does not open a given client: the application connects it.
      expect(client.connectCount).toBe(0);
      await expect(lock.acquire('key', 5000)).resolves.toBeTruthy();
      await lock.disconnect();
      expect(client.quitCount).toBe(0);
      expect(client.disconnectCount).toBe(0);
      await expect(client.ping()).resolves.toBe('PONG');
      expect(client.listenerCount('error')).toBe(0);
      expect(client.listenerCount('ready')).toBe(0);
    },
  );

  it('a second lock starts with the same given client', async () => {
    const client = new FakeIoredis();
    client.status = 'ready';
    const first = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client,
    });
    await first.connect();
    await first.disconnect();
    const second = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client,
    });
    await second.connect();
    await expect(second.acquire('key', 5000)).resolves.toBeTruthy();
    await second.disconnect();
    expect(client.quitCount).toBe(0);
  });

  it('ends a factory-built adapter exactly once', async () => {
    const raw = nodeFake();
    const adapter = fromNodeRedis(() => raw);
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: adapter,
    });
    await lock.connect();
    await lock.acquire('key', 5000);
    await lock.disconnect();
    expect(raw.closeCount).toBe(1);
    expect(adapter.status).toBe('end');
  });

  it('ends a client built from the URL exactly once', async () => {
    builtInstances.length = 0;
    const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
    await lock.connect();
    await lock.disconnect();
    expect(builtInstances).toHaveLength(1);
    expect(builtInstances[0]!.quitCount).toBe(1);
  });
});

it('forces an owned client closed when graceful shutdown rejects and warns once', async () => {
  const raw = nodeFake();
  const destroy = vi.spyOn(raw, 'destroy');
  const reporter = vi.fn();
  vi.spyOn(raw, 'close').mockRejectedValueOnce(new Error('Redis stopped'));
  const lock = new RedisLock({
    runtime: new FakeRuntime(),
    url: 'redis://localhost:6379',
    client: fromNodeRedis(() => raw),
    reportWarning: reporter,
  });
  await lock.connect();
  await lock.acquire('job', 5000);
  await expect(lock.disconnect()).resolves.toBeUndefined();
  await expect(lock.disconnect()).resolves.toBeUndefined();
  expect(destroy).toHaveBeenCalled();
  expect(raw.isOpen).toBe(false);
  expect(reporter).toHaveBeenCalledExactlyOnceWith(
    'scheduler-plugin: Redis lock client did not close gracefully',
  );
});

it.each([0, 50])(
  'forces an owned client closed at the configured shutdown bound %s',
  async (commandTimeoutMs) => {
    const runtime = new FakeRuntime();
    const raw = nodeFake();
    const reporter = vi.fn();
    const hung = Promise.withResolvers<void>();
    const close = vi.spyOn(raw, 'close').mockReturnValue(hung.promise);
    const lock = new RedisLock({
      runtime,
      url: 'redis://localhost:6379',
      commandTimeoutMs,
      client: fromNodeRedis(() => raw, { commandTimeoutMs: 0 }),
      reportWarning: reporter,
    });
    await lock.connect();
    await lock.acquire('job', 5000);
    const hostTimers = vi.spyOn(globalThis, 'setTimeout');
    const stopping = lock.disconnect();
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    const start = runtime.now();
    const bound = commandTimeoutMs || 5000;
    await runtime.advanceTo(start + bound - 1);
    expect(raw.isOpen).toBe(true);
    await runtime.advanceTo(start + bound);
    await stopping;
    expect(raw.isOpen).toBe(false);
    expect(reporter).toHaveBeenCalledTimes(1);
    // One limit, on the runtime's timers: no second one waits on the host's.
    expect(hostTimers.mock.calls.filter(([, ms]) => ms === 5000)).toEqual([]);
    hostTimers.mockRestore();
    hung.resolve();
  },
);
