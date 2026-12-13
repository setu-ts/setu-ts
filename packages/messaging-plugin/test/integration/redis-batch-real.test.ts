/**
 * M149 D8 — Redis Streams `subscribeBatch` against a REAL broker.
 *
 * Guarded by `REDIS_URL`; skipped when absent. What only a real server can
 * settle: that `XREADGROUP COUNT` delivers the stream end to end in pages the
 * adapter splits to at most `maxSize`, with every published message accounted
 * for. A thrown batch's redelivery (the unresolved chunk staying pending until
 * reclaim) is asserted in the unit suite; this is the delivery-only probe.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { realFanOutEnabled, realFanOutPair, untilReal } from '../fixtures/real-fan-out.ts';

describe(
  'Redis Streams batch consumption on a real backend',
  { skip: !realFanOutEnabled('redis-streams') },
  () => {
    it('delivers a real batch across maxSize', { timeout: 120000 }, async () => {
      const h = await realFanOutPair('redis-streams');
      try {
        const broker = h.brokers[0];
        const sizes: number[] = [];
        // Every first-party broker implements subscribeBatch; the public
        // IMessageBroker keeps it optional, so it is narrowed once here.
        if (broker.subscribeBatch === undefined) {
          throw new Error('the Redis Streams broker does not implement subscribeBatch');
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
  },
);
