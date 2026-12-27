/**
 * The cache opens a Redis client given to it only when it waits to be opened, and closes only one
 * made for it.
 *
 * @module
 */
import { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';

import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';
import type { IRedisClient } from '../../src/interfaces/index.ts';
import { RedisStore } from '../../src/stores/redis-store.ts';
import { createFakeIoredis } from '../fixtures/fake-ioredis-client.ts';

async function openAndClose(client: IRedisClient): Promise<void> {
  const store = new RedisStore('p:', { client });
  await store.connect();
  expect(store.isReady()).toBe(true);
  await store.disconnect();
  expect(store.isReady()).toBe(false);
}

describe('a Redis client given to the cache', () => {
  it.each([
    [undefined, ['connect']],
    ['wait', ['connect']],
    ['connecting', []],
    ['connect', []],
    ['ready', []],
    ['reconnecting', []],
  ])('in state %s gets the commands %j and is not closed', async (status, expected) => {
    const { client, calls } = createFakeIoredis(status === undefined ? {} : { status });
    await openAndClose(client);
    expect(calls.map((call) => call.method)).toEqual(expected);
  });

  it('is closed when a factory made it for this cache, and left open otherwise', async () => {
    const shared = nodeRedisFake();
    await openAndClose(fromNodeRedis(shared));
    const own = nodeRedisFake();
    await openAndClose(fromNodeRedis(() => own));
    const closed = (fake: object): boolean => (fake as { isOpen?: boolean }).isOpen === false;
    expect([closed(shared), closed(own)]).toEqual([false, true]);
  });

  it('is ended after 5 seconds when it does not answer QUIT', async () => {
    const disconnect = vi.fn();
    const own = fromNodeRedis(() => nodeRedisFake());
    Object.defineProperties(own, {
      status: { value: 'ready' },
      quit: { value: () => new Promise<never>(() => {}) },
      disconnect: { value: disconnect },
    });
    const store = new RedisStore('p:', { client: own });
    await store.connect();
    vi.useFakeTimers();
    try {
      const outcome = expect(store.disconnect()).rejects.toThrow('did not answer QUIT');
      await vi.advanceTimersByTimeAsync(5_000);
      await outcome;
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('may be a client of the installed ioredis, without a cast', () => {
    const client: IRedisClient = new Redis({ lazyConnect: true });
    expect(typeof client.scan).toBe('function');
  });
});
