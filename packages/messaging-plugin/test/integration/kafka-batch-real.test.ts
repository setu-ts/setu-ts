/**
 * M149 D8 — Kafka `subscribeBatch` against a REAL broker.
 *
 * Guarded by `KAFKA_BROKERS`; skipped when absent. What only a real server can
 * settle: that kafkajs `eachBatch` delivers the stream end to end in pages the
 * adapter splits to at most `maxSize`, with every published message accounted
 * for. A thrown batch's redelivery is asserted in the unit suite — on Kafka it
 * travels through the consumer crash-and-restart of the unresolved chunk, which
 * this delivery-only probe deliberately does not depend on.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { KafkaBroker } from '../../src/brokers/kafka-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { realFanOutEnabled, realFanOutPair, untilReal } from '../fixtures/real-fan-out.ts';

describe('Kafka batch consumption on a real backend', { skip: !realFanOutEnabled('kafka') }, () => {
  it('delivers a real batch across maxSize', { timeout: 120000 }, async () => {
    const h = await realFanOutPair('kafka');
    try {
      const broker = h.brokers[0];
      const sizes: number[] = [];
      // Every first-party broker implements subscribeBatch; the public
      // IMessageBroker keeps it optional, so it is narrowed once here.
      if (broker.subscribeBatch === undefined) {
        throw new Error('the Kafka broker does not implement subscribeBatch');
      }
      await broker.subscribeBatch<number>(
        h.topic,
        (batch) => {
          sizes.push(batch.length);
        },
        { maxSize: 5 },
      );
      for (let n = 0; n < 8; n++) await broker.publish(h.topic, n);
      await untilReal(() => sizes.reduce((total, size) => total + size, 0) >= 8, 60000);

      // No page exceeds maxSize, and every published message arrived exactly
      // once: nothing throws here, so nothing redelivers.
      expect(sizes.every((size) => size > 0 && size <= 5)).toBe(true);
      expect(sizes.reduce((total, size) => total + size, 0)).toBe(8);
    } finally {
      await h.close();
    }
  });

  it(
    'delivers records published before a new group’s first join (V10-5)',
    { timeout: 120000 },
    async () => {
      const { Kafka, logLevel } = await import('kafkajs');
      const endpoints = (process.env['KAFKA_BROKERS'] ?? '').split(',');
      const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 10);
      const topic = `m149batch.join.${suffix}`;
      const group = `m149batch.join.${suffix}`;
      const kafka = new Kafka({
        brokers: endpoints,
        clientId: 'm149-batch-join',
        logLevel: logLevel.NOTHING,
      });
      const admin = kafka.admin();
      const joinGate = Promise.withResolvers<void>();
      const received: string[] = [];
      let broker: KafkaBroker | undefined;
      try {
        await admin.connect();
        await admin.createTopics({
          topics: [{ topic, numPartitions: 1, replicationFactor: 1 }],
          waitForLeaders: true,
        });
        broker = new KafkaBroker(createNodeRuntimeServices(), new JsonSerializer(), {
          brokers: endpoints,
          defaultQueue: group,
          client: {
            producer: () => kafka.producer(),
            admin: () => kafka.admin(),
            consumer: (options) => {
              const consumer = kafka.consumer(options);
              const run = consumer.run.bind(consumer);
              // Hold the start of the real run so the publishes below land
              // strictly BEFORE the first group join — the V10-5 loss window.
              // Pre-fix the batch consumer never sought back, so those records
              // were skipped and this test times out.
              consumer.run = async (runOptions) => {
                await joinGate.promise;
                await run(runOptions);
              };
              return consumer;
            },
          },
        });
        await broker.connect();
        // subscribeBatch captures the start watermark (the empty topic's end),
        // then run() is held by the gate, so nothing has joined when we publish.
        await broker.subscribeBatch<{ id: string }>(
          topic,
          (messages) => {
            for (const message of messages) received.push(message.message.id);
          },
          { queue: group },
        );
        const expected = Array.from({ length: 6 }, (_, index) => `message-${index}`);
        for (const id of expected) await broker.publish(topic, { id });
        joinGate.resolve();
        await untilReal(() => expected.every((id) => received.includes(id)), 60000);
        expect(received.sort()).toEqual(expected);
      } finally {
        joinGate.resolve();
        await broker?.disconnect();
        await admin.disconnect();
      }
    },
  );

  it(
    'a consumer released mid-page leaves the chunks it never handed over uncommitted',
    { timeout: 120000 },
    async () => {
      const { Kafka, logLevel } = await import('kafkajs');
      const endpoints = (process.env['KAFKA_BROKERS'] ?? '').split(',');
      const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 10);
      const topic = `m149batch.release.${suffix}`;
      const group = `m149batch.release.${suffix}`;
      const kafka = new Kafka({
        brokers: endpoints,
        clientId: 'm149-batch-release',
        logLevel: logLevel.NOTHING,
      });
      const admin = kafka.admin();
      const joinGate = Promise.withResolvers<void>();
      const firstChunk = Promise.withResolvers<void>();
      const handlerGate = Promise.withResolvers<void>();
      const firstReceived: string[] = [];
      const secondReceived: string[] = [];
      const client = {
        producer: () => kafka.producer(),
        admin: () => kafka.admin(),
        consumer: (options: Parameters<typeof kafka.consumer>[0]) => {
          const consumer = kafka.consumer(options);
          const run = consumer.run.bind(consumer);
          // Hold the first run until every record is published, so the first
          // page carries more than one chunk.
          consumer.run = async (runOptions) => {
            await joinGate.promise;
            await run(runOptions);
          };
          return consumer;
        },
      };
      let first: KafkaBroker | undefined;
      let second: KafkaBroker | undefined;
      try {
        await admin.connect();
        await admin.createTopics({
          topics: [{ topic, numPartitions: 1, replicationFactor: 1 }],
          waitForLeaders: true,
        });
        first = new KafkaBroker(createNodeRuntimeServices(), new JsonSerializer(), {
          brokers: endpoints,
          defaultQueue: group,
          client,
        });
        await first.connect();
        const subscription = await first.subscribeBatch<{ id: string }>(
          topic,
          async (messages) => {
            for (const message of messages) firstReceived.push(message.message.id);
            firstChunk.resolve();
            await handlerGate.promise;
          },
          { queue: group, maxSize: 3 },
        );
        const expected = Array.from({ length: 12 }, (_, index) => `message-${index}`);
        for (const id of expected) await first.publish(topic, { id });
        joinGate.resolve();
        await firstChunk.promise;
        // Release the consumer while chunk one's handler still runs, then let
        // the handler finish. Pre-fix the page returned normally and kafkajs
        // auto-resolved its last offset, committing the records never handed
        // over, so the group's next member received nothing.
        const releasing = subscription.unsubscribe();
        handlerGate.resolve();
        await releasing;
        await first.disconnect();
        first = undefined;

        second = new KafkaBroker(createNodeRuntimeServices(), new JsonSerializer(), {
          brokers: endpoints,
          defaultQueue: group,
          client: {
            producer: () => kafka.producer(),
            admin: () => kafka.admin(),
            consumer: (options) => kafka.consumer(options),
          },
        });
        await second.connect();
        await second.subscribeBatch<{ id: string }>(
          topic,
          (messages) => {
            for (const message of messages) secondReceived.push(message.message.id);
          },
          { queue: group },
        );
        const unhandled = expected.filter((id) => !firstReceived.includes(id));
        expect(unhandled.length).toBeGreaterThan(0);
        await untilReal(() => unhandled.every((id) => secondReceived.includes(id)), 60000);
        expect(unhandled.every((id) => secondReceived.includes(id))).toBe(true);
      } finally {
        joinGate.resolve();
        firstChunk.resolve();
        handlerGate.resolve();
        await first?.disconnect();
        await second?.disconnect();
        await admin.disconnect();
      }
    },
  );
});
