/**
 * A `disconnect()` that overtakes a waiting `connect()` makes that `connect()`
 * reject with an error that says so: the queue stays unready, holds no client,
 * keeps no listener of its own, and no client it owns stays open. A client the
 * application passed in is never quit or disconnected. A later `connect()`
 * works, except on a factory's client that was ended while opening, and two
 * overlapping connects without a disconnect still both resolve as before.
 */
import { describe, expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import type { NodeRedisClientLike } from '@setu-ts/common';
import { QueueService } from '../../src/services/queue-service.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import type { IRedisQueueClient } from '../../src/interfaces/index.ts';

const { BuiltRedis, builtInstances, builtState } = vi.hoisted(() => {
  const builtInstances: Array<{
    readonly listeners: Map<string, Set<(value: unknown) => void>>;
    quitCount: number;
    disconnectCount: number;
    status: string;
    listenerCount(event: string): number;
  }> = [];
  const builtState: { open: Promise<void> | undefined } = { open: undefined };
  class BuiltRedis {
    status = 'wait';
    quitCount = 0;
    disconnectCount = 0;
    readonly listeners = new Map<string, Set<(value: unknown) => void>>();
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
  return { BuiltRedis, builtInstances, builtState };
});

vi.mock('ioredis', () => ({ Redis: BuiltRedis }));

/**
 * A client that behaves like ioredis: a second `connect()` rejects, a client
 * after `quit()` refuses commands, and `on`/`off` track listeners so a test
 * can see the ones the adapter added come off again.
 */
class FakeIoredis implements IRedisQueueClient {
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

describe('RedisQueue disconnect while connecting', () => {
  it.each(CLIENT_CASES.flatMap((kind) => MOMENTS.map((moment) => ({ kind, moment }))))(
    'a disconnect while connecting a $kind client ($moment) rejects connect and leaves nothing of the queue behind',
    async ({ kind, moment }) => {
      const opening = Promise.withResolvers<void>();
      const holds = moment === 'while the client was opening';
      let client: FakeIoredis | undefined;
      let raw: RawFake | undefined;
      let adapter: IRedisQueueClient | undefined;
      let queue: RedisQueue;
      if (kind === 'built from the URL') {
        builtInstances.length = 0;
        builtState.open = holds ? opening.promise : undefined;
        queue = new RedisQueue({ url: 'redis://localhost:6379' });
      } else {
        client = new FakeIoredis();
        if (holds) client.connect = (): Promise<void> => opening.promise;
        if (kind === 'created by a factory') {
          const made = nodeFake();
          raw = made;
          if (holds) made.connect = (): Promise<void> => opening.promise;
          adapter = fromNodeRedis(() => made);
          queue = new RedisQueue({ client: adapter });
        } else {
          queue = new RedisQueue({ client });
        }
      }

      const connecting = queue.connect();
      // Without the yield the stop overtakes the attempt before it holds a client.
      if (holds) await settle();
      await queue.disconnect();
      if (holds) opening.resolve();
      await expect(connecting).rejects.toThrow(
        'RedisQueue was disconnected while it was connecting',
      );
      expect(queue.isReady()).toBe(false);

      if (client !== undefined) {
        // The application's client is neither quit nor disconnected, and keeps
        // none of the adapter's listeners.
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
        // The client the queue built was never opened, so it is force-ended.
        expect(builtInstances).toHaveLength(1);
        expect(builtInstances[0]!.quitCount).toBe(0);
        expect(builtInstances[0]!.disconnectCount).toBe(1);
        // A client the queue built keeps its reporter.
        expect(builtInstances[0]!.listenerCount('error')).toBe(1);
        expect(builtInstances[0]!.listenerCount('ready')).toBe(1);
      }

      // A later connect works, except on a factory's adapter that was ended.
      if (!(kind === 'created by a factory' && holds)) {
        builtState.open = undefined;
        await queue.connect();
        expect(queue.isReady()).toBe(true);
        await queue.disconnect();
      }
    },
  );

  it.each(CLIENT_CASES)(
    'the open of a %s client rejecting after the disconnect still reports the disconnect',
    async (kind) => {
      const refused = Promise.withResolvers<void>();
      let client: FakeIoredis | undefined;
      let raw: RawFake | undefined;
      let adapter: IRedisQueueClient | undefined;
      let queue: RedisQueue;
      if (kind === 'built from the URL') {
        builtInstances.length = 0;
        builtState.open = refused.promise;
        queue = new RedisQueue({ url: 'redis://localhost:6379' });
      } else {
        client = new FakeIoredis();
        client.connect = (): Promise<void> => refused.promise;
        if (kind === 'created by a factory') {
          const made = nodeFake();
          raw = made;
          made.connect = (): Promise<void> => refused.promise;
          adapter = fromNodeRedis(() => made);
          queue = new RedisQueue({ client: adapter });
        } else {
          queue = new RedisQueue({ client });
        }
      }

      const connecting = queue.connect();
      await settle();
      await queue.disconnect();
      refused.reject(new Error('connection refused'));
      await expect(connecting).rejects.toThrow(
        'RedisQueue was disconnected while it was connecting',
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
        expect(builtInstances[0]!.listenerCount('error')).toBe(1); // the queue's own reporter
      }
    },
  );

  it('two overlapping connects without a disconnect both resolve and the queue is ready', async () => {
    const firstOpen = Promise.withResolvers<void>();
    const client = new FakeIoredis();
    let opens = 0;
    client.connect = (): Promise<void> => {
      opens++;
      return opens === 1 ? firstOpen.promise : Promise.resolve();
    };
    const queue = new RedisQueue({ client });

    const firstConnect = queue.connect();
    await settle();
    const secondConnect = queue.connect();
    await expect(secondConnect).resolves.toBeUndefined();
    firstOpen.resolve();
    // The first attempt resolves silently: only a disconnect rejects it.
    await expect(firstConnect).resolves.toBeUndefined();
    expect(queue.isReady()).toBe(true);
    // One listener pair of the surviving attempt remains, and comes off at the stop.
    expect(client.listenerCount('error')).toBe(1);
    await queue.disconnect();
    expect(client.listenerCount('error')).toBe(0);
  });

  it.each([
    [
      'a stored job',
      JSON.stringify({
        id: 'j1',
        name: 'mail',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
      }),
    ],
    ['no job', null],
  ])(
    'a requeue that reads %s while the queue disconnects is refused by name',
    async (_what, raw) => {
      const read = Promise.withResolvers<string | null>();
      const client = new FakeIoredis();
      const zadd = vi.spyOn(client, 'zadd');
      client.hget = () => read.promise;
      const queue = new RedisQueue({ client: Object.assign(client, { eval: vi.fn() }) });
      await queue.connect();
      const requeued = queue.requeue('mail', 'j1', 0, 1, 'token');
      const refused = expect(requeued).rejects.toThrow('RedisQueue is not connected');
      await queue.disconnect();
      read.resolve(raw);
      await refused;
      expect(zadd).not.toHaveBeenCalled();
    },
  );

  it('QueueService.connect() rejects when service.disconnect() runs meanwhile', async () => {
    const opening = Promise.withResolvers<void>();
    const client = new FakeIoredis();
    client.connect = (): Promise<void> => opening.promise;
    const service = new QueueService(new RedisQueue({ client }), new FakeRuntimeServices(), {
      defaultMaxAttempts: 3,
      pollIntervalMs: 100,
    });

    const connecting = service.connect();
    await settle();
    const stopped = service.disconnect();
    opening.resolve();
    await stopped;
    await expect(connecting).rejects.toThrow('RedisQueue was disconnected while it was connecting');
    expect(service.isReady()).toBe(false);
  });
});
