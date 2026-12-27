/**
 * Stored bodies that no reader accept, against a live Redis: every body of
 * the shared stored-body table is seeded the way a producer wrote it, and
 * the readable ones are delivered with exactly the values the table expects
 * while the unreadable ones end in the dead set of their own queue with
 * their bytes unchanged. A body that turns unreadable while a delivery runs
 * it is set aside on requeue, a failed set-aside is reported and retried
 * after the lease, and the Lua scripts read `priority` and `attempts` from
 * bodies of any shape without failing. Runs for ioredis and for node-redis
 * through `fromNodeRedis`.
 *
 * Guarded on `REDIS_URL` through `skip`, so an absent backend reports the
 * suite skipped rather than passed.
 */
import { describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { SET_ASIDE_SCRIPT } from '../../src/adapters/redis-queue-scripts.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { STORED_JOB_BODY_ROWS } from '../fixtures/store-tables.ts';
import { REDIS_CLIENTS, redisOptions } from '../../../common/test/fixtures/redis-clients.ts';
import type { IRuntimeServices } from '@setu-ts/common';
import type { StoredJobBodyRow } from '../fixtures/store-tables.ts';
import type { IRedisQueueClient } from '../../src/interfaces/index.ts';

const NAME = 'resize';

/** The node runtime a QueueService under test runs on. */
function nodeRuntime(): IRuntimeServices {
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

/** Waits until `done()` holds, bounded, for live-backend cadences. */
async function until(done: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !(await done())) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * The ready-set member a row is seeded under: the read call's id when it
 * gives one, the id in the body when the call leaves it to the body, and
 * any member when the body carries no usable id at all.
 */
function memberFor(row: StoredJobBodyRow): string {
  if (row.id !== null) return row.id;
  try {
    const body = JSON.parse(row.raw) as { id?: unknown };
    if (typeof body.id === 'string') return body.id;
  } catch {
    // a body that is no JSON gets a member of its own
  }
  return 'x1';
}

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const url = process.env['REDIS_URL'];

  describe('stored bodies against live Redis', { skip: url === undefined }, () => {
    it(
      'delivers the readable rows of the body table and sets the unreadable ones aside',
      { timeout: 60_000 },
      async () => {
        const prefix = `u3:${crypto.randomUUID()}:`;
        const warnings: string[] = [];
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          keyPrefix: prefix,
          reportWarning: (message) => warnings.push(message),
        });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          const unreadableSeen: { readonly name: string; readonly member: string }[] = [];
          for (const row of STORED_JOB_BODY_ROWS) {
            const member = memberFor(row);
            // The row's own name is the queue it lives in; a body naming
            // another queue is refused by the read of THIS queue.
            const rowName = row.name;
            await inspect.hset(`${prefix}${rowName}:jobs`, member, row.raw);
            await inspect.zadd(`${prefix}${rowName}:ready`, Date.now() - 1_000, member);

            const leased = await queue.reserve<{ n: number }>(rowName, 5, Date.now());

            if (row.expect === null) {
              // Unreadable: set aside in this queue's dead set, bytes
              // unchanged, and a second reserve does not return it.
              unreadableSeen.push({ name: rowName, member });
              expect(
                leased.map((j) => j.id),
                row.label,
              ).toEqual([]);
              expect(await inspect.zrange(`${prefix}${rowName}:dead`, 0, -1)).toContain(member);
              expect(await inspect.hget(`${prefix}${rowName}:jobs`, member)).toBe(row.raw);
              expect(await queue.reserve(rowName, 5, Date.now())).toEqual([]);
            } else {
              expect(
                leased.map((j) => j.id),
                row.label,
              ).toEqual([member]);
              const [delivered] = leased;
              if (delivered === undefined) throw new Error(`nothing delivered: ${row.label}`);
              const { claimToken, attempts: deliveredAttempts, ...deliveredRest } = delivered;
              expect(claimToken).toBeTruthy();
              const { attempts: expectedAttempts, ...expectedRest } = row.expect;
              expect(deliveredRest, row.label).toEqual(expectedRest);
              // The delivery counts its own attempt: at least one.
              expect(deliveredAttempts).toBe(Math.max(Number(expectedAttempts ?? 0), 1));
            }
            const keys = await inspect.keys(`${prefix}${rowName}:*`);
            if (keys.length > 0) await inspect.del(...keys);
          }
          // Every unreadable row warned exactly once, its warning carries the
          // job's name and id, and nothing from any body reached one.
          const unreadableRows = STORED_JOB_BODY_ROWS.filter((row) => row.expect === null);
          expect(unreadableSeen).toHaveLength(unreadableRows.length);
          expect(warnings).toHaveLength(unreadableSeen.length);
          for (const [index, warning] of warnings.entries()) {
            const seen = unreadableSeen[index]!;
            expect(warning).toContain(JSON.stringify(seen.name));
            expect(warning).toContain(JSON.stringify(seen.member));
            // A substantive body must appear in no warning; the trivial
            // bodies of the table (empty text, "5", "null") would match
            // any text and prove nothing.
            const row = unreadableRows[index]!;
            if (row.raw.length >= 12) expect(warning.includes(row.raw)).toBe(false);
          }
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'every body of the table ends in the dead set of its own queue, and nothing repeats',
      {
        timeout: 90_000,
      },
      async () => {
        for (const row of STORED_JOB_BODY_ROWS) {
          const prefix = `u3s:${crypto.randomUUID()}:`;
          const member = memberFor(row);
          let delivered = 0;
          const queue = new RedisQueue({
            ...redisOptions(redisVariant, url!),
            keyPrefix: prefix,
          });
          const service = new QueueService(queue, nodeRuntime(), {
            pollIntervalMs: 10,
            retryDelayMs: 0,
          });
          const inspect = new Redis(url!);
          const rowName = row.name;
          // The store honours the budget the READ repairs into the body: a
          // readable row needs exactly that many always-failing deliveries
          // before the dead set takes it. Two rows of the table repair to
          // the million-attempt ceiling; those cannot reach the dead set in
          // any test budget, so their run asserts the delivery instead.
          const repairedMax = row.expect === null ? 0 : Number(row.expect['maxAttempts']);
          const repairedAttempts = row.expect === null ? 0 : Number(row.expect['attempts']);
          // A stored attempts count already past the budget is set aside as
          // exhausted at its first reserve: zero deliveries, straight to the
          // dead set.
          const deliveriesToDead =
            row.expect === null ? 0 : Math.max(repairedMax - Math.max(repairedAttempts, 1) + 1, 0);
          const bounded = row.expect === null || deliveriesToDead <= 50;
          try {
            service.process(rowName, () => {
              delivered += 1;
              return Promise.reject(new Error('this processor always fails'));
            });
            await service.connect();
            await inspect.hset(`${prefix}${rowName}:jobs`, member, row.raw);
            await inspect.zadd(`${prefix}${rowName}:ready`, Date.now() - 1_000, member);

            if (bounded) {
              await until(
                () => inspect.zcard(`${prefix}${rowName}:dead`).then((n) => n === 1),
                15_000,
              );
              expect(await inspect.zrange(`${prefix}${rowName}:dead`, 0, -1), row.label).toEqual([
                member,
              ]);
              // Nothing repeats after the dead set took the job.
              await new Promise((resolve) => setTimeout(resolve, 60));
              expect(delivered, row.label).toBe(deliveriesToDead);
              expect(await inspect.zcard(`${prefix}${rowName}:processing`), row.label).toBe(0);
            } else {
              // In flight and still being retried: the body reached the
              // processor and nothing lost it.
              await until(() => delivered >= 1, 5_000);
              expect(delivered, row.label).toBeGreaterThanOrEqual(1);
              // A retry can move the job between the two reads, so they repeat.
              let held = 0;
              await until(async () => {
                held =
                  (await inspect.zcard(`${prefix}${rowName}:processing`)) +
                  (await inspect.zcard(`${prefix}${rowName}:ready`));
                return held === 1;
              }, 5_000);
              expect(held, row.label).toBe(1);
              expect(await inspect.zcard(`${prefix}${rowName}:dead`), row.label).toBe(0);
            }
          } finally {
            await service.disconnect().catch(() => undefined);
            const keys = await inspect.keys(`${prefix}*`).catch(() => []);
            if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
            inspect.disconnect();
          }
        }
      },
    );

    it(
      'a warning names the job and carries nothing from the body',
      { timeout: 20_000 },
      async () => {
        const prefix = `u3w:${crypto.randomUUID()}:`;
        const marker = 'M@RK3R-secret-payload';
        const warnings: string[] = [];
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          keyPrefix: prefix,
          reportWarning: (message) => warnings.push(message),
        });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          // The marker sits inside a body that no reader accepts: if anything
          // from the body reached the warning, the marker would show.
          const raw = `{"id":"marked","name":${JSON.stringify(NAME)},"data":{"note":"${marker}"`;
          await inspect.hset(`${prefix}${NAME}:jobs`, 'marked', raw);
          await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'marked');
          expect(await queue.reserve(NAME, 5, Date.now())).toEqual([]);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toBe(
            `RedisQueue: the stored body of job "marked" on ${JSON.stringify(NAME)} ` +
              'is not a readable job; the job was set aside in the dead set',
          );
          for (const warning of warnings) {
            expect(warning.includes(marker)).toBe(false);
            expect(warning.includes(raw)).toBe(false);
          }
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'two readable rows and one unreadable row in one reserve deliver the two',
      { timeout: 20_000 },
      async () => {
        const prefix = `u3m:${crypto.randomUUID()}:`;
        const warnings: string[] = [];
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          keyPrefix: prefix,
          reportWarning: (message) => warnings.push(message),
        });
        const inspect = new Redis(url!);
        const good = (id: string): string =>
          JSON.stringify({
            id,
            name: NAME,
            data: { n: id },
            attempts: 1,
            maxAttempts: 3,
            availableAtMs: 0,
          });
        try {
          await queue.connect();
          await inspect.hset(`${prefix}${NAME}:jobs`, 'bad', '{"id":"bad","name');
          await inspect.hset(`${prefix}${NAME}:jobs`, 'good-1', good('good-1'));
          await inspect.hset(`${prefix}${NAME}:jobs`, 'good-2', good('good-2'));
          await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'bad');
          await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'good-1');
          await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'good-2');

          const leased = await queue.reserve<{ n: string }>(NAME, 10, Date.now());
          expect(leased.map((j) => j.id).sort()).toEqual(['good-1', 'good-2']);
          expect(await inspect.zrange(`${prefix}${NAME}:dead`, 0, -1)).toEqual(['bad']);
          expect(warnings).toHaveLength(1);
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'a set-aside whose script fails is reported, and the row comes back after its lease',
      { timeout: 30_000 },
      async () => {
        const prefix = `u3f:${crypto.randomUUID()}:`;
        const warnings: string[] = [];
        const raw = redisVariant === 'ioredis' ? new Redis(url!, { lazyConnect: true }) : undefined;
        const target =
          redisVariant === 'ioredis'
            ? raw!
            : (redisOptions(redisVariant, url!) as { client: IRedisQueueClient }).client;
        // The same client, with the set-aside script made to explode.
        const client = new Proxy(target as object, {
          get(t, prop) {
            const value: unknown = Reflect.get(t, prop);
            if (prop === 'eval' && typeof value === 'function') {
              return async (script: string, ...rest: unknown[]) => {
                if (script === SET_ASIDE_SCRIPT) throw new Error('the set-aside exploded');
                return await (value as (...a: unknown[]) => Promise<unknown>).apply(t, [
                  script,
                  ...rest,
                ]);
              };
            }
            return typeof value === 'function' ? value.bind(t) : value;
          },
        }) as unknown as IRedisQueueClient;
        const queue = new RedisQueue({
          client,
          keyPrefix: prefix,
          reportWarning: (message) => warnings.push(message),
          visibilityTimeoutMs: 1_000,
        });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          await inspect.hset(`${prefix}${NAME}:jobs`, 'bad', '{"id":"bad","name');
          await inspect.hset(
            `${prefix}${NAME}:jobs`,
            'good',
            JSON.stringify({
              id: 'good',
              name: NAME,
              data: {},
              attempts: 1,
              maxAttempts: 3,
              availableAtMs: 0,
            }),
          );
          await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'bad');
          await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'good');

          const leased = await queue.reserve(NAME, 5, Date.now());
          expect(leased.map((j) => j.id)).toEqual(['good']);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain('failed');
          expect(await inspect.zrange(`${prefix}${NAME}:dead`, 0, -1)).toEqual([]);

          // The lease runs out: the store reclaims the row and tries it again.
          const deadline = Date.now() + 5_000;
          let stalls = '0';
          while (Number(stalls) === 0 && Date.now() < deadline) {
            await queue.reserve(NAME, 5, Date.now()).catch(() => undefined);
            stalls = (await inspect.hget(`${prefix}${NAME}:stalls`, 'bad')) ?? '0';
          }
          expect(Number(stalls)).toBe(1);
          expect(warnings).toHaveLength(2);
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
          raw?.disconnect();
        }
      },
    );

    it(
      'five hundred unreadable rows do not keep a good job away, without and with a limiter',
      { timeout: 60_000 },
      async () => {
        for (const limiter of [undefined, { max: 1, durationMs: 60_000 }] as const) {
          const prefix = `u3r:${crypto.randomUUID()}:`;
          const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
          const inspect = new Redis(url!);
          try {
            await queue.connect();
            for (let i = 0; i < 500; i++) {
              await inspect.hset(
                `${prefix}${NAME}:jobs`,
                `bad-${i}`,
                JSON.stringify({ id: `bad-${i}` }),
              );
              await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, `bad-${i}`);
            }
            await inspect.hset(
              `${prefix}${NAME}:jobs`,
              'good',
              JSON.stringify({
                id: 'good',
                name: NAME,
                data: {},
                attempts: 1,
                maxAttempts: 3,
                availableAtMs: 0,
              }),
            );
            await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'good');

            let delivered: string[] = [];
            const options = limiter === undefined ? undefined : { limiter };
            for (let call = 1; call <= 6; call++) {
              delivered = (await queue.reserve<{ n: number }>(NAME, 1, Date.now(), options)).map(
                (j) => j.id,
              );
              if (delivered.length > 0) break;
            }
            expect(delivered).toEqual(['good']);
            // The set-aside rows took no rate-window start with them: the
            // window holds only the delivered job's own start.
            const rateCount = await inspect.zcard(`${prefix}${NAME}:rate`);
            expect(rateCount).toBe(limiter === undefined ? 0 : 1);
          } finally {
            await queue.disconnect().catch(() => undefined);
            const keys = await inspect.keys(`${prefix}*`).catch(() => []);
            if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
            inspect.disconnect();
          }
        }
      },
    );

    it('a claim another delivery took over is not moved', { timeout: 20_000 }, async () => {
      const prefix = `u3c:${crypto.randomUUID()}:`;
      const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
      const inspect = new Redis(url!);
      const raw = '{"id":"bad","name';
      try {
        await queue.connect();
        await inspect.hset(`${prefix}${NAME}:jobs`, 'bad', raw);
        await inspect.zadd(`${prefix}${NAME}:processing`, Date.now() + 60_000, 'bad');
        await inspect.hset(`${prefix}${NAME}:claims`, 'bad', 'taken-over');

        const moved = await inspect.eval(
          SET_ASIDE_SCRIPT,
          8,
          `${prefix}${NAME}:processing`,
          `${prefix}${NAME}:dead`,
          `${prefix}${NAME}:jobs`,
          `${prefix}${NAME}:dead-jobs`,
          `${prefix}${NAME}:claims`,
          `${prefix}${NAME}:stalls`,
          `${prefix}${NAME}:rate`,
          `${prefix}${NAME}:record:`,
          'bad',
          'this-delivery',
          '0',
          '1',
          604_800_000,
          Date.now(),
        );
        expect(moved).toBe(0);
        expect(await inspect.zrange(`${prefix}${NAME}:dead`, 0, -1)).toEqual([]);
        expect(await inspect.hget(`${prefix}${NAME}:jobs`, 'bad')).toBe(raw);
        expect(await inspect.zrange(`${prefix}${NAME}:processing`, 0, -1)).toEqual(['bad']);
      } finally {
        await queue.disconnect().catch(() => undefined);
        const keys = await inspect.keys(`${prefix}*`).catch(() => []);
        if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
        inspect.disconnect();
      }
    });

    it(
      'a limiter with room for one start reaches the good job behind unreadable and vanished ones',
      { timeout: 20_000 },
      async () => {
        const prefix = `u3h:${crypto.randomUUID()}:`;
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          keyPrefix: prefix,
          deadLetterTtlMs: 60_000,
        });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          for (let i = 0; i < 40; i++) {
            await inspect.zadd(`${prefix}${NAME}:ready`, 1, `gone-${i}`);
            await inspect.hset(`${prefix}${NAME}:jobs`, `bad-${i}`, '{');
            await inspect.zadd(`${prefix}${NAME}:ready`, 2, `bad-${i}`);
          }
          await queue.enqueue(
            { id: 'good', name: NAME, data: {}, attempts: 0, maxAttempts: 3, availableAtMs: 3 },
            0,
          );
          const leased = await queue.reserve(NAME, 5, Date.now(), {
            limiter: { max: 1, durationMs: 60_000 },
          });
          expect(leased.map((j) => j.id)).toEqual(['good']);
          expect(await inspect.zcard(`${prefix}${NAME}:rate`)).toBe(1);
          expect(await inspect.zcard(`${prefix}${NAME}:dead`)).toBe(40);
          // The bytes that were set aside end with the retention.
          expect(await inspect.ttl(`${prefix}${NAME}:dead`)).toBeGreaterThan(0);
          expect(await inspect.ttl(`${prefix}${NAME}:dead-jobs`)).toBeGreaterThan(0);
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'a body that vanished leaves nothing returned and the id removed',
      { timeout: 20_000 },
      async () => {
        const prefix = `u3g:${crypto.randomUUID()}:`;
        const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'vanished');
          expect(await queue.reserve(NAME, 5, Date.now())).toEqual([]);
          expect(await inspect.zrange(`${prefix}${NAME}:processing`, 0, -1)).toEqual([]);
          expect(await inspect.hget(`${prefix}${NAME}:claims`, 'vanished')).toBeNull();
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'a damaged record reads as none, with one warning for that id',
      { timeout: 20_000 },
      async () => {
        const prefix = `u3d:${crypto.randomUUID()}:`;
        const warnings: string[] = [];
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          keyPrefix: prefix,
          reportWarning: (message) => warnings.push(message),
        });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          await inspect.hset(`${prefix}${NAME}:record:j1`, 'id', 'j1');
          await inspect.hset(`${prefix}${NAME}:record:j1`, 'name', NAME);
          await inspect.hset(`${prefix}${NAME}:record:j1`, 'state', 'waiting');
          await inspect.hset(`${prefix}${NAME}:record:j1`, 'attempts', '1');
          await inspect.hset(`${prefix}${NAME}:record:j1`, 'progress', '{');
          const recordOf = queue.getJobRecord;
          if (recordOf === undefined) throw new Error('records are kept on this client');
          expect(await recordOf(NAME, 'j1')).toBeNull();
          expect(await recordOf(NAME, 'j1')).toBeNull();
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain('"j1"');
          expect(warnings[0]).toContain(JSON.stringify(NAME));
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'a body that turned unreadable while a delivery ran it is set aside on requeue',
      { timeout: 20_000 },
      async () => {
        const prefix = `u3q:${crypto.randomUUID()}:`;
        const warnings: string[] = [];
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          keyPrefix: prefix,
          reportWarning: (message) => warnings.push(message),
          visibilityTimeoutMs: 1_000,
        });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          await inspect.hset(
            `${prefix}${NAME}:jobs`,
            'j1',
            JSON.stringify({
              id: 'j1',
              name: NAME,
              data: {},
              attempts: 1,
              maxAttempts: 3,
              availableAtMs: 0,
            }),
          );
          await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'j1');
          const [leased] = await queue.reserve(NAME, 1, Date.now());
          if (leased === undefined) throw new Error('the job was not leased');
          await inspect.hset(`${prefix}${NAME}:jobs`, 'j1', '{"id":"j1","name":"resize"');

          await queue.requeue(NAME, 'j1', Date.now(), 2, leased.claimToken);

          expect(await inspect.zrange(`${prefix}${NAME}:dead`, 0, -1)).toEqual(['j1']);
          expect(await inspect.zrange(`${prefix}${NAME}:processing`, 0, -1)).toEqual([]);
          expect(await inspect.hget(`${prefix}${NAME}:claims`, 'j1')).toBeNull();
          expect(warnings).toHaveLength(1);
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'the scripts read priority and attempts from bodies of any shape without failing',
      { timeout: 30_000 },
      async () => {
        const base = { id: 'v1', name: NAME, data: {}, maxAttempts: 3, availableAtMs: 0 };
        const shapes = ['"high"', '[1,2]', '{"a":1}', 'null', '"nan"', '-3', '1e999'] as const;
        const prefix = `u3v:${crypto.randomUUID()}:`;
        const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          for (const field of ['priority', 'attempts'] as const) {
            for (const shape of shapes) {
              const raw = JSON.stringify(base).replace(/\}$/, `,"${field}":${shape}}`);
              expect(() => JSON.parse(raw)).not.toThrow();
              // Due: the reserve reads `attempts` from the body.
              await inspect.hset(`${prefix}${NAME}:jobs`, 'v1', raw);
              await inspect.zadd(`${prefix}${NAME}:ready`, Date.now() - 1_000, 'v1');
              await queue.reserve(NAME, 5, Date.now());
              // Expired lease: the reclaim reads `priority` from the body.
              await inspect.hset(`${prefix}${NAME}:jobs`, 'v1', raw);
              await inspect.zadd(`${prefix}${NAME}:processing`, Date.now() - 5_000, 'v1');
              await inspect.hset(`${prefix}${NAME}:claims`, 'v1', 'stale');
              await queue.reserve(NAME, 5, Date.now());
              const keys = await inspect.keys(`${prefix}${NAME}:*`);
              if (keys.length > 0) await inspect.del(...keys);
            }
          }
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'without eval, an unreadable body goes to the dead set and the good job is returned',
      { timeout: 30_000 },
      async () => {
        const prefix = `u3n:${crypto.randomUUID()}:`;
        const warnings: string[] = [];
        const raw = redisVariant === 'ioredis' ? new Redis(url!, { lazyConnect: true }) : undefined;
        const target =
          redisVariant === 'ioredis'
            ? raw!
            : (redisOptions(redisVariant, url!) as { client: IRedisQueueClient }).client;
        const client = new Proxy(target as object, {
          get(t, prop) {
            const value: unknown = Reflect.get(t, prop);
            if (prop === 'eval') return undefined;
            return typeof value === 'function' ? value.bind(t) : value;
          },
        }) as unknown as IRedisQueueClient;
        const queue = new RedisQueue({
          client,
          keyPrefix: prefix,
          reportWarning: (message) => warnings.push(message),
        });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          await inspect.hset(`${prefix}${NAME}:jobs`, 'bad', '{"id":"bad","name');
          await inspect.hset(
            `${prefix}${NAME}:jobs`,
            'good',
            JSON.stringify({
              id: 'good',
              name: NAME,
              data: {},
              attempts: 1,
              maxAttempts: 3,
              availableAtMs: 0,
            }),
          );
          const now = Date.now();
          await inspect.zadd(`${prefix}${NAME}:ready`, now, 'bad');
          await inspect.zadd(`${prefix}${NAME}:ready`, now, 'good');

          const leased = await queue.reserve<{ n: number }>(NAME, 5, now);
          expect(leased.map((j) => j.id)).toEqual(['good']);
          expect(await inspect.zrange(`${prefix}${NAME}:dead`, 0, -1)).toEqual(['bad']);
          expect(await inspect.zrange(`${prefix}${NAME}:processing`, 0, -1)).toEqual(['good']);
          expect(await inspect.hget(`${prefix}${NAME}:jobs`, 'bad')).toBe('{"id":"bad","name');
          expect(warnings).toHaveLength(1);
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
          raw?.disconnect();
        }
      },
    );
  });
});
