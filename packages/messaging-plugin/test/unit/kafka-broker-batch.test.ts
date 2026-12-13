/**
 * M149 D8 — Kafka `subscribeBatch` through `eachBatch`.
 *
 * The platform may hand over more than `maxSize` in one page; the shared
 * `chunkBatch` splitter enforces the bound (R6: 250 records reach the handler
 * as 100 + 100 + 50). Settlement is per CHUNK: a resolved chunk resolves its
 * last offset (kafkajs commits offset + 1) and commits; a thrown chunk stops
 * the page THERE — it and every chunk after it stay uncommitted and redeliver,
 * while the chunks already resolved commit.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import { KafkaBroker } from '../../src/brokers/kafka-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import type { FakeKafkaConsumer } from '../fixtures/fake-kafkajs-client.ts';
import {
  FakeKafkaFactory,
  FakeKafkaAdmin,
  FakeKafkaMessage,
} from '../fixtures/fake-kafkajs-client.ts';

/** One seeded record page's worth of JSON messages. */
function seeded(
  count: number,
  startOffset = 0,
): Array<{
  topic: string;
  value: string;
  partition: number;
  offset: string;
  timestamp: string;
  headers: Record<string, never>;
}> {
  return Array.from({ length: count }, (_, index) => ({
    topic: 't',
    value: JSON.stringify({ n: startOffset + index }),
    partition: 0,
    offset: String(startOffset + index),
    timestamp: '1700000000000',
    headers: {},
  }));
}

/** The fake consumer the broker's batch subscription created. */
function consumerOf(factory: FakeKafkaFactory): FakeKafkaConsumer {
  const groupId = factory.groupIds[0];
  if (groupId === undefined) throw new Error('no consumer group was created');
  return factory.consumer({ groupId });
}

describe('KafkaBroker.subscribeBatch', () => {
  it('delivers a 250-record page as 100 + 100 + 50 (R6)', async () => {
    const factory = new FakeKafkaFactory({ seededMessages: seeded(250) });
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    await broker.connect();
    const batches: number[] = [];
    await broker.subscribeBatch('t', (messages) => {
      batches.push(messages.length);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(batches).toEqual([100, 100, 50]);
    await broker.disconnect();
  });

  it('commits each resolved chunk and stops at the thrown one', async () => {
    const factory = new FakeKafkaFactory({ seededMessages: seeded(250) });
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    await broker.connect();
    let calls = 0;
    await broker.subscribeBatch('t', () => {
      calls += 1;
      if (calls === 2) throw new Error('chunk two failed');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Chunk one resolved and committed its last offset ('99'); chunk two threw,
    // so it and chunk three were never resolved and stay uncommitted.
    const consumer = consumerOf(factory);
    expect(consumer.committedOffsets).toEqual(['99']);
    expect(calls).toBe(2);
    await broker.disconnect();
  });

  it('acks every message of a resolved batch', async () => {
    const factory = new FakeKafkaFactory({
      seededMessages: seeded(3),
    });
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    await broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(received.map((item) => item.message)).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    // The whole page resolved: its last offset committed (offset + 1 semantics
    // live in kafkajs; the fake records the resolved offset itself).
    expect(consumerOf(factory).committedOffsets).toEqual(['2']);
    await broker.disconnect();
  });

  it('hands each message the partition:offset identity and the record metadata', async () => {
    const factory = new FakeKafkaFactory({
      seededMessages: [
        {
          topic: 't',
          value: '{"n":7}',
          partition: 0,
          offset: '41',
          timestamp: '1700000000000',
          headers: { 'x-app': 'fake' },
        },
      ],
    });
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    await broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(received).toHaveLength(1);
    expect(received[0]?.message).toEqual({ n: 7 });
    expect(received[0]?.metadata.topic).toBe('t');
    expect(received[0]?.metadata.messageId).toBe('0:41');
    expect(received[0]?.metadata.timestamp).toEqual(new Date(1700000000000));
    expect(received[0]?.metadata.headers).toEqual({ 'x-app': 'fake' });
    await broker.disconnect();
  });

  it('an undecodable record fails the page: logged, rethrown, never committed', async () => {
    const errors: string[] = [];
    const factory = new FakeKafkaFactory({
      seededMessages: [
        {
          topic: 't',
          value: 'not-json',
          partition: 0,
          offset: '7',
          timestamp: '1700000000000',
          headers: {},
        },
      ],
    });
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
      logger: { error: (message: string) => errors.push(message) },
    });
    await broker.connect();
    let calls = 0;
    await broker.subscribeBatch('t', () => {
      calls += 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The handler never ran: the whole page failed deserialization, which is
    // a delivery-level failure — nothing committed, the page redelivers.
    expect(calls).toBe(0);
    expect(consumerOf(factory).committedOffsets).toEqual([]);
    expect(errors.some((message) => message.includes('Kafka batch handler failed'))).toBe(true);
    await broker.disconnect();
  });

  it('a released consumer handles nothing: the page is left uncommitted', async () => {
    const factory = new FakeKafkaFactory();
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    await broker.connect();
    let calls = 0;
    const subscription = await broker.subscribeBatch('t', () => {
      calls += 1;
    });
    const consumer = consumerOf(factory);
    await subscription.unsubscribe();

    // The consumer was released; a late page finds it stopped and is never
    // handled, so nothing commits and the handler does not run.
    await consumer.deliverBatch('t', [new FakeKafkaMessage('{"n":1}', '0', '0', {})]);
    expect(calls).toBe(0);
    expect(consumer.committedOffsets).toEqual([]);
    await broker.disconnect();
  });

  it('a consumer released mid-page commits only the chunks it handed over', async () => {
    const factory = new FakeKafkaFactory({ seededMessages: seeded(250) });
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    await broker.connect();
    const gate = Promise.withResolvers<void>();
    const batches: number[] = [];
    const subscription = await broker.subscribeBatch('t', async (messages) => {
      batches.push(messages.length);
      if (batches.length === 1) await gate.promise;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // `unsubscribe` lands while chunk one's handler runs, then chunk one
    // resolves: chunks two and three were never handed over, so a normal
    // return (kafkajs auto-resolving the page's last offset, '249') would
    // commit them unprocessed. Only chunk one's '99' commits.
    const unsubscribing = subscription.unsubscribe();
    gate.resolve();
    await unsubscribing;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(batches).toEqual([100]);
    expect(consumerOf(factory).committedOffsets).toEqual(['99']);
    await broker.disconnect();
  });

  it('refuses out-of-range batch bounds before anything subscribes', async () => {
    const factory = new FakeKafkaFactory();
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    await broker.connect();

    await expect(broker.subscribeBatch('t', () => {}, { maxSize: 0 })).rejects.toThrow(RangeError);
    await expect(broker.subscribeBatch('t', () => {}, { maxWaitMs: 0 })).rejects.toThrow(
      RangeError,
    );
    // Nothing subscribed: no consumer was created.
    expect(factory.groupIds).toEqual([]);
    await broker.disconnect();
  });

  it('captures the start watermark and seeks uncommitted partitions on the first join (V10-5)', async () => {
    const factory = new FakeKafkaFactory();
    const admin = new FakeKafkaAdmin();
    admin.offsets[0]!.partitions = [{ partition: 0, offset: '-1' }];
    admin.watermarks = [{ partition: 0, offset: '42', high: '42', low: '0' }];
    vi.spyOn(factory, 'admin').mockReturnValue(admin);
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    try {
      await broker.connect();
      await broker.subscribeBatch('orders', () => {}, { queue: 'workers' });
      const consumer = factory.consumer({ groupId: 'workers' });
      // The first join must seek the still-uncommitted partition back to the
      // captured watermark ('42'), so records published between subscribing
      // and the join are replayed instead of skipped. Pre-fix the batch arm
      // installed no join handler, so this list is empty.
      await consumer.join({ orders: [0] });
      expect(
        consumer.calls.filter((call) => call.method === 'seek').map((call) => call.args[0]),
      ).toEqual([{ topic: 'orders', partition: 0, offset: '42' }]);
    } finally {
      await broker.disconnect();
    }
  });

  it('handles a page fetched during the first-join decision only after the rewind, committing nothing past the start first', async () => {
    const factory = new FakeKafkaFactory();
    const admin = new FakeKafkaAdmin();
    vi.spyOn(factory, 'admin').mockReturnValue(admin);
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    const seen: string[] = [];
    try {
      await broker.connect();
      await broker.subscribeBatch(
        'orders',
        (messages) => {
          for (const message of messages) seen.push(message.metadata.messageId ?? 'none');
        },
        { queue: 'workers' },
      );
      const consumer = factory.consumer({ groupId: 'workers' });
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof admin.fetchOffsets>>>();
      vi.spyOn(admin, 'fetchOffsets').mockReturnValueOnce(pending.promise);
      const join = consumer.join({ orders: [0] });
      // A page fetched BEFORE the first-join decision completes waits for it.
      const early = consumer.deliverBatch('orders', [
        new FakeKafkaMessage('{"n":2}', '2', '1000', {}),
        new FakeKafkaMessage('{"n":3}', '3', '1000', {}),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seen).toEqual([]);
      pending.resolve([{ topic: 'orders', partitions: [{ partition: 0, offset: '-1' }] }]);
      await join;
      await early;
      // The seek back to the captured watermark ('0') makes that page stale:
      // it returns unresolved, so nothing is committed past '0' before the
      // queued seek takes effect, and a consumer stopped here loses nothing.
      expect(seen).toEqual([]);
      expect(consumer.committedOffsets).toEqual([]);
      for (const offset of ['0', '1', '2', '3', '4'])
        await consumer.deliverBatch('orders', [new FakeKafkaMessage('{}', offset, '1000', {})]);
      expect(seen).toEqual(['0:0', '0:1', '0:2', '0:3', '0:4']);
      expect(consumer.committedOffsets).toEqual(['0', '1', '2', '3', '4']);
    } finally {
      await broker.disconnect();
    }
  });

  it('an unsubscribe while a page waits for the first-join decision handles and commits nothing', async () => {
    const factory = new FakeKafkaFactory();
    const admin = new FakeKafkaAdmin();
    vi.spyOn(factory, 'admin').mockReturnValue(admin);
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), {
      client: factory,
    });
    const handler = vi.fn();
    try {
      await broker.connect();
      const subscription = await broker.subscribeBatch('orders', handler, { queue: 'workers' });
      const consumer = factory.consumer({ groupId: 'workers' });
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof admin.fetchOffsets>>>();
      vi.spyOn(admin, 'fetchOffsets').mockReturnValueOnce(pending.promise);
      const join = consumer.join({ orders: [0] });
      const page = consumer.deliverBatch('orders', [new FakeKafkaMessage('{}', '2', '1000', {})]);
      await subscription.unsubscribe();
      pending.resolve([{ topic: 'orders', partitions: [{ partition: 0, offset: '-1' }] }]);
      await join;
      await page;
      expect(handler).not.toHaveBeenCalled();
      expect(consumer.committedOffsets).toEqual([]);
    } finally {
      await broker.disconnect();
    }
  });

  it('a batch subscribe on a disconnected broker refuses with the named error (gate 6)', async () => {
    const factory = new FakeKafkaFactory();
    const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), { client: factory });
    // Never connected: #factory is null, so subscribeBatch refuses at once and
    // no consumer group is created.
    await expect(broker.subscribeBatch('orders', () => {})).rejects.toThrow(/not connected/u);
    expect(factory.groupIds).toEqual([]);
  });
});
