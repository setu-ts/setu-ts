/**
 * REAL ioredis: a connection error that arrives after `disconnect()` reaches
 * the reporter — never the console, where ioredis writes an `'error'` event
 * nothing listens to. The client here is one the broker BUILT, against a host
 * that cannot resolve, so no server is needed.
 *
 * @module
 */

/* eslint-disable no-console -- captures console.error to prove ioredis wrote nothing there. */
import { describe, expect, it } from 'vitest';
import type { ConnectionErrorReporter } from '@setu-ts/common';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { holdDnsLookups } from '../../../common/test/fixtures/held-dns-lookup.ts';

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

describe('a Redis client RedisStreamsBroker built, after disconnect()', () => {
  it('reports a later connection error instead of printing it', async () => {
    // Loaded before the test, so the broker builds its client within the first
    // few turns below.
    await import('ioredis');
    const lookups = holdDnsLookups();
    const { reporter, errors } = recordingReporter();
    const printed: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => printed.push(args);
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      url: UNREACHABLE,
      connectionErrorReporter: reporter,
    });
    try {
      void broker.connect().catch(() => undefined);
      await turns(5);
      expect(lookups.waiting).toBe(1);
      await broker.disconnect();
      expect(errors).toEqual([]);
      // The attempt fails only now, after the disconnect.
      lookups.fail();
      await turns(5);
      expect(printed).toEqual([]);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      lookups.restore();
      console.error = originalError;
      await broker.disconnect().catch(() => undefined);
    }
  });

  it('leaves a given client with none of our listeners', async () => {
    await import('ioredis');
    const { Redis } = await import('ioredis');
    const lookups = holdDnsLookups();
    const client = new Redis(UNREACHABLE, { lazyConnect: true, maxRetriesPerRequest: 1 });
    // The client's owner listens too, so ioredis prints nothing once our watch is off.
    client.on('error', () => undefined);
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: client as never,
    });
    void broker.connect().catch(() => undefined);
    await turns(5);
    try {
      // The attempt is still open, so the watch is on. ioredis has listeners of its
      // own, so only the change across disconnect() is ours: the watch carried two.
      const during = client.listenerCount('error') + client.listenerCount('ready');
      expect(during).toBeGreaterThanOrEqual(2);
      await broker.disconnect();
      const after = client.listenerCount('error') + client.listenerCount('ready');
      expect(after).toBe(during - 2);
    } finally {
      client.disconnect();
      lookups.fail();
      await turns(5);
      lookups.restore();
    }
  });
});
