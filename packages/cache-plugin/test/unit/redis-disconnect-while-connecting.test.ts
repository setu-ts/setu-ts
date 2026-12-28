/**
 * A `disconnect()` that overtakes a waiting `connect()` makes that `connect()`
 * reject with an error that says so: the store stays unready, holds no client,
 * keeps no listener of its own, and no client it owns stays open. A client the
 * application passed in is never quit or disconnected, and the client built
 * from the URL is not opened after the stop. A later `connect()` works,
 * except on a factory's client that was ended while opening.
 */
import { describe, expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import type { NodeRedisClientLike } from '@setu-ts/common';
import { RedisStore } from '../../src/stores/redis-store.ts';
import type { IRedisClient } from '../../src/interfaces/index.ts';

const { BuiltRedis, builtInstances, builtState } = vi.hoisted(() => {
  const builtInstances: Array<{ quitCount: number; disconnectCount: number; status: string }> = [];
  const builtState: { open: Promise<void> | undefined } = { open: undefined };
  // No `on` method: a client the store builds takes no detachable watch, and
  // the test asserts that none of the store's own listeners can be left on it.
  class BuiltRedis {
    status = 'wait';
    quitCount = 0;
    disconnectCount = 0;
    constructor() {
      builtInstances.push(this);
    }
    async connect(): Promise<void> {
      if (builtState.open !== undefined) {
        await builtState.open;
        return;
      }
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
  }
  return { BuiltRedis, builtInstances, builtState };
});

vi.mock('ioredis', () => ({ Redis: BuiltRedis }));

/**
 * A client that behaves like ioredis: a second `connect()` rejects, a client
 * after `quit()` refuses commands, and `on`/`off` track listeners so a test
 * can see the ones the store added come off again.
 */
class FakeIoredis implements IRedisClient {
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
  async get(_key: string): Promise<string | null> {
    this.#guard();
    return null;
  }
  // eslint-disable-next-line require-await
  async set(_key: string, _value: string): Promise<string | null> {
    this.#guard();
    return 'OK';
  }
  // eslint-disable-next-line require-await
  async del(_key: string): Promise<number> {
    this.#guard();
    return 0;
  }
  // eslint-disable-next-line require-await
  async exists(_key: string): Promise<number> {
    this.#guard();
    return 0;
  }
  // eslint-disable-next-line require-await
  async scan(_cursor: string, _matcher: 'MATCH', _pattern: string): Promise<[string, string[]]> {
    this.#guard();
    return ['0', []];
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

/** Yields long enough for a started `connect()` to reach the client's own open. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

const CLIENT_CASES = [
  'given by the application',
  'created by a factory',
  'built from the URL',
] as const;

const MOMENTS = ['right after connect() was called', 'while the client was opening'] as const;

describe('RedisStore disconnect while connecting', () => {
  it.each(CLIENT_CASES.flatMap((kind) => MOMENTS.map((moment) => ({ kind, moment }))))(
    'a disconnect while connecting a $kind client ($moment) rejects connect and leaves nothing of the store behind',
    async ({ kind, moment }) => {
      const opening = Promise.withResolvers<void>();
      const holds = moment === 'while the client was opening';
      let client: FakeIoredis | undefined;
      let raw: RawFake | undefined;
      let adapter: IRedisClient | undefined;
      let store: RedisStore;
      if (kind === 'built from the URL') {
        builtInstances.length = 0;
        builtState.open = holds ? opening.promise : undefined;
        store = new RedisStore('p:', { url: 'redis://localhost:6379' });
      } else {
        client = new FakeIoredis();
        if (holds) client.connect = (): Promise<void> => opening.promise;
        if (kind === 'created by a factory') {
          const made = nodeFake();
          raw = made;
          if (holds) made.connect = (): Promise<void> => opening.promise;
          adapter = fromNodeRedis(() => made);
          store = new RedisStore('p:', { client: adapter });
        } else {
          store = new RedisStore('p:', { client });
        }
      }

      const connecting = store.connect();
      // Without the yield the stop overtakes the attempt before it holds a client.
      if (holds) await settle();
      await store.disconnect();
      if (holds) opening.resolve();
      await expect(connecting).rejects.toThrow(
        'RedisStore was disconnected while it was connecting',
      );
      expect(store.isReady()).toBe(false);

      if (client !== undefined) {
        // The application's client is neither quit nor disconnected, and keeps
        // none of the store's listeners.
        expect(client.quitCount).toBe(0);
        expect(client.disconnectCount).toBe(0);
        expect(client.listenerCount('error')).toBe(0);
        expect(client.listenerCount('ready')).toBe(0);
      }
      if (raw !== undefined && adapter !== undefined) {
        // An adapter that was opening is ended; one not opened yet stays usable.
        expect(adapter.status).toBe(holds ? 'end' : 'wait');
        expect(raw.isOpen).toBe(false);
        expect(raw.closeCount).toBe(0);
        // Only the adapter's own guard is left, on a client it created before the stop.
        expect(raw.listenerCount('error')).toBe(holds ? 1 : 0);
        expect(raw.listenerCount('ready')).toBe(0);
      }
      if (kind === 'built from the URL') {
        // The client the store built was never opened, so it is force-ended
        // and not opened by the overtaken attempt afterwards.
        expect(builtInstances).toHaveLength(1);
        expect(builtInstances[0]!.quitCount).toBe(0);
        expect(builtInstances[0]!.disconnectCount).toBe(1);
        expect(builtInstances[0]!.status).toBe('end');
      }

      // A later connect works, except on a factory's adapter that was ended.
      if (!(kind === 'created by a factory' && holds)) {
        builtState.open = undefined;
        await store.connect();
        expect(store.isReady()).toBe(true);
        await store.disconnect();
      }
    },
  );

  it.each(CLIENT_CASES)(
    'the open of a %s client rejecting after the disconnect still reports the disconnect',
    async (kind) => {
      const refused = Promise.withResolvers<void>();
      let client: FakeIoredis | undefined;
      let raw: RawFake | undefined;
      let adapter: IRedisClient | undefined;
      let store: RedisStore;
      if (kind === 'built from the URL') {
        builtInstances.length = 0;
        builtState.open = refused.promise;
        store = new RedisStore('p:', { url: 'redis://localhost:6379' });
      } else {
        client = new FakeIoredis();
        client.connect = (): Promise<void> => refused.promise;
        if (kind === 'created by a factory') {
          const made = nodeFake();
          raw = made;
          made.connect = (): Promise<void> => refused.promise;
          adapter = fromNodeRedis(() => made);
          store = new RedisStore('p:', { client: adapter });
        } else {
          store = new RedisStore('p:', { client });
        }
      }

      const connecting = store.connect();
      await settle();
      await store.disconnect();
      refused.reject(new Error('connection refused'));
      await expect(connecting).rejects.toThrow(
        'RedisStore was disconnected while it was connecting',
      );

      if (client !== undefined) {
        expect(client.quitCount).toBe(0);
        expect(client.disconnectCount).toBe(0);
        expect(client.listenerCount('error')).toBe(0);
        expect(client.listenerCount('ready')).toBe(0);
      }
      if (raw !== undefined && adapter !== undefined) {
        expect(adapter.status).toBe('end');
        expect(raw.isOpen).toBe(false);
        expect(raw.listenerCount('error')).toBe(1); // the adapter's own guard
      }
      if (kind === 'built from the URL') {
        expect(builtInstances[0]!.quitCount).toBe(0);
        expect(builtInstances[0]!.disconnectCount).toBeGreaterThan(0);
        expect(builtInstances[0]!.status).toBe('end');
      }
    },
  );
});
