/**
 * A `disconnect()` that overtakes a waiting `connect()` makes that `connect()`
 * reject with an error that says so: the lock stays unconnected, holds no
 * client, keeps no listener of its own, and no client it owns stays open. A
 * client the application passed in is never quit or disconnected. A later
 * `connect()` works normally.
 */
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { describe, expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import type { NodeRedisClientLike } from '@setu-ts/common';
import { RedisLock } from '../../src/lock/redis-lock.ts';
import type { IRedisLockClient } from '../../src/interfaces/index.ts';

const { BuiltRedis, builtInstances } = vi.hoisted(() => {
  const builtInstances: Array<{ quitCount: number; disconnectCount: number }> = [];
  // No `on` method: a client the lock builds takes no detachable watch, and
  // the test asserts that none of the lock's own listeners can be left on it.
  class BuiltRedis {
    status = 'connecting';
    quitCount = 0;
    disconnectCount = 0;
    constructor(_url: string, _options?: { readonly commandTimeout: number }) {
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
    async ping(): Promise<string> {
      return 'PONG';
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
  }
  return { BuiltRedis, builtInstances };
});

vi.mock('ioredis', () => ({ Redis: BuiltRedis }));

/**
 * A client that behaves like ioredis: a second `connect()` rejects, a client
 * after `quit()` refuses commands, and `on`/`off` track listeners so a test
 * can see the ones the lock added come off again.
 */
class FakeIoredis implements IRedisLockClient {
  status = 'wait';
  quitCount = 0;
  disconnectCount = 0;
  readonly listeners = new Map<string, Set<(value: unknown) => void>>();
  #ended = false;

  // eslint-disable-next-line require-await
  async connect(): Promise<void> {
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
    const set = this.listeners.get(event) ?? new Set<(value: unknown) => void>();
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

/** A node-redis client fake whose close is counted and whose listeners are tracked. */
type RawFake = NodeRedisClientLike & {
  closeCount: number;
  listenerCount(event: string): number;
};

function nodeFake(): RawFake {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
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
    on(event: string, listener: (value: unknown) => void): void {
      const set = listeners.get(event) ?? new Set<(value: unknown) => void>();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event: string, listener: (value: unknown) => void): void {
      listeners.get(event)?.delete(listener);
    },
    listenerCount(event: string): number {
      return listeners.get(event)?.size ?? 0;
    },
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

describe('RedisLock disconnect while connecting', () => {
  it.each(['given by the application', 'created by a factory', 'built from the URL'] as const)(
    'a disconnect while connecting a %s client rejects connect and leaves the lock disconnected',
    async (kind) => {
      let client: FakeIoredis | undefined;
      let raw: RawFake | undefined;
      let adapter: ReturnType<typeof fromNodeRedis> | undefined;
      let lock: RedisLock;
      if (kind === 'built from the URL') {
        builtInstances.length = 0;
        lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
      } else {
        client = new FakeIoredis();
        if (kind === 'created by a factory') {
          const made = nodeFake();
          raw = made;
          adapter = fromNodeRedis(() => made);
          lock = new RedisLock({
            runtime: new FakeRuntime(),
            url: 'redis://localhost:6379',
            client: adapter,
          });
        } else {
          lock = new RedisLock({
            runtime: new FakeRuntime(),
            url: 'redis://localhost:6379',
            client,
          });
        }
      }

      // Without a yield the stop overtakes the attempt before it holds a client.
      const connecting = lock.connect();
      await lock.disconnect();
      await expect(connecting).rejects.toThrow(
        'RedisLock was disconnected while it was connecting',
      );
      expect(await lock.isHealthy()).toBe(false);

      if (client !== undefined) {
        // The application's client is neither quit nor disconnected, and keeps
        // none of the lock's listeners.
        expect(client.quitCount).toBe(0);
        expect(client.disconnectCount).toBe(0);
        expect(client.listenerCount('error')).toBe(0);
        expect(client.listenerCount('ready')).toBe(0);
      }
      if (raw !== undefined && adapter !== undefined) {
        // The factory-made adapter is the lock's own and is ended.
        expect(adapter.status).toBe('end');
        expect(raw.isOpen).toBe(false);
        expect(raw.closeCount).toBe(0);
        expect(raw.listenerCount('error')).toBe(0);
      }
      if (kind === 'built from the URL') {
        // The client the lock built connects by itself, so it is force-ended.
        expect(builtInstances).toHaveLength(1);
        expect(builtInstances[0]!.quitCount).toBe(0);
        expect(builtInstances[0]!.disconnectCount).toBe(1);
      }

      // A later connect works on the client the application still holds and on
      // a fresh client built from the URL; the factory-made adapter is ended.
      if (kind !== 'created by a factory') {
        await lock.connect();
        expect(await lock.isHealthy()).toBe(true);
        await lock.disconnect();
      }
    },
  );
});
