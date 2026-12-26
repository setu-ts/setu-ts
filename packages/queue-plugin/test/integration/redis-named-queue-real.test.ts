/**
 * REAL Redis: two named queue instances over one server and one job name
 * each run only their own jobs, through the derived `queue@<name>:` keys.
 * Guarded with `skip` on `REDIS_URL`; every key under the two derived
 * prefixes is deleted, also when the test fails.
 */
import type { IQueue } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { describe, expect, it } from 'vitest';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';

const url = process.env['REDIS_URL'];

/** A plugin `name` that is a valid capability token segment and unique per run. */
function instanceName(): string {
  return `qa-${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
}

/** Polls until `predicate` holds or the budget elapses. */
async function waitFor(predicate: () => boolean, budgetMs = 10_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('REAL named queue prefixes (guarded)', () => {
  it(
    'two named queues with one job name each run only their own jobs',
    { skip: url === undefined, timeout: 30_000 },
    async () => {
      const nameA = instanceName();
      const nameB = instanceName();
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          QueuePlugin({ adapter: 'redis', url: url!, name: nameA, pollIntervalMs: 20 }),
          QueuePlugin({ adapter: 'redis', url: url!, name: nameB, pollIntervalMs: 20 }),
        ],
      });
      const ran: string[] = [];
      await app.start();
      try {
        const first = app.services.get<IQueue>(`queue.${nameA}`);
        const second = app.services.get<IQueue>(`queue.${nameB}`);
        expect(first).toBeDefined();
        expect(second).toBeDefined();
        first.process('work', (job) => {
          ran.push(`a:${(job.data as { readonly n: number }).n}`);
        });
        second.process('work', (job) => {
          ran.push(`b:${(job.data as { readonly n: number }).n}`);
        });
        await first.add('work', { n: 1 });
        await second.add('work', { n: 2 });
        await waitFor(() => ran.length >= 2);
        expect(ran.sort()).toEqual(['a:1', 'b:2']);
      } finally {
        await app.stop();
        // Delete every key under the two derived prefixes; nothing else.
        const { Redis } = await import('ioredis');
        const cleaner = new Redis(url!);
        try {
          for (const name of [nameA, nameB]) {
            const keys = await cleaner.keys(`queue@${name}:*`);
            if (keys.length > 0) await cleaner.del(...keys);
          }
        } finally {
          await cleaner.quit();
        }
      }
    },
  );
});
