/**
 * A factory-made Redis client (`fromNodeRedis(() => …)`) given to the lock is
 * this component's to close: after `disconnect()` ended it, a later
 * `connect()` refuses instead of resolving over a dead client. A client the
 * application created itself is never reopened.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { fromNodeRedis } from '@setu-ts/common';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { RedisLock } from '../../src/lock/redis-lock.ts';
import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';

function factoryAdapter() {
  const created: ReturnType<typeof nodeRedisFake>[] = [];
  const adapter = fromNodeRedis(() => {
    const raw = nodeRedisFake();
    created.push(raw);
    return raw;
  });
  return { adapter, created };
}

function lockWith(client: object): RedisLock {
  return new RedisLock({
    runtime: new FakeRuntime(),
    url: 'redis://127.0.0.1:1',
    client: client as never,
  });
}

describe('a factory-made client given to RedisLock', () => {
  it('refuses a second connect once disconnect ended it, with no listener of ours left', async () => {
    const { adapter } = factoryAdapter();
    const onSpy = vi.spyOn(adapter, 'on');
    const offSpy = vi.spyOn(adapter, 'off');
    const lock = lockWith(adapter);
    await lock.connect();
    await lock.disconnect();
    expect(adapter.status).toBe('end');
    await expect(lock.connect()).rejects.toThrow(/closed/i);
    // A command says the lock is not connected.
    await expect(lock.acquire('job', 1_000)).rejects.toThrow('RedisLock is not connected');
    // Every listener the lock attached came off, and the refused attempt
    // attached none.
    expect(onSpy.mock.calls.length).toBe(2);
    expect(offSpy.mock.calls.length).toBe(2);
  });

  it('still connects a factory client that no disconnect overtook', async () => {
    const { adapter } = factoryAdapter();
    const lock = lockWith(adapter);
    // Overtook nothing: no client was ever opened, so none was closed.
    await lock.disconnect();
    await expect(lock.connect()).resolves.toBeUndefined();
    await expect(lock.acquire('job', 1_000)).resolves.toBeTruthy();
  });

  it('leaves an ended client the application made alone', async () => {
    const raw = nodeRedisFake();
    const adapter = fromNodeRedis(raw);
    const lock = lockWith(adapter);
    adapter.disconnect();
    await expect(lock.connect()).resolves.toBeUndefined();
    expect(raw.connect).not.toHaveBeenCalled();
  });
});
