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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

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

/** A client whose QUIT and disconnect resolve at once. */
function quittingClient(status = 'ready') {
  return { ...silentClient(status), quit: vi.fn(() => Promise.resolve()) };
}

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

describe('RedisRateLimitStore closing during its first resolution', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.doUnmock('ioredis');
    vi.useRealTimers();
  });

  it('closes the client opened by a request in flight', async () => {
    const client = quittingClient();
    const store = new RedisRateLimitStore({ client, runtime: createFakeRuntime() });
    const request = store.increment('k', 1_000);
    const closing = store.disconnect();
    await Promise.all([request, closing]);
    expect(client.quit).toHaveBeenCalledOnce();
  });

  it('disconnects a connecting client opened by a request in flight without QUIT', async () => {
    const client = quittingClient('connecting');
    const store = new RedisRateLimitStore({ client, runtime: createFakeRuntime() });
    const request = store.increment('k', 1_000);
    const closing = store.disconnect();
    await Promise.all([request, closing]);
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(client.quit).not.toHaveBeenCalled();
  });

  it('resolves disconnect when the first resolution rejects', async () => {
    // The first resolution rejects here because the lazy ioredis load fails.
    // The constructor no longer accepts a method-less client to force this:
    // it refuses one at construction instead.
    vi.doMock('ioredis', () => {
      throw new Error('ioredis is not available');
    });
    try {
      const store = new RedisRateLimitStore({ runtime: createFakeRuntime() });
      const request = store.increment('k', 1_000);
      const closing = store.disconnect();
      const requestOutcome = expect(request).rejects.toThrow(
        "Optional dependency 'ioredis' could not be loaded",
      );
      const closingOutcome = expect(closing).resolves.toBeUndefined();
      await requestOutcome;
      await closingOutcome;
    } finally {
      vi.doUnmock('ioredis');
    }
  });

  it('shares one close between concurrent disconnect calls', async () => {
    const client = silentClient();
    const store = new RedisRateLimitStore({ client, runtime: createFakeRuntime() });
    await store.increment('k', 1_000);
    const first = store.disconnect();
    const second = store.disconnect();
    const firstOutcome = expect(first).rejects.toThrow('did not answer QUIT within 5000 ms');
    const secondOutcome = expect(second).rejects.toThrow('did not answer QUIT within 5000 ms');
    await vi.advanceTimersByTimeAsync(5_000);
    await firstOutcome;
    await secondOutcome;
    expect(client.quit).toHaveBeenCalledOnce();
  });

  it('does nothing for a disconnect after a finished one', async () => {
    const client = quittingClient();
    const store = new RedisRateLimitStore({ client, runtime: createFakeRuntime() });
    await store.increment('k', 1_000);
    await store.disconnect();
    await expect(store.disconnect()).resolves.toBeUndefined();
    expect(client.quit).toHaveBeenCalledOnce();
  });

  it('detaches every reporter listener after closing during the first resolution', async () => {
    const on = vi.fn<(event: string, listener: unknown) => void>();
    const off = vi.fn<(event: string, listener: unknown) => void>();
    const client = { ...quittingClient(), on, off };
    const store = new RedisRateLimitStore({
      client,
      runtime: createFakeRuntime(),
      connectionErrorReporter: createConnectionErrorReporter({
        source: 'test',
        logger: () => undefined,
      }),
    });
    const request = store.increment('k', 1_000);
    const closing = store.disconnect();
    await Promise.all([request, closing]);
    const attached = on.mock.calls;
    expect(attached.length).toBeGreaterThan(0);
    for (const [event, listener] of attached) {
      expect(off).toHaveBeenCalledWith(event, listener);
    }
    expect(off).toHaveBeenCalledTimes(attached.length);
  });

  it('rejects after 5000 ms when the first client is not created, then closes it when it arrives', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markLateEnded = (): void => undefined;
    const lateEnded = new Promise<void>((resolve) => {
      markLateEnded = resolve;
    });
    const quitMock = vi.fn(() => Promise.reject(new Error('late QUIT failed')));
    const disconnectMock = vi.fn(() => {
      markLateEnded();
    });
    class LateRedis {
      status = 'ready';
      incr = (): Promise<number> => Promise.resolve(2);
      pexpire = (): Promise<number> => Promise.resolve(1);
      pttl = (): Promise<number> => Promise.resolve(1_000);
      del = (): Promise<number> => Promise.resolve(1);
      quit = quitMock;
      disconnect = disconnectMock;
    }
    vi.doMock('ioredis', async () => {
      await gate;
      return { Redis: LateRedis };
    });
    try {
      const store = new RedisRateLimitStore({ runtime: createFakeRuntime() });
      const request = store.increment('k', 1_000);
      const closing = store.disconnect();
      const outcome = expect(closing).rejects.toThrow(
        'The Redis client was not created within 5000 ms',
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await outcome;
      release();
      await expect(request).resolves.toMatchObject({ count: 2 });
      await lateEnded;
      await flushMicrotasks();
      expect(quitMock).toHaveBeenCalledOnce();
      expect(disconnectMock).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock('ioredis');
    }
  });
});
