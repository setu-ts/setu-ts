/**
 * A message whose handler ended just before the broker disconnected is not delivered again, against
 * a REAL broker.
 *
 * Guarded by `RABBITMQ_URL`; skipped when absent. Only a real server settles it: RabbitMQ drops an
 * acknowledgement that the close of its connection follows at once.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const url = process.env['RABBITMQ_URL'];

describe('RabbitMqBroker stopping', { skip: url === undefined }, () => {
  it('keeps the acknowledgement of a handler that ended last', { timeout: 60000 }, async () => {
    if (url === undefined) throw new Error('Backend guard failed');
    const suffix = crypto.randomUUID();
    const queue = `stop-queue-${suffix}`;
    const exchangeName = `stop-${suffix}`;
    const create = (): RabbitMqBroker =>
      new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        url,
        exchangeName,
        consumerRetry: false,
      });
    const amqp = await import('amqplib');
    const admin = await amqp.connect(url);
    const channel = await admin.createChannel();
    try {
      const broker = create();
      await broker.connect();
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      await broker.subscribe(
        't',
        () => {
          started.resolve();
          return gate.promise;
        },
        { queue },
      );
      await broker.publish('t', { n: 1 });
      await started.promise;
      const closing = broker.disconnect();
      gate.resolve();
      await closing;

      // A returned message is at the head of the queue, before this one.
      const next = create();
      await next.connect();
      await next.publish('t', { n: 2 });
      const seen: unknown[] = [];
      const last = Promise.withResolvers<void>();
      await next.subscribe<{ n: number }>(
        't',
        ({ n }) => {
          seen.push(n);
          if (n === 2) last.resolve();
        },
        { queue },
      );
      await last.promise;
      await next.disconnect();
      expect(seen).toEqual([2]);
    } finally {
      await channel.deleteQueue(queue).catch(() => undefined);
      await channel.deleteExchange(exchangeName).catch(() => undefined);
      await admin.close();
    }
  });
});
