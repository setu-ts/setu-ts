import { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import {
  REDIS_CLIENTS,
  injectedRedis,
  redisOptions,
} from '../../../common/test/fixtures/redis-clients.ts';
import type { RedisClientCase } from '../../../common/test/fixtures/redis-clients.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import type { IRedisQueueClient, StoredJob } from '../../src/interfaces/index.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { active, everyMinute, row } from '../fixtures/recurring.ts';

const url = process.env['REDIS_URL'];

/** Falls due half a year from now, so no real occurrence arrives while a test runs. */
const farAway = `0 0 1 ${((new Date().getMonth() + 6) % 12) + 1} *`;

async function withRedis(
  variant: RedisClientCase,
  test: (harness: {
    inspect: Redis;
    prefix: string;
    make: (plain?: boolean) => RedisQueue;
    now: () => Promise<number>;
    warnings: string[];
  }) => Promise<void>,
): Promise<void> {
  const prefix = `recurring-real:${crypto.randomUUID()}:`;
  const inspect = new Redis(url!, { commandTimeout: 2_000 });
  const warnings: string[] = [];
  const stores: RedisQueue[] = [];
  const closeClients: (() => void)[] = [];
  try {
    await test({
      inspect,
      prefix,
      warnings,
      make(plain = false) {
        if (plain) {
          const owned = injectedRedis(variant, url!);
          closeClients.push(owned.disconnect);
          const client: IRedisQueueClient = new Proxy(owned.client, {
            get(target, key) {
              if (key === 'eval') return undefined;
              const attribute: unknown = Reflect.get(target, key, target);
              return typeof attribute === 'function' ? attribute.bind(target) : attribute;
            },
          });
          const adapter = new RedisQueue({
            client,
            keyPrefix: prefix,
            reportWarning: (message) => warnings.push(message),
          });
          stores.push(adapter);
          return adapter;
        }
        const adapter = new RedisQueue({
          ...redisOptions(variant, url!, 2_000),
          keyPrefix: prefix,
          reportWarning: (message) => warnings.push(message),
        });
        stores.push(adapter);
        return adapter;
      },
      async now() {
        const [seconds, micros] = await inspect.time();
        return Number(seconds) * 1_000 + Math.floor(Number(micros) / 1_000);
      },
    });
  } finally {
    try {
      await Promise.allSettled(stores.map((store) => store.disconnect()));
      let cursor = '0';
      do {
        const [next, keys] = await inspect.scan(cursor, 'MATCH', prefix + '*', 'COUNT', 500);
        cursor = next;
        if (keys.length > 0) await inspect.del(...keys);
      } while (cursor !== '0');
    } finally {
      for (const close of closeClients) close();
      inspect.disconnect();
    }
  }
}

function job(id: string, name = 'beat'): StoredJob {
  return { id, name, data: null, attempts: 0, maxAttempts: 3, availableAtMs: 0 };
}

describe.each(REDIS_CLIENTS)('recurring schedules on %s', (variant) => {
  it.skipIf(url === undefined)(
    'three starts on three replicas leave one schedule and fire each occurrence once on Redis time',
    async () => {
      await withRedis(variant, async ({ inspect, prefix, make, now }) => {
        const runtimes = [
          new FakeRuntimeServices(0),
          new FakeRuntimeServices(0),
          new FakeRuntimeServices(0),
        ];
        for (const runtime of runtimes)
          vi.spyOn(runtime, 'uuid').mockImplementation(() => crypto.randomUUID());
        const stores = runtimes.map(() => make());
        const services = runtimes.map(
          (runtime, index) => new QueueService(stores[index], runtime, { pollIntervalMs: 100 }),
        );
        try {
          for (let startup = 0; startup < 3; startup++) {
            await Promise.all(
              services.map(async (service) => {
                await service.connect();
                await service.addRecurring('beat', { count: 1 }, { cron: farAway });
              }),
            );
            await expect(services[0].listRecurring()).resolves.toMatchObject([{ id: 'beat' }]);
            if (startup < 2) await Promise.all(services.map((service) => service.disconnect()));
          }
          const serverTime = await now();
          expect((await services[0].listRecurring())[0].nextRunAt.getTime()).toBeGreaterThan(
            serverTime,
          );
          const fires = stores.map((store) => vi.spyOn(store, 'fireRecurring'));
          const writes = stores.map((store) => vi.spyOn(store, 'fetchRecurringDue'));
          for (let count = 1; count <= 4; count++) {
            await inspect.zadd(prefix + 'schedules.due', serverTime - count * 120_000, 'beat');
            await Promise.all(runtimes.map((runtime) => runtime.advanceMs(100)));
            await vi.waitFor(
              async () => {
                expect(await inspect.zcard(prefix + 'beat:ready')).toBe(count);
                expect(
                  Number(await inspect.zscore(prefix + 'schedules.due', 'beat')),
                ).toBeGreaterThan(await now());
                for (const read of writes) {
                  expect(read).toHaveBeenCalledTimes(count);
                  await read.mock.results.at(-1)?.value;
                }
                for (const fire of fires)
                  if (fire.mock.results.at(-1) !== undefined) await fire.mock.results.at(-1)?.value;
              },
              { timeout: 2_000 },
            );
          }
          const taken = await stores[0].reserve('beat', 10, 0);
          expect(taken).toHaveLength(4);
          expect(taken.every(({ data }) => JSON.stringify(data) === '{"count":1}')).toBe(true);
        } finally {
          await Promise.allSettled(services.map((service) => service.disconnect()));
        }
      });
    },
  );

  it.skipIf(url === undefined)(
    'twelve concurrent fires for each of a hundred due occurrences add a hundred jobs',
    async () => {
      await withRedis(variant, async ({ inspect, prefix, make, now }) => {
        const stores = Array.from({ length: 12 }, () => make());
        await Promise.all(stores.map((store) => store.connect()));
        const time = await now();
        const seed = inspect.pipeline();
        for (let i = 0; i < 101; i++) {
          const scheduled = row(String(i), 'beat');
          seed.hset(prefix + 'schedules', scheduled.id, scheduled.raw!);
          seed.zadd(prefix + 'schedules.due', time - 1, scheduled.id);
        }
        await seed.exec();
        const { due } = await stores[0].fetchRecurringDue(0, () => 'epoch', active);
        expect(due).toHaveLength(100);
        const results = await Promise.all(
          due.flatMap((schedule) =>
            stores.map((store, n) =>
              store.fireRecurring(
                schedule,
                {
                  job: job(`job-${schedule.id}-${n}`),
                  nextRunAtMs: time + 60_000,
                },
                active,
              ),
            ),
          ),
        );
        expect(results.filter(Boolean)).toHaveLength(100);
        expect(await inspect.zcard(prefix + 'beat:ready')).toBe(100);
        const id = (await inspect.zrange(prefix + 'beat:ready', 0, 0))[0];
        await expect(stores[0].getJobRecord?.('beat', id)).resolves.toMatchObject({
          id,
          name: 'beat',
          state: 'waiting',
        });
      });
    },
    15_000,
  );

  it.skipIf(url === undefined)(
    'retains active registrations through data loss and forgets remote removals before the next loss',
    async () => {
      await withRedis(variant, async ({ inspect, prefix, make, warnings }) => {
        const a = make();
        const b = make();
        await Promise.all([a.connect(), b.connect()]);
        const key = prefix + 'schedules';
        const due = key + '.due';
        const epoch = key + '.epoch';
        const first = row('first', 'beat');
        const second = row('second', 'beat');
        const removed = row('removed', 'beat');
        await a.storeRecurring(first.id, everyMinute, first.raw!, 0, 'epoch-1');
        await a.storeRecurring(removed.id, everyMinute, removed.raw!, 0, 'epoch-1');
        await b.storeRecurring(second.id, everyMinute, second.raw!, 0, 'epoch-1');
        await expect(b.removeRecurring(removed.id)).resolves.toBe(true);
        await a.fetchRecurringDue(0, () => 'unused', active);
        await expect(a.listRecurring()).resolves.toMatchObject([{ id: 'first' }, { id: 'second' }]);
        expect(await inspect.get(epoch)).toBe('epoch-1');
        await inspect.del(key, due, epoch);
        await Promise.all([
          a.fetchRecurringDue(0, () => 'epoch-2a', active),
          b.fetchRecurringDue(0, () => 'epoch-2b', active),
        ]);
        await expect(a.listRecurring()).resolves.toMatchObject([{ id: 'first' }, { id: 'second' }]);
        await expect(b.listRecurring()).resolves.toMatchObject([{ id: 'first' }, { id: 'second' }]);
        const epochAfterLoss = await inspect.get(epoch);
        expect(['epoch-2a', 'epoch-2b']).toContain(epochAfterLoss);
        await Promise.all([
          a.fetchRecurringDue(0, () => 'unused', active),
          b.fetchRecurringDue(0, () => 'unused', active),
        ]);
        expect(await inspect.get(epoch)).toBe(epochAfterLoss);
        expect(await inspect.hexists(key, removed.id)).toBe(0);
        expect(warnings.filter((message) => message.includes('were gone from Redis'))).toHaveLength(
          2,
        );
      });
    },
  );

  it.skipIf(url === undefined)(
    'isolates schedule keys, warns about legacy entries, and sets aside impossible cron and unreadable bodies',
    async () => {
      await withRedis(variant, async ({ inspect, prefix, make, warnings }) => {
        const legacyDue = prefix + 'recurring:due';
        await inspect.zadd(legacyDue, 1, 'legacy-id');
        const store = make();
        const runtime = new FakeRuntimeServices(0);
        const warn = vi.fn();
        const service = new QueueService(store, runtime, {
          pollIntervalMs: 100,
          logger: { warn, error: vi.fn() },
        });
        await service.connect();
        try {
          await service.addRecurring('valid', {}, { cron: everyMinute });
          const key = prefix + 'schedules';
          const before = await inspect.hgetall(key);
          for (const name of ['recurring', 'schedules', 'schedules.due'])
            await service.add(name, {});
          expect(await inspect.hgetall(key)).toEqual(before);
          expect(await inspect.zrange(legacyDue, 0, -1)).toEqual(['legacy-id']);

          const noDate = row('impossible', 'impossible', { private: 'body' }, '0 0 31 2 *');
          await inspect.hset(key, {
            impossible: noDate.raw!,
            empty: '',
            huge: row('huge', 'huge').raw!,
          });
          await inspect.zadd(
            key + '.due',
            -1,
            'impossible',
            -1,
            'empty',
            '-inf',
            'huge',
            -1,
            'missing',
          );
          await runtime.advanceMs(300);
          await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(4), { timeout: 2_000 });
          for (const id of ['impossible', 'empty', 'huge', 'missing']) {
            expect(warn).toHaveBeenCalledWith('queue set aside an unreadable recurring schedule', {
              id,
            });
            expect(await inspect.zscore(key + '.due', id)).toBeNull();
            expect(await inspect.hlen(prefix + id + ':jobs')).toBe(0);
          }
          expect(await inspect.hmget(key, 'impossible', 'empty')).toEqual([noDate.raw, '']);
          await runtime.advanceMs(300);
          expect(warn).toHaveBeenCalledTimes(4);
          expect(warnings).toEqual([
            expect.stringMatching(/recurring:due holds 1 recurring schedules.*addRecurring/),
          ]);
        } finally {
          await service.disconnect();
        }
      });
    },
  );

  it.skipIf(url === undefined)(
    'separate commands support replacement, firing, listing and removal without eval',
    async () => {
      await withRedis(variant, async ({ inspect, prefix, make, now }) => {
        const store = make(true);
        await store.connect();
        const schedule = row('external', 'beat');
        const key = prefix + 'schedules';
        await store.storeRecurring(schedule.id, everyMinute, schedule.raw!, 0, 'epoch');
        // A run of this schedule that is overdue: the last full minute.
        const past = Math.floor((await now()) / 60_000) * 60_000;
        await inspect.zadd(key + '.due', past, schedule.id);
        await store.storeRecurring(
          schedule.id,
          everyMinute,
          row(schedule.id, 'beat', 'new').raw!,
          0,
          'unused',
        );
        expect(await inspect.zscore(key + '.due', schedule.id)).toBe(String(past));
        const {
          due: [due],
          nowMs,
        } = await store.fetchRecurringDue(0, () => 'unused', active);
        await expect(
          store.fireRecurring(
            due,
            {
              job: { ...job('plain'), availableAtMs: nowMs },
              nextRunAtMs: nowMs + 60_000,
            },
            active,
          ),
        ).resolves.toBe(true);
        expect(await inspect.zcard(prefix + 'beat:ready')).toBe(1);
        await expect(store.listRecurring()).resolves.toEqual([
          { id: schedule.id, cron: everyMinute, name: 'beat', nextRunAt: new Date(nowMs + 60_000) },
        ]);
        await inspect.del(key, key + '.due', key + '.epoch');
        await store.fetchRecurringDue(0, () => 'restored', active);
        expect(await inspect.get(key + '.epoch')).toBe('restored');
        await expect(store.listRecurring()).resolves.toMatchObject([{ id: schedule.id }]);
        await expect(store.removeRecurring(schedule.id)).resolves.toBe(true);
        await expect(store.removeRecurring(schedule.id)).resolves.toBe(false);
        await expect(store.listRecurring()).resolves.toEqual([]);
      });
    },
  );

  it.skipIf(url === undefined)(
    'keeps a readable Unicode body and recomputes missing or unreadable storage',
    async () => {
      await withRedis(variant, async ({ inspect, prefix, make, now }) => {
        const store = make();
        await store.connect();
        const id = 'constructor';
        const scheduled = row(id, 'beat', '\ud800');
        await store.storeRecurring(id, everyMinute, scheduled.raw!, 0, 'epoch');
        const key = prefix + 'schedules';
        const past = (await now()) - 5_000;
        await inspect.zadd(key + '.due', past, id);
        await store.storeRecurring(
          id,
          everyMinute,
          row(id, 'other', { changed: true }).raw!,
          0,
          'unused',
        );
        expect(await inspect.zscore(key + '.due', id)).toBe(String(past));
        await inspect.zrem(key + '.due', id);
        await store.storeRecurring(id, everyMinute, scheduled.raw!, 0, 'unused');
        expect(Number(await inspect.zscore(key + '.due', id))).toBeGreaterThan(past);
        await inspect.zadd(key + '.due', past, id);
        await inspect.hset(key, id, '');
        await store.storeRecurring(id, everyMinute, scheduled.raw!, 0, 'unused');
        expect(Number(await inspect.zscore(key + '.due', id))).toBeGreaterThan(past);
        expect(await inspect.hget(key, id)).toBe(scheduled.raw);
      });
    },
  );

  it.skipIf(url === undefined)(
    'replaces and sets aside a stored schedule whose bytes are not UTF-8',
    async () => {
      await withRedis(variant, async ({ inspect, prefix, make }) => {
        const store = make();
        await store.connect();
        const key = prefix + 'schedules';
        const bytes = Buffer.concat([Buffer.from('{"id":"a"'), Buffer.from([0xff, 0xfe])]);
        await inspect.hset(key, { a: bytes, b: bytes });
        await inspect.zadd(key + '.due', 1, 'a', 1, 'b');
        const schedule = row('a', 'beat');
        await store.storeRecurring('a', everyMinute, schedule.raw!, 0, 'epoch');
        expect(await inspect.hget(key, 'a')).toBe(schedule.raw);
        const { due } = await store.fetchRecurringDue(0, () => 'unused', active);
        expect(due.map(({ id }) => id)).toEqual(['b']);
        await expect(store.fireRecurring(due[0]!, null, active)).resolves.toBe(true);
        expect(await inspect.zscore(key + '.due', 'b')).toBeNull();
        expect(await inspect.hgetBuffer(key, 'b')).toEqual(bytes);
      });
    },
  );

  it.skipIf(url === undefined)(
    'a failed fire keeps its old score and body checks fence stale reads',
    async () => {
      await withRedis(variant, async ({ inspect, prefix, make, now }) => {
        const store = make();
        await store.connect();
        const original = row('id', 'beat');
        await store.storeRecurring(original.id, everyMinute, original.raw!, 0, 'epoch');
        const time = await now();
        const dueKey = prefix + 'schedules.due';
        await inspect.zadd(dueKey, time - 1, original.id);
        const {
          due: [due],
        } = await store.fetchRecurringDue(0, () => 'unused', active);
        const next = { job: job('retry'), nextRunAtMs: time + 60_000 };
        const ready = prefix + 'beat:ready';
        await inspect.set(ready, 'wrong type');
        await expect(store.fireRecurring(due, next, active)).rejects.toThrow(
          'RedisQueue recurring schedule command failed',
        );
        expect(await inspect.zscore(dueKey, original.id)).toBe(String(time - 1));
        expect(await inspect.hlen(prefix + 'beat:jobs')).toBe(0);
        await inspect.del(ready);
        await store.storeRecurring(
          original.id,
          everyMinute,
          row(original.id, 'beat', 'replacement').raw!,
          0,
          'unused',
        );
        await expect(store.fireRecurring(due, next, active)).resolves.toBe(false);
        const {
          due: [updated],
        } = await store.fetchRecurringDue(0, () => 'unused', active);
        await expect(store.fireRecurring(updated, next, active)).resolves.toBe(true);
        await expect(store.fireRecurring(updated, next, active)).resolves.toBe(false);
        expect(await inspect.zcard(ready)).toBe(1);
      });
    },
  );

  it
    .skipIf(url === undefined)
    .each(
      (['fired', 'fired into the past', 'set aside', 'removed'] as const).flatMap((how) => [
        [how, false] as const,
        [how, true] as const,
      ]),
    )(
    'reads the schedules after the ones another instance %s, without eval: %s',
    async (how, plain) => {
      await withRedis(variant, async ({ inspect, prefix, make, now }) => {
        const [a, b] = [make(plain), make(plain)];
        await a.connect();
        await b.connect();
        const time = await now();
        for (let i = 0; i < 160; i++) {
          const id = `s${String(i).padStart(3, '0')}`;
          await inspect.hset(prefix + 'schedules', id, row(id, 'beat').raw!);
          await inspect.zadd(prefix + 'schedules.due', time - 1_000 + i, id);
        }
        const { due } = await a.fetchRecurringDue(0, () => 'epoch', active);
        await b.fetchRecurringDue(0, () => 'epoch', active);
        expect(due).toHaveLength(100);
        for (const [i, one] of due.entries()) {
          const nextRunAtMs = how === 'fired' ? time + 60_000 : time - 500;
          const next = how === 'set aside' ? null : { job: job(`job-${one.id}`), nextRunAtMs };
          const [first, second] = i % 2 === 0 ? [a, b] : [b, a];
          if (how === 'removed') {
            await inspect.hdel(prefix + 'schedules', one.id);
            await inspect.zrem(prefix + 'schedules.due', one.id);
          }
          expect(await first.fireRecurring(one, next, active)).toBe(how !== 'removed');
          expect(await second.fireRecurring(one, next, active)).toBe(false);
        }
        for (const store of [a, b]) {
          const rest = (await store.fetchRecurringDue(0, () => 'epoch', active)).due;
          expect([rest.length, rest[0]?.id]).toEqual([
            how === 'fired into the past' ? 100 : 60,
            's100',
          ]);
        }
        expect(await inspect.zcard(prefix + 'beat:ready')).toBe(how.startsWith('fired') ? 100 : 0);
      });
    },
  );
});

it.skipIf(url === undefined)(
  'a brief Redis pause spanning several polls adds one missed occurrence',
  async () => {
    await withRedis('ioredis', async ({ inspect, prefix, make, now }) => {
      const store = make();
      const runtime = new FakeRuntimeServices(0);
      const service = new QueueService(store, runtime, { pollIntervalMs: 100 });
      await service.connect();
      try {
        await service.addRecurring('beat', null, { cron: everyMinute });
        await inspect.zadd(prefix + 'schedules.due', (await now()) - 180_000, 'beat');
        const due = vi.spyOn(store, 'fetchRecurringDue');
        await inspect.call('CLIENT', 'PAUSE', 250, 'ALL');
        await runtime.advanceMs(500);
        expect(due).toHaveBeenCalledTimes(1);
        await vi.waitFor(async () => expect(await inspect.zcard(prefix + 'beat:ready')).toBe(1), {
          timeout: 2_000,
        });
        await runtime.advanceMs(500);
        await due.mock.results.at(-1)?.value;
        expect(await inspect.zcard(prefix + 'beat:ready')).toBe(1);
      } finally {
        await service.disconnect();
      }
    });
  },
);
