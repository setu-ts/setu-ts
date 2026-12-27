/**
 * Closing the Redis stores ends their client also when Redis no longer answers.
 *
 * @module
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConnectionErrorReporter } from '@setu-ts/common';
import { RedisQuotaStore } from '../../src/quota/redis-quota-store.ts';
import { RedisRateLimitStore } from '../../src/stores/redis-rate-limit-store.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const silent = (): Promise<never> => new Promise(() => {});

/** A client that answers every command except QUIT. */
function silentClient(status = 'ready') {
  return {
    status,
    incr: () => Promise.resolve(2),
    pexpire: () => Promise.resolve(1),
    pttl: () => Promise.resolve(1_000),
    del: () => Promise.resolve(1),
    eval: () => Promise.resolve([1, 1]),
    quit: vi.fn(silent),
    disconnect: vi.fn(),
  };
}

type Client = ReturnType<typeof silentClient>;

const STORES: [string, (client: Client) => Promise<() => Promise<void>>][] = [
  [
    'RedisRateLimitStore',
    async (client) => {
      const store = new RedisRateLimitStore({ client, runtime: createFakeRuntime() });
      await store.increment('k', 1_000);
      return () => store.disconnect();
    },
  ],
  [
    'RedisQuotaStore',
    (client) => {
      const store = new RedisQuotaStore({ client, namespace: 'app' });
      return Promise.resolve(() => store.close());
    },
  ],
];

describe.each(STORES)('%s', (_name, open) => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('ends a client that does not answer QUIT within 5 seconds', async () => {
    const client = silentClient();
    const close = await open(client);
    const outcome = expect(close()).rejects.toThrow('did not answer QUIT within 5000 ms');
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;
    expect(client.disconnect).toHaveBeenCalledOnce();
  });

  it('ends a client that is reconnecting without a QUIT', async () => {
    const client = silentClient('reconnecting');
    await (
      await open(client)
    )();
    expect(client.quit).not.toHaveBeenCalled();
    expect(client.disconnect).toHaveBeenCalledOnce();
  });
});

describe('RedisRateLimitStore while it closes', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('opens no client again for a request that arrives meanwhile', async () => {
    const client = { ...silentClient(), on: vi.fn(), off: vi.fn() };
    const store = new RedisRateLimitStore({
      client,
      runtime: createFakeRuntime(),
      connectionErrorReporter: createConnectionErrorReporter({
        source: 'test',
        logger: () => undefined,
      }),
    });
    await store.increment('k', 1_000);
    const attached = client.on.mock.calls.length;
    const outcome = expect(store.disconnect()).rejects.toThrow('did not answer QUIT');
    await store.increment('k', 1_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;
    expect(client.on).toHaveBeenCalledTimes(attached);
    expect(attached).toBeGreaterThan(0);
  });
});
