/**
 * A Redis client the application passes to the backplane stays the
 * application's: the transport opens it only while it waits, never quits or
 * disconnects it on any path, unsubscribes the topic and removes only the
 * listeners it added. Ownership is judged per client, a pair that is the same
 * client twice is ended at most once, and a factory-built adapter or a pair
 * built from the URL is ended exactly once.
 */
import { describe, expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import type { NodeRedisClientLike } from '@setu-ts/common';
import { RedisBackplane } from '../../src/transports/redis-backplane.ts';
import type { IRedisBackplaneClient, IRedisModule } from '../../src/interfaces/index.ts';

/** A client that behaves like ioredis: a second connect rejects, quit ends it. */
class FakeIoredis implements IRedisBackplaneClient {
  status = 'wait';
  quitCount = 0;
  disconnectCount = 0;
  connectCount = 0;
  readonly subscribed: string[] = [];
  readonly listeners = new Map<string, Set<(value: unknown) => void>>();
  #ended = false;
  #subscriberMode = false;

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
  async publish(_channel: string, _message: string): Promise<number> {
    this.#guard();
    if (this.#subscriberMode) {
      throw new Error("ERR Can't execute 'publish': only (P|S)SUBSCRIBE / ... are allowed");
    }
    return 1;
  }
  // eslint-disable-next-line require-await
  async subscribe(channel: string): Promise<unknown> {
    this.#guard();
    this.#subscriberMode = true;
    this.subscribed.push(channel);
    return 1;
  }
  // eslint-disable-next-line require-await
  async unsubscribe(channel: string): Promise<unknown> {
    this.#guard();
    const at = this.subscribed.indexOf(channel);
    if (at >= 0) this.subscribed.splice(at, 1);
    if (this.subscribed.length === 0) this.#subscriberMode = false;
    return 0;
  }

  on(event: string, listener: (channel: string, message: string) => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener as (value: unknown) => void);
    this.listeners.set(event, set);
  }
  off(event: string, listener: (channel: string, message: string) => void): void {
    this.listeners.get(event)?.delete(listener as (value: unknown) => void);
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
    async sendCommand(): Promise<unknown> {
      return 1;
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

describe('RedisBackplane client ownership', () => {
  it.each(['connecting', 'ready', 'wait'])(
    'starts with a given pair whose status is %s and leaves it open on close',
    async (status) => {
      const client = new FakeIoredis();
      const subscriber = new FakeIoredis();
      client.status = status;
      subscriber.status = status;
      const backplane = new RedisBackplane(
        { transport: 'redis', client, subscriber },
        'node-a',
        'realtime',
      );
      await backplane.connect();
      expect(client.connectCount).toBe(status === 'wait' ? 1 : 0);
      expect(subscriber.connectCount).toBe(status === 'wait' ? 1 : 0);
      await backplane.close();
      expect([client.quitCount, subscriber.quitCount]).toEqual([0, 0]);
      expect([client.disconnectCount, subscriber.disconnectCount]).toEqual([0, 0]);
      expect(subscriber.subscribed).toEqual([]);
      // The application's publisher still answers a command.
      await expect(client.publish('realtime', '{}')).resolves.toBe(1);
      expect(client.listenerCount('message')).toBe(0);
      expect(subscriber.listenerCount('message')).toBe(0);
      expect(client.listenerCount('error')).toBe(0);
      expect(subscriber.listenerCount('error')).toBe(0);
    },
  );

  it('a second backplane starts with the same given pair', async () => {
    const client = new FakeIoredis();
    const subscriber = new FakeIoredis();
    client.status = 'ready';
    subscriber.status = 'ready';
    const first = new RedisBackplane({ transport: 'redis', client, subscriber }, 'a', 'realtime');
    await first.connect();
    await first.close();
    const second = new RedisBackplane({ transport: 'redis', client, subscriber }, 'a', 'realtime');
    await second.connect();
    await expect(client.publish('realtime', '{}')).resolves.toBe(1);
    await second.close();
    expect([client.quitCount, subscriber.quitCount]).toEqual([0, 0]);
  });

  it('ends a factory-built adapter exactly once, even as both halves of the pair', async () => {
    const raw = nodeFake();
    const adapter = fromNodeRedis(() => raw);
    const backplane = new RedisBackplane(
      { transport: 'redis', client: adapter, subscriber: adapter },
      'node-a',
      'realtime',
    );
    await backplane.connect();
    await backplane.close();
    expect(raw.closeCount).toBe(1);
    expect(adapter.status).toBe('end');
  });

  it('ends a factory-built client even when no open ever succeeded', async () => {
    const raw = nodeFake();
    const adapter = fromNodeRedis(() => raw);
    const quit = vi.spyOn(adapter, 'quit');
    const backplane = new RedisBackplane(
      { transport: 'redis', client: adapter, subscriber: adapter },
      'node-a',
      'realtime',
    );
    // Never connected: close still ends the factory-created client, without a QUIT that would
    // wait for a connection.
    await backplane.close();
    expect(quit).not.toHaveBeenCalled();
    expect(adapter.status).toBe('end');
  });

  it('does not wait for a server that never answered a factory-built pair', async () => {
    const make = () => {
      const raw = nodeFake();
      raw.connect = () => {
        Object.assign(raw, { isOpen: true });
        return new Promise<void>(() => {});
      };
      raw.close = () => new Promise<void>(() => {});
      return { raw, adapter: fromNodeRedis(() => raw, { commandTimeoutMs: 0 }) };
    };
    const [publisher, subscriber] = [make(), make()];
    const backplane = new RedisBackplane(
      {
        transport: 'redis',
        client: publisher.adapter,
        subscriber: subscriber.adapter,
        commandTimeoutMs: 0,
      },
      'node-a',
      'realtime',
    );
    const opening = backplane.connect();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await backplane.close();
    await opening;
    expect([publisher.adapter.status, subscriber.adapter.status]).toEqual(['end', 'end']);
    expect(publisher.raw.isOpen).toBe(false);
  });

  it('ends each client built from the URL exactly once', async () => {
    const clients: FakeIoredis[] = [];
    const module: IRedisModule = {
      create: () => {
        const client = new FakeIoredis();
        client.status = 'ready';
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );
    await backplane.connect();
    await backplane.close();
    expect(clients).toHaveLength(2);
    expect(clients.map((client) => client.quitCount)).toEqual([1, 1]);
  });
});
