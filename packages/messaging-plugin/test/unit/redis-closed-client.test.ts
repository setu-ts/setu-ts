/**
 * A factory-made Redis client (`fromNodeRedis(() => …)`) given to the broker is
 * this component's to close: after `disconnect()` ended it, a later
 * `connect()` refuses instead of resolving over a dead client. A client the
 * application created itself is never reopened.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import type { IRedisStreamsClient } from '../../src/interfaces/index.ts';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';

function factoryAdapter() {
  const created: ReturnType<typeof nodeRedisFake>[] = [];
  const adapter = fromNodeRedis(() => {
    const raw = nodeRedisFake();
    created.push(raw);
    return raw;
  });
  return { adapter: adapter as unknown as IRedisStreamsClient, created };
}

describe('a factory-made client given to RedisStreamsBroker', () => {
  it('refuses a second connect once disconnect ended it, with no listener of ours left', async () => {
    const { adapter, created } = factoryAdapter();
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: adapter,
    });
    await broker.connect();
    expect(broker.isReady()).toBe(true);
    await broker.disconnect();
    expect(adapter.status).toBe('end');
    await expect(broker.connect()).rejects.toThrow('The client is closed');
    expect(broker.isReady()).toBe(false);
    // The adapter's own first-connect listener stays; every listener the broker
    // attached came off.
    expect(created[0]!.on.mock.calls.length - created[0]!.off.mock.calls.length).toBe(1);
  });

  it('still connects a factory client that no disconnect overtook', async () => {
    const { adapter } = factoryAdapter();
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: adapter,
    });
    // Overtook nothing: no client was ever opened, so none was closed.
    await broker.disconnect();
    await expect(broker.connect()).resolves.toBeUndefined();
    expect(broker.isReady()).toBe(true);
  });

  it('leaves an ended client the application made alone', async () => {
    const raw = nodeRedisFake();
    const adapter = fromNodeRedis(raw);
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: adapter as unknown as IRedisStreamsClient,
    });
    adapter.disconnect();
    await expect(broker.connect()).resolves.toBeUndefined();
    expect(raw.connect).not.toHaveBeenCalled();
  });
});
