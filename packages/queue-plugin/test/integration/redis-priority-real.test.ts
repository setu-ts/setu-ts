/**
 * Plan M149 D4 — priorities against live Redis: due jobs run highest priority
 * first; a delayed high-priority job waits its delay and then beats lower
 * priorities once due; and a retried job returns to its own level.
 *
 * Guarded on `REDIS_URL` through `skip`, so an absent backend reports the
 * suite skipped rather than passed.
 */
import { describe, expect, it } from 'vitest';

import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { REDIS_CLIENTS, redisOptions } from '../../../common/test/fixtures/redis-clients.ts';
import type { IJob, IRuntimeServices } from '@setu-ts/common';

function realRuntime(): IRuntimeServices {
  return {
    platform: () => 'node',
    version: () => process.version,
    hostname: () => 'test',
    now: () => Date.now(),
    hrtime: () => Number(process.hrtime.bigint() / 1_000_000n),
    uuid: () => crypto.randomUUID(),
    randomBytes: (length: number) => crypto.getRandomValues(new Uint8Array(length)),
    get subtle(): SubtleCrypto {
      return crypto.subtle;
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms) as never,
    clearTimeout: (handle) => clearTimeout(handle as never),
    setInterval: (fn, ms) => setInterval(fn, ms) as never,
    clearInterval: (handle) => clearInterval(handle as never),
    env: process.env as Readonly<Record<string, string | undefined>>,
    exit: (code?: number) => process.exit(code),
  } as IRuntimeServices;
}

/** Waits until `done()` is true, bounded, for real-backend cadences. */
async function until(done: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const url = process.env['REDIS_URL'];

  describe('priorities against live Redis', { skip: url === undefined }, () => {
    it('leases the highest priority level first, and depths sums the levels', async () => {
      const name = `m149-prio:${crypto.randomUUID()}`;
      const queue = new RedisQueue(redisOptions(redisVariant, url!));
      const { Redis } = await import('ioredis');
      const inspect = new Redis(url!);
      try {
        await queue.connect();
        await queue.enqueue({
          id: 'p0',
          name,
          data: {},
          attempts: 1,
          maxAttempts: 3,
          availableAtMs: 0,
        });
        await queue.enqueue({
          id: 'p9',
          name,
          data: {},
          attempts: 1,
          maxAttempts: 3,
          availableAtMs: 0,
          priority: 9,
        });
        // The level sets are separate keys, both under the name's prefix.
        expect(await inspect.zcard(`queue:${name}:ready`)).toBe(1);
        expect(await inspect.zcard(`queue:${name}:ready:9`)).toBe(1);
        expect((await queue.depths!(name)).ready).toBe(2);

        const reserved = await queue.reserve(name, 1, 100);
        expect(reserved.map((job) => job.id)).toEqual(['p9']);
        expect((await queue.depths!(name)).ready).toBe(1);
      } finally {
        await queue.disconnect().catch(() => undefined);
        await inspect
          .keys(`queue:${name}:*`)
          .then((keys) => {
            if (keys.length > 0) return inspect.del(...keys);
            return undefined;
          })
          .catch(() => undefined);
        inspect.disconnect();
      }
    }, 15_000);

    it(
      'runs due jobs in the order 9, 5, 0 from one processor with concurrency 1',
      { timeout: 20_000 },
      async () => {
        const name = `m149-order:${crypto.randomUUID()}`;
        const queue = new RedisQueue(redisOptions(redisVariant, url!));
        const service = new QueueService(queue, realRuntime(), { pollIntervalMs: 50 });
        const inspect = new (await import('ioredis')).Redis(url!);
        const seen: string[] = [];
        const errors: string[] = [];
        try {
          // Enqueue BEFORE any processor runs: three due jobs, priority 0–9.
          await service.connect();
          await service.add(name, { tag: 'p0' }, { priority: 0 });
          await service.add(name, { tag: 'p5' }, { priority: 5 });
          await service.add(name, { tag: 'p9' }, { priority: 9 });
          expect(await inspect.zcard(`queue:${name}:ready`)).toBe(1);
          expect(await inspect.zcard(`queue:${name}:ready:5`)).toBe(1);
          expect(await inspect.zcard(`queue:${name}:ready:9`)).toBe(1);

          service.process(
            name,
            (job: IJob<{ tag: string }>) => {
              seen.push(job.data.tag);
              return Promise.resolve();
            },
            { concurrency: 1 },
          );
          await until(() => seen.length >= 3, 10_000);
          expect(errors).toEqual([]);
          expect(seen).toEqual(['p9', 'p5', 'p0']);
        } finally {
          await service.disconnect().catch(() => undefined);
          await inspect
            .keys(`queue:${name}:*`)
            .then((keys) => {
              if (keys.length > 0) return inspect.del(...keys);
              return undefined;
            })
            .catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'a delayed priority-9 job waits, then beats a priority-0 job enqueued after it once both are due',
      { timeout: 30_000 },
      async () => {
        const name = `m149-delay:${crypto.randomUUID()}`;
        const queue = new RedisQueue(redisOptions(redisVariant, url!));
        const service = new QueueService(queue, realRuntime(), { pollIntervalMs: 50 });
        const inspect = new (await import('ioredis')).Redis(url!);
        const seen: string[] = [];
        try {
          await service.connect();
          // The delayed high-priority job is enqueued FIRST.
          await service.add(name, { tag: 'p9-delayed' }, { priority: 9, delayMs: 1_500 });
          // An immediate priority-0 job: it must run while the p9 waits.
          await service.add(name, { tag: 'p0-immediate' }, { priority: 0 });
          // A priority-0 job enqueued AFTER the p9, with the SAME delay: once
          // both are due, the level-9 reserve must win.
          await service.add(name, { tag: 'p0-later' }, { priority: 0, delayMs: 1_500 });
          service.process(
            name,
            (job: IJob<{ tag: string }>) => {
              seen.push(job.data.tag);
              return Promise.resolve();
            },
            { concurrency: 1 },
          );
          await until(() => seen.length >= 1, 10_000);
          expect(seen).toEqual(['p0-immediate']);

          // Once the p9 is due it must run before the later-enqueued p0 job.
          await until(() => seen.length >= 3, 15_000);
          expect(seen).toEqual(['p0-immediate', 'p9-delayed', 'p0-later']);
        } finally {
          await service.disconnect().catch(() => undefined);
          await inspect
            .keys(`queue:${name}:*`)
            .then((keys) => {
              if (keys.length > 0) return inspect.del(...keys);
              return undefined;
            })
            .catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it('a failed and retried priority-9 job returns to level 9', { timeout: 20_000 }, async () => {
      const name = `m149-retry:${crypto.randomUUID()}`;
      const queue = new RedisQueue(redisOptions(redisVariant, url!));
      const inspect = new (await import('ioredis')).Redis(url!);
      try {
        await queue.connect();
        // The job fails its first attempt and is requeued with backoff: the
        // requeue must land it back in its OWN priority level.
        await queue.enqueue({
          id: 'retry9',
          name,
          data: {},
          attempts: 1,
          maxAttempts: 3,
          availableAtMs: 0,
          priority: 9,
        });
        const [leased] = await queue.reserve(name, 1, Date.now());
        expect(leased!.priority).toBe(9);
        const backoffMs = 1_200;
        await queue.requeue(name, leased!.id, Date.now() + backoffMs, 2, leased!.claimToken);
        expect(await inspect.zcard(`queue:${name}:ready:9`)).toBe(1);
        expect(await inspect.zcard(`queue:${name}:ready`)).toBe(0);

        // The redelivery comes from level 9 and carries the job's priority.
        await new Promise((resolve) => setTimeout(resolve, backoffMs + 200));
        const again = await queue.reserve(name, 1, Date.now());
        expect(again.map((job) => job.id)).toEqual(['retry9']);
        expect(again[0]!.priority).toBe(9);
        expect(again[0]!.attempts).toBe(2);
      } finally {
        await queue.disconnect().catch(() => undefined);
        await inspect
          .keys(`queue:${name}:*`)
          .then((keys) => {
            if (keys.length > 0) return inspect.del(...keys);
            return undefined;
          })
          .catch(() => undefined);
        inspect.disconnect();
      }
    });
  });
});
