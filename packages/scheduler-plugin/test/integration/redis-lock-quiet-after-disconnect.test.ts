/**
 * REAL ioredis: a connection error that arrives after `disconnect()` reaches
 * the reporter — never the console, where ioredis writes an `'error'` event
 * nothing listens to. The client here is one the lock BUILT, against a host
 * that cannot resolve, so no server is needed.
 *
 * @module
 */

/* eslint-disable no-console -- captures console.error to prove ioredis wrote nothing there. */
import { describe, expect, it } from 'vitest';
import type { ConnectionErrorReporter } from '@setu-ts/common';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { RedisLock } from '../../src/lock/redis-lock.ts';

/** A host that never resolves, so every connection attempt fails. */
const UNREACHABLE = 'redis://no-such-host.invalid:6379';

function recordingReporter() {
  const errors: unknown[] = [];
  const reporter: ConnectionErrorReporter = {
    report(error: unknown): void {
      errors.push(error);
    },
    recovered(): void {},
  };
  return { reporter, errors };
}

/** Lets the queued microtasks and any synchronous emission settle. */
async function turns(count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('a Redis client RedisLock built, after disconnect()', () => {
  it('reports a later connection error instead of printing it', async () => {
    // Loaded before the test, so the lock builds its client within the first
    // few turns below.
    await import('ioredis');
    const { reporter, errors } = recordingReporter();
    const printed: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => printed.push(args);
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: UNREACHABLE,
      connectionErrorReporter: reporter,
    });
    try {
      void lock.connect().catch(() => undefined);
      await turns(5);
      await lock.disconnect();
      await wait(300);
      expect(printed).toEqual([]);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      console.error = originalError;
      await lock.disconnect().catch(() => undefined);
    }
  });

  it('leaves a given client with none of our listeners', async () => {
    await import('ioredis');
    const { Redis } = await import('ioredis');
    const client = new Redis(UNREACHABLE, { lazyConnect: true, maxRetriesPerRequest: 1 });
    const lock = new RedisLock({
      runtime: new FakeRuntime(),
      url: UNREACHABLE,
      client: client as never,
    });
    void lock.connect().catch(() => undefined);
    await turns(5);
    // ioredis keeps a listener of its own after a failed connect, so only the
    // change across disconnect() is ours: the watch carried two.
    const during = client.listenerCount('error') + client.listenerCount('ready');
    expect(during).toBeGreaterThanOrEqual(2);
    await lock.disconnect();
    const after = client.listenerCount('error') + client.listenerCount('ready');
    expect(after).toBe(during - 2);
    client.disconnect();
  });
});
