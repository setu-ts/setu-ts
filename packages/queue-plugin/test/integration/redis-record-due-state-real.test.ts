/**
 * The state a stored record reports while a job waits: every record the
 * scripts write carries the due time of the job on the server's clock, the
 * record read answers `waiting` for a job whose wait is over although
 * nothing has touched it, a put-back counts no attempt of its own, and the
 * number the next delivery sees is the one the store always gave. Every
 * shared state sequence runs over the memory store and over this store, and
 * both must answer the same. Runs for ioredis and for node-redis through
 * `fromNodeRedis`.
 *
 * Guarded on `REDIS_URL` through `skip`, so an absent backend reports the
 * suite skipped rather than passed.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { JOB_STATE_SEQUENCES } from '../fixtures/store-tables.ts';
import type { JobStateSequence } from '../fixtures/store-tables.ts';
import { REDIS_CLIENTS, redisOptions } from '../../../common/test/fixtures/redis-clients.ts';
import type { JobStateRecord } from '@setu-ts/common';
import type { StoredJob } from '../../src/interfaces/index.ts';

const HOUR = 3_600_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Answer = { readonly state: string; readonly attempts: number } | null;

/**
 * What a store needs to walk one state sequence. Times go in as the
 * sequence gives them; the Redis side maps them onto the server's clock.
 */
interface StoreRun {
  enqueue(job: StoredJob): Promise<void>;
  reserve(name: string): Promise<StoredJob | undefined>;
  requeue(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    token: string | undefined,
    waitMs: number | undefined,
  ): Promise<void>;
  deadLetter(name: string, id: string, token: string | undefined): Promise<void>;
  ack(name: string, id: string, token: string | undefined): Promise<void>;
  advance(toMs: number): Promise<void>;
  read(name: string, id: string): Promise<JobStateRecord | null>;
}

/** The memory store, connected, on a clock the walk moves forward. */
async function memoryRun(): Promise<StoreRun & { disconnect(): Promise<void> }> {
  const clock = { now: 1000 };
  const store = new MemoryQueue({ now: () => clock.now });
  await store.connect();
  return {
    enqueue: (job) => store.enqueue(job),
    reserve: async (name) => (await store.reserve(name, 1, clock.now))[0],
    requeue: (name, id, availableAtMs, attempts, token, waitMs) =>
      store.requeue(name, id, availableAtMs, attempts, token, waitMs),
    deadLetter: (name, id, token) => store.deadLetter(name, id, clock.now, token),
    ack: (name, id, token) => store.ack(name, id, token),
    advance: (toMs) => {
      clock.now = toMs;
      return Promise.resolve();
    },
    read: (name, id) => store.getJobRecord(name, id),
    disconnect: () => store.disconnect(),
  };
}

/**
 * Walks one sequence and answers with the record after every read step.
 * `reserve` and `read` hand the delivery's claim to the next settle step,
 * as the service does.
 */
async function runSequence(seq: JobStateSequence, store: StoreRun): Promise<Answer[]> {
  const name = `work:${crypto.randomUUID()}`;
  let token: string | undefined;
  const answers: Answer[] = [];
  const job = (availableAtMs: number): StoredJob => ({
    id: 'j1',
    name,
    data: {},
    attempts: 0,
    maxAttempts: 3,
    availableAtMs,
  });
  for (const step of seq.steps) {
    const action = step.action;
    switch (action.kind) {
      case 'add':
        await store.enqueue(job(action.availableAtMs));
        break;
      case 'reserve': {
        const delivered = await store.reserve(name);
        token = delivered?.claimToken;
        break;
      }
      case 'requeue':
        await store.requeue(
          name,
          'j1',
          action.availableAtMs,
          action.attempts,
          token,
          action.waitMs,
        );
        break;
      case 'deadLetter':
        await store.deadLetter(name, 'j1', token);
        break;
      case 'ack':
        await store.ack(name, 'j1', token);
        break;
      case 'advance':
        await store.advance(action.toMs);
        break;
      case 'read': {
        const record = await store.read(name, 'j1');
        answers.push(record === null ? null : { state: record.state, attempts: record.attempts });
        break;
      }
    }
  }
  return answers;
}

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const url = process.env['REDIS_URL'];

  describe('the state a record reports while a job waits', { skip: url === undefined }, () => {
    /** The key prefix of the tests without one of their own; deleted at the end. */
    const shared = `u4s:${crypto.randomUUID()}:`;
    afterAll(async () => {
      const inspect = new Redis(url!);
      try {
        const keys = await inspect.keys(`${shared}*`);
        if (keys.length > 0) await inspect.del(...keys);
      } finally {
        inspect.disconnect();
      }
    });

    it(
      'runs every shared state sequence over the memory store and this store with the same answers',
      { timeout: 60_000 },
      async () => {
        const inspect = new Redis(url!);
        try {
          for (const seq of JOB_STATE_SEQUENCES) {
            // Every sequence starts on a fresh clock: the table's times begin
            // at 1000, the memory store's clock begins there, and the Redis
            // side puts the sequence's times onto the server's clock as it
            // stands when the sequence starts. An `advance` becomes the real
            // wait between the two moments.
            const memory = await memoryRun();
            const [seconds, micros] = await inspect.time();
            const offset = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000) - 1000;
            const memoryAnswers = await runSequence(seq, memory);
            await memory.disconnect();

            const expected = seq.steps
              .filter((step) => step.expect !== null)
              .map((step) => step.expect);
            expect(memoryAnswers, seq.name).toEqual(expected);

            const queue = new RedisQueue({
              ...redisOptions(redisVariant, url!),
              keyPrefix: shared,
            });
            try {
              await queue.connect();
              const redisRun: StoreRun = {
                enqueue: (job) =>
                  queue.enqueue({ ...job, availableAtMs: job.availableAtMs + offset }),
                reserve: async (name) => (await queue.reserve(name, 1, Date.now()))[0],
                requeue: (name, id, availableAtMs, attempts, token, waitMs) =>
                  queue.requeue(name, id, availableAtMs + offset, attempts, token, waitMs),
                deadLetter: (name, id, token) => queue.deadLetter(name, id, Date.now(), token),
                ack: (name, id, token) => queue.ack(name, id, token),
                advance: async (toMs) => {
                  const waitMs = toMs + offset - Date.now();
                  if (waitMs > 0) await sleep(Math.min(waitMs + 25, 2_000));
                },
                read: (name, id) => {
                  const recordOf = queue.getJobRecord;
                  if (recordOf === undefined) throw new Error('records are kept on this client');
                  return recordOf(name, id);
                },
              };
              const answers = await runSequence(seq, redisRun);
              expect(answers, `${seq.name} on ${redisVariant}`).toEqual(memoryAnswers);
            } finally {
              await queue.disconnect().catch(() => undefined);
            }
          }
        } finally {
          inspect.disconnect();
        }
      },
    );

    it(
      'a delayed job reads delayed before and waiting after its time, untouched',
      { timeout: 20_000 },
      async () => {
        const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: shared });
        try {
          await queue.connect();
          const recordOf = queue.getJobRecord;
          if (recordOf === undefined) throw new Error('records are kept on this client');
          const name = `due:${crypto.randomUUID()}`;
          await queue.enqueue(
            { id: 'j1', name, data: {}, attempts: 0, maxAttempts: 3, availableAtMs: 0 },
            300,
          );
          expect((await recordOf(name, 'j1'))?.state).toBe('delayed');
          await sleep(400);
          expect((await recordOf(name, 'j1'))?.state).toBe('waiting');
          expect((await recordOf(name, 'j1'))?.attempts).toBe(0);
        } finally {
          await queue.disconnect().catch(() => undefined);
        }
      },
    );

    it(
      'a caller clock an hour ahead or behind does not change the answer',
      { timeout: 30_000 },
      async () => {
        const answers: Record<string, Answer[]> = {};
        for (const offset of [HOUR, -HOUR]) {
          const name = `skew:${crypto.randomUUID()}`;
          const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: shared });
          const skewedNow = () => Date.now() + offset;
          const run: Answer[] = [];
          try {
            await queue.connect();
            const recordOf = queue.getJobRecord;
            if (recordOf === undefined) throw new Error('records are kept on this client');
            // What the service passes: the carried time of the caller's own
            // clock, beside a wait the server measures.
            await queue.enqueue(
              { id: 'j1', name, data: {}, attempts: 0, maxAttempts: 3, availableAtMs: skewedNow() },
              0,
            );
            run.push(
              await recordOf(name, 'j1').then((r) => r && { state: r.state, attempts: r.attempts }),
            );
            const [leased] = await queue.reserve(name, 1, skewedNow());
            if (leased === undefined) throw new Error('the job was not leased');
            run.push(
              await recordOf(name, 'j1').then((r) => r && { state: r.state, attempts: r.attempts }),
            );
            await queue.requeue(name, 'j1', skewedNow() + HOUR, 2, leased.claimToken, 250);
            run.push(
              await recordOf(name, 'j1').then((r) => r && { state: r.state, attempts: r.attempts }),
            );
            await sleep(350);
            run.push(
              await recordOf(name, 'j1').then((r) => r && { state: r.state, attempts: r.attempts }),
            );
            answers[offset > 0 ? 'ahead' : 'behind'] = run;
          } finally {
            await queue.disconnect().catch(() => undefined);
          }
        }
        expect(answers['ahead']).toEqual(answers['behind']);
        expect(answers['ahead']).toEqual([
          { state: 'waiting', attempts: 0 },
          { state: 'active', attempts: 1 },
          { state: 'delayed', attempts: 1 },
          { state: 'waiting', attempts: 1 },
        ]);
      },
    );

    it(
      'a record without a due time reads with the state it carries',
      { timeout: 20_000 },
      async () => {
        const prefix = `u4:${crypto.randomUUID()}:`;
        const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), keyPrefix: prefix });
        const inspect = new Redis(url!);
        try {
          await queue.connect();
          const recordOf = queue.getJobRecord;
          if (recordOf === undefined) throw new Error('records are kept on this client');
          const states = ['delayed', 'waiting', 'active', 'completed', 'failed'] as const;
          for (const state of states) {
            await inspect.hset(`${prefix}resize:record:j1`, 'id', 'j1');
            await inspect.hset(`${prefix}resize:record:j1`, 'name', 'resize');
            await inspect.hset(`${prefix}resize:record:j1`, 'state', state);
            await inspect.hset(`${prefix}resize:record:j1`, 'attempts', '2');
            await inspect.hset(`${prefix}resize:record:j1`, 'enqueuedAt', String(Date.now()));
            const record = await recordOf('resize', 'j1');
            expect(record?.state, state).toBe(state);
            expect(record?.attempts).toBe(2);
            await inspect.del(`${prefix}resize:record:j1`);
          }
          // A due time that is no number, and one that is out of every range,
          // leaves the carried state standing too.
          for (const dueAt of ['', 'not-a-number', '99999999999999999999']) {
            await inspect.hset(`${prefix}resize:record:j1`, 'id', 'j1');
            await inspect.hset(`${prefix}resize:record:j1`, 'name', 'resize');
            await inspect.hset(`${prefix}resize:record:j1`, 'state', 'delayed');
            await inspect.hset(`${prefix}resize:record:j1`, 'attempts', '2');
            await inspect.hset(`${prefix}resize:record:j1`, 'dueAt', dueAt);
            expect((await recordOf('resize', 'j1'))?.state, dueAt).toBe('delayed');
            await inspect.del(`${prefix}resize:record:j1`);
          }
          // A due time that has come maps a delayed record to waiting even in
          // a hand-written hash.
          await inspect.hset(`${prefix}resize:record:j1`, 'id', 'j1');
          await inspect.hset(`${prefix}resize:record:j1`, 'name', 'resize');
          await inspect.hset(`${prefix}resize:record:j1`, 'state', 'delayed');
          await inspect.hset(`${prefix}resize:record:j1`, 'attempts', '2');
          await inspect.hset(`${prefix}resize:record:j1`, 'dueAt', String(Date.now() - 5_000));
          expect((await recordOf('resize', 'j1'))?.state).toBe('waiting');
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );

    it(
      'the next delivery sees the attempt number the store always gave',
      { timeout: 30_000 },
      async () => {
        const prefix = `u4a:${crypto.randomUUID()}:`;
        const queue = new RedisQueue({
          ...redisOptions(redisVariant, url!),
          keyPrefix: prefix,
          visibilityTimeoutMs: 1_000,
        });
        const inspect = new Redis(url!);
        const job = (): StoredJob => ({
          id: 'j1',
          name: 'resize',
          data: {},
          attempts: 0,
          maxAttempts: 3,
          availableAtMs: 0,
        });
        try {
          await queue.connect();
          const recordOf = queue.getJobRecord;
          if (recordOf === undefined) throw new Error('records are kept on this client');

          // After a failure: the retry counts the attempt that comes next, and
          // the next delivery sees it.
          await queue.enqueue(job());
          const [first] = await queue.reserve('resize', 1, Date.now());
          if (first === undefined) throw new Error('the job was not leased');
          expect(first.attempts).toBe(1);
          await queue.requeue('resize', 'j1', Date.now(), 2, first.claimToken);
          const [retry] = await queue.reserve('resize', 1, Date.now());
          expect(retry?.attempts).toBe(2);
          expect((await recordOf('resize', 'j1'))?.state).toBe('active');

          // After a lost delivery of that retried job: the lease the second
          // delivery held runs out, the store reclaims the job, and the next
          // delivery counts the stall.
          const deadline = Date.now() + 5_000;
          let expired = false;
          while (!expired && Date.now() < deadline) {
            const score = await inspect.zscore(`${prefix}resize:processing`, 'j1');
            expired = score !== null && Number(score) <= Date.now();
            if (!expired) await sleep(20);
          }
          const [reclaimed] = await queue.reserve('resize', 1, Date.now());
          expect(reclaimed?.attempts).toBe(3);
          // The memory store answers `active` for a started attempt.
          const record = await recordOf('resize', 'j1');
          expect(record?.state).toBe('active');
          expect(record?.attempts).toBe(3);
        } finally {
          await queue.disconnect().catch(() => undefined);
          const keys = await inspect.keys(`${prefix}*`).catch(() => []);
          if (keys.length > 0) await inspect.del(...keys).catch(() => undefined);
          inspect.disconnect();
        }
      },
    );
  });
});
