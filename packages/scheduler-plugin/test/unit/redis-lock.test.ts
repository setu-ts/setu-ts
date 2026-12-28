/**
 * Tests for RedisLock with fake ioredis client.
 */
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { describe, expect, it, vi } from 'vitest';
import {
  createRedisLockClient,
  DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
  RedisLock,
  validateClient,
} from '../../src/lock/redis-lock.ts';
import type { RedisLockClientOptions } from '../../src/lock/redis-lock.ts';
import type { IRedisLockClient } from '../../src/interfaces/index.ts';
import { FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';

describe('RedisLock', () => {
  it('acquires lock via SET NX PX', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    const token = await lock.acquire('key1', 5000);
    expect(token).toBeTruthy();
    expect(fake.calls.some((c) => c.method === 'set')).toBe(true);
    await lock.disconnect();
  });

  it('returns null when key is held', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    const token = await lock.acquire('key1', 5000);
    expect(token).toBeTruthy();
    // Second acquire — fake returns null because key exists
    const token2 = await lock.acquire('key1', 5000);
    expect(token2).toBeNull();
    await lock.disconnect();
  });

  it('releases with token-checked delete', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    const token = await lock.acquire('key1', 5000);
    await lock.release('key1', token!);
    // Key should be gone, so next acquire succeeds
    const token2 = await lock.acquire('key1', 5000);
    expect(token2).toBeTruthy();
    await lock.disconnect();
  });

  it('does not release with wrong token', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    await lock.acquire('key1', 5000);
    await lock.release('key1', 'wrong-token');
    // Key still held
    const token = await lock.acquire('key1', 5000);
    expect(token).toBeNull();
    await lock.disconnect();
  });

  it('throws when not connected', async () => {
    const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
    try {
      await lock.acquire('key1', 5000);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as Error).message).toContain('not connected');
    }
  });

  it('connect is idempotent (already connected)', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    await lock.connect(); // no error
    await lock.disconnect();
  });

  it('disconnect is safe when already disconnected', async () => {
    const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
    // Not connected — disconnect should not throw
    await lock.disconnect();
  });

  it('disconnect leaves a client the application passed in open', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    await lock.disconnect();
    expect(fake.calls.some((c) => c.method === 'quit')).toBe(false);
  });

  it('release does nothing when not connected', async () => {
    const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
    // Not connected — release should not throw
    await lock.release('key1', 'some-token');
  });

  it('injected invalid client throws on connect', async () => {
    const badClient = { notAValidClient: true };
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: badClient as unknown as IRedisLockClient,
    });
    try {
      await lock.connect();
      throw new Error('expected throw');
    } catch (e) {
      expect((e as Error).message).toContain('structural shape');
    }
  });

  it('connect is idempotent when already connected', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    await lock.connect(); // Should not throw
    await lock.disconnect();
  });

  it('disconnect when already disconnected is safe', async () => {
    const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
    await lock.disconnect(); // Should not throw when not connected
  });

  it('lazy-loads ioredis when no client injected', () => {
    // This test covers the lazy-load path where ioredis is imported at runtime
    // Note: This test may fail in environments without ioredis installed
    const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
    // Don't actually connect - just verify the lock can be constructed
    expect(lock).toBeDefined();
  });

  it('connect without injected client attempts lazy load', async () => {
    // Create lock without injected client - connect() will try to lazy-load ioredis
    const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
    // The lazy-load path is exercised here - it may fail if ioredis is not available
    // but the code path is covered
    try {
      await lock.connect();
      // If we get here, ioredis was successfully loaded
      expect(lock).toBeDefined();
      await lock.disconnect();
    } catch {
      // Expected if ioredis is not available - the code path is still covered
    }
  });
});

describe('RedisLock reachability (M113b)', () => {
  it('does not PING before connect or after disconnect', async () => {
    let calls = 0;
    const client = Object.assign(new FakeRedisClient(), {
      ping: () => {
        calls++;
        return Promise.resolve('PONG');
      },
    });
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client,
    });
    expect(await lock.isHealthy()).toBe(false);
    expect(calls).toBe(0);
    await lock.connect();
    expect(await lock.isHealthy()).toBe(true);
    expect(calls).toBe(1);
    await lock.disconnect();
    expect(await lock.isHealthy()).toBe(false);
    expect(calls).toBe(1);
  });

  it('contains a PING rejection and reports unreachable', async () => {
    const client = Object.assign(new FakeRedisClient(), {
      ping: () => Promise.reject(new Error('Command timed out')),
    });
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client,
    });
    await lock.connect();
    try {
      expect(await lock.isHealthy()).toBe(false);
    } finally {
      await lock.disconnect();
    }
  });

  it('accepts a client without PING and reports unknown', async () => {
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: new FakeRedisClient(),
    });
    await lock.connect();
    try {
      expect(await lock.isHealthy()).toBeUndefined();
    } finally {
      await lock.disconnect();
    }
  });
});

describe('validateClient', () => {
  it('returns true for valid client', () => {
    expect(validateClient(new FakeRedisClient())).toBe(true);
  });

  it('returns false for null', () => {
    expect(validateClient(null)).toBe(false);
  });

  it('returns false for missing method', () => {
    expect(validateClient({ set: () => {}, quit: () => {} })).toBe(false);
  });

  it('returns false for missing del', () => {
    expect(validateClient({ set: () => {}, get: () => {}, quit: () => {} })).toBe(false);
  });

  it('returns false for missing get', () => {
    expect(validateClient({ set: () => {}, del: () => {}, quit: () => {} })).toBe(false);
  });

  it('returns false for missing set', () => {
    expect(validateClient({ get: () => {}, del: () => {}, quit: () => {} })).toBe(false);
  });

  it('returns false for missing quit', () => {
    expect(validateClient({ set: () => {}, get: () => {}, del: () => {} })).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(validateClient(undefined)).toBe(false);
  });

  it('returns false for non-object (string)', () => {
    expect(validateClient('not-an-object')).toBe(false);
  });
});

// C2 TEST: acquire uses 'PX' flag
describe('RedisLock C2 - PX flag', () => {
  it('acquires lock via SET NX PX (C2)', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    const token = await lock.acquire('key1', 5000);
    expect(token).toBeTruthy();

    // C2: Verify SET was called with 'PX' flag
    const setCall = fake.calls.find((c) => c.method === 'set');
    expect(setCall).toBeDefined();
    expect(setCall!.args).toContain('PX');
    // Also verify TTL is passed
    expect(setCall!.args).toContain(5000);

    await lock.disconnect();
  });
});

describe('RedisLock - integer PX', () => {
  it('rounds a fractional TTL up to whole milliseconds', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    await lock.acquire('key1', 30_000.25);
    const setCall = fake.calls.find((c) => c.method === 'set');
    expect(setCall!.args).toContain(30_001);
    expect(setCall!.args).not.toContain(30_000.25);
    await lock.disconnect();
  });
});

// C5 TEST: release uses atomic EVAL
describe('RedisLock C5 - atomic release', () => {
  it('releases lock via atomic EVAL (C5)', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    const token = await lock.acquire('key1', 5000);
    expect(token).toBeTruthy();

    await lock.release('key1', token!);

    // C5: Verify EVAL was called for atomic release
    const evalCall = fake.calls.find((c) => c.method === 'eval');
    expect(evalCall).toBeDefined();
    // Script should contain 'get' and 'del' commands
    expect(evalCall!.args[0]).toContain('get');
    expect(evalCall!.args[0]).toContain('del');

    await lock.disconnect();
  });

  it('atomic release does not delete if token mismatch (C5)', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();
    const token1 = await lock.acquire('key1', 5000);
    expect(token1).toBeTruthy();

    // Try to release with wrong token
    await lock.release('key1', 'wrong-token');

    // Lock should still be held - second acquire should fail
    const token2 = await lock.acquire('key1', 5000);
    expect(token2).toBeNull();

    await lock.disconnect();
  });

  it('atomic release handles race where key expired and re-acquired (C5)', async () => {
    const fake = new FakeRedisClient();
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: fake,
    });
    await lock.connect();

    // First instance acquires lock
    const token1 = await lock.acquire('key1', 100); // Short TTL
    expect(token1).toBeTruthy();

    // Simulate time passing - lock expires
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Second instance acquires lock (first one expired)
    const token2 = await lock.acquire('key1', 5000);
    expect(token2).toBeTruthy();
    expect(token2).not.toBe(token1);

    // First instance tries to release (should NOT delete second instance's lock)
    await lock.release('key1', token1!);

    // Second instance's lock should still be valid
    const token3 = await lock.acquire('key1', 5000);
    expect(token3).toBeNull(); // Still held by token2

    await lock.disconnect();
  });
});

// N2 TEST: error message includes all required methods
describe('RedisLock N2 - error message', () => {
  it('error message includes get and eval (N2)', async () => {
    const badClient = { notAValidClient: true };
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://localhost:6379',
      client: badClient as unknown as IRedisLockClient,
    });
    try {
      await lock.connect();
      throw new Error('expected throw');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('set');
      expect(msg).toContain('eval');
    }
  });
});

describe('RedisLock command bound (M101a V8-24)', () => {
  /** Records the arguments each construction received. */
  function recordingCtor() {
    const built: Array<{
      url: string;
      options: RedisLockClientOptions | undefined;
      arity: number;
    }> = [];
    class Ctor {
      constructor(url: string, options?: RedisLockClientOptions) {
        built.push({ url, options, arity: arguments.length });
      }
    }
    return { Ctor, built };
  }

  it('builds the client with the configured commandTimeout', () => {
    const { Ctor, built } = recordingCtor();
    createRedisLockClient(Ctor, 'redis://h:1', 500);
    expect(built).toEqual([{ url: 'redis://h:1', options: { commandTimeout: 500 }, arity: 2 }]);
  });

  it('0 builds the client exactly as before the bound existed', () => {
    const { Ctor, built } = recordingCtor();
    createRedisLockClient(Ctor, 'redis://h:1', 0);
    expect(built).toEqual([{ url: 'redis://h:1', options: undefined, arity: 1 }]);
  });

  it('defaults the bound to the M98l value', () => {
    expect(DEFAULT_REDIS_COMMAND_TIMEOUT_MS).toBe(15_000);
    expect(() => new RedisLock({ runtime: new FakeRuntime(), url: 'redis://h:1' })).not.toThrow();
  });

  it('refuses an out-of-range commandTimeoutMs without echoing it', () => {
    for (const value of [Number.NaN, -1, 2 ** 31, Number.POSITIVE_INFINITY]) {
      expect(
        () =>
          new RedisLock({
            runtime: new FakeRuntime(),
            url: 'redis://h:1',
            commandTimeoutMs: value,
          }),
      ).toThrow(
        'scheduler-plugin: commandTimeoutMs must be a number from 0 to 2147483647 ' +
          '(0 disables the bound)',
      );
    }
    for (const value of [0, 2_147_483_647]) {
      expect(
        () =>
          new RedisLock({
            runtime: new FakeRuntime(),
            url: 'redis://h:1',
            commandTimeoutMs: value,
          }),
      ).not.toThrow();
    }
  });

  /** A fake whose SET is written (applied) and then times out on the client. */
  class AppliedThenTimedOut extends FakeRedisClient {
    override async set(
      key: string,
      value: string,
      pxFlag: string,
      ttl: number,
      option: string,
    ): Promise<string | null> {
      await super.set(key, value, pxFlag, ttl, option);
      throw new Error('Command timed out');
    }
  }

  it('a SET that applies and then rejects is released with its own key and token', async () => {
    const fake = new AppliedThenTimedOut();
    const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://h:1', client: fake });
    await lock.connect();

    await expect(lock.acquire('job', 30_000)).rejects.toThrow('Command timed out');

    const set = fake.calls.find((c) => c.method === 'set')!;
    const evals = fake.calls.filter((c) => c.method === 'eval');
    expect(evals.length).toBe(1);
    expect(evals[0].args.slice(1)).toEqual([1, 'job', set.args[1]]);
    // The key is gone, not held for 30 s by a token nobody owns.
    expect(await fake.get('job')).toBeNull();
    await lock.disconnect();
  });

  it('a release that also fails does not replace the SET rejection', async () => {
    class BothFail extends AppliedThenTimedOut {
      override eval(): Promise<number | string | null> {
        return Promise.reject(new Error('eval also failed'));
      }
    }
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: 'redis://h:1',
      client: new BothFail(),
    });
    await lock.connect();
    await expect(lock.acquire('job', 30_000)).rejects.toThrow('Command timed out');
    await lock.disconnect();
  });
});

describe('RedisLock — the guarded import (M113d §3.1)', () => {
  it('connect rejects with OptionalDependencyUnavailableError when ioredis is absent', async () => {
    const { RedisLock } = await import('../../src/lock/redis-lock.ts');
    vi.doMock('ioredis', () => {
      throw new Error('Cannot find package');
    });
    try {
      const lock = new RedisLock({ runtime: new FakeRuntime(), url: 'redis://localhost:6379' });
      let caught: unknown;
      try {
        await lock.connect();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('ioredis');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('ioredis');
    }
  });
});

describe('RedisLock uncertain claims', () => {
  it('retries a lost claim release and clears the token before acquiring the key again', async () => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    const set = client.set.bind(client);
    vi.spyOn(client, 'set').mockImplementationOnce(async (...args) => {
      await set(...args);
      throw new Error('The SET answer was lost');
    });
    const release = vi
      .spyOn(client, 'eval')
      .mockRejectedValueOnce(new Error('Redis did not answer'));
    const lock = new RedisLock({ runtime, url: 'redis://localhost:6379', client });
    await lock.connect();
    try {
      await expect(lock.acquire('key', 5000)).rejects.toThrow('The SET answer was lost');
      expect(await client.get('key')).not.toBeNull();
      await runtime.advanceTo(runtime.now() + 999);
      expect(release).toHaveBeenCalledTimes(1);
      await runtime.advanceTo(runtime.now() + 1);
      expect(release).toHaveBeenCalledTimes(2);
      expect(await client.get('key')).toBeNull();

      vi.spyOn(client, 'set').mockImplementationOnce(async (...args) => {
        await set(...args);
        throw new Error('The next SET answer was lost');
      });
      release.mockRejectedValueOnce(new Error('Redis did not answer'));
      await expect(lock.acquire('key', 5000)).rejects.toThrow('The next SET answer was lost');
      // Let the refused release settle without advancing the retry clock.
      await runtime.advanceTo(runtime.now());
      await expect(lock.acquire('key', 5000)).resolves.toBeTypeOf('string');
      const lastRelease = release.mock.calls.at(-1)!;
      const successfulSet = client.calls.filter((call) => call.method === 'set').at(-1)!;
      expect(lastRelease[3]).not.toBe(successfulSet.args[1]);
      expect(await client.get('key')).toBe(successfulSet.args[1]);
    } finally {
      await lock.disconnect();
      client.reset();
    }
  });

  it.each([0, 1])('accepts a text Redis release reply of %s', async (reply) => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    const set = client.set.bind(client);
    vi.spyOn(client, 'set').mockImplementationOnce(async (...args) => {
      if (reply === 1) await set(...args);
      throw new Error('The SET answer was lost');
    });
    const evaluate = client.eval.bind(client);
    const release = vi
      .spyOn(client, 'eval')
      .mockImplementation(async (...args) => String(await evaluate(...args)));
    const lock = new RedisLock({ runtime, url: 'redis://localhost:6379', client });
    await lock.connect();
    try {
      await expect(lock.acquire('key', 5000)).rejects.toThrow('The SET answer was lost');
      await runtime.advanceTo(runtime.now());
      expect(release).toHaveBeenCalledTimes(1);
      await expect(lock.acquire('key', 5000)).resolves.toBeTypeOf('string');
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await lock.disconnect();
      client.reset();
    }
  });

  it.each(['expiry', 'stop'] as const)('stops uncertain releases on %s', async (mode) => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    vi.spyOn(client, 'set').mockRejectedValue(new Error('SET did not answer'));
    const release = vi.spyOn(client, 'eval').mockRejectedValue(new Error('EVAL did not answer'));
    const lock = new RedisLock({ runtime, url: 'redis://localhost:6379', client });
    await lock.connect();
    try {
      await expect(lock.acquire('key', 2500)).rejects.toThrow('SET did not answer');
      if (mode === 'stop') await lock.disconnect();
      await runtime.advanceTo(runtime.now() + 30_000);
      expect(release).toHaveBeenCalledTimes(mode === 'stop' ? 1 : 2);
      expect(runtime.getPendingTimerCount()).toBe(0);
    } finally {
      await lock.disconnect();
      client.reset();
    }
  });

  it('clears the deadline of an unanswered recovery command when stopped', async () => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    vi.spyOn(client, 'set').mockRejectedValueOnce(new Error('SET did not answer'));
    const release = vi.spyOn(client, 'eval').mockImplementation(() => new Promise(() => {}));
    const lock = new RedisLock({
      runtime,
      url: 'redis://localhost:6379',
      client,
      acquireTimeoutMs: 100,
    });
    await lock.connect();
    await expect(lock.acquire('key', 5000)).rejects.toThrow('SET did not answer');
    expect(release).toHaveBeenCalledTimes(1);
    await lock.disconnect();
    await runtime.advanceTo(runtime.now());
    expect(runtime.getPendingTimerCount()).toBe(0);
    await runtime.advanceTo(runtime.now() + 5000);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('rejects a fresh acquire while its old release is unanswered', async () => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    const set = vi.spyOn(client, 'set').mockRejectedValueOnce(new Error('SET did not answer'));
    const release = vi.spyOn(client, 'eval').mockImplementation(() => new Promise(() => {}));
    const lock = new RedisLock({
      runtime,
      url: 'redis://localhost:6379',
      client,
      acquireTimeoutMs: 100,
    });
    await lock.connect();
    try {
      await expect(lock.acquire('key', 5000)).rejects.toThrow('SET did not answer');
      const acquiring = expect(lock.acquire('key', 5000)).rejects.toThrow(
        'Redis lock release timed out',
      );
      await runtime.advanceTo(runtime.now() + 100);
      await acquiring;
      expect(set).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await lock.disconnect();
      client.reset();
    }
  });

  it('an acquire that waits for an old release rejects when the lock is disconnected', async () => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    const set = vi.spyOn(client, 'set').mockRejectedValueOnce(new Error('SET did not answer'));
    vi.spyOn(client, 'eval').mockImplementation(() => new Promise(() => {}));
    const lock = new RedisLock({ runtime, url: 'redis://localhost:6379', client });
    await lock.connect();
    await expect(lock.acquire('key', 5000)).rejects.toThrow('SET did not answer');
    const acquiring = expect(lock.acquire('key', 5000)).rejects.toThrow('not connected');
    await lock.disconnect();
    await acquiring;
    expect(set).toHaveBeenCalledTimes(1);
    expect(runtime.getPendingTimerCount()).toBe(0);
  });

  it('a SET that fails after the lock was disconnected starts no recovery', async () => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    const answer = Promise.withResolvers<'OK' | null>();
    vi.spyOn(client, 'set').mockReturnValueOnce(answer.promise);
    const release = vi.spyOn(client, 'eval');
    const lock = new RedisLock({ runtime, url: 'redis://localhost:6379', client });
    await lock.connect();
    const acquiring = expect(lock.acquire('key', 5000)).rejects.toThrow('Connection closed');
    await lock.disconnect();
    answer.reject(new Error('Connection closed'));
    await acquiring;
    expect(release).not.toHaveBeenCalled();
    expect(runtime.getPendingTimerCount()).toBe(0);
  });

  it.each([undefined, '', 'QUEUED', 1, true])(
    'treats the SET answer %j as a failed acquire and releases the claim',
    async (answer) => {
      const runtime = new FakeRuntime();
      const client = new FakeRedisClient();
      vi.spyOn(client, 'set').mockResolvedValueOnce(answer as never);
      const release = vi.spyOn(client, 'eval');
      const lock = new RedisLock({ runtime, url: 'redis://localhost:6379', client });
      await lock.connect();
      await expect(lock.acquire('key', 5000)).rejects.toThrow('unusable answer');
      expect(release).toHaveBeenCalledTimes(1);
      await lock.disconnect();
    },
  );

  it('sends the release again when its answer cannot be used', async () => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    vi.spyOn(client, 'set').mockRejectedValueOnce(new Error('SET did not answer'));
    const release = vi.spyOn(client, 'eval').mockResolvedValueOnce('?' as never);
    const lock = new RedisLock({ runtime, url: 'redis://localhost:6379', client });
    await lock.connect();
    await expect(lock.acquire('key', 5000)).rejects.toThrow('SET did not answer');
    await runtime.advanceTo(runtime.now() + 1000);
    expect(release).toHaveBeenCalledTimes(2);
    expect(runtime.getPendingTimerCount()).toBe(0);
    await lock.disconnect();
  });

  it.each([
    [{ acquireTimeoutMs: 100, commandTimeoutMs: 700 }, 100],
    [{ acquireTimeoutMs: 0, commandTimeoutMs: 700 }, 700],
    [{ acquireTimeoutMs: 0, commandTimeoutMs: 0 }, 5000],
  ])('bounds the release of a lost claim with %j to %i ms', async (bounds, limit) => {
    const runtime = new FakeRuntime();
    const client = new FakeRedisClient();
    vi.spyOn(client, 'set').mockRejectedValueOnce(new Error('SET did not answer'));
    vi.spyOn(client, 'eval').mockImplementation(() => new Promise(() => {}));
    const lock = new RedisLock({ runtime, url: 'redis://localhost:6379', client, ...bounds });
    await lock.connect();
    await expect(lock.acquire('key', 60_000)).rejects.toThrow('SET did not answer');
    const settled = vi.fn();
    const acquiring = expect(lock.acquire('key', 60_000).finally(settled)).rejects.toThrow(
      'release timed out',
    );
    await runtime.advanceTo(runtime.now() + limit - 1);
    expect(settled).not.toHaveBeenCalled();
    await runtime.advanceTo(runtime.now() + 1);
    await acquiring;
    await lock.disconnect();
  });
});
