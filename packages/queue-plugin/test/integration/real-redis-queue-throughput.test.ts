/**
 * A backlog on live Redis drains at the speed of its jobs, not one job per poll.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { IQueue } from '@setu-ts/common';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { REDIS_CLIENTS, redisOptions } from '../../../common/test/fixtures/redis-clients.ts';

const url = process.env['REDIS_URL'];
const JOBS = 200;

describe.each(REDIS_CLIENTS)('a %s backlog', { skip: url === undefined }, (variant) => {
  it('drains well inside the time one job per poll would take, in order', async () => {
    const name = `backlog:${crypto.randomUUID()}`;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'redis', ...redisOptions(variant, url!), pollIntervalMs: 250 }),
      ],
    });
    await app.start();
    try {
      const queue = app.services.get<IQueue>('queue');
      for (let n = 0; n < JOBS; n++) await queue.add(name, { n });
      const seen: number[] = [];
      const done = Promise.withResolvers<void>();
      const started = performance.now();
      queue.process<{ n: number }>(name, (job) => {
        if (seen.push(job.data.n) === JOBS) done.resolve();
      });
      await done.promise;
      // One job per 250 ms poll is 50 seconds.
      expect(performance.now() - started).toBeLessThan(5000);
      expect(seen).toEqual(Array.from({ length: JOBS }, (_, n) => n));
    } finally {
      await app.stop();
    }
  }, 60_000);

  it('keeps the order of jobs added, taken and retried in one millisecond', async () => {
    const name = `same-ms:${crypto.randomUUID()}`;
    // One millisecond that has passed on the server's clock, which decides
    // what is due.
    const nowMs = 1_700_000_000_000;
    const queue = new RedisQueue(redisOptions(variant, url!));
    await queue.connect();
    const { Redis } = await import('ioredis');
    const inspect = new Redis(url!);
    const serverNow = async (): Promise<number> => {
      const [seconds, micros] = await inspect.time();
      return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
    };
    try {
      const add = (n: number, priority?: number) =>
        queue.enqueue({
          id: crypto.randomUUID(),
          name,
          data: n,
          attempts: 1,
          maxAttempts: 3,
          availableAtMs: nowMs,
          ...(priority === undefined ? {} : { priority }),
        });
      for (let n = 0; n < 40; n++) await add(n);
      const first = await queue.reserve(name, 10, nowMs);
      expect(first.map((job) => job.data)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      // A retry in the same millisecond goes behind the jobs already waiting.
      await queue.requeue(name, first[0].id, nowMs, 2, first[0].claimToken);
      for (let n = 40; n < 60; n++) await add(n);
      await add(100, 9);
      await add(101, 9);
      const rest = await queue.reserve(name, 100, nowMs);
      expect(rest.map((job) => job.data)).toEqual([
        100,
        101,
        ...Array.from({ length: 30 }, (_, i) => i + 10),
        0,
        ...Array.from({ length: 20 }, (_, i) => i + 40),
      ]);
      // A job is not handed over before its own millisecond: reserved without a
      // pause between the calls, it arrives when the server's clock reads it.
      const dueMs = (await serverNow()) + 200;
      await queue.enqueue({
        id: 'later',
        name,
        data: 0,
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: dueMs,
      });
      const giveUpAt = Date.now() + 10_000;
      let later: readonly unknown[] = [];
      while (later.length === 0 && Date.now() < giveUpAt) {
        later = await queue.reserve(name, 1, nowMs);
      }
      expect(later).toHaveLength(1);
      // The lease of 30 seconds starts at the server's time of the reservation.
      const leasedUntil = Number(await inspect.zscore(`queue:${name}:processing`, 'later'));
      expect(leasedUntil - 30_000).toBeGreaterThanOrEqual(dueMs);
    } finally {
      const keys = await inspect.keys(`queue:${name}:*`);
      if (keys.length > 0) await inspect.del(...keys);
      inspect.disconnect();
      await queue.disconnect();
    }
  });
});
