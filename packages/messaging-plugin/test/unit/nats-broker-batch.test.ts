/**
 * M149 D8 — NATS `subscribeBatch` through a pull consumer's `fetch`.
 *
 * Each pass fetches up to `maxSize` messages with a server-bounded wait of
 * `maxWaitMs`, and anything larger is split by the shared splitter (R6:
 * 250 messages reach the handler as 100 + 100 + 50). Settlement is per batch:
 * a resolved handler acknowledges every message; a throw (or an undecodable
 * payload) fails every message through the broker's existing failure path —
 * one error report, then `nak`.
 */
import { describe, expect, it } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { FakeNatsConnection, FakeNatsMessage } from '../fixtures/fake-nats-client.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

/** Yields enough microtasks for the fetch loop's awaits to settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 2000; index++) await Promise.resolve();
}

function seeded(
  count: number,
  startSeq = 1,
): Array<{
  subject: string;
  data: string;
  seq: number;
  timestampNanos: number;
}> {
  return Array.from({ length: count }, (_, index) => ({
    subject: 'orders.created',
    data: JSON.stringify({ n: startSeq + index }),
    seq: startSeq + index,
    timestampNanos: 1_700_000_000_000_000_000,
  }));
}

describe('NatsBroker.subscribeBatch', () => {
  it('fetches a 250-message stream as 100 + 100 + 50 (R6)', async () => {
    const { runtime } = clockRuntime();
    const fakeConnection = new FakeNatsConnection({ seededMessages: seeded(250) });
    const broker = new NatsBroker(runtime, new JsonSerializer(), { client: fakeConnection });
    await broker.connect();
    const batches: number[] = [];
    const subscription = await broker.subscribeBatch('orders.created', (messages) => {
      batches.push(messages.length);
    });
    await flush();

    expect(batches).toEqual([100, 100, 50]);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('a resolved batch acknowledges every message', async () => {
    const { runtime } = clockRuntime();
    const fakeConnection = new FakeNatsConnection({ seededMessages: seeded(3) });
    const broker = new NatsBroker(runtime, new JsonSerializer(), { client: fakeConnection });
    await broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    const subscription = await broker.subscribeBatch<{ n: number }>(
      'orders.created',
      (messages) => {
        received.push(...messages);
      },
    );
    await flush();

    expect(received.map((item) => item.message)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(received[0]?.metadata.topic).toBe('orders.created');
    expect(received[0]?.metadata.messageId).toBe('1');
    // Every delivered message was acknowledged.
    const js = fakeConnection.fakeJetstream();
    expect(js.deliveredMessages.every((message) => message.isAcked())).toBe(true);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('a thrown batch naks every message through the existing failure path', async () => {
    const { runtime } = clockRuntime();
    const errors: string[] = [];
    const fakeConnection = new FakeNatsConnection({ seededMessages: seeded(3) });
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: fakeConnection,
      logger: { error: (message: string) => errors.push(message) },
    });
    await broker.connect();
    const subscription = await broker.subscribeBatch('orders.created', () => {
      throw new Error('batch failed');
    });
    await flush();

    // ONE error report for the batch, then every message nacked.
    expect(errors.filter((message) => message.includes('batch failed'))).toHaveLength(1);
    const js = fakeConnection.fakeJetstream();
    expect(js.deliveredMessages).toHaveLength(3);
    expect(js.deliveredMessages.every((message) => message.isNaked())).toBe(true);
    expect(js.deliveredMessages.every((message) => !message.isAcked())).toBe(true);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('a payload that cannot be read is never handed over, and only it fails', async () => {
    const { runtime } = clockRuntime();
    const errors: string[] = [];
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'orders.created',
          data: 'not-json',
          seq: 1,
          timestampNanos: 1_700_000_000_000_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: fakeConnection,
      logger: { error: (message: string) => errors.push(message) },
    });
    await broker.connect();
    let calls = 0;
    const subscription = await broker.subscribeBatch('orders.created', () => {
      calls += 1;
    });
    await flush();

    expect(calls).toBe(0);
    expect(errors).toEqual([
      expect.stringContaining('no NATS headers factory'),
      'NATS message 1 of orders.created failed and was dead-lettered, attempts 1: ' +
        'UnreadableMessageError: The message could not be read: SyntaxError',
    ]);
    const js = fakeConnection.fakeJetstream();
    expect(js.deliveredMessages.map((message) => message.isEnded())).toEqual([true]);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('unsubscribing ends the fetch loop: later messages are never fetched', async () => {
    const { runtime } = clockRuntime();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, new JsonSerializer(), { client: fakeConnection });
    await broker.connect();
    const batches: number[] = [];
    const subscription = await broker.subscribeBatch('orders.created', (messages) => {
      batches.push(messages.length);
    });
    await flush();
    // The loop parked on an empty fetch.
    await subscription.unsubscribe();
    await flush();

    // A message queued after the unsubscribe must never reach the handler.
    const js = fakeConnection.fakeJetstream();
    const consumer = js.handedOutConsumers[0];
    if (consumer === undefined) throw new Error('no consumer was handed out');
    consumer.queueFetch(
      new FakeNatsMessage('{"n":9}', 99, 1_700_000_000_000_000_000, 'orders.created'),
    );
    await flush();

    expect(batches).toEqual([]);
    await broker.disconnect();
  });

  it('refuses out-of-range batch bounds before anything subscribes', async () => {
    const { runtime } = clockRuntime();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, new JsonSerializer(), { client: fakeConnection });
    await broker.connect();

    await expect(broker.subscribeBatch('orders.created', () => {}, { maxSize: 0 })).rejects.toThrow(
      RangeError,
    );
    // Nothing subscribed: no consumer was created.
    const jsm = await fakeConnection.fakeJetstreamManager();
    expect(jsm.calls.some((c) => c.method === 'consumers.add')).toBe(false);
    await broker.disconnect();
  });
});
