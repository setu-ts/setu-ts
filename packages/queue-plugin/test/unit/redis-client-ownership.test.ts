/**
 * A Redis client the application passes to RedisQueue stays the application's:
 * the adapter opens it only while it waits, never quits or disconnects it on any
 * path, and removes only the listeners it added. A factory-built adapter
 * (`fromNodeRedis(() => ...)`) and a client built from the URL are the adapter's
 * own and are ended exactly once.
 */
import { describe, expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import type { NodeRedisClientLike } from '@setu-ts/common';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import type { IRedisQueueClient } from '../../src/interfaces/index.ts';

const { BuiltRedis, builtInstances } = vi.hoisted(() => {
  const builtInstances: Array<{ quitCount: number; disconnectCount: number }> = [];
  class BuiltRedis {
    status = 'wait';
    quitCount = 0;
    disconnectCount = 0;
    constructor() {
      builtInstances.push(this);
    }
    // eslint-disable-next-line require-await
    async connect(): Promise<void> {
      this.status = 'ready';
    }
    // eslint-disable-next-line require-await
    async quit(): Promise<void> {
      this.quitCount++;
      this.status = 'end';
    }
    disconnect(): void {
      this.disconnectCount++;
      this.status = 'end';
    }
    on(): void {}
    off(): void {}
  }
  return { BuiltRedis, builtInstances };
});

vi.mock('ioredis', () => ({ Redis: BuiltRedis }));

/**
 * A client that behaves like ioredis: a second `connect()` rejects, a client
 * after `quit()` refuses commands, and `on`/`off` track listeners so a test can
 * see the ones the adapter added come off again.
 */
class FakeIoredis implements IRedisQueueClient {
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
  async zadd(): Promise<number> {
    this.#guard();
    return 1;
  }
  // eslint-disable-next-line require-await
  async zrangebyscore(): Promise<string[]> {
    this.#guard();
    return [];
  }
  // eslint-disable-next-line require-await
  async zrem(): Promise<number> {
    this.#guard();
    return 0;
  }
  // eslint-disable-next-line require-await
  async hset(): Promise<number> {
    this.#guard();
    return 1;
  }
  // eslint-disable-next-line require-await
  async hget(): Promise<string | null> {
    this.#guard();
    return null;
  }
  // eslint-disable-next-line require-await
  async hdel(): Promise<number> {
    this.#guard();
    return 0;
  }
  // eslint-disable-next-line require-await
  async del(): Promise<number> {
    this.#guard();
    return 0;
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

/** A node-redis client fake whose close is counted, for the factory form. */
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
    async sendCommand(): Promise<unknown> {
      return 'OK';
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

describe('RedisQueue client ownership', () => {
  it.each(['connecting', 'ready', 'wait'])(
    'starts with a given client whose status is %s and leaves it open on disconnect',
    async (status) => {
      const client = new FakeIoredis();
      client.status = status;
      const adapter = new RedisQueue({ client });
      await adapter.connect();
      expect(adapter.isReady()).toBe(true);
      // A waiting client is opened; one connecting or ready is left alone.
      expect(client.connectCount).toBe(status === 'wait' ? 1 : 0);
      await adapter.disconnect();
      expect(client.quitCount).toBe(0);
      expect(client.disconnectCount).toBe(0);
      // The application's client still answers a command.
      await expect(client.ping()).resolves.toBe('PONG');
      // Only the listeners the adapter added come off.
      expect(client.listenerCount('error')).toBe(0);
      expect(client.listenerCount('ready')).toBe(0);
    },
  );

  it('a second adapter starts with the same given client', async () => {
    const client = new FakeIoredis();
    const first = new RedisQueue({ client });
    await first.connect();
    await first.disconnect();
    const second = new RedisQueue({ client });
    await second.connect();
    expect(second.isReady()).toBe(true);
    await expect(client.ping()).resolves.toBe('PONG');
    await second.disconnect();
    expect(client.quitCount).toBe(0);
  });

  it('ends a factory-built adapter exactly once', async () => {
    const raw = nodeFake();
    const adapter = fromNodeRedis(() => raw);
    const queue = new RedisQueue({ client: adapter });
    await queue.connect();
    await queue.disconnect();
    expect(raw.closeCount).toBe(1);
    expect(adapter.status).toBe('end');
  });

  it('ends a factory-built adapter whose open failed, and only on disconnect', async () => {
    const raw = nodeFake();
    raw.connect = () => Promise.reject(new Error('connection refused'));
    const adapter = fromNodeRedis(() => raw);
    const queue = new RedisQueue({ client: adapter });
    await expect(queue.connect()).rejects.toThrow('connection refused');
    // Left alone, because connect() may be tried again.
    expect(adapter.status).not.toBe('end');
    await queue.disconnect();
    expect(adapter.status).toBe('end');
  });

  it('leaves a given client whose open failed to the application', async () => {
    const client = new FakeIoredis();
    client.connect = () => Promise.reject(new Error('connection refused'));
    const queue = new RedisQueue({ client });
    await expect(queue.connect()).rejects.toThrow('connection refused');
    await queue.disconnect();
    expect([client.quitCount, client.disconnectCount]).toEqual([0, 0]);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('ends a client built from the URL exactly once', async () => {
    builtInstances.length = 0;
    const queue = new RedisQueue({ url: 'redis://localhost:6379' });
    await queue.connect();
    await queue.disconnect();
    expect(builtInstances).toHaveLength(1);
    expect(builtInstances[0]!.quitCount).toBe(1);
  });
});
