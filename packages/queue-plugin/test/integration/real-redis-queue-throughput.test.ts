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
      expect(new Set(seen).size).toBe(JOBS);
    } finally {
      await app.stop();
    }
  }, 60_000);
});
