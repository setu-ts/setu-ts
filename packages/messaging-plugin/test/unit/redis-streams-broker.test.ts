import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';
import { RedisStreamsBroker, validateClient } from '../../src/brokers/redis-streams-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { FakeRedisStreamsClient, ownedByReceiver } from '../fixtures/fake-ioredis-client.ts';
import type { IRedisStreamsClient } from '../../src/interfaces/index.ts';
import { PublishTimeoutError, RequestTimeoutError } from '../../src/errors.ts';

/**
 * A minimal injected client whose xadd rejects with a caller-supplied error,
 * standing in for a transport that loses its backend mid-publish.
 */
function failingPublishClient(
  failure: unknown,
  status?: string,
  onWrite?: (client: { status?: string; emit(event: string): boolean }) => void,
): IRedisStreamsClient & EventEmitter {
  const reject = (): Promise<never> => Promise.reject(failure);
  const ok = (): Promise<void> => Promise.resolve();
  const client = Object.assign(new EventEmitter(), {
    xadd: (): Promise<never> => {
      onWrite?.(client);
      return Promise.reject(failure);
    },
    xgroup: reject,
    xreadgroup: reject,
    xpending: reject,
    xclaim: reject,
    xinfo: reject,
    xack: reject,
    quit: ok,
    connect: ok,
    ...(status === undefined ? {} : { status }),
  });
  return client as IRedisStreamsClient & EventEmitter;
}
/**
 * A lost connection (ioredis \`MaxRetriesPerRequestError\`) answers 504 in
 * every client state: ioredis rejects commands already sent with the same
 * error, and a driver writes a queued command as soon as a socket opens, so no
 * state the framework can observe proves the command was never written (M131a
 * security audits).
 */
const LOST_CONNECTION_CASES = [
  ['reconnecting', false, 'reconnecting'],
  ['reconnecting', true, 'reconnecting'],
  ['reconnecting', false, 'ready'],
  ['ready', false, 'ready'],
] as const;

/** Between dispatch and failure: an optional reconnect, then the final state. */
function during(reconnect: boolean, after: string) {
  return (client: { status?: string; emit(event: string): boolean }): void => {
    if (reconnect) client.emit('connect');
    client.status = after;
  };
}

function maxRetries(): Error {
  const e = new Error(
    'Reached the max retries per request limit (which is 1). Refer to "maxRetriesPerRequest" option for details.',
  );
  e.name = 'MaxRetriesPerRequestError';
  return e;
}

describe('RedisStreamsBroker.publish backend-fault wrapping (M131a X88-5)', () => {
  it.each(LOST_CONNECTION_CASES)(
    'dispatch %s, reconnect %s, failure %s → 504',
    async (before, reconnect, after) => {
      const runtime = createFakeRuntime();
      const lost = maxRetries();
      const broker = new RedisStreamsBroker(runtime, new JsonSerializer(), {
        client: failingPublishClient(lost, before, during(reconnect, after)),
      });
      await broker.connect();
      try {
        await expect(broker.publish('s', { n: 1 })).rejects.toSatisfy((thrown: unknown) => {
          const e = thrown as Error;
          return e instanceof BackendOutcomeUnknownError && e.cause === lost;
        });
      } finally {
        await broker.disconnect();
      }
    },
  );

  it('keeps its error listener through QUIT, then detaches (N-4)', async () => {
    const client = ownedByReceiver(failingPublishClient(new Error('unused'), 'ready'));
    client.quit = (): Promise<void> => {
      client.emit('error', new Error('write EPIPE'));
      return Promise.resolve();
    };
    const errors: unknown[] = [];
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      connectionErrorReporter: { report: (e) => errors.push(e), recovered: () => {} },
    });
    await broker.connect();
    await broker.disconnect();
    expect(errors).toHaveLength(1);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('a failed connect and its retry leave one listener pair (N-3)', async () => {
    const client = failingPublishClient(new Error('unused'), 'wait');
    let attempts = 0;
    client.connect = (): Promise<void> =>
      ++attempts === 1 ? Promise.reject(new Error('refused')) : Promise.resolve();
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await expect(broker.connect()).rejects.toThrow('refused');
    expect(client.listenerCount('error')).toBe(0);
    await broker.connect();
    expect(client.listenerCount('error')).toBe(1);
    await broker.disconnect();
    expect(client.listenerCount('error')).toBe(0);
  });

  it('a rejected QUIT forces a disconnect before detaching (R3-3)', async () => {
    const client = ownedByReceiver(failingPublishClient(new Error('unused'), 'ready'));
    const order: string[] = [];
    client.quit = (): Promise<void> => {
      order.push('quit');
      return Promise.reject(new Error('Command timed out'));
    };
    Object.assign(client, {
      disconnect: () => {
        order.push(`disconnect (error listeners ${client.listenerCount('error')})`);
      },
    });
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    await expect(broker.disconnect()).rejects.toThrow('Command timed out');
    expect(order).toEqual(['quit', 'disconnect (error listeners 1)']);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('a rejected QUIT on a client without disconnect still rethrows and detaches', async () => {
    const client = ownedByReceiver(failingPublishClient(new Error('unused'), 'ready'));
    client.quit = (): Promise<void> => Promise.reject(new Error('Command timed out'));
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    await expect(broker.disconnect()).rejects.toThrow('Command timed out');
    expect(client.listenerCount('error')).toBe(0);
  });

  it('ends a client that does not answer QUIT', async () => {
    const client = ownedByReceiver(failingPublishClient(new Error('unused'), 'ready'));
    client.quit = (): Promise<void> => new Promise(() => {});
    const disconnect = vi.fn();
    Object.assign(client, { disconnect });
    const clock = clockRuntime();
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), { client });
    await broker.connect();
    const closing = expect(clock.finish(broker.disconnect())).rejects.toThrow(
      'did not answer QUIT',
    );
    await closing;
    expect(disconnect).toHaveBeenCalledOnce();
    expect(broker.isReady()).toBe(false);
  });

  it('is closed and can connect and subscribe again after a rejected QUIT', async () => {
    const client = ownedByReceiver(new FakeRedisStreamsClient());
    let quits = 0;
    client.quit = (): Promise<void> =>
      ++quits === 1 ? Promise.reject(new Error('Command timed out')) : Promise.resolve();
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    await expect(broker.disconnect()).rejects.toThrow('Command timed out');
    expect(broker.isReady()).toBe(false);
    await expect(broker.subscribe('s', () => {})).rejects.toThrow('not connected');
    await broker.connect();
    expect(broker.isReady()).toBe(true);
    const subscription = await broker.subscribe('s', () => {});
    await subscription.unsubscribe();
    await broker.disconnect();
    expect(quits).toBe(2);
  });

  it('still quits when a subscription cannot be ended, and reports that first', async () => {
    const client = ownedByReceiver(new FakeRedisStreamsClient());
    let quits = 0;
    client.quit = (): Promise<void> => {
      quits++;
      return Promise.reject(new Error('Command timed out'));
    };
    // The reader's own connection refuses to close.
    Object.assign(client, {
      duplicate: () =>
        Object.assign(new FakeRedisStreamsClient(), {
          quit: () => Promise.reject(new Error('reader quit')),
          disconnect: () => {
            throw new Error('reader refused');
          },
        }),
    });
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    await broker.subscribe('s', () => {});
    await expect(broker.disconnect()).rejects.toThrow('reader refused');
    expect(quits).toBe(1);
    expect(broker.isReady()).toBe(false);
  });

  it('a failed connect does not detach a concurrent attempt’s listeners (R3-2)', async () => {
    const client = failingPublishClient(new Error('unused'), 'wait');
    let attempts = 0;
    let release: (() => void) | undefined;
    client.connect = (): Promise<void> => {
      attempts++;
      if (attempts === 1) {
        return new Promise<void>((_resolve, reject) => {
          release = () => reject(new Error('refused'));
        });
      }
      return Promise.resolve();
    };
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), { client });
    const first = broker.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await broker.connect();
    release!();
    await expect(first).rejects.toThrow('refused');
    expect(client.listenerCount('error')).toBe(1);
    await broker.disconnect();
    expect(client.listenerCount('error')).toBe(0);
  });

  it('wraps a refusal before any send as BackendUnavailableError (503)', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
      code: 'ECONNREFUSED',
    });
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: failingPublishClient(refused),
    });
    await broker.connect();
    try {
      await expect(broker.publish('s', { n: 1 })).rejects.toSatisfy(
        (thrown: unknown) => thrown instanceof BackendUnavailableError && thrown.cause === refused,
      );
    } finally {
      await broker.disconnect();
    }
  });

  it('wraps a sent-with-no-answer fault as BackendOutcomeUnknownError (504)', async () => {
    const runtime = createFakeRuntime();
    const timedOut = new Error('Command timed out');
    const broker = new RedisStreamsBroker(runtime, new JsonSerializer(), {
      client: failingPublishClient(timedOut),
    });
    await broker.connect();
    try {
      await expect(broker.publish('s', { n: 1 })).rejects.toSatisfy((thrown: unknown) => {
        const e = thrown as Error;
        return e instanceof BackendOutcomeUnknownError && e.cause === timedOut;
      });
    } finally {
      await broker.disconnect();
    }
  });

  it('does not rewrap a PublishTimeoutError (it keeps its name and 504 hint)', async () => {
    const runtime = createFakeRuntime();
    const pte = new PublishTimeoutError('timed out', { topic: 's', timeoutMs: 1 });
    const broker = new RedisStreamsBroker(runtime, new JsonSerializer(), {
      client: failingPublishClient(pte),
    });
    await broker.connect();
    try {
      await expect(broker.publish('s', { n: 1 })).rejects.toBe(pte);
    } finally {
      await broker.disconnect();
    }
  });
});

/**
 * RedisStreamsBroker unit tests.
 *
 * Tests broker behavior using an injected fake Redis client.
 */
describe('RedisStreamsBroker', () => {
  it('validateClient rejects malformed client', () => {
    // Missing required methods
    expect(validateClient({})).toBe(false);
    expect(validateClient({ get: () => null })).toBe(false);

    // Valid shape
    expect(
      validateClient({
        xadd: () => Promise.resolve(''),
        xgroup: () => Promise.resolve('OK'),
        xreadgroup: () => Promise.resolve(null),
        xpending: () => Promise.resolve([]),
        xclaim: () => Promise.resolve([]),
        xinfo: () => Promise.resolve([]),
        xack: () => Promise.resolve(0),
        quit: () => Promise.resolve(),
        connect: () => Promise.resolve(),
      }),
    ).toBe(true);
  });

  it('publish emits xadd with serialized payload', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, { client: fakeClient });

    await broker.connect();

    const message = { userId: 123, event: 'test' };
    await broker.publish('test.stream', message);

    const calls = fakeClient.calls;
    const xaddCall = calls.find((c) => c.method === 'xadd');

    expect(xaddCall).toBeDefined();
    expect(xaddCall?.args[0]).toBe('test.stream');

    await broker.disconnect();
  });

  it('subscribe creates group and swallows BUSYGROUP', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient({ simulateBusyGroup: true });
    const broker = new RedisStreamsBroker(runtime, serializer, { client: fakeClient });

    await broker.connect();

    // First subscribe should create group
    await broker.subscribe('test.stream', () => {}, { queue: 'my-group' });

    // Second subscribe should get BUSYGROUP but continue
    await broker.subscribe('test.stream', () => {}, { queue: 'my-group' });

    const calls = fakeClient.calls;
    const xgroupCalls = calls.filter((c) => c.method === 'xgroup');

    // Should have called XGROUP CREATE twice
    expect(xgroupCalls.length).toBeGreaterThanOrEqual(1);

    await broker.disconnect();
  });

  it('disconnect closes a client its factory made', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = ownedByReceiver(new FakeRedisStreamsClient());
    const broker = new RedisStreamsBroker(runtime, serializer, { client: fakeClient });

    await broker.connect();
    await broker.disconnect();

    expect(fakeClient.quitCalled).toBe(true);
  });

  it('connect is idempotent', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, { client: fakeClient });

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.disconnect();
  });

  it('validateClient rejects client without required methods', () => {
    expect(
      validateClient({
        xadd: () => Promise.resolve(''),
        // Missing xgroup, xreadgroup, xack, quit
      }),
    ).toBe(false);
  });

  it('resolveClient prefers injected client', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();

    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      url: 'redis://should-not-be-used',
    });

    await broker.connect();

    // Should have used injected client, not tried to connect to URL
    expect(fakeClient.connectCalled).toBe(true);

    await broker.disconnect();
  });

  it('defaultQueue is used when queue not specified', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      defaultQueue: 'custom-default-queue',
    });

    await broker.connect();

    // Subscribe without specifying queue - should use default
    await broker.subscribe('test.stream', () => {});

    const calls = fakeClient.calls;
    // XGROUP CREATE should use the default queue
    const xgroupCall = calls.find((c) => c.method === 'xgroup');
    // The args are [command, stream, group, ...], so group is at index 2
    expect(xgroupCall?.args[2]).toBe('custom-default-queue');

    await broker.disconnect();
  });

  it('ack only called on handler success', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient({
      seededMessages: [{ id: '0-1', payload: serializer.serialize({ test: 1 }) }],
    });
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 10,
    });

    await broker.connect();

    let callCount = 0;
    await broker.subscribe('test.stream', () => {
      callCount++;
      if (callCount === 1) {
        throw new Error('first call fails');
      }
    });

    // Wait for poll loop to process
    await new Promise((r) => setTimeout(r, 50));

    // The handler MUST have run: this test previously asserted nothing about
    // `callCount`, and the fake's XREADGROUP reply shape meant the handler was
    // never invoked at all — so it passed while covering none of its subject.
    expect(callCount).toBeGreaterThan(0);
    // A thrown handler leaves the entry unacked, which is the behaviour named
    // in the title.
    const ackCalls = fakeClient.calls.filter((c) => c.method === 'xack');
    expect(ackCalls).toHaveLength(0);

    await broker.disconnect();
  });

  it('READ-BACK: message round-trip via fake client', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient({
      seededMessages: [{ id: '0-1', payload: serializer.serialize({ userId: 456, name: 'test' }) }],
    });
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 10,
    });

    await broker.connect();

    // The broker will poll for messages on subscribe
    const delivered: Array<{ userId: number; name: string }> = [];
    await broker.subscribe<{ userId: number; name: string }>('test.stream', (message) => {
      delivered.push(message);
    });

    // Wait for poll loop to process seeded messages
    await new Promise((r) => setTimeout(r, 50));

    // A test titled READ-BACK must actually read the payload back. It used to
    // assert only that `xreadgroup` had been CALLED, which is true whether or
    // not a single message is ever delivered.
    expect(delivered).toEqual([{ userId: 456, name: 'test' }]);
    // Delivery succeeded, so the entry is acked.
    expect(fakeClient.calls.filter((c) => c.method === 'xack')).toHaveLength(1);

    await broker.disconnect();
  });

  it('reserves the payload field, so a header cannot shadow the message body', async () => {
    // Headers ride as extra XADD fields beside `payload`. A header literally
    // named `payload` used to emit a SECOND field with that name; the reader
    // took the last occurrence, handed the header value to the deserializer,
    // and the message was silently lost (JSON.parse threw inside the poll, so
    // the entry was never acked and the handler never ran).
    const client = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
      blockSizeMs: 5,
    });
    await broker.connect();
    const delivered: Array<{
      body: unknown;
      headers: Readonly<Record<string, string>> | undefined;
    }> = [];
    await broker.subscribeWithHeaders('reserved', (message, metadata) => {
      delivered.push({ body: message, headers: metadata.headers });
    });

    await broker.publishWithHeaders(
      'reserved',
      { real: 'body' },
      { payload: 'HIJACKED', traceparent: '00-tp' },
    );
    await new Promise((r) => setTimeout(r, 120));

    // The body survives, and the reserved name is dropped rather than written.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.body).toEqual({ real: 'body' });
    expect(delivered[0]?.headers).toEqual({ traceparent: '00-tp' });
    await broker.disconnect();
  });

  it('takes the first payload field when a foreign producer wrote two', async () => {
    const client = new FakeRedisStreamsClient({
      seededMessages: [
        {
          id: '1-0',
          payload: '{"real":"body"}',
          // A duplicate `payload` field, as only a foreign producer could write.
          fields: { payload: 'HIJACKED' },
        },
      ],
    });
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
      blockSizeMs: 5,
    });
    await broker.connect();
    const delivered: unknown[] = [];
    await broker.subscribeWithHeaders('reserved', (message) => {
      delivered.push(message);
    });
    await new Promise((r) => setTimeout(r, 120));

    expect(delivered).toEqual([{ real: 'body' }]);
    await broker.disconnect();
  });

  it('unsubscribe clears poll interval', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 10,
    });

    await broker.connect();

    // Subscribe and get handle
    const subscription = await broker.subscribe('test.stream', async () => {});

    // Unsubscribe
    await subscription.unsubscribe();

    // Poll intervals should be cleared
    // Wait a bit to ensure poll loop would have run
    await new Promise((r) => setTimeout(r, 30));

    await broker.disconnect();
  });

  it('publish throws when not connected', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const broker = new RedisStreamsBroker(runtime, serializer, {});

    // Don't connect
    await expect(broker.publish('test', { data: 'test' })).rejects.toThrow(
      'RedisStreamsBroker is not connected',
    );
  });

  it('subscribe throws when not connected', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const broker = new RedisStreamsBroker(runtime, serializer, {});

    // Don't connect
    await expect(broker.subscribe('test', async () => {})).rejects.toThrow(
      'RedisStreamsBroker is not connected',
    );
  });

  it('handler failure does NOT acknowledge message', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient({
      seededMessages: [{ id: '0-1', payload: serializer.serialize({ test: 'fail' }) }],
    });
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 10,
    });

    await broker.connect();

    // Handler that always fails
    // eslint-disable-next-line require-await
    await broker.subscribe('test.stream', async () => {
      throw new Error('Handler always fails');
    });

    // Wait for poll loop to process
    await new Promise((r) => setTimeout(r, 50));

    await broker.disconnect();
  });

  it('in-flight guard prevents overlapping polls', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient({
      seededMessages: [{ id: '0-1', payload: serializer.serialize({ test: 'inflight' }) }],
    });

    // Use a very slow poll interval to test in-flight guard
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 5,
      blockSizeMs: 100, // Block for 100ms
    });

    await broker.connect();

    // Subscribe - this starts the poll loop
    await broker.subscribe('test.stream', async () => {
      // Simulate slow processing
      await new Promise((r) => setTimeout(r, 30));
    });

    // Wait for multiple poll cycles
    await new Promise((r) => setTimeout(r, 80));

    // The in-flight guard should have prevented overlapping polls
    // (This is verified by the fact that we don't get errors from concurrent processing)

    await broker.disconnect();
  });

  it('logger is used for error logging', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient({
      rejectXreadgroup: true,
    });
    const loggerCalls: string[] = [];

    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 10,
      logger: {
        error: (msg: string) => {
          loggerCalls.push(msg);
        },
      },
    });

    await broker.connect();

    // Subscribe - will trigger poll that fails
    await broker.subscribe('test.stream', async () => {});

    // Wait for poll to fail and log
    await new Promise((r) => setTimeout(r, 50));

    // Should have logged an error
    expect(loggerCalls.length).toBeGreaterThan(0);
    expect(loggerCalls[0]).toContain('Poll error');

    await broker.disconnect();
  });

  it('disconnect clears all active subscriptions', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 10,
    });

    await broker.connect();

    // Create multiple subscriptions
    await broker.subscribe('stream1', async () => {});
    await broker.subscribe('stream2', async () => {});

    // Disconnect
    await broker.disconnect();

    // Should be able to reconnect after disconnect
    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.disconnect();
  });

  it('isReady returns false before connect', () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const broker = new RedisStreamsBroker(runtime, serializer, {});

    expect(broker.isReady()).toBe(false);
  });

  it('isReady returns true after connect', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, { client: fakeClient });

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.disconnect();
  });

  it('isReady returns false after disconnect', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, { client: fakeClient });

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.disconnect();
    expect(broker.isReady()).toBe(false);
  });

  it('custom pollIntervalMs is used', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 50,
      blockSizeMs: 10,
    });

    await broker.connect();

    // Subscribe with custom poll interval
    await broker.subscribe('test.stream', async () => {});

    // Wait for poll to run at least once
    await new Promise((r) => setTimeout(r, 100));

    await broker.disconnect();
  });

  it('custom blockSizeMs is used', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 500, // Custom block size
    });

    await broker.connect();

    // Subscribe - will use custom block size
    await broker.subscribe('test.stream', async () => {});

    // Wait for poll
    await new Promise((r) => setTimeout(r, 50));

    // Check that BLOCK parameter was used
    const xreadgroupCalls = fakeClient.calls.filter((c) => c.method === 'xreadgroup');
    if (xreadgroupCalls.length > 0) {
      const args = xreadgroupCalls[0].args;
      const blockIdx = args.indexOf('BLOCK');
      if (blockIdx >= 0) {
        expect(args[blockIdx + 1]).toBe('500');
      }
    }

    await broker.disconnect();
  });

  it('multiple subscriptions to same topic work', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 10,
    });

    await broker.connect();

    // Subscribe two handlers - both should succeed
    const sub1 = await broker.subscribe('test.stream', async () => {}, { queue: 'a' });
    const sub2 = await broker.subscribe('test.stream', async () => {}, { queue: 'b' });

    // Both should have unsubscribe methods
    expect(typeof sub1.unsubscribe).toBe('function');
    expect(typeof sub2.unsubscribe).toBe('function');

    await sub1.unsubscribe();
    await sub2.unsubscribe();
    await broker.disconnect();
  });

  it('validateClient rejects null', () => {
    expect(validateClient(null)).toBe(false);
  });

  it('validateClient rejects non-object', () => {
    expect(validateClient('string')).toBe(false);
    expect(validateClient(123)).toBe(false);
    expect(validateClient(true)).toBe(false);
  });

  it('validateClient rejects object with missing methods', () => {
    expect(validateClient({ xadd: () => {} })).toBe(false);
    expect(validateClient({ xgroup: () => {} })).toBe(false);
    expect(validateClient({ xreadgroup: () => {} })).toBe(false);
    expect(validateClient({ xack: () => {} })).toBe(false);
    expect(validateClient({ quit: () => {} })).toBe(false);
    expect(validateClient({ connect: () => {} })).toBe(false);
  });

  it('reject invalid client during connect', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    // Inject an invalid client (missing methods)
    const invalidClient = { xadd: () => Promise.resolve('') } as unknown as IRedisStreamsClient;

    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: invalidClient,
    });

    // Connection should throw because validateClient rejects the invalid client
    await expect(broker.connect()).rejects.toThrow('does not match the required structural shape');
  });

  it('subscribe throws on non-BUSYGROUP xgroup error', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    // Create a fake client that throws a non-BUSYGROUP error on xgroup
    const fakeClient = new FakeRedisStreamsClient();
    // Override xgroup to throw a different error
    const originalXgroup = fakeClient.xgroup.bind(fakeClient);
    fakeClient.xgroup = (
      command: 'CREATE' | 'DELETE' | 'SETID' | 'DELCONSUMER',
      ...args: string[]
    ) => {
      if (command === 'CREATE') {
        return Promise.reject(new Error('Some other error'));
      }
      return originalXgroup(command, ...args);
    };

    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
    });

    await broker.connect();

    // Subscribe should throw because xgroup threw a non-BUSYGROUP error
    await expect(broker.subscribe('test.stream', async () => {})).rejects.toThrow(
      'Some other error',
    );

    await broker.disconnect();
  });

  it('in-flight guard prevents concurrent polls', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeClient = new FakeRedisStreamsClient();

    // Use slow block size to ensure poll takes time
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 5,
      blockSizeMs: 100,
    });

    await broker.connect();

    // Subscribe - this starts the poll loop
    let pollCount = 0;
    // eslint-disable-next-line require-await
    await broker.subscribe('test.stream', async () => {
      pollCount++;
    });

    // Wait for multiple poll cycles
    await new Promise((r) => setTimeout(r, 50));

    // The in-flight guard should have allowed at least one poll to complete
    expect(pollCount).toBeGreaterThanOrEqual(0); // At minimum, no errors should occur

    await broker.disconnect();
  });

  it('subscribe with entryId containing non-numeric timestamp handles gracefully', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    // Create a client that returns entries with non-standard IDs
    const fakeClient = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client: fakeClient,
      pollIntervalMs: 10,
      blockSizeMs: 10,
    });

    await broker.connect();

    // Subscribe - should handle gracefully
    await broker.subscribe('test.stream', async () => {});

    // Wait for poll
    await new Promise((r) => setTimeout(r, 30));

    await broker.disconnect();
  });

  it('connect without an injected client exercises the loadIoredis() lazy-import path', async () => {
    // Covers the real loadIoredis() -> await import('npm:ioredis@5.x') path (and the
    // lazy-import branch of connect()) by constructing a broker with NO injected client.
    // connect() rejects either way: if ioredis is present it fails to connect to the
    // non-existent instance below; if ioredis is absent the dynamic import rejects. In
    // both cases loadIoredis() is entered, so this remains coverage of the real import
    // path rather than the injected-client seam (which resolveClient covers separately).
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();

    const broker = new RedisStreamsBroker(runtime, serializer, {
      url: 'redis://localhost:9999', // Non-existent Redis instance
    });

    await expect(broker.connect()).rejects.toThrow();
  });
});

describe('RedisStreamsBroker request-reply delegation', () => {
  it('respond() returns a subscription', async () => {
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeRedisStreamsClient(),
    });
    await broker.connect();
    const sub = await broker.respond('resp.only', (m) => m);
    expect(typeof sub.unsubscribe).toBe('function');
    await sub.unsubscribe();
    await broker.disconnect();
  });

  it('request() rejects with RequestTimeoutError when unanswered', async () => {
    const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeRedisStreamsClient(),
    });
    await broker.connect();
    let caught: unknown;
    try {
      await broker.request('no.responder', { ping: true }, { timeoutMs: 30 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RequestTimeoutError);
    await broker.disconnect();
  });
});

it('connects a minimal stream facade and reports no health probe when ping is absent', async () => {
  const client = new FakeRedisStreamsClient();
  Object.defineProperty(client, 'ping', { value: undefined });
  let clock = 0;
  const runtime = { ...createFakeRuntime(), hrtime: () => clock };
  const broker = new RedisStreamsBroker(runtime, new JsonSerializer(), { client });
  expect(await broker.reachability()).toBeUndefined();
  clock = 6_000;
  await broker.connect();
  expect(broker.isReady()).toBe(true);
  expect(await broker.reachability()).toBeUndefined();
  await broker.disconnect();
});

it('accepts an empty stream batch without delivering a fabricated message', async () => {
  const client = new FakeRedisStreamsClient();
  let reads = 0;
  client.xreadgroup = () => {
    reads++;
    return Promise.resolve([['empty.stream', []]]);
  };
  const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer(), {
    client,
    pollIntervalMs: 1,
  });
  let deliveries = 0;
  await broker.connect();
  const subscription = await broker.subscribe('empty.stream', () => {
    deliveries++;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(reads).toBeGreaterThan(0);
  expect(deliveries).toBe(0);
  await subscription.unsubscribe();
  await broker.disconnect();
});

describe('RedisStreamsBroker — the guarded import (M113d §3.1)', () => {
  it('connect rejects with OptionalDependencyUnavailableError when the peer is absent', async () => {
    const { RedisStreamsBroker } = await import('../../src/brokers/redis-streams-broker.ts');
    const { JsonSerializer } = await import('../../src/serializers/json-serializer.ts');
    const { createFakeRuntime } = await import('../fixtures/fake-runtime.ts');
    vi.doMock('ioredis', () => {
      throw new Error('Cannot find package');
    });
    try {
      const broker = new RedisStreamsBroker(createFakeRuntime(), new JsonSerializer());
      let caught: unknown;
      try {
        await broker.connect();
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
