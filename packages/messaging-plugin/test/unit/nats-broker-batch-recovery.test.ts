/**
 * NATS `subscribeBatch`: the `maxWaitMs` floor the JetStream fetch imposes,
 * the fetch loop's recovery from a transient failure (as the per-message
 * consumer re-pulls), an acknowledgement refusal kept apart from a handler
 * failure, the transient fan-out consumer, and the scheduled-delivery
 * instant's `Date` range.
 */
import { describe, expect, it, vi } from 'vitest';

import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import type { INatsHeaders } from '../../src/interfaces/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { FakeNatsConnection, FakeNatsMessage } from '../fixtures/fake-nats-client.ts';
import type { FakeNatsOptions } from '../fixtures/fake-nats-client.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

const NANOS = 1_700_000_000_000_000_000;

/** Yields enough microtasks for the fetch loop's awaits to settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 2000; index++) await Promise.resolve();
}

function headersFactory(): INatsHeaders {
  const map = new Map<string, string>();
  return {
    set: (key, value) => {
      map.set(key, value);
    },
    get: (key) => map.get(key),
    keys: () => map.keys(),
  };
}

async function connected(options: FakeNatsOptions = {}): Promise<{
  broker: NatsBroker;
  connection: FakeNatsConnection;
  advance: (ms: number) => Promise<void>;
  errors: string[];
}> {
  const { runtime, advance } = clockRuntime();
  const connection = new FakeNatsConnection(options);
  const errors: string[] = [];
  const broker = new NatsBroker(runtime, new JsonSerializer(), {
    client: connection,
    logger: { error: (message: string) => errors.push(message) },
  });
  await broker.connect();
  return { broker, connection, advance, errors };
}

/** Replaces the next consumer the broker reads with one whose `fetch` the test scripts. */
function scriptConsumer(
  connection: FakeNatsConnection,
  fetch: (options: { max_messages: number; expires: number }) => Promise<unknown>,
): ReturnType<typeof vi.fn> {
  const scripted = vi.fn(fetch);
  vi.spyOn(connection.jetstream().consumers, 'get').mockResolvedValueOnce({
    fetch: scripted,
  } as never);
  return scripted;
}

/** One page that delivers `messages`, then ends. */
function page(messages: FakeNatsMessage[]): {
  [Symbol.asyncIterator](): AsyncIterator<FakeNatsMessage>;
  close(): Promise<void>;
} {
  let index = 0;
  return {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<FakeNatsMessage>> => {
        const value = messages[index++];
        return Promise.resolve(
          value === undefined ? { done: true, value: undefined } : { done: false, value },
        );
      },
    }),
    close: () => Promise.resolve(),
  };
}

function message(n: number): FakeNatsMessage {
  return new FakeNatsMessage(JSON.stringify({ n }), n, NANOS, 'orders.created');
}

describe('NatsBroker.subscribeBatch maxWaitMs floor', () => {
  it('refuses a maxWaitMs below the 1000 ms fetch minimum, before anything subscribes', async () => {
    const { broker, connection } = await connected();

    const error = await broker
      .subscribeBatch('orders.created', () => {}, { maxWaitMs: 999 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe(
      'NatsBroker: batch subscribe options maxWaitMs must be at least 1000 on NATS, the shortest JetStream fetch expiry',
    );
    const jsm = await connection.jetstreamManager();
    expect(jsm.calls.some((c) => c.method === 'consumers.add')).toBe(false);
    await broker.disconnect();
  });

  it('accepts exactly 1000 ms and passes it to the fetch as expires', async () => {
    const { broker, connection } = await connected();
    const subscription = await broker.subscribeBatch('orders.created', () => {}, {
      maxWaitMs: 1000,
    });
    await flush();

    const [consumer] = connection.jetstream().handedOutConsumers;
    expect(consumer?.fetchCalls[0]?.args[0]).toEqual({ max_messages: 100, expires: 1000 });
    await subscription.unsubscribe();
    await broker.disconnect();
  });
});

describe('NatsBroker.subscribeBatch recovery', () => {
  it('recovers after a refused fetch and consumes once the consumer is back', async () => {
    const { broker, connection, advance, errors } = await connected({
      seededMessages: [
        { subject: 'orders.created', data: '{"n":1}', seq: 1, timestampNanos: NANOS },
      ],
    });
    // A 503 while JetStream restarts: the first consumer's fetch is refused.
    scriptConsumer(connection, () => Promise.reject(new Error('503 no responders')));
    const received: unknown[] = [];
    const subscription = await broker.subscribeBatch('orders.created', (messages) => {
      received.push(...messages.map((item) => item.message));
    });
    await flush();
    expect(errors.some((m) => m.startsWith('NatsBroker batch consume failed'))).toBe(true);
    expect(received).toEqual([]);

    // After the reconnect interval the consumer is re-created and read again.
    await advance(2000);
    await flush();
    const jsm = await connection.jetstreamManager();
    expect(jsm.calls.filter((c) => c.method === 'consumers.add')).toHaveLength(2);
    expect(received).toEqual([{ n: 1 }]);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('recovers after a page that ends with an error mid-iteration', async () => {
    const { broker, connection, advance, errors } = await connected({
      seededMessages: [
        { subject: 'orders.created', data: '{"n":2}', seq: 2, timestampNanos: NANOS },
      ],
    });
    const close = vi.fn(() => Promise.resolve());
    const failing = {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<FakeNatsMessage>> =>
          Promise.reject(new Error('409 consumer deleted')),
      }),
      close,
    };
    scriptConsumer(connection, () => Promise.resolve(failing));
    const received: unknown[] = [];
    const subscription = await broker.subscribeBatch('orders.created', (messages) => {
      received.push(...messages.map((item) => item.message));
    });
    await flush();
    expect(errors.some((m) => m.includes('409 consumer deleted'))).toBe(true);
    // The failed page's handle was closed.
    expect(close).toHaveBeenCalled();

    await advance(2000);
    await flush();
    expect(received).toEqual([{ n: 2 }]);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('keeps retrying while the consumer cannot be re-created', async () => {
    const { broker, connection, advance, errors } = await connected();
    scriptConsumer(connection, () => Promise.reject(new Error('503 no responders')));
    const subscription = await broker.subscribeBatch('orders.created', () => {});
    await flush();
    const jsm = await connection.jetstreamManager();
    vi.spyOn(jsm.consumers, 'add').mockRejectedValueOnce(new Error('jetstream not ready'));

    await advance(2000);
    await flush();
    expect(errors.some((m) => m.includes('jetstream not ready'))).toBe(true);
    await advance(2000);
    await flush();
    // The second recovery attempt re-created the consumer and is fetching.
    const handed = connection.jetstream().handedOutConsumers;
    expect(handed.at(-1)?.fetchCalls.length).toBe(1);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('recovers a group durable whose stored config differs: "already exists" is read as it is', async () => {
    const { broker, connection, advance, errors } = await connected({
      seededMessages: [
        { subject: 'orders.created', data: '{"n":3}', seq: 3, timestampNanos: NANOS },
      ],
    });
    scriptConsumer(connection, () => Promise.reject(new Error('503 no responders')));
    const received: unknown[] = [];
    const subscription = await broker.subscribeBatch('orders.created', (messages) => {
      received.push(...messages.map((item) => item.message));
    });
    await flush();
    // The recovery's add meets a durable whose config differs from the batch
    // config (err_code 10148). Pre-fix every attempt rejected the same way and
    // the subscription never consumed again.
    const jsm = await connection.jetstreamManager();
    vi.spyOn(jsm.consumers, 'add').mockRejectedValue(
      Object.assign(new Error('consumer already exists'), {
        api_error: { code: 400, err_code: 10148, description: 'consumer already exists' },
      }),
    );

    await advance(2000);
    await flush();
    expect(errors.some((m) => m.includes('consumer already exists'))).toBe(false);
    expect(received).toEqual([{ n: 3 }]);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('a recovery refuses a durable that another queue or topic now holds', async () => {
    const { broker, connection, advance, errors } = await connected({
      seededMessages: [
        { subject: 'orders.created', data: '{"n":3}', seq: 3, timestampNanos: NANOS },
      ],
    });
    scriptConsumer(connection, () => Promise.reject(new Error('503 no responders')));
    const received: unknown[] = [];
    const subscription = await broker.subscribeBatch('orders.created', (messages) => {
      received.push(...messages.map((item) => item.message));
    });
    await flush();
    // While the consumer was gone, another queue re-created a durable under
    // the same name with a different filter.
    const jsm = await connection.jetstreamManager();
    vi.spyOn(jsm.consumers, 'add').mockRejectedValue(
      Object.assign(new Error('consumer already exists'), {
        api_error: { code: 400, err_code: 10148, description: 'consumer already exists' },
      }),
    );
    const info = vi.spyOn(jsm.consumers, 'info').mockResolvedValue({
      config: { durable_name: 'other', filter_subject: 'payments.created' },
    } as never);

    await advance(2000);
    await flush();
    expect(info).toHaveBeenCalled();
    expect(
      errors.some(
        (m) => m.includes('NatsConsumerNameCollisionError') || m.includes('already belongs to'),
      ),
    ).toBe(true);
    expect(received).toEqual([]);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('a fan-out recovery still refuses "already exists": its name is its own', async () => {
    const { broker, connection, advance, errors } = await connected();
    scriptConsumer(connection, () => Promise.reject(new Error('503 no responders')));
    const subscription = await broker.subscribeBatch('orders.created', () => {}, {
      fanOut: true,
    });
    await flush();
    const jsm = await connection.jetstreamManager();
    vi.spyOn(jsm.consumers, 'add').mockRejectedValueOnce(
      Object.assign(new Error('consumer already exists'), {
        api_error: { code: 400, err_code: 10148, description: 'consumer already exists' },
      }),
    );

    await advance(2000);
    await flush();
    expect(errors.some((m) => m.includes('consumer already exists'))).toBe(true);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('a fan-out consumer re-created by a recovery that races unsubscribe is deleted', async () => {
    const { broker, connection, advance } = await connected();
    scriptConsumer(connection, () => Promise.reject(new Error('503 no responders')));
    const subscription = await broker.subscribeBatch('orders.created', () => {}, {
      fanOut: true,
    });
    await flush();
    const jsm = await connection.jetstreamManager();
    const adding = Promise.withResolvers<{ name: string }>();
    vi.spyOn(jsm.consumers, 'add').mockReturnValueOnce(adding.promise);

    await advance(2000);
    await flush();
    // `close` deletes the consumer while the recovery's add is in flight;
    // the add then re-creates it on the server.
    await subscription.unsubscribe();
    adding.resolve({ name: 'recreated' });
    await flush();

    // Pre-fix only the close's delete ran, leaving the re-created consumer.
    expect(jsm.calls.filter((c) => c.method === 'consumers.delete')).toHaveLength(2);
    await broker.disconnect();
  });

  it('unsubscribing during the recovery wait ends the loop without another attempt', async () => {
    const { broker, connection, advance } = await connected();
    scriptConsumer(connection, () => Promise.reject(new Error('503 no responders')));
    const subscription = await broker.subscribeBatch('orders.created', () => {});
    await flush();

    await subscription.unsubscribe();
    await advance(5000);
    await flush();
    const jsm = await connection.jetstreamManager();
    expect(jsm.calls.filter((c) => c.method === 'consumers.add')).toHaveLength(1);
    await broker.disconnect();
  });

  it('a recovery that lands after unsubscribe does not resume fetching', async () => {
    const { broker, connection, advance } = await connected();
    scriptConsumer(connection, () => Promise.reject(new Error('503 no responders')));
    const subscription = await broker.subscribeBatch('orders.created', () => {});
    await flush();
    // The consumer read during recovery is held until after unsubscribe.
    const held = Promise.withResolvers<unknown>();
    const fetch = vi.fn();
    vi.spyOn(connection.jetstream().consumers, 'get').mockReturnValueOnce(held.promise as never);

    await advance(2000);
    await flush();
    await subscription.unsubscribe();
    held.resolve({ fetch });
    await flush();
    expect(fetch).not.toHaveBeenCalled();
    await broker.disconnect();
  });

  it('a refused acknowledgement is a transport failure: nothing is nacked, and the loop recovers', async () => {
    const { broker, connection, advance, errors } = await connected();
    const first = message(1);
    vi.spyOn(first, 'ack').mockImplementationOnce(() => {
      throw new Error('connection closed');
    });
    let fetches = 0;
    const parked = Promise.withResolvers<unknown>();
    scriptConsumer(connection, () =>
      ++fetches === 1 ? Promise.resolve(page([first])) : parked.promise,
    );
    const handler = vi.fn();
    const subscription = await broker.subscribeBatch('orders.created', handler);
    await flush();

    // The handler processed the batch; the refused ack is reported as a
    // transport failure and the message is NOT nacked (pre-fix it was failed
    // as if the handler had thrown).
    expect(handler).toHaveBeenCalledOnce();
    expect(first.isNaked()).toBe(false);
    expect(errors.some((m) => m.includes('Message batch handler failed'))).toBe(false);
    expect(errors.some((m) => m.startsWith('NatsBroker batch consume failed'))).toBe(true);
    await advance(2000);
    await flush();
    expect(connection.jetstream().handedOutConsumers.length).toBeGreaterThan(0);
    await subscription.unsubscribe();
    await broker.disconnect();
  });
});

describe('NatsBroker.subscribeBatch fan-out consumer', () => {
  it('is transient like a per-message fan-out consumer, and deleted on unsubscribe', async () => {
    const { broker, connection } = await connected();
    const subscription = await broker.subscribeBatch('orders.created', () => {}, {
      fanOut: true,
    });
    const jsm = await connection.jetstreamManager();
    const add = jsm.calls.find((c) => c.method === 'consumers.add');
    const config = add?.args[1] as Record<string, unknown>;
    // Ephemeral: no durable name, no queue metadata, reaped once idle.
    expect(config['durable_name']).toBeUndefined();
    expect(config['metadata']).toBeUndefined();
    expect(config['deliver_policy']).toBe('new');
    expect(typeof config['inactive_threshold']).toBe('number');

    await subscription.unsubscribe();
    const deleted = jsm.calls.filter((c) => c.method === 'consumers.delete');
    expect(deleted.map((c) => c.args[1])).toEqual([config['name']]);
    await broker.disconnect();
  });

  it('two fan-out batch subscriptions each get and delete their own consumer', async () => {
    const { broker, connection } = await connected();
    const one = await broker.subscribeBatch('orders.created', () => {}, { fanOut: true });
    const two = await broker.subscribeBatch('orders.created', () => {}, { fanOut: true });
    await one.unsubscribe();
    await two.unsubscribe();

    const jsm = await connection.jetstreamManager();
    const added = jsm.calls
      .filter((c) => c.method === 'consumers.add')
      .map((c) => (c.args[1] as { name: string }).name);
    const deleted = jsm.calls
      .filter((c) => c.method === 'consumers.delete')
      .map((c) => c.args[1] as string);
    expect(new Set(added).size).toBe(2);
    expect(deleted.sort()).toEqual([...added].sort());
    await broker.disconnect();
  });

  it('reports a consumer delete that fails, without failing unsubscribe', async () => {
    const { broker, connection, errors } = await connected();
    const subscription = await broker.subscribeBatch('orders.created', () => {}, {
      fanOut: true,
    });
    const jsm = await connection.jetstreamManager();
    vi.spyOn(jsm.consumers, 'delete').mockRejectedValueOnce(new Error('timeout'));

    await expect(subscription.unsubscribe()).resolves.toBeUndefined();
    expect(
      errors.some((m) => m.startsWith('NatsBroker fan-out batch consumer delete failed')),
    ).toBe(true);
    await broker.disconnect();
  });

  it('refuses a fan-out consumer create failure as it is, without a collision check', async () => {
    const { broker, connection } = await connected();
    const jsm = await connection.jetstreamManager();
    vi.spyOn(jsm.consumers, 'add').mockRejectedValueOnce(
      Object.assign(new Error('consumer already exists'), {
        api_error: { code: 400, err_code: 10148, description: 'consumer already exists' },
      }),
    );

    await expect(
      broker.subscribeBatch('orders.created', () => {}, { fanOut: true }),
    ).rejects.toThrow('consumer already exists');
    expect(jsm.calls.some((c) => c.method === 'consumers.info')).toBe(false);
    await broker.disconnect();
  });
});

describe('NatsBroker scheduled-delivery instant', () => {
  it('refuses, by name, a delay past the latest instant a Date can hold', async () => {
    const { runtime } = clockRuntime();
    const connection = new FakeNatsConnection({ existingStreams: [] });
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: connection,
      headersFactory,
      streamSubjects: ['orders.>'],
    });
    await broker.connect();

    const error = await broker
      .publish('orders.created', 1, { delayMs: Number.MAX_SAFE_INTEGER })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toContain(
      'NatsBroker: publish options delayMs 9007199254740991 puts the delivery past the latest instant a Date can hold',
    );
    expect(connection.jetstream().calls.some((c) => c.method === 'publish')).toBe(false);
    // The latest representable instant itself is still scheduled.
    await broker.publish('orders.created', 1, { delayMs: 8.64e15 });
    expect(connection.jetstream().calls.some((c) => c.method === 'publish')).toBe(true);
    await broker.disconnect();
  });
});
