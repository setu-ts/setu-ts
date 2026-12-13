/**
 * A shared channel the RabbitMQ server closes, against a REAL broker.
 *
 * Guarded by `RABBITMQ_URL`; skipped when absent. A refused declaration
 * (`406 PRECONDITION-FAILED`, here a queue that already exists with other
 * arguments) makes the server close the channel the declaration ran on. Only
 * a real server settles that the broker then recovers: a fresh shared channel
 * carries publishes again, and a consumer subscribed before the close
 * receives again.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { MessageMetadata } from '@setu-ts/common';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const url = process.env['RABBITMQ_URL'];

async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('RabbitMqBroker shared channel closed by the server', { skip: url === undefined }, () => {
  it(
    'recovers: publishes succeed again and an existing consumer receives again',
    {
      timeout: 60000,
    },
    async () => {
      if (url === undefined) throw new Error('Backend guard failed');
      const suffix = crypto.randomUUID();
      const conflicting = `channel-close-conflict-${suffix}`;
      const group = `channel-close-group-${suffix}`;
      const amqp = await import('amqplib');
      const admin = await amqp.connect(url);
      const adminChannel = await admin.createChannel();
      // A queue the broker's own declaration will not match.
      await adminChannel.assertQueue(conflicting, {
        durable: true,
        arguments: { 'x-max-length': 5 },
      });
      const logs: string[] = [];
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        url,
        exchangeName: `channel-close-${suffix}`,
        logger: { error: (message) => logs.push(message) },
        // No retry topology: the cleanup then deletes everything the test creates.
        consumerRetry: false,
      });
      try {
        await broker.connect();
        const received: number[] = [];
        await broker.subscribe(
          'channel.close',
          (message: unknown, _meta: MessageMetadata) => {
            received.push((message as { n: number }).n);
          },
          { queue: group },
        );
        await broker.publish('channel.close', { n: 1 });
        await until(() => received.includes(1), 10000);

        // The refused declaration closes the shared channel server-side.
        await expect(
          broker.subscribe('channel.close', () => {}, { queue: conflicting }),
        ).rejects.toThrow(/PRECONDITION/);

        // Recovery replaces the channel; publishing works again and the
        // consumer subscribed before the close receives again.
        let published = false;
        const deadline = performance.now() + 20000;
        while (!published) {
          try {
            await broker.publish('channel.close', { n: 2 });
            published = true;
          } catch (error) {
            if (performance.now() > deadline) throw error;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
        await until(() => received.includes(2), 20000);
        expect(logs.some((line) => line.startsWith('RabbitMQ channel error:'))).toBe(true);
      } finally {
        await broker.disconnect();
        await adminChannel.deleteQueue(conflicting).catch(() => undefined);
        await adminChannel.deleteQueue(group).catch(() => undefined);
        await adminChannel.deleteExchange(`channel-close-${suffix}`).catch(() => undefined);
        await admin.close();
      }
    },
  );

  it(
    'a refused batch subscription rejects alone: an existing consumer is not replayed',
    { timeout: 60000 },
    async () => {
      if (url === undefined) throw new Error('Backend guard failed');
      const suffix = crypto.randomUUID();
      const conflicting = `batch-refused-conflict-${suffix}`;
      const group = `batch-refused-group-${suffix}`;
      const amqp = await import('amqplib');
      const admin = await amqp.connect(url);
      const adminChannel = await admin.createChannel();
      await adminChannel.assertQueue(conflicting, {
        durable: true,
        arguments: { 'x-max-length': 5 },
      });
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        url,
        exchangeName: `batch-refused-${suffix}`,
        // No retry topology: this test then creates only what it deletes.
        consumerRetry: false,
        logger: { error: () => {} },
      });
      try {
        await broker.connect();
        const received: number[] = [];
        // The first message stays unacked until the refusal is over: a
        // broker-wide recovery would return it to the queue and deliver it
        // again to the replayed consumer.
        const held = Promise.withResolvers<void>();
        await broker.subscribe(
          'batch.refused',
          async (message: unknown, _meta: MessageMetadata) => {
            const n = (message as { n: number }).n;
            received.push(n);
            if (n === 1) await held.promise;
          },
          { queue: group },
        );
        await broker.publish('batch.refused', { n: 1 });
        await until(() => received.includes(1), 10000);

        await expect(
          broker.subscribeBatch('batch.refused', () => {}, { queue: conflicting }),
        ).rejects.toThrow(/PRECONDITION/);
        expect(await broker.isHealthy()).toBe(true);
        held.resolve();

        await broker.publish('batch.refused', { n: 2 });
        await until(() => received.includes(2), 10000);
        // Long enough for a recovery's redelivery to have arrived.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(received).toEqual([1, 2]);
        expect(await broker.isHealthy()).toBe(true);
      } finally {
        await broker.disconnect();
        await adminChannel.deleteQueue(conflicting).catch(() => undefined);
        await adminChannel.deleteQueue(group).catch(() => undefined);
        await adminChannel.deleteExchange(`batch-refused-${suffix}`).catch(() => undefined);
        await admin.close();
      }
    },
  );
});
