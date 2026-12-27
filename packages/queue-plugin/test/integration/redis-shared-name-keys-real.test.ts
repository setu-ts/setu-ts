/**
 * Two job names where one continues the other with `:` — here `x2:<id>` and
 * `x2:<id>:dead` — keep their jobs apart at every state: what waits, what
 * runs, what died, and what a retention sweep dropped, each stays inside its
 * own name's keys, whose dead payloads live in `<name>:dead-jobs`. Runs for
 * ioredis and for node-redis through `fromNodeRedis`, with and without
 * `eval`.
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

/** A stored job for `name`, due at once. */
function job(name: string, id: string): StoredJob {
  return { id, name, data: { n: 1 }, attempts: 0, maxAttempts: 3, availableAtMs: 0 };
}

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const url = process.env['REDIS_URL'];

  describe('job names that continue each other with a colon', { skip: url === undefined }, () => {
    it(
      'names x and x:dead keep their jobs apart waiting, running, dead and after the sweep',
      { timeout: 20_000 },
      async () => {
        const { Redis } = await import('ioredis');
        const base = `x2:${crypto.randomUUID()}`;
        const other = `${base}:dead`;
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          deadLetterTtlMs: 60_000,
        });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          await queue.enqueue(job(base, 'a'));
          await queue.enqueue(job(other, 'a'));

          // Waiting: each name hands over only its own job.
          const [runA] = await queue.reserve(base, 5, Date.now());
          const [runB] = await queue.reserve(other, 5, Date.now());
          if (runA === undefined || runB === undefined) {
            throw new Error('each name must hand over its own job');
          }
          expect(runA.name).toBe(base);
          expect(runB.name).toBe(other);

          // Running: neither name sees the other's live delivery.
          expect(await queue.reserve(base, 5, Date.now())).toEqual([]);
          expect(await queue.reserve(other, 5, Date.now())).toEqual([]);

          // Dead: each payload moves into its own dead-jobs hash, and the
          // other name's jobs hash holds nothing of it.
          const now = Date.now();
          await queue.deadLetter(base, 'a', now, runA.claimToken);
          await queue.deadLetter(other, 'a', now, runB.claimToken);
          expect(await inspect.hget(`queue:${base}:dead-jobs`, 'a')).toBe(
            JSON.stringify(job(base, 'a')),
          );
          expect(await inspect.hget(`queue:${base}:dead:jobs`, 'a')).toBeNull();
          expect(await inspect.zrange(`queue:${base}:dead`, 0, -1)).toEqual(['a']);
          expect(await inspect.zrange(`queue:${other}:dead`, 0, -1)).toEqual(['a']);

          // After the sweep: a later dead-letter of the other name, past the
          // retention, drops that name's expired entry and its payload — and
          // touches nothing of the base name's.
          await queue.enqueue(job(other, 'b'));
          const [runC] = await queue.reserve(other, 5, Date.now());
          if (runC === undefined) throw new Error('the job was not leased');
          await queue.deadLetter(other, 'b', now + 61_000, runC.claimToken);
          expect(await inspect.zrange(`queue:${other}:dead`, 0, -1)).toEqual(['b']);
          expect(await inspect.hget(`queue:${other}:dead-jobs`, 'a')).toBeNull();
          expect(await inspect.hget(`queue:${other}:dead-jobs`, 'b')).not.toBeNull();
          expect(await inspect.zrange(`queue:${base}:dead`, 0, -1)).toEqual(['a']);
          expect(await inspect.hget(`queue:${base}:dead-jobs`, 'a')).not.toBeNull();

          // and the other name still stores and delivers only its own jobs.
          await queue.enqueue(job(other, 'c'));
          const [runD] = await queue.reserve(other, 5, Date.now());
          expect(runD?.id).toBe('c');
        } finally {
          await queue.disconnect().catch(() => undefined);
          await inspect
            .keys(`queue:${base}*`)
            .then((keys) => (keys.length > 0 ? inspect.del(...keys) : undefined))
            .catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'a client without eval moves the dead payload into the same hash',
      { timeout: 20_000 },
      async () => {
        const { Redis } = await import('ioredis');
        const name = `x3:${crypto.randomUUID()}`;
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
        const queue = new RedisQueue({ client, deadLetterTtlMs: 60_000 });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          await queue.enqueue(job(name, 'a'));
          const [leased] = await queue.reserve(name, 5, Date.now());
          if (leased === undefined) throw new Error('the job was not leased');
          await queue.deadLetter(name, 'a', Date.now(), leased.claimToken);

          expect(await inspect.hget(`queue:${name}:dead-jobs`, 'a')).toBe(
            JSON.stringify(job(name, 'a')),
          );
          expect(await inspect.hget(`queue:${name}:dead:jobs`, 'a')).toBeNull();
          expect(await inspect.zrange(`queue:${name}:dead`, 0, -1)).toEqual(['a']);
          // the retention backstop is armed on that hash
          expect(await inspect.ttl(`queue:${name}:dead-jobs`)).toBeGreaterThan(0);
        } finally {
          await queue.disconnect().catch(() => undefined);
          await inspect
            .keys(`queue:${name}*`)
            .then((keys) => (keys.length > 0 ? inspect.del(...keys) : undefined))
            .catch(() => undefined);
          inspect.disconnect();
          if (redisVariant === 'ioredis') (raw as Redis).disconnect();
        }
      },
    );
  });
});
