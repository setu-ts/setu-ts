/**
 * Plan M149 D2 — job records against live Redis: the record hash, its
 * `PEXPIRE` on completion, the claim-checked progress write, and the
 * per-priority ready sets.
 *
 * Guarded on `REDIS_URL` through `skip`, so an absent backend reports the
 * suite skipped rather than passed.
 */
import { describe, expect, it, vi } from 'vitest';

import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { REDIS_CLIENTS, redisOptions } from '../../../common/test/fixtures/redis-clients.ts';
import { JobStateUnavailableError } from '@setu-ts/common';
import type { IJob, IRuntimeServices, JobStateRecord } from '@setu-ts/common';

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

// L12 note: state transitions here are driven by bounded `waitFor`-style
// polls inside each test where needed; no fixed sleeps stand in for polls.
/** bounded wait on a flag. */
async function until(done: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!done()) throw new Error('condition not reached within the bound');
}

/** polls `getJob` bounded until the state matches — no fixed sleeps. */
async function waitForState(
  service: QueueService,
  name: string,
  id: string,
  state: JobStateRecord['state'],
  timeoutMs: number,
): Promise<JobStateRecord> {
  const deadline = Date.now() + timeoutMs;
  let last: JobStateRecord | null = null;
  while (Date.now() < deadline) {
    last = await service.getJob(name, id);
    if (last !== null && last.state === state) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`job did not reach ${state} within the bound (last: ${last?.state ?? 'none'})`);
}

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const url = process.env['REDIS_URL'];

  describe('job records against live Redis', { skip: url === undefined }, () => {
    it('completes a job: the record carries the result and a PEXPIRE', async () => {
      const name = `m149-state:${crypto.randomUUID()}`;
      const queue = new RedisQueue(redisOptions(redisVariant, url!));
      const service = new QueueService(queue, realRuntime(), { pollIntervalMs: 50 });
      const { Redis } = await import('ioredis');
      const inspect = new Redis(url!);
      try {
        await service.connect();
        service.process(name, () => Promise.resolve({ width: 640 }));
        const id = await service.add(name, {});
        const record = await waitForState(service, name, id, 'completed', 5_000);
        expect(record.result).toEqual({ width: 640 });
        // The record hash sits at the committed key, with the retention on it.
        const recordKey = `queue:${name}:record:${id}`;
        expect(await inspect.exists(recordKey)).toBe(1);
        // The retention is on the record, in milliseconds.
        const ttl = await inspect.pttl(recordKey);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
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
    }, 15_000);

    it('acknowledges a result with a throwing getter and runs the job once', async () => {
      const name = `m149-state:${crypto.randomUUID()}`;
      const queue = new RedisQueue({
        ...redisOptions(redisVariant, url!),
        visibilityTimeoutMs: 1_000,
      });
      const service = new QueueService(queue, realRuntime(), { pollIntervalMs: 50 });
      const { Redis } = await import('ioredis');
      const inspect = new Redis(url!);
      const ack = vi.spyOn(queue, 'ack');
      const processor = vi.fn(() => ({
        get value(): never {
          throw new Error('cannot read result');
        },
      }));
      try {
        await service.connect();
        service.process(name, processor);
        const id = await service.add(name, {}, { maxAttempts: 2 });
        const record = await waitForState(service, name, id, 'completed', 4_000);

        expect(record.attempts).toBe(1);
        expect(record.result).toBeUndefined();
        expect(record.failure).toEqual({ name: 'JobResultNotSerializableError' });
        expect(await inspect.zscore(`queue:${name}:processing`, id)).toBeNull();
        expect(await inspect.hexists(`queue:${name}:jobs`, id)).toBe(0);
        expect(ack).toHaveBeenCalledTimes(1);
        expect(processor).toHaveBeenCalledTimes(1);
      } finally {
        await service.disconnect().catch(() => undefined);
        try {
          const keys = await inspect.keys(`queue:${name}:*`);
          if (keys.length > 0) await inspect.del(...keys);
        } finally {
          inspect.disconnect();
        }
      }
    }, 15_000);

    it('writes progress through the claim-checked script while the job runs', async () => {
      const name = `m149-state:${crypto.randomUUID()}`;
      const queue = new RedisQueue(redisOptions(redisVariant, url!));
      const service = new QueueService(queue, realRuntime(), { pollIntervalMs: 50 });
      const { Redis } = await import('ioredis');
      const inspect = new Redis(url!);
      const hold = Promise.withResolvers<void>();
      try {
        await service.connect();
        service.process(name, async (job: IJob) => {
          await job.updateProgress({ step: 'half' });
          await hold.promise;
        });
        const id = await service.add(name, {});
        // Poll until the progress write is on the active record.
        const deadline = Date.now() + 5_000;
        let record: JobStateRecord | null = null;
        while (Date.now() < deadline) {
          record = await service.getJob(name, id);
          if (record !== null && record.state === 'active' && record.progress !== undefined) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(record?.state).toBe('active');
        expect(record?.progress).toEqual({ step: 'half' });

        hold.resolve();
        const finished = await waitForState(service, name, id, 'completed', 5_000);
        expect(finished.state).toBe('completed');
      } finally {
        hold.resolve();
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
    }, 15_000);

    it('reads the record a consumer keeps for a job a producer enqueued without records', async () => {
      const name = `m149-state:${crypto.randomUUID()}`;
      const producer = new RedisQueue({ ...redisOptions(redisVariant, url!), results: false });
      const consumer = new RedisQueue(redisOptions(redisVariant, url!));
      const service = new QueueService(consumer, realRuntime(), { pollIntervalMs: 50 });
      const { Redis } = await import('ioredis');
      const inspect = new Redis(url!);
      try {
        await producer.connect();
        await producer.enqueue({
          id: 'mixed-1',
          name,
          data: {},
          attempts: 1,
          maxAttempts: 3,
          availableAtMs: 0,
        });
        expect(await inspect.exists(`queue:${name}:record:mixed-1`)).toBe(0);
        await service.connect();
        service.process(name, () => Promise.resolve({ sent: true }));
        const record = await waitForState(service, name, 'mixed-1', 'completed', 4_000);

        // The consumer's reserve created the record without `id` or `name`.
        expect(await inspect.hget(`queue:${name}:record:mixed-1`, 'id')).toBeNull();
        expect(record).toMatchObject({
          id: 'mixed-1',
          name,
          state: 'completed',
          attempts: 1,
          result: { sent: true },
        });
      } finally {
        await service.disconnect().catch(() => undefined);
        await producer.disconnect().catch(() => undefined);
        try {
          const keys = await inspect.keys(`queue:${name}:*`);
          if (keys.length > 0) await inspect.del(...keys);
        } finally {
          inspect.disconnect();
        }
      }
    }, 15_000);

    it('keeps no record keys at all with results: false (no record leak)', async () => {
      const name = `m149-norecs:${crypto.randomUUID()}`;
      const queue = new RedisQueue({ ...redisOptions(redisVariant, url!), results: false });
      const service = new QueueService(queue, realRuntime(), { pollIntervalMs: 50 });
      const { Redis } = await import('ioredis');
      const inspect = new Redis(url!);
      try {
        await service.connect();
        let ran = false;
        let completedCount = 0;
        service.process(name, () => {
          ran = true;
          completedCount++;
          return Promise.resolve({ width: 640 });
        });
        const id = await service.add(name, {});
        // The job is observed RUNNING AND COMPLETING — the old fixed sleep
        // made this test pass vacuously when the job was never reserved.
        await until(() => completedCount >= 1, 5_000);
        expect(ran).toBe(true);

        // getJob refuses (no records kept)…
        await expect(service.getJob(name, id)).rejects.toThrow(JobStateUnavailableError);
        // …and NO record key was ever written: neither the reserve's active
        // write nor the completion's finish leaves anything behind, so nothing
        // can outlive the expiry that is never set.
        const recordKeys = await inspect.keys(`queue:${name}:record:*`);
        expect(recordKeys).toEqual([]);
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
    }, 15_000);
  });
});
