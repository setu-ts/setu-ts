/**
 * Idle subscriptions must not slow a publisher down (real Redis, `REDIS_URL`).
 *
 * Every subscription waits for messages with a blocking read, and Redis serves
 * a connection's commands one after another: while the reads shared the
 * publisher's connection, four idle subscriptions held each publish for up to
 * four block times.
 *
 * @module
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { createClient } from 'redis';
import { fromNodeRedis } from '@setu-ts/common';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import type { RedisStreamsOptions } from '../../src/interfaces/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { untilReal } from '../fixtures/real-fan-out.ts';

const url = process.env['REDIS_URL'];
const IDLE = 4;

const CLIENTS: Record<string, () => RedisStreamsOptions> = {
  'the built ioredis client': () => ({ url: url! }),
  'an injected ioredis client that queues nothing while offline': () => ({
    client: new Redis(url!, {
      enableOfflineQueue: false,
      lazyConnect: true,
    }) as unknown as NonNullable<RedisStreamsOptions['client']>,
  }),
  'a node-redis client': () => ({ client: fromNodeRedis(createClient({ url: url! })) }),
  'a node-redis factory': () => ({ client: fromNodeRedis(() => createClient({ url: url! })) }),
};

describe('Redis Streams with idle subscriptions', { skip: url === undefined }, () => {
  it.each(Object.keys(CLIENTS))(
    'keeps up with 1000 messages a second: %s',
    async (name) => {
      const run = randomUUID();
      const topic = `throughput-${run}`;
      const failures: string[] = [];
      const broker = new RedisStreamsBroker(
        { ...createFakeRuntime(), hrtime: () => performance.now(), uuid: () => randomUUID() },
        new JsonSerializer(),
        {
          ...CLIENTS[name]!(),
          defaultQueue: run,
          logger: { error: (message) => void failures.push(message) },
        },
      );
      await broker.connect();
      const cleanup = new Redis(url!);
      try {
        const latencies: number[] = [];
        for (let n = 0; n < IDLE; n++) await broker.subscribe(`${topic}-idle-${n}`, () => {});
        await broker.subscribe<number>(topic, (sentAt) => {
          latencies.push(performance.now() - sentAt);
        });
        await new Promise((resolve) => setTimeout(resolve, 300));

        // Eight a second: the rate at which each publish used to meet a read. Ten
        // of them, so the p90 below allows one outlier and no more.
        const slow: number[] = [];
        for (let n = 0; n < 10; n++) {
          const started = performance.now();
          await broker.publish(topic, started);
          slow.push(performance.now() - started);
          await new Promise((resolve) => setTimeout(resolve, 125));
        }
        await untilReal(() => latencies.length === 10, 5000);
        const p90 = (values: number[]): number =>
          [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.9) - 1]!;
        expect(p90(slow)).toBeLessThan(20);
        expect(p90(latencies)).toBeLessThan(20);

        const started = performance.now();
        const sends: Promise<void>[] = [];
        while (sends.length < 2000) {
          const due = Math.min(2000, Math.floor(performance.now() - started));
          while (sends.length < due) sends.push(broker.publish(topic, performance.now()));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        await Promise.all(sends);
        await untilReal(() => latencies.length === 2010, 5000);

        // Two seconds of sending; a backlog would still be draining after it.
        expect(performance.now() - started).toBeLessThan(4000);
        expect(failures).toEqual([]);
      } finally {
        await broker.disconnect();
        const keys = await cleanup.keys(`throughput-${run}*`);
        if (keys.length > 0) await cleanup.del(...keys);
        cleanup.disconnect();
      }
    },
    30_000,
  );
});
