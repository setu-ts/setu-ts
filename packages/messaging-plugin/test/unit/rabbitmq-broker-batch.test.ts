/**
 * M149 D8 — RabbitMQ `subscribeBatch`.
 *
 * AMQP delivers one message per callback, so a batch subscription ACCUMULATES
 * deliveries under `maxWaitMs` on its OWN channel with prefetch `maxSize`
 * (R6: no other consumer's prefetch changes), and the shared accumulator
 * flushes at `maxSize` or the wait bound — a 250-message stream reaches the
 * handler as 100 + 100 + 50. Settlement is per batch: a resolved handler ACKs
 * every message; a throw fails every message through the SAME per-message
 * retry and dead-letter path (an exclusive queue carries no retry topology, so
 * the throw NACKs).
 */
import { describe, expect, it } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import type { RabbitMqOptions } from '../../src/interfaces/index.ts';
import type { FakeAmqpChannel, FakeAmqpOptions } from '../fixtures/fake-amqplib-client.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

/** Yields enough microtasks for settle's per-message dispositions. */
async function flush(): Promise<void> {
  for (let index = 0; index < 4000; index++) await Promise.resolve();
}

function setup(
  connectionOptions: FakeAmqpOptions = {},
  brokerOptions: RabbitMqOptions = {},
): {
  clock: ReturnType<typeof clockRuntime>;
  connection: FakeAmqpConnection;
  broker: RabbitMqBroker;
  logs: string[];
} {
  const clock = clockRuntime();
  const connection = new FakeAmqpConnection({ distinctChannels: true, ...connectionOptions });
  const logs: string[] = [];
  const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
    client: connection,
    logger: { error: (message: string) => logs.push(message) },
    ...brokerOptions,
  });
  return { clock, connection, broker, logs };
}

/** Seeds `count` JSON messages for the consume callbacks. */
function seeded(count: number): NonNullable<FakeAmqpOptions['seededMessages']> {
  return Array.from({ length: count }, (_, index) => ({
    topic: 't',
    content: JSON.stringify({ n: index }),
    properties: {},
  }));
}

/** The batch channel: the second one the connection handed out. */
function batchChannel(connection: FakeAmqpConnection): FakeAmqpChannel {
  const channel = connection.channels[1];
  if (channel === undefined) throw new Error('the batch channel was never opened');
  return channel;
}

/** The exclusive queue name the batch subscription declared. */
function consumedQueue(channel: FakeAmqpChannel): string {
  const consume = channel.calls.find((call) => call.method === 'consume');
  if (consume === undefined) throw new Error('the batch consumer never registered');
  return consume.args[0] as string;
}

describe('RabbitMqBroker.subscribeBatch', () => {
  it('delivers a 250-message stream as 100 + 100 + 50 (R6)', async () => {
    const { clock, broker } = setup({ seededMessages: seeded(250) });
    await broker.connect();
    const batches: number[] = [];
    await broker.subscribeBatch('t', (messages) => {
      batches.push(messages.length);
    });
    await flush();
    // The two full batches flush on arrival; the trailing partial batch waits
    // out maxWaitMs, exactly as the bound documents.
    expect(batches).toEqual([100, 100]);
    await clock.advance(1000);
    await flush();

    expect(batches).toEqual([100, 100, 50]);
    await broker.disconnect();
  });

  it('a resolved batch ACKs every message', async () => {
    const { clock, connection, broker } = setup({ seededMessages: seeded(3) });
    await broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });
    // Three messages are below maxSize: the wait bound delivers the partial
    // batch, then the flush settles.
    await clock.advance(1000);
    await flush();

    expect(received.map((item) => item.message)).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    const channel = batchChannel(connection);
    expect(channel.calls.filter((call) => call.method === 'ack')).toHaveLength(3);
    expect(channel.calls.filter((call) => call.method === 'nack')).toHaveLength(0);
    await broker.disconnect();
  });

  it('a thrown batch NACKs every message through the per-message path', async () => {
    const { clock, connection, broker, logs } = setup({ seededMessages: seeded(3) });
    await broker.connect();
    await broker.subscribeBatch('t', () => {
      throw new Error('batch failed');
    });
    await clock.advance(1000);
    await flush();

    // An exclusive queue carries no retry topology: the throw NACKs (no
    // requeue) every message, exactly as the per-message path does.
    const channel = batchChannel(connection);
    const nacks = channel.calls.filter((call) => call.method === 'nack');
    expect(nacks).toHaveLength(3);
    expect(nacks.every((call) => call.args[1] === false && call.args[2] === false)).toBe(true);
    expect(logs.some((message) => message.includes('batch failed'))).toBe(true);
    await broker.disconnect();
  });

  it('reports a thrown batch once, with the message count, then retries every message', async () => {
    const { clock, connection, broker, logs } = setup(
      { seededMessages: seeded(3) },
      { consumerRetry: { delaysMs: [200] } },
    );
    await broker.connect();
    await broker.subscribeBatch(
      't',
      () => {
        throw new Error('batch failed');
      },
      { queue: 'q' },
    );
    await clock.advance(1000);
    await flush();

    // ONE line for the three messages that failed together; a retried message
    // adds nothing until it is dead-lettered.
    expect(logs).toEqual(['Message handler failed (batch of 3): Error: batch failed']);
    const channel = batchChannel(connection);
    const copies = channel.calls.filter((call) => call.method === 'publish');
    expect(copies.map((call) => call.args[1])).toEqual([
      'q.retry.200ms',
      'q.retry.200ms',
      'q.retry.200ms',
    ]);
    expect(channel.calls.filter((call) => call.method === 'ack')).toHaveLength(3);
    await broker.disconnect();
  });

  it('keeps a dead-letter line per message of a batch that spent its budget', async () => {
    const { clock, connection, broker, logs } = setup(
      { seededMessages: seeded(3) },
      { consumerRetry: { maxAttempts: 1, delaysMs: [10] } },
    );
    await broker.connect();
    await broker.subscribeBatch(
      't',
      () => {
        throw new Error('batch failed');
      },
      { queue: 'q' },
    );
    await clock.advance(1000);
    await flush();

    const dead = 'RabbitMQ dead-lettered to "q.dead", topic "t", attempts 1: Error: batch failed';
    expect(logs).toEqual([
      'Message handler failed (batch of 3): Error: batch failed',
      dead,
      dead,
      dead,
    ]);
    expect(batchChannel(connection).calls.filter((call) => call.method === 'ack')).toHaveLength(3);
    await broker.disconnect();
  });

  it('an undecodable message fails alone while the rest of the batch runs', async () => {
    const { clock, connection, broker } = setup({
      seededMessages: [
        { topic: 't', content: 'not-json', properties: {} },
        { topic: 't', content: '{"n":1}', properties: {} },
      ],
    });
    await broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });
    await clock.advance(1000);
    await flush();

    // The handler ran for the decodable one; the undecodable NACKed alone.
    expect(received.map((item) => item.message)).toEqual([{ n: 1 }]);
    const channel = batchChannel(connection);
    expect(channel.calls.filter((call) => call.method === 'ack')).toHaveLength(1);
    expect(channel.calls.filter((call) => call.method === 'nack')).toHaveLength(1);
    await broker.disconnect();
  });

  it('gives the batch its OWN channel with prefetch maxSize, leaving the default untouched (R6)', async () => {
    const { connection, broker } = setup();
    await broker.connect();
    await broker.subscribeBatch('t', () => {}, { maxSize: 50 });

    const main = connection.channels[0];
    const batch = batchChannel(connection);
    if (main === undefined) throw new Error('the shared channel was never opened');
    // The shared channel keeps the broker default (32); the dedicated batch
    // channel carries exactly the subscription's maxSize.
    expect(
      main.calls.filter((call) => call.method === 'prefetch').map((call) => call.args),
    ).toEqual([[32]]);
    expect(
      batch.calls.filter((call) => call.method === 'prefetch').map((call) => call.args),
    ).toEqual([[50]]);
    await broker.disconnect();
  });

  it('flushes a partial batch after maxWaitMs', async () => {
    const { clock, connection, broker } = setup();
    await broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });
    const channel = batchChannel(connection);
    const queue = consumedQueue(channel);

    // Two deliveries, below maxSize: they wait for the wait bound.
    await channel.deliver(JSON.stringify({ n: 1 }), {}, queue);
    await channel.deliver(JSON.stringify({ n: 2 }), {}, queue);
    expect(received).toHaveLength(0);

    await clock.advance(1000);
    await flush();

    expect(received.map((item) => item.message)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(channel.calls.filter((call) => call.method === 'ack')).toHaveLength(2);
    await broker.disconnect();
  });

  it('refuses out-of-range batch bounds before anything subscribes', async () => {
    const { connection, broker } = setup();
    await broker.connect();

    await expect(broker.subscribeBatch('t', () => {}, { maxSize: 0 })).rejects.toThrow(RangeError);
    await expect(broker.subscribeBatch('t', () => {}, { maxWaitMs: 60001 })).rejects.toThrow(
      RangeError,
    );
    // Nothing subscribed: only the shared channel from connect() exists.
    expect(connection.channels).toHaveLength(1);
    await broker.disconnect();
  });

  it('unsubscribing disposes the accumulator, cancels, and closes the dedicated channel', async () => {
    const { connection, broker } = setup();
    await broker.connect();
    const subscription = await broker.subscribeBatch('t', () => {});
    const batch = batchChannel(connection);
    const main = connection.channels[0];
    if (main === undefined) throw new Error('the shared channel was never opened');

    await subscription.unsubscribe();

    expect(batch.calls.some((call) => call.method === 'cancel')).toBe(true);
    expect(batch.calls.some((call) => call.method === 'close')).toBe(true);
    // The shared channel serving per-message consumers is untouched (R6).
    expect(main.calls.some((call) => call.method === 'close')).toBe(false);
    await broker.disconnect();
  });

  it('refuses an oversized topic before any channel work (gate 6)', async () => {
    const { broker } = setup();
    await broker.connect();
    // 256 UTF-8 bytes exceeds AMQP's 255-byte short-string limit.
    await expect(broker.subscribeBatch('x'.repeat(256), () => {})).rejects.toThrow(RangeError);
    await broker.disconnect();
  });

  it('refuses an oversized queue name before any channel work (gate 6)', async () => {
    // consumerRetry off so validateConsumerQueue — which bounds queue PLUS the
    // helper-suffix — does not refuse first; the AMQP short-string check then
    // refuses the bare queue name.
    const { broker } = setup({}, { consumerRetry: false });
    await broker.connect();
    await expect(broker.subscribeBatch('t', () => {}, { queue: 'x'.repeat(256) })).rejects.toThrow(
      RangeError,
    );
    await broker.disconnect();
  });

  it('refuses a batch subscribe on a disconnected broker (gate 6)', async () => {
    const { broker } = setup();
    // Never connected: the channel is null, so subscribeBatch refuses at once.
    await expect(broker.subscribeBatch('t', () => {})).rejects.toThrow(/not connected/u);
  });

  it('refuses a retrying batch consumer group on a channel without confirms (gate 6)', async () => {
    const { broker } = setup({ withoutConfirmChannel: true });
    await broker.connect();
    // A retrying batch with an explicit (durable) queue needs a confirm channel
    // to dispose of any failure; without one the setup is refused up front.
    await expect(broker.subscribeBatch('t', () => {}, { queue: 'q' })).rejects.toThrow(
      'consumerRetry: false',
    );
    await broker.disconnect();
  });
});
