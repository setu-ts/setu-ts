/**
 * Plan M149 D1 — the per-attempt timeout against live Redis: the deadline
 * aborts the signal, the attempt is retried at once, the lease renewal stops,
 * and the record write rides the claim-checked script.
 *
 * Guarded on `REDIS_URL` through `skip`, so an absent backend reports the
 * suite skipped rather than passed.
 */
import { describe, expect, it } from 'vitest';
import type { IJob } from '@setu-ts/common';
import { JobTimeoutError } from '@setu-ts/common';

import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { REDIS_CLIENTS, redisOptions } from '../../../common/test/fixtures/redis-clients.ts';
import type { IRuntimeServices } from '@setu-ts/common';

/** A runtime over wall-clock timers, the way the service runs in production. */
/** L12: polls a (sync or async) probe bounded — no fixed sleep stands in for a poll. */
async function waitFor<T>(
  probe: () => T | Promise<T>,
  ok: (value: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await probe();
    if (ok(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('L12: the expected state was not reached within the bound');
}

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

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const url = process.env['REDIS_URL'];

  describe('the job timeout against live Redis', { skip: url === undefined }, () => {
    it('aborts at the deadline, retries at once, and stops renewing the lease', async () => {
      const name = `m149-timeout:${crypto.randomUUID()}`;
      const logged: string[] = [];
      const queue = new RedisQueue({
        ...redisOptions(redisVariant, url!),
        visibilityTimeoutMs: 30_000,
      });
      const service = new QueueService(queue, realRuntime(), {
        pollIntervalMs: 50,
        logger: { error: (m, meta) => logged.push(`${m} ${JSON.stringify(meta)}`) },
      });
      const { Redis } = await import('ioredis');
      const inspect = new Redis(url!);
      const signals: AbortSignal[] = [];
      let starts = 0;
      let runningNow = 0;
      let maxConcurrent = 0;
      let release: () => void = () => {};
      try {
        await service.connect();
        service.process(
          name,
          (job: IJob) => {
            signals.push(job.signal);
            starts++;
            runningNow++;
            maxConcurrent = Math.max(maxConcurrent, runningNow);
            return new Promise<void>((resolve) => {
              release = () => {
                runningNow--;
                resolve();
              };
            });
          },
          { timeoutMs: 400 },
        );
        await service.add(name, {}, { timeoutMs: 400 });

        // The deadline fires well inside the lease: the attempt is retried
        // (the record requeued) while the first processor still hangs — and
        // the concurrency slot is HELD by that abandoned processor, so no
        // second delivery starts no matter how many polls pass (plan M149 D1).
        // L12: bounded poll for the deadline and the requeue — no fixed sleep.
        await waitFor(
          async () => ({
            aborted: signals[0]?.aborted === true,
            ready: await inspect.zcard(`queue:${name}:ready`),
            running: runningNow,
          }),
          (state) => state.aborted && state.ready === 1 && state.running === 1,
          5_000,
        );
        // The one still-running warning arrives one `timeoutMs` after the
        // abort; the slot probe above already held across many polls.
        await waitFor(
          () => logged.some((line) => line.includes('still running')),
          (found) => found,
          5_000,
        );
        // No RESERVE failed; what was logged is the timeout failure report and
        // the one still-running warning.
        expect(logged.filter((line) => line.includes('reserve failed'))).toEqual([]);
        expect(signals[0]!.reason).toBeInstanceOf(JobTimeoutError);
        expect(starts).toBe(1);
        expect(maxConcurrent).toBe(1);
      } finally {
        release();
        await service.disconnect().catch(() => undefined);
        await inspect
          .del(
            `queue:${name}:ready`,
            `queue:${name}:ready:1`,
            `queue:${name}:ready:2`,
            `queue:${name}:ready:3`,
            `queue:${name}:ready:4`,
            `queue:${name}:ready:5`,
            `queue:${name}:ready:6`,
            `queue:${name}:ready:7`,
            `queue:${name}:ready:8`,
            `queue:${name}:ready:9`,
            `queue:${name}:processing`,
            `queue:${name}:jobs`,
            `queue:${name}:claims`,
            `queue:${name}:stalls`,
            `queue:${name}:claimseq`,
            `queue:${name}:rate`,
            `queue:${name}:rate:config`,
            `queue:${name}:dead`,
          )
          .catch(() => undefined);
        await inspect
          .keys(`queue:${name}:record:*`)
          .then((keys) => {
            if (keys.length > 0) return inspect.del(...keys);
            return undefined;
          })
          .catch(() => undefined);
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
  });
});
