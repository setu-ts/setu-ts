/**
 * The Redis scripts take every wait and due comparison from the server's
 * TIME: two stores over ONE server whose application clocks sit an hour
 * ahead and an hour behind still run a 500 ms wait on time, take an
 * undelayed job at once, agree about a retry and about a lease that ran
 * out, and keep the carried `availableAtMs` when no wait was given; fifty
 * jobs added together run in the order they were added; and a client
 * without `eval` keeps the caller's clock. Runs for ioredis and for
 * node-redis through `fromNodeRedis`.
 *
 * Guarded on `REDIS_URL` through `skip`, so an absent backend reports the
 * suite skipped rather than passed.
 */
import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import {
  REDIS_CLIENTS,
  redisOptions,
  nodeClient,
} from '../../../common/test/fixtures/redis-clients.ts';
import type { IRedisQueueClient, StoredJob } from '../../src/interfaces/index.ts';

const HOUR = 3_600_000;

/** This store's application clock: `offset` ms away from the server's. */
function skewedNow(offset: number): number {
  return Date.now() + offset;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `done()` is true, bounded, for real-backend cadences. */
async function until(done: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) {
    await sleep(25);
  }
}

/** A stored job for `name`, carried due at `availableAtMs`. */
function job(name: string, id: string, availableAtMs: number): StoredJob {
  return { id, name, data: { n: 1 }, attempts: 0, maxAttempts: 3, availableAtMs };
}

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const url = process.env['REDIS_URL'];

  /**
   * Runs `run` with two stores over one server — this application clock an
   * hour AHEAD of the server's, that one an hour BEHIND — and deletes every
   * key the run made, also when it failed. The skew lives in the times the
   * test passes the stores, which is exactly how an application clock
   * reaches this adapter: as `availableAtMs` and `nowMs`.
   */
  async function withStores(
    run: (
      ahead: RedisQueue,
      behind: RedisQueue,
      inspect: Redis,
      makeName: (label: string) => string,
    ) => Promise<void>,
    options?: { visibilityTimeoutMs?: number },
  ): Promise<void> {
    const { Redis } = await import('ioredis');
    const lease =
      options?.visibilityTimeoutMs === undefined
        ? {}
        : { visibilityTimeoutMs: options.visibilityTimeoutMs };
    const ahead = new RedisQueue({ ...redisOptions(redisVariant, url!), ...lease });
    const behind = new RedisQueue({ ...redisOptions(redisVariant, url!), ...lease });
    const inspect = new Redis(url!);
    const names: string[] = [];
    const makeName = (label: string): string => {
      const name = `clock-${label}:${crypto.randomUUID()}`;
      names.push(name);
      return name;
    };
    try {
      await ahead.connect();
      await behind.connect();
      await run(ahead, behind, inspect, makeName);
    } finally {
      await ahead.disconnect().catch(() => undefined);
      await behind.disconnect().catch(() => undefined);
      for (const name of names) {
        await inspect
          .keys(`queue:${name}:*`)
          .then((keys) => (keys.length > 0 ? inspect.del(...keys) : undefined))
          .catch(() => undefined);
      }
      inspect.disconnect();
    }
  }

  /** Reserves from `first`, then `second`, until one hands over a job, bounded. */
  async function takeFromEither(
    first: RedisQueue,
    second: RedisQueue,
    name: string,
    boundMs: number,
  ): Promise<readonly StoredJob[]> {
    const deadline = Date.now() + boundMs;
    while (Date.now() < deadline) {
      const fromFirst = await first.reserve(name, 10, skewedNow(+HOUR));
      if (fromFirst.length > 0) return fromFirst;
      const fromSecond = await second.reserve(name, 10, skewedNow(-HOUR));
      if (fromSecond.length > 0) return fromSecond;
      await sleep(25);
    }
    return [];
  }

  describe('due times on the server clock', { skip: url === undefined }, () => {
    it(
      'a job with a wait of 500 ms added by either store runs after 500 ms from both',
      { timeout: 20_000 },
      async () => {
        await withStores(async (ahead, behind, _inspect, makeName) => {
          const name = makeName('wait');
          const t0 = Date.now();
          // The carried times are an hour apart from the server's; the wait
          // of 500 ms decides for both.
          await ahead.enqueue(job(name, 'from-ahead', skewedNow(+HOUR)), 500);
          await behind.enqueue(job(name, 'from-behind', skewedNow(-HOUR)), 500);
          while (Date.now() - t0 < 400) {
            const fromAhead = await ahead.reserve(name, 10, skewedNow(+HOUR));
            // Only a reserve that COMPLETED before the wait ran proves "not
            // early": a load pause can land a reserve past the due time.
            if (Date.now() - t0 < 490) expect(fromAhead).toEqual([]);
            const fromBehind = await behind.reserve(name, 10, skewedNow(-HOUR));
            if (Date.now() - t0 < 490) expect(fromBehind).toEqual([]);
            await sleep(25);
          }
          const leased = await takeFromEither(ahead, behind, name, 1_500);
          expect([...leased].map((j) => j.id).sort()).toEqual(['from-ahead', 'from-behind']);
          // A wait that the caller's carried time decided would be an hour out.
          expect(Date.now() - t0).toBeLessThan(2_000);
        });
      },
    );

    it('a job without a wait is taken at once by either store', { timeout: 20_000 }, async () => {
      await withStores(async (ahead, behind, _inspect, makeName) => {
        const name = makeName('undelayed');
        const t0 = Date.now();
        // What the service passes for a job with no delay: a wait of 0, and
        // the carried time of the adding store's own (skewed) clock.
        await behind.enqueue(job(name, 'u', skewedNow(-HOUR)), 0);
        const leased = await takeFromEither(ahead, behind, name, 2_000);
        expect(leased.map((j) => j.id)).toEqual(['u']);
        expect(Date.now() - t0).toBeLessThan(2_500);
      });
    });

    it(
      'a retry with a wait of 300 ms from either store is due on time',
      { timeout: 20_000 },
      async () => {
        await withStores(async (ahead, behind, _inspect, makeName) => {
          for (const [retrier, now] of [
            [ahead, () => skewedNow(+HOUR)],
            [behind, () => skewedNow(-HOUR)],
          ] as const) {
            const name = makeName('retry');
            await retrier.enqueue(job(name, 'r', now()), 0);
            const [leased] = await retrier.reserve(name, 1, now());
            if (leased === undefined) throw new Error('the job was not leased');
            const t0 = Date.now();
            // The carried requeue time is an hour out; the retry wait decides.
            await retrier.requeue(name, 'r', now() + HOUR, 2, leased.claimToken, 300);
            while (Date.now() - t0 < 200) {
              const fromAhead = await ahead.reserve(name, 1, skewedNow(+HOUR));
              // A reserve completing after the retry time may legitimately
              // hand the job over; only an earlier one proves "not yet".
              if (Date.now() - t0 < 290) expect(fromAhead).toEqual([]);
              const fromBehind = await behind.reserve(name, 1, skewedNow(-HOUR));
              if (Date.now() - t0 < 290) expect(fromBehind).toEqual([]);
              await sleep(25);
            }
            const again = await takeFromEither(ahead, behind, name, 1_000);
            expect(again.map((j) => j.id)).toEqual(['r']);
            expect(again[0]?.attempts).toBe(2);
          }
        });
      },
    );

    it(
      'a lease that ran out is taken again at once by the store an hour off',
      { timeout: 30_000 },
      async () => {
        await withStores(
          async (ahead, behind, inspect, makeName) => {
            for (const [owner, other] of [
              [ahead, behind],
              [behind, ahead],
            ] as const) {
              const name = makeName('lease');
              await owner.enqueue(job(name, 'l', skewedNow(owner === ahead ? +HOUR : -HOUR)), 0);
              const [leased] = await owner.reserve(
                name,
                1,
                skewedNow(owner === ahead ? +HOUR : -HOUR),
              );
              if (leased === undefined) throw new Error('the job was not leased');
              // The lease deadline is written on the server's clock; wait
              // until it has passed.
              const deadline = Number(await inspect.zscore(`queue:${name}:processing`, 'l'));
              if (!Number.isFinite(deadline)) throw new Error('the lease was not written');
              await until(() => Date.now() >= deadline, 5_000);
              const t1 = Date.now();
              // The reclaim is rescored to the server's TIME, so the store
              // whose clock is an hour off takes it at once.
              const again = await takeFromEither(other, owner, name, 2_000);
              expect(again.map((j) => j.id)).toEqual(['l']);
              expect(again[0]?.attempts).toBe(2);
              expect(Date.now() - t1).toBeLessThan(2_500);
            }
          },
          { visibilityTimeoutMs: 1_000 },
        );
      },
    );

    it(
      'enqueue and requeue without a wait keep the carried time as the due time',
      { timeout: 20_000 },
      async () => {
        await withStores(async (ahead, behind, _inspect, makeName) => {
          const name = makeName('carried');
          // Direct calls with no waitMs argument: the carried time decides.
          await ahead.enqueue(job(name, 'late', Date.now() + 1_200));
          const t0 = Date.now();
          while (Date.now() - t0 < 1_100) {
            const fromAhead = await ahead.reserve(name, 5, skewedNow(+HOUR));
            // A reserve completing after the carried time may legitimately
            // hand the job over; only an earlier one proves "not yet".
            if (Date.now() - t0 < 1_190) expect(fromAhead).toEqual([]);
            const fromBehind = await behind.reserve(name, 5, skewedNow(-HOUR));
            if (Date.now() - t0 < 1_190) expect(fromBehind).toEqual([]);
            await sleep(25);
          }
          const [leased] = await takeFromEither(ahead, behind, name, 1_500);
          if (leased === undefined) throw new Error('the job was not leased at its carried time');
          // The requeue carries its own time too.
          const t1 = Date.now();
          await ahead.requeue(name, 'late', Date.now() + 1_000, 2, leased.claimToken);
          while (Date.now() - t1 < 900) {
            const fromAhead = await ahead.reserve(name, 5, skewedNow(+HOUR));
            if (Date.now() - t1 < 990) expect(fromAhead).toEqual([]);
            const fromBehind = await behind.reserve(name, 5, skewedNow(-HOUR));
            if (Date.now() - t1 < 990) expect(fromBehind).toEqual([]);
            await sleep(25);
          }
          const again = await takeFromEither(ahead, behind, name, 1_500);
          expect(again.map((j) => j.id)).toEqual(['late']);
        });
      },
    );

    it(
      'a wait of 0 is due at once on the server clock, whatever carried time the caller wrote',
      { timeout: 20_000 },
      async () => {
        await withStores(async (_ahead, behind, _inspect, makeName) => {
          const name = makeName('zero');
          const t0 = Date.now();
          // The carried time is a minute out on the server's clock; the wait
          // of 0 decides. The store whose clock is an HOUR BEHIND must still
          // find it due at once, which only the server's TIME can tell it.
          await behind.enqueue(job(name, 'z', Date.now() + 60_000), 0);
          const deadline = Date.now() + 2_000;
          let leased: readonly StoredJob[] = [];
          while (leased.length === 0 && Date.now() < deadline) {
            leased = await behind.reserve(name, 10, skewedNow(-HOUR));
            if (leased.length === 0) await sleep(25);
          }
          expect(leased.map((j) => j.id)).toEqual(['z']);
          expect(Date.now() - t0).toBeLessThan(2_500);
        });
      },
    );

    it(
      'fifty jobs added together run in the order they were added, after a priority-5 job',
      { timeout: 20_000 },
      async () => {
        await withStores(async (ahead, _behind, _inspect, makeName) => {
          const name = makeName('order');
          for (let i = 0; i < 50; i++) {
            await ahead.enqueue(job(name, `j${i}`, 0), 0);
          }
          // Enqueued LAST and still first: the level decides, not the arrival.
          await ahead.enqueue({ ...job(name, 'p5', 0), priority: 5 }, 0);
          const leased = await ahead.reserve(name, 60, skewedNow(+HOUR));
          expect(leased.map((j) => j.id)).toEqual([
            'p5',
            ...Array.from({ length: 50 }, (_, i) => `j${i}`),
          ]);
        });
      },
    );

    it(
      'a job stored the way the store wrote it before keeps its carried due time',
      { timeout: 20_000 },
      async () => {
        await withStores(async (ahead, behind, inspect, makeName) => {
          const name = makeName('legacy');
          const dueMs = Date.now() + 500;
          // Exactly what the store wrote before waits existed: the payload,
          // the ready score, and the record hash.
          await inspect.hset(`queue:${name}:jobs`, 'old', JSON.stringify(job(name, 'old', dueMs)));
          await inspect.zadd(`queue:${name}:ready`, dueMs, 'old');
          await inspect.hset(`queue:${name}:record:old`, {
            id: 'old',
            name,
            state: 'delayed',
            attempts: '0',
            enqueuedAt: String(Date.now()),
          });
          const t0 = Date.now();
          while (Date.now() - t0 < 400) {
            const fromAhead = await ahead.reserve(name, 5, skewedNow(+HOUR));
            // A reserve completing after the stored time may legitimately
            // hand the job over; only an earlier one proves "not yet".
            if (Date.now() - t0 < 490) expect(fromAhead).toEqual([]);
            const fromBehind = await behind.reserve(name, 5, skewedNow(-HOUR));
            if (Date.now() - t0 < 490) expect(fromBehind).toEqual([]);
            await sleep(25);
          }
          const leased = await takeFromEither(ahead, behind, name, 1_000);
          expect(leased.map((j) => j.id)).toEqual(['old']);
        });
      },
    );

    it(
      'the first record state follows the wait, not the carried time',
      { timeout: 20_000 },
      async () => {
        await withStores(async (ahead, behind, _inspect, makeName) => {
          const name = makeName('record');
          const recordOf = behind.getJobRecord;
          if (recordOf === undefined) throw new Error('records are kept on this client');
          // A wait of 0 with a carried time a minute out: waiting, because the
          // server's clock says the job is due now.
          await behind.enqueue(job(name, 'now', Date.now() + 60_000), 0);
          expect((await recordOf(name, 'now'))?.state).toBe('waiting');
          // A wait of 500 with a carried time in the past: delayed, for the
          // same reason.
          const aheadRecords = ahead.getJobRecord;
          if (aheadRecords === undefined) throw new Error('records are kept on this client');
          await ahead.enqueue(job(name, 'wait', 0), 500);
          expect((await aheadRecords(name, 'wait'))?.state).toBe('delayed');
        });
      },
    );

    it(
      'a client without eval keeps the carried time and the caller clock',
      { timeout: 20_000 },
      async () => {
        const { Redis } = await import('ioredis');
        const raw =
          redisVariant === 'ioredis'
            ? new Redis(url!, { lazyConnect: true })
            : nodeClient(redisVariant, url!);
        // The same client, with `eval` hidden: the fallback path runs.
        const client = new Proxy(raw as object, {
          get(target, prop) {
            if (prop === 'eval') return undefined;
            const value: unknown = Reflect.get(target, prop);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }) as unknown as IRedisQueueClient;
        const queue = new RedisQueue({ client });
        const inspect = new Redis(url!);
        const name = `clock-noeval:${crypto.randomUUID()}`;
        try {
          await queue.connect();
          const t0 = Date.now();
          // The carried time decides: the wait is not measured, because this
          // path has no server clock to measure it from, and the reserve
          // follows the caller's own clock.
          await queue.enqueue(job(name, 'plain', Date.now() + 1_500), 500);
          while (Date.now() - t0 < 1_400) {
            const leased = await queue.reserve(name, 5, Date.now());
            // A reserve completing after the carried time may legitimately
            // hand the job over; only an earlier one proves "not yet".
            if (Date.now() - t0 < 1_490) expect(leased).toEqual([]);
            await sleep(25);
          }
          let leased: readonly StoredJob[] = [];
          const takeDeadline = Date.now() + 1_500;
          while (leased.length === 0 && Date.now() < takeDeadline) {
            leased = await queue.reserve(name, 5, Date.now());
            if (leased.length === 0) await sleep(25);
          }
          expect(leased.map((j) => j.id)).toEqual(['plain']);
        } finally {
          await queue.disconnect().catch(() => undefined);
          await inspect
            .keys(`queue:${name}:*`)
            .then((keys) => (keys.length > 0 ? inspect.del(...keys) : undefined))
            .catch(() => undefined);
          inspect.disconnect();
          if (redisVariant === 'ioredis') (raw as Redis).disconnect();
        }
      },
    );
  });
});
