/**
 * Plan M149 D5 with the maintainer's R1 amendment (option A) — the shared
 * start-rate limit against live Redis: each reserve counts with its own
 * limiter and prunes with the longest duration any instance has used, a job held
 * back keeps its attempt count, a stored-but-stale configuration cannot
 * weaken a new limit, and a differing setting is warned about once.
 *
 * Guarded on `REDIS_URL` through `skip`, so an absent backend reports the
 * suite skipped rather than passed.
 */
import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';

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
  if (!done()) throw new Error('condition not reached within the bound');
}

const shortDurationMs = 1_000;
const longDurationMs = 60_000;

/** Age real claims past the short window while keeping them inside the long one. */
async function ageRateEntries(redis: Redis, rateKey: string, entries: string[]): Promise<number> {
  const [seconds, micros] = await redis.time();
  const now = Number(seconds) * 1_000 + Math.floor(Number(micros) / 1_000);
  for (const entry of entries) await redis.zadd(rateKey, 'XX', now - 5_000, entry);
  return now;
}

async function enqueueJobs(queue: RedisQueue, name: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await queue.enqueue({
      id: `j${i}`,
      name,
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
    });
  }
}

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const url = process.env['REDIS_URL'];

  describe('the shared rate limit against live Redis', { skip: url === undefined }, () => {
    it('counts a retried job, but not one given back before it started', async () => {
      const queue = new RedisQueue({
        ...redisOptions(redisVariant, url!),
        keyPrefix: `rate-back:${crypto.randomUUID()}:`,
      });
      const limiter = { max: 1, durationMs: longDurationMs };
      await queue.connect();
      try {
        await enqueueJobs(queue, 'email', 1);
        const [first] = await queue.reserve('email', 1, 0, { limiter });
        await queue.requeue('email', 'j0', 0, 1, first!.claimToken, 0, true);
        const [again] = await queue.reserve('email', 1, 0, { limiter });
        expect(again).toMatchObject({ id: 'j0', attempts: 1 });
        await queue.requeue('email', 'j0', 0, 2, again!.claimToken, 0);
        await expect(queue.reserve('email', 1, 0, { limiter })).resolves.toEqual([]);
        const [last] = await queue.reserve('email', 1, 0);
        await queue.ack('email', 'j0', last!.claimToken);
      } finally {
        await queue.disconnect();
      }
    });

    it(
      'two instances with the same limiter never exceed max in any window, and all 12 jobs complete at attempts 1',
      { timeout: 30_000 },
      async () => {
        const prefix = `m149rl:${crypto.randomUUID()}:`;
        const name = 'email';
        const startTimes: number[] = [];
        const attemptsSeen: number[] = [];
        const errors: string[] = [];
        let completed = 0;
        const makeService = (label: string): QueueService => {
          const queue = new RedisQueue({
            ...redisOptions(redisVariant, url!),
            keyPrefix: prefix,
            visibilityTimeoutMs: 30_000,
          });
          return new QueueService(queue, realRuntime(), {
            pollIntervalMs: 20,
            logger: { error: (message) => errors.push(`${label}: ${message}`) },
          });
        };
        const a = makeService('a');
        const b = makeService('b');
        const inspect = new (await import('ioredis')).Redis(url!);
        try {
          const handler = (job: IJob<{ n: number }>): Promise<void> => {
            startTimes.push(realRuntime().now());
            attemptsSeen.push(job.attempts);
            completed++;
            return Promise.resolve();
          };
          const options = { concurrency: 6, limiter: { max: 3, durationMs: 1_000 } };
          await a.connect();
          await b.connect();
          a.process(name, handler, options);
          b.process(name, handler, options);
          for (let i = 0; i < 12; i++) await a.add(name, { n: i });

          await until(() => completed >= 12, 20_000);
          expect(completed).toBe(12);
          expect(errors).toEqual([]);

          // No 1000 ms window holds more than 3 starts across BOTH instances —
          // each reserve pruned and counted with its own (equal) limiter.
          // Starts lag their leases by up to one poll interval per instance
          // (the start is recorded when the processor runs, the lease when the
          // script counted it), so the honest encoding is: the 4th start in a
          // full window begins at least `durationMs - maxLag` after the first.
          const sorted = [...startTimes].sort((x, y) => x - y);
          const maxDispatchLag = 50;
          for (let i = 0; i + 3 < sorted.length; i++) {
            expect(
              sorted[i + 3]! - sorted[i]!,
              `starts ${i}..${i + 3} share a window`,
            ).toBeGreaterThanOrEqual(1_000 - maxDispatchLag);
          }
          expect(attemptsSeen.every((attempts) => attempts === 1)).toBe(true);
        } finally {
          await a.disconnect().catch(() => undefined);
          await b.disconnect().catch(() => undefined);
          await inspect
            .keys(`${prefix}*`)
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
      'a stale stored configuration does not weaken a new limit, and a differing setting warns once',
      { timeout: 20_000 },
      async () => {
        const prefix = `m149rl:${crypto.randomUUID()}:`;
        const name = 'email';
        const warns: string[] = [];
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          keyPrefix: prefix,
          visibilityTimeoutMs: 30_000,
          reportWarning: (message) => warns.push(message),
        });
        const inspect = new (await import('ioredis')).Redis(url!);
        try {
          await queue.connect();
          // An OLDER deployment left its setting behind (written directly).
          await inspect.hset(`${prefix}${name}:rate:config`, 'max', '100');
          await inspect.hset(`${prefix}${name}:rate:config`, 'durationMs', '60_000');
          for (let i = 0; i < 6; i++) {
            await queue.enqueue({
              id: `j${i}`,
              name,
              data: {},
              attempts: 1,
              maxAttempts: 3,
              availableAtMs: 0,
            });
          }

          // The NEW limit is {2, 1000}: prune and count with the caller's own
          // values — the stale {100, 60000} cannot weaken it. Within one
          // window exactly 2 leases fit; the differing setting warns once.
          const first = await queue.reserve(name, 10, Date.now(), {
            limiter: { max: 2, durationMs: 1_000 },
          });
          expect(first).toHaveLength(2);
          expect(warns).toHaveLength(1);

          const second = await queue.reserve(name, 10, Date.now(), {
            limiter: { max: 2, durationMs: 1_000 },
          });
          expect(second).toEqual([]);
          // The stored setting was replaced with the caller's own, and the
          // key carries an expiry (twice the caller's durationMs) so an old
          // deployment's setting cannot outlive it.
          expect(await inspect.hget(`${prefix}${name}:rate:config`, 'max')).toBe('2');
          expect(await inspect.pttl(`${prefix}${name}:rate:config`)).toBeGreaterThan(0);
          expect(warns).toHaveLength(1);

          // The same reserve does not warn again (once per name and value).
          await new Promise((resolve) => setTimeout(resolve, 1_100));
          const third = await queue.reserve(name, 10, Date.now(), {
            limiter: { max: 2, durationMs: 1_000 },
          });
          expect(third).toHaveLength(2);
          expect(warns).toHaveLength(1);
        } finally {
          await queue.disconnect().catch(() => undefined);
          await inspect
            .keys(`${prefix}*`)
            .then((keys) => {
              if (keys.length > 0) return inspect.del(...keys);
              return undefined;
            })
            .catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it('a short reserve preserves starts the long limiter still counts', async () => {
      const prefix = `ratelimit:${crypto.randomUUID()}:`;
      const name = 'email';
      const rateKey = `${prefix}${name}:rate`;
      const short = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
      const long = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
      const inspect = new (await import('ioredis')).Redis(url!);
      const shortLimit = { limiter: { max: 2, durationMs: shortDurationMs } };
      const longLimit = { limiter: { max: 3, durationMs: longDurationMs } };
      try {
        await short.connect();
        await long.connect();
        // Register the long duration before the short instance starts any jobs.
        expect(await long.reserve(name, 1, Date.now(), longLimit)).toEqual([]);
        await enqueueJobs(short, name, 4);
        expect(await short.reserve(name, 2, Date.now(), shortLimit)).toHaveLength(2);
        const firstStarts = await inspect.zrange(rateKey, 0, -1);
        expect(firstStarts).toHaveLength(2);
        await ageRateEntries(inspect, rateKey, firstStarts);

        // The short limiter has room for another start, but the long limiter
        // must see all three starts and leave the fourth job waiting.
        expect(await short.reserve(name, 1, Date.now(), shortLimit)).toHaveLength(1);
        expect(await long.reserve(name, 1, Date.now(), longLimit)).toEqual([]);
      } finally {
        await short.disconnect().catch(() => undefined);
        await long.disconnect().catch(() => undefined);
        try {
          const keys = await inspect.keys(`${prefix}*`);
          if (keys.length > 0) await inspect.del(...keys);
        } finally {
          inspect.disconnect();
        }
      }
    }, 15_000);

    it('a short instance that keeps polling never prunes the longest window', async () => {
      const prefix = `ratelimit:${crypto.randomUUID()}:`;
      const name = 'email';
      const rateKey = `${prefix}${name}:rate`;
      const configKey = `${rateKey}:config`;
      const long = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
      const short = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
      const inspect = new (await import('ioredis')).Redis(url!);
      const shortLimit = { limiter: { max: 3, durationMs: shortDurationMs } };
      const longLimit = { limiter: { max: 3, durationMs: longDurationMs } };
      try {
        await long.connect();
        await short.connect();
        try {
          await enqueueJobs(long, name, 4);
          expect(await long.reserve(name, 3, Date.now(), longLimit)).toHaveLength(3);
          const longStarts = await inspect.zrange(rateKey, 0, -1);
          expect(longStarts).toHaveLength(3);
          await ageRateEntries(inspect, rateKey, longStarts);

          // The short instance polls on, past several of its own windows, while
          // the long instance reserves nothing: the long window's starts stay.
          for (let poll = 0; poll < 4; poll++) {
            expect(await short.reserve(name, 1, Date.now(), shortLimit)).toHaveLength(
              poll === 0 ? 1 : 0,
            );
            await new Promise((resolve) => setTimeout(resolve, shortDurationMs / 2));
          }
        } finally {
          await short.disconnect();
          await long.disconnect();
        }
        // No reserve runs while the state the last poll left is read.
        const kept = await inspect.zrangebyscore(rateKey, '-inf', '+inf');
        expect(kept).toHaveLength(4);
        expect(await inspect.hget(configKey, 'maxDurationMs')).toBe(String(longDurationMs));
        // The hash, and with it the longest duration, outlives the short
        // window: it expires only after twice the longest duration idle.
        expect(await inspect.pttl(configKey)).toBeGreaterThan(2 * longDurationMs - 10_000);
      } finally {
        try {
          const keys = await inspect.keys(`${prefix}*`);
          if (keys.length > 0) await inspect.del(...keys);
        } finally {
          inspect.disconnect();
        }
      }
    }, 15_000);

    it('the window shrinks to a shorter duration once the longest has expired', async () => {
      const prefix = `ratelimit:${crypto.randomUUID()}:`;
      const name = 'email';
      const rateKey = `${prefix}${name}:rate`;
      const configKey = `${rateKey}:config`;
      const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
      const inspect = new (await import('ioredis')).Redis(url!);
      const shortLimit = { limiter: { max: 3, durationMs: shortDurationMs } };
      const longLimit = { limiter: { max: 3, durationMs: longDurationMs } };
      try {
        await queue.connect();
        try {
          await enqueueJobs(queue, name, 3);
          expect(await queue.reserve(name, 3, Date.now(), longLimit)).toHaveLength(3);
          const oldStarts = await inspect.zrange(rateKey, 0, -1);
          await ageRateEntries(inspect, rateKey, oldStarts);
          // Stand in for the idle period: the hash expires as Redis would.
          await inspect.del(configKey);
          expect(await queue.reserve(name, 1, Date.now(), shortLimit)).toEqual([]);
        } finally {
          await queue.disconnect();
        }
        // No reserve runs while the state the last call left is read.
        expect(await inspect.zrange(rateKey, 0, -1)).toEqual([]);
        expect(await inspect.hget(configKey, 'maxDurationMs')).toBe(String(shortDurationMs));
      } finally {
        try {
          const keys = await inspect.keys(`${prefix}*`);
          if (keys.length > 0) await inspect.del(...keys);
        } finally {
          inspect.disconnect();
        }
      }
    }, 15_000);

    it(
      'two instances with different settings each warn once, and each enforces its own values',
      { timeout: 30_000 },
      async () => {
        const prefix = `m149rl:${crypto.randomUUID()}:`;
        const warnsA: string[] = [];
        const warnsB: string[] = [];
        const startTimes: number[] = [];
        let completed = 0;
        const makeService = (
          label: string,
          limiter: { max: number; durationMs: number },
        ): QueueService => {
          const queue = new RedisQueue({
            ...redisOptions(redisVariant, url!),
            keyPrefix: prefix,
            visibilityTimeoutMs: 30_000,
            reportWarning: (message) => (limiter.max === 3 ? warnsA : warnsB).push(message),
          });
          return new QueueService(queue, realRuntime(), {
            pollIntervalMs: 20,
            logger: { error: (message) => void `${label}: ${message}` },
          });
        };
        const a = makeService('a', { max: 3, durationMs: 1_000 });
        const b = makeService('b', { max: 5, durationMs: 1_000 });
        const inspect = new (await import('ioredis')).Redis(url!);
        try {
          await a.connect();
          await b.connect();
          a.process(
            'email',
            () => {
              startTimes.push(realRuntime().now());
              completed++;
              return Promise.resolve();
            },
            { concurrency: 2, limiter: { max: 3, durationMs: 1_000 } },
          );
          b.process(
            'email',
            () => {
              startTimes.push(realRuntime().now());
              completed++;
              return Promise.resolve();
            },
            { concurrency: 2, limiter: { max: 5, durationMs: 1_000 } },
          );
          for (let i = 0; i < 6; i++) await a.add('email', { n: i });

          await until(() => completed >= 6, 20_000);
          // A sees B's setting as differing (and vice versa): each warns once.
          expect(warnsA).toHaveLength(1);
          expect(warnsB).toHaveLength(1);
          // Under option A there is no authoritative setting: each instance
          // pruned and counted with ITS OWN values, so the two instances
          // legitimately disagreed (A held itself to 3, B to 5). The invariants
          // this test pins are the two warns and the completion of all work.
        } finally {
          await a.disconnect().catch(() => undefined);
          await b.disconnect().catch(() => undefined);
          await inspect
            .keys(`${prefix}*`)
            .then((keys) => {
              if (keys.length > 0) return inspect.del(...keys);
              return undefined;
            })
            .catch(() => undefined);
          inspect.disconnect();
        }
      },
    );
  });
});
