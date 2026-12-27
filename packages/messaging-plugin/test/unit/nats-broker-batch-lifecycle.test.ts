/**
 * NATS `subscribeBatch` lifecycle: the refusals before a fetch, the durable
 * consumer's create-or-reuse rule, and the fetch loop's stop paths — a fetch
 * that resolves after unsubscribe, an empty page, a page cut short by
 * unsubscribe, a refused fetch, and a disconnect while subscribing.
 */
import { describe, expect, it, vi } from 'vitest';
import { ScheduledDeliveryUnsupportedError } from '@setu-ts/common';

import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { NatsConsumerNameCollisionError } from '../../src/errors.ts';
import type { INatsHeaders } from '../../src/interfaces/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { FakeNatsConnection, FakeNatsMessage } from '../fixtures/fake-nats-client.ts';
import type { FakeConsumerConfig, FakeNatsOptions } from '../fixtures/fake-nats-client.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

const NANOS = 1_700_000_000_000_000_000;

/** Yields enough microtasks for the fetch loop's awaits to settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 2000; index++) await Promise.resolve();
}

async function connected(
  options: FakeNatsOptions = {},
  logger?: { error: (message: string) => void },
): Promise<{ broker: NatsBroker; connection: FakeNatsConnection }> {
  const { runtime } = clockRuntime();
  const connection = new FakeNatsConnection(options);
  const broker = new NatsBroker(runtime, new JsonSerializer(), {
    client: connection,
    ...(logger === undefined ? {} : { logger }),
  });
  await broker.connect();
  return { broker, connection };
}

/** One scripted fetch page whose deliveries and close the test controls. */
function page(steps: Array<Promise<FakeNatsMessage | undefined>>): {
  handle: { [Symbol.asyncIterator](): AsyncIterator<FakeNatsMessage>; close: () => Promise<void> };
  close: ReturnType<typeof vi.fn>;
} {
  const close = vi.fn(() => Promise.resolve());
  let index = 0;
  return {
    close,
    handle: {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<FakeNatsMessage>> => {
          const step = steps[index++];
          const value = step === undefined ? undefined : await step;
          return value === undefined ? { done: true, value: undefined } : { done: false, value };
        },
      }),
      close,
    },
  };
}

/** Replaces the consumer the broker reads with one whose `fetch` the test scripts. */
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

function message(n: number): FakeNatsMessage {
  return new FakeNatsMessage(JSON.stringify({ n }), n, NANOS, 'orders.created');
}

describe('NatsBroker.subscribeBatch refusals', () => {
  it('refuses before connect', async () => {
    const { runtime } = clockRuntime();
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: new FakeNatsConnection(),
    });
    await expect(broker.subscribeBatch('orders.created', () => {})).rejects.toThrow(
      'NatsBroker is not connected',
    );
  });

  it('refuses a second queue that encodes to the same consumer name', async () => {
    const { broker } = await connected();
    await broker.subscribeBatch('orders', () => {}, { queue: 'orders.eu' });

    await expect(
      broker.subscribeBatch('orders', () => {}, { queue: 'orders_2eeu' }),
    ).rejects.toBeInstanceOf(NatsConsumerNameCollisionError);
    await broker.disconnect();
  });

  it('rethrows a consumer create failure that is not "already exists"', async () => {
    const { broker, connection } = await connected();
    const jsm = await connection.jetstreamManager();
    vi.spyOn(jsm.consumers, 'add').mockRejectedValueOnce(new Error('insufficient resources'));

    await expect(broker.subscribeBatch('orders.created', () => {})).rejects.toThrow(
      'insufficient resources',
    );
    await broker.disconnect();
  });

  it('refuses when the broker disconnects while the consumer is being read', async () => {
    const { broker, connection } = await connected();
    const consumer = Promise.withResolvers<unknown>();
    vi.spyOn(connection.jetstream().consumers, 'get').mockReturnValueOnce(
      consumer.promise as never,
    );
    const subscribing = broker.subscribeBatch('orders.created', () => {});
    await flush();
    const stopping = broker.disconnect();
    const fetch = vi.fn();
    consumer.resolve({ fetch });

    await expect(subscribing).rejects.toThrow('NatsBroker disconnected while subscribing');
    await stopping;
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses every kind of subscription made while it disconnects', async () => {
    const { broker, connection } = await connected();
    const get = vi.spyOn(connection.jetstream().consumers, 'get');
    const stopping = broker.disconnect();
    const late = [
      broker.subscribe('orders.created', () => {}, { queue: 'late' }),
      broker.subscribeBatch('orders.created', () => {}, { queue: 'late' }),
      broker.respond('orders.created', () => Promise.resolve({}), { queue: 'late' }),
    ];
    for (const outcome of await Promise.allSettled(late)) {
      expect(outcome).toMatchObject({
        status: 'rejected',
        reason: { message: 'NatsBroker disconnected while subscribing' },
      });
    }
    await stopping;
    expect(get).not.toHaveBeenCalled();
  });
});

describe('NatsBroker.subscribeBatch consumer identity', () => {
  /** A consumer already on the server whose stored config differs from the request. */
  function existing(config: Omit<FakeConsumerConfig, 'name'>): FakeNatsOptions {
    return { existingConsumers: [{ stream: 'MESSAGING', config: { name: 'workers', ...config } }] };
  }

  it.each([
    ['its durable name', { durable_name: 'workers', filter_subject: 'orders.created' }],
    ['its consumer name', { filter_subject: 'orders.created' }],
  ])('reuses a consumer whose owner, read from %s, is this queue', async (_label, config) => {
    const { broker, connection } = await connected(existing(config));
    const subscription = await broker.subscribeBatch('orders.created', () => {}, {
      queue: 'workers',
    });

    const jsm = await connection.jetstreamManager();
    expect(jsm.calls.some((c) => c.method === 'consumers.info')).toBe(true);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it.each([
    [
      'another queue',
      {
        durable_name: 'workers',
        filter_subject: 'orders.created',
        metadata: { 'setu.queue': 'x' },
      },
    ],
    ['another topic', { durable_name: 'workers', filter_subject: 'orders.cancelled' }],
  ])('refuses a consumer that belongs to %s', async (_label, config) => {
    const { broker } = await connected(existing(config));

    await expect(
      broker.subscribeBatch('orders.created', () => {}, { queue: 'workers' }),
    ).rejects.toBeInstanceOf(NatsConsumerNameCollisionError);
    await broker.disconnect();
  });

  it('a new consumer starts at new messages, with or without a queue', async () => {
    const { broker, connection } = await connected();
    await broker.subscribeBatch('orders.created', () => {}, { queue: 'workers' });
    await broker.subscribeBatch('orders.shipped', () => {});

    const jsm = await connection.jetstreamManager();
    const configs = jsm.calls
      .filter((c) => c.method === 'consumers.add')
      .map((c) => c.args[1] as { filter_subject: string; deliver_policy?: string });
    expect(configs.find((c) => c.filter_subject === 'orders.created')?.deliver_policy).toBe('new');
    expect(configs.find((c) => c.filter_subject === 'orders.shipped')?.deliver_policy).toBe('new');
    await broker.disconnect();
  });

  it('a fan-out batch subscription gets its own consumer and is marked fan-out', async () => {
    const { broker, connection } = await connected();
    const subscription = await broker.subscribeBatch('orders.created', () => {}, {
      fanOut: true,
    });

    expect(subscription.fanOut).toBe(true);
    const jsm = await connection.jetstreamManager();
    const add = jsm.calls.find((c) => c.method === 'consumers.add');
    expect((add?.args[1] as { name: string }).name).toMatch(/^messaging-consumers-fanout-/u);
    await subscription.unsubscribe();
    await broker.disconnect();
  });
});

describe('NatsBroker.subscribeBatch fetch loop', () => {
  it('closes a page that arrives after unsubscribe, and fetches no more', async () => {
    const { broker, connection } = await connected();
    const late = Promise.withResolvers<unknown>();
    const fetch = scriptConsumer(connection, () => late.promise);
    const handler = vi.fn();
    const subscription = await broker.subscribeBatch('orders.created', handler);
    await flush();

    await subscription.unsubscribe();
    // A second unsubscribe is a no-op.
    await subscription.unsubscribe();
    const { handle, close } = page([Promise.resolve(message(1))]);
    late.resolve(handle);
    await flush();

    expect(close).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
    await broker.disconnect();
  });

  it('fetches again after an empty page without calling the handler', async () => {
    const { broker, connection } = await connected();
    const parked = Promise.withResolvers<unknown>();
    const empty = page([]);
    let fetches = 0;
    const fetch = scriptConsumer(connection, () =>
      ++fetches === 1 ? Promise.resolve(empty.handle) : parked.promise,
    );
    const handler = vi.fn();
    const subscription = await broker.subscribeBatch('orders.created', handler);
    await flush();

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(empty.close).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
    await subscription.unsubscribe();
    parked.resolve(page([]).handle);
    await flush();
    await broker.disconnect();
  });

  it('gives the messages of a page back when unsubscribed mid-page', async () => {
    const { broker, connection } = await connected();
    const second = Promise.withResolvers<FakeNatsMessage | undefined>();
    const first = message(1);
    const { handle, close } = page([Promise.resolve(first), second.promise]);
    const fetch = scriptConsumer(connection, () => Promise.resolve(handle));
    const handler = vi.fn();
    const subscription = await broker.subscribeBatch('orders.created', handler);
    await flush();

    await subscription.unsubscribe();
    const late = message(2);
    second.resolve(late);
    await flush();

    // Handed back at once, so another process need not wait for `ack_wait`.
    expect(handler).not.toHaveBeenCalled();
    expect([first.isAcked(), first.isNaked()]).toEqual([false, true]);
    expect([late.isAcked(), late.isNaked()]).toEqual([false, true]);
    expect(close).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
    await broker.disconnect();
  });

  it('settles a full page without leaving the page early (a left fetch never closes)', async () => {
    const { broker, connection } = await connected();
    const first = message(1);
    const second = message(2);
    // nats 2.29: once a fetch iterator is left early (its `return()` runs),
    // the handle's `close()` never resolves — measured against
    // nats-server 2.14. A full page must therefore end on its own.
    let left = false;
    const items = [first, second];
    let index = 0;
    const handle = {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<FakeNatsMessage>> => {
          const value = items[index++];
          return Promise.resolve(
            value === undefined ? { done: true, value: undefined } : { done: false, value },
          );
        },
        return: (): Promise<IteratorResult<FakeNatsMessage>> => {
          left = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
      close: (): Promise<void> => (left ? new Promise<void>(() => {}) : Promise.resolve()),
    };
    const parked = Promise.withResolvers<unknown>();
    let fetches = 0;
    scriptConsumer(connection, () => (++fetches === 1 ? Promise.resolve(handle) : parked.promise));
    const batches: number[] = [];
    const subscription = await broker.subscribeBatch(
      'orders.created',
      (messages) => {
        batches.push(messages.length);
      },
      { maxSize: 2 },
    );
    await flush();

    expect(left).toBe(false);
    expect(batches).toEqual([2]);
    expect(first.isAcked() && second.isAcked()).toBe(true);
    await subscription.unsubscribe();
    parked.resolve(page([]).handle);
    await flush();
    await broker.disconnect();
  });

  it('reports a refused fetch instead of rejecting unhandled', async () => {
    const errors: string[] = [];
    const { broker, connection } = await connected({}, { error: (m) => errors.push(m) });
    scriptConsumer(connection, () => Promise.reject(new Error('fetch refused')));
    await broker.subscribeBatch('orders.created', () => {});
    await flush();

    expect(errors.some((m) => m.startsWith('NatsBroker batch consume failed'))).toBe(true);
    await broker.disconnect();
  });
});

describe('NatsBroker scheduled-stream detection', () => {
  it('refuses a delay when the stream allows schedules but does not capture the schedule subjects', async () => {
    const { runtime } = clockRuntime();
    const connection = new FakeNatsConnection({
      existingStreamConfigs: [
        { name: 'MESSAGING', subjects: ['orders.>'], allow_msg_schedules: true },
      ],
    });
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: connection,
      headersFactory: (): INatsHeaders => {
        const map = new Map<string, string>();
        return {
          set: (key, value) => {
            map.set(key, value);
          },
          get: (key) => map.get(key),
          keys: () => map.keys(),
        };
      },
    });
    await broker.connect();

    const error = await broker
      .publish('orders.created', { id: 1 }, { delayMs: 5000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScheduledDeliveryUnsupportedError);
    expect((error as Error).message).toContain('"_setu_sched.MESSAGING.>"');
    expect(connection.jetstream().calls.some((c) => c.method === 'publish')).toBe(false);
    await broker.disconnect();
  });
});

describe('NatsBroker.subscribe with an async handler', () => {
  it('acknowledges a message once the handler promise resolves', async () => {
    const { broker, connection } = await connected({
      seededMessages: [
        { subject: 'orders.created', data: '{"n":1}', seq: 1, timestampNanos: NANOS },
      ],
    });
    const done = Promise.withResolvers<void>();
    await broker.subscribe('orders.created', () => done.promise);
    await flush();
    const [delivered] = connection.jetstream().deliveredMessages;
    expect(delivered?.isAcked()).toBe(false);

    done.resolve();
    await flush();
    expect(delivered?.isAcked()).toBe(true);
    await broker.disconnect();
  });
});
