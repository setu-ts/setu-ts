/**
 * M149 D8 — RabbitMQ `subscribeBatch` against a REAL broker.
 *
 * Guarded by `RABBITMQ_URL`; skipped when absent. What only a real server can
 * settle: that AMQP's one-message-per-callback deliveries ACCUMULATE on the
 * dedicated channel and reach the handler end to end in pages the adapter
 * splits to at most `maxSize`, with every published message accounted for. A
 * thrown batch's disposition is asserted in the unit suite — with the fan-out
 * harness's `consumerRetry: false` a failure NACKs without requeue, so this is
 * the delivery-only probe.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { realFanOutEnabled, realFanOutPair, untilReal } from '../fixtures/real-fan-out.ts';

describe(
  'RabbitMQ batch consumption on a real backend',
  { skip: !realFanOutEnabled('rabbitmq') },
  () => {
    it('delivers a real batch across maxSize', { timeout: 120000 }, async () => {
      const h = await realFanOutPair('rabbitmq');
      try {
        const broker = h.brokers[0];
        const sizes: number[] = [];
        // Every first-party broker implements subscribeBatch; the public
        // IMessageBroker keeps it optional, so it is narrowed once here.
        if (broker.subscribeBatch === undefined) {
          throw new Error('the RabbitMQ broker does not implement subscribeBatch');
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
        // once: the trailing partial page waits out maxWaitMs, then settles.
        expect(sizes.every((size) => size > 0 && size <= 5)).toBe(true);
        expect(sizes.reduce((total, size) => total + size, 0)).toBe(8);
      } finally {
        await h.close();
      }
    });
  },
);
