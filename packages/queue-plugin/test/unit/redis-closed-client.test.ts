/**
 * A factory-made Redis client (`fromNodeRedis(() => …)`) given to the queue is
 * this component's to close: after `disconnect()` ended it, a later
 * `connect()` refuses instead of resolving over a dead client. A client the
 * application created itself is never reopened.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import type { IRedisQueueClient } from '../../src/interfaces/index.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';

function factoryAdapter() {
  const created: ReturnType<typeof nodeRedisFake>[] = [];
  const adapter = fromNodeRedis(() => {
    const raw = nodeRedisFake();
    created.push(raw);
    return raw;
  });
  return { adapter: adapter as unknown as IRedisQueueClient, created };
}

describe('a factory-made client given to RedisQueue', () => {
  it('refuses a second connect once disconnect ended it, with no listener of ours left', async () => {
    const { adapter, created } = factoryAdapter();
    const queue = new RedisQueue({ client: adapter });
    await queue.connect();
    expect(queue.isReady()).toBe(true);
    await queue.disconnect();
    expect(adapter.status).toBe('end');
    await expect(queue.connect()).rejects.toThrow('The client is closed');
    expect(queue.isReady()).toBe(false);
    // The adapter's own first-connect listener stays; every listener the queue
    // attached came off.
    expect(created[0]!.on.mock.calls.length - created[0]!.off.mock.calls.length).toBe(1);
  });

  it('still connects a factory client that no disconnect overtook', async () => {
    const { adapter } = factoryAdapter();
    const queue = new RedisQueue({ client: adapter });
    // Overtook nothing: no client was ever opened, so none was closed.
    await queue.disconnect();
    await expect(queue.connect()).resolves.toBeUndefined();
    expect(queue.isReady()).toBe(true);
  });

  it('leaves an ended client the application made alone', async () => {
    const raw = nodeRedisFake();
    const adapter = fromNodeRedis(raw);
    const queue = new RedisQueue({ client: adapter as unknown as IRedisQueueClient });
    adapter.disconnect();
    await expect(queue.connect()).resolves.toBeUndefined();
    expect(raw.connect).not.toHaveBeenCalled();
  });
});
