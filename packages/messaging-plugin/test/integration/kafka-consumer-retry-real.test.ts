/** Failing, slow and unreadable messages on a real Kafka broker (`KAFKA_BROKERS`). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Admin, CompressionTypes, Kafka } from 'kafkajs';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { JsonSerializer, KafkaBroker } from '../../src/index.ts';
import type { KafkaOptions } from '../../src/index.ts';
import { untilReal } from '../fixtures/real-fan-out.ts';
import { createServedTopics } from '../fixtures/kafka-topics.ts';

const endpoints = process.env['KAFKA_BROKERS'];
const TIMEOUT = 90_000;

describe('a Kafka subscription on a real broker', { skip: endpoints === undefined }, () => {
  const brokers = (endpoints ?? '').split(',');
  let kafka: Kafka;
  let admin: Admin;
  let topic: string;
  let broker: KafkaBroker | undefined;
  const log: string[] = [];

  beforeAll(async () => {
    const { Kafka: Client, logLevel } = await import('kafkajs');
    kafka = new Client({ brokers, clientId: 'retry-real', logLevel: logLevel.NOTHING });
    admin = kafka.admin();
    await admin.connect();
  });
  afterAll(() => admin.disconnect());
  beforeEach(() => {
    topic = `retry.${crypto.randomUUID()}`;
    log.length = 0;
  });
  afterEach(async () => {
    await broker?.disconnect();
    const mine = (await admin.listTopics()).filter((name) => name.startsWith(topic));
    if (mine.length > 0) await admin.deleteTopics({ topics: mine });
  });

  /** The dead-letter topic is left to the server, which creates topics on first use. */
  async function start(numPartitions: number, options: KafkaOptions = {}): Promise<KafkaBroker> {
    await createServedTopics(admin, [{ topic, numPartitions }]);
    const line = (text: string): void => void log.push(text);
    broker = new KafkaBroker(createNodeRuntimeServices(), new JsonSerializer(), {
      brokers,
      consumerRetry: { maxAttempts: 3, delaysMs: [200] },
      logger: { error: line, warn: line },
      ...options,
    });
    await broker.connect();
    return broker;
  }
  const deadLettered = (): number => log.filter((text) => text.includes('dead-lettered')).length;
  const produce = async (
    messages: { value: string; partition?: number; headers?: Record<string, string> }[],
    compression?: CompressionTypes,
  ): Promise<void> => {
    const producer = kafka.producer();
    await producer.connect();
    await producer.send({ topic, messages, ...(compression === undefined ? {} : { compression }) });
    await producer.disconnect();
  };

  it(
    'dead-letters a message that always fails, and one that cannot be read, and goes on',
    { timeout: TIMEOUT },
    async () => {
      const seen: number[] = [];
      const running = await start(1);
      await running.subscribe<number>(
        topic,
        (n) => {
          seen.push(n);
          if (n === 1) throw new TypeError('always');
        },
        { queue: 'workers' },
      );
      await produce([
        { value: '1', headers: { h: 'x' } },
        { value: '{unreadable' },
        { value: '2' },
      ]);
      await untilReal(() => seen.includes(2), 60_000);
      expect(seen).toEqual([1, 1, 1, 2]);
      expect(deadLettered()).toBe(2);
      const offsets = await admin.fetchTopicOffsets(`${topic}.dead.workers`);
      expect(offsets.map(({ high }) => high)).toEqual(['2']);
    },
  );

  it(
    'dead-letters a message of the largest size the topic takes, and goes on',
    { timeout: TIMEOUT },
    async () => {
      const seen: number[] = [];
      const running = await start(1, { consumerRetry: { maxAttempts: 1, delaysMs: [200] } });
      await running.subscribe<number | string>(
        topic,
        (message) => {
          if (typeof message === 'string') throw new Error('always');
          seen.push(message);
        },
        { queue: 'workers' },
      );
      // Kafka's default `max.message.bytes` is 1,048,588 with the batch around the message.
      const LIMIT = 1_048_588;
      const BATCH = 61;
      const RECORD = 11;
      await produce([{ value: JSON.stringify('x'.repeat(LIMIT - BATCH - RECORD - 2)) }]);
      // The limit counts the compressed size, so a compressed message may be larger.
      const { CompressionTypes: Types } = await import('kafkajs');
      await produce([{ value: JSON.stringify('x'.repeat(3_000_000)) }], Types.GZIP);
      await produce([{ value: '2' }]);
      await untilReal(() => seen.includes(2), 60_000);
      expect(deadLettered()).toBe(2);
      expect(log.filter((line) => line.includes('lacks headers'))).toHaveLength(1);
      const offsets = await admin.fetchTopicOffsets(`${topic}.dead.workers`);
      expect(offsets.map(({ high }) => high)).toEqual(['2']);
    },
  );

  it(
    'keeps the other partitions going while one waits for a retry',
    { timeout: TIMEOUT },
    async () => {
      const seen: number[] = [];
      const running = await start(2, { consumerRetry: { delaysMs: [60_000] } });
      await running.subscribe<number>(
        topic,
        (n) => {
          seen.push(n);
          if (n === 0) throw new Error('later');
        },
        { queue: 'workers' },
      );
      await produce([
        { value: '0', partition: 0 },
        { value: '10', partition: 0 },
        ...[1, 2, 3].map((n) => ({ value: String(n), partition: 1 })),
      ]);
      await untilReal(() => seen.length === 4, 60_000);
      expect(seen.filter((n) => n !== 0)).toEqual([1, 2, 3]);
    },
  );

  it('runs a handler slower than the session timeout once', { timeout: TIMEOUT }, async () => {
    let started = 0;
    let ended = 0;
    const running = await start(1);
    await running.subscribe(
      topic,
      async () => {
        started++;
        await new Promise((resolve) => setTimeout(resolve, 40_000));
        ended++;
      },
      { queue: 'workers' },
    );
    await produce([{ value: '1' }]);
    await untilReal(() => ended === 1, 80_000);
    const committed = async (): Promise<string | undefined> => {
      const [offsets] = await admin.fetchOffsets({ groupId: 'workers', topics: [topic] });
      return offsets?.partitions[0]?.offset;
    };
    await untilReal(async () => (await committed()) === '1');
    expect(started).toBe(1);
  });
});
