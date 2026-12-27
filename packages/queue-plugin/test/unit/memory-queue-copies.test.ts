/**
 * MemoryQueue hands out copies: a payload is stored as JSON text, exactly as
 * RedisQueue writes it, and every delivery parses a fresh object. A producer's
 * later mutation or a handler's mutation before a retry never reaches the next
 * attempt, and a payload JSON cannot write rejects with RedisQueue's own error.
 */
import { active, everyMinute, row } from '../fixtures/recurring.ts';
import { describe, expect, it } from 'vitest';
import { QueueService } from '../../src/services/queue-service.ts';
import { readRecurring } from '../../src/adapters/queue-adapter.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';
import { FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';

function job(data: unknown): StoredJob {
  return { id: 'j1', name: 'q', data, attempts: 0, maxAttempts: 3, availableAtMs: 1000 };
}

function cyclic(): unknown {
  const value: Record<string, unknown> = {};
  value.self = value;
  return value;
}

async function connectedMemory(): Promise<MemoryQueue> {
  const queue = new MemoryQueue();
  await queue.connect();
  return queue;
}

async function connectedRedis(): Promise<RedisQueue> {
  const queue = new RedisQueue({ client: new FakeRedisClient() });
  await queue.connect();
  return queue;
}

const payloads: ReadonlyArray<readonly [string, unknown]> = [
  ['object', { a: 1, b: 'two' }],
  ['nested', { outer: { inner: [1, 2, { deep: true }] } }],
  ['array', [1, 'two', { three: 3 }]],
  ['Date', new Date('2026-01-02T03:04:05.000Z')],
  ['undefined', undefined],
  ['null', null],
  ['text', 'hello'],
  ['number', 42],
  ['Map', new Map([['k', 'v']])],
];

describe('MemoryQueue payload copies', () => {
  it.each(payloads)('delivers a %s payload identically to RedisQueue', async (_label, data) => {
    const memory = await connectedMemory();
    const redis = await connectedRedis();
    try {
      await memory.enqueue(job(data));
      await redis.enqueue(job(data));
      const fromMemory = await memory.reserve('q', 1, 1000);
      const fromRedis = await redis.reserve('q', 1, 1000);
      expect(fromMemory).toHaveLength(1);
      expect(fromRedis).toHaveLength(1);
      expect(fromMemory[0]).toEqual(fromRedis[0]);
    } finally {
      await memory.disconnect();
      await redis.disconnect();
    }
  });

  it('a producer mutation after enqueue does not reach the delivery', async () => {
    const memory = await connectedMemory();
    const data = { count: 1 };
    await memory.enqueue(job(data));
    data.count = 999;
    const [delivered] = await memory.reserve('q', 1, 1000);
    expect(delivered.data).toEqual({ count: 1 });
    await memory.disconnect();
  });

  it('a handler mutation before a retry does not reach the next attempt', async () => {
    const memory = await connectedMemory();
    await memory.enqueue(job({ count: 1 }));
    const [first] = await memory.reserve('q', 1, 1000);
    (first.data as { count: number }).count = 999;
    await memory.requeue('q', 'j1', 2000, 1);
    const [second] = await memory.reserve('q', 1, 2000);
    expect(second.data).toEqual({ count: 1 });
    expect(second.attempts).toBe(1);
    expect(second.data).not.toBe(first.data);
    await memory.disconnect();
  });

  it.each([
    ['bigint', { big: 1n }],
    ['cycle', cyclic()],
  ])(
    'rejects a %s payload with the same error as RedisQueue and stores nothing',
    async (_label, data) => {
      const memory = await connectedMemory();
      const redis = await connectedRedis();
      try {
        let memoryError: unknown;
        let redisError: unknown;
        try {
          await memory.enqueue(job(data));
        } catch (error) {
          memoryError = error;
        }
        try {
          await redis.enqueue(job(data));
        } catch (error) {
          redisError = error;
        }
        expect(memoryError).toBeInstanceOf(TypeError);
        expect(redisError).toBeInstanceOf(TypeError);
        expect((memoryError as Error).message).toBe((redisError as Error).message);
        expect(await memory.depths('q')).toMatchObject({ ready: 0, processing: 0, dead: 0 });
        expect(await memory.reserve('q', 1, 1000)).toHaveLength(0);
      } finally {
        await memory.disconnect();
        await redis.disconnect();
      }
    },
  );

  it('getDeadLetters returns parsed copies', async () => {
    const memory = await connectedMemory();
    await memory.enqueue(job({ v: 1 }));
    await memory.reserve('q', 1, 1000);
    await memory.deadLetter('q', 'j1', 1000);
    const first = memory.getDeadLetters('q');
    const second = memory.getDeadLetters('q');
    expect(first[0].data).toEqual({ v: 1 });
    expect(first[0]).not.toBe(second[0]);
    expect(first[0].data).not.toBe(second[0].data);
    (first[0].data as { v: number }).v = 999;
    expect(memory.getDeadLetters('q')[0].data).toEqual({ v: 1 });
    await memory.disconnect();
  });

  it('keeps priority order and depths', async () => {
    const memory = await connectedMemory();
    await memory.enqueue({ ...job({ low: true }), id: 'low', priority: 0 });
    await memory.enqueue({ ...job({ high: true }), id: 'high', priority: 5 });
    expect(await memory.depths('q')).toMatchObject({ ready: 2, processing: 0, dead: 0 });
    const [first] = await memory.reserve('q', 1, 1000);
    expect(first.id).toBe('high');
    expect(await memory.depths('q')).toMatchObject({ ready: 1, processing: 1 });
    await memory.disconnect();
  });

  it('keeps job records', async () => {
    const memory = new MemoryQueue({ now: () => 1000 });
    await memory.connect();
    await memory.enqueue(job({ x: 1 }));
    await memory.reserve('q', 1, 1000);
    await memory.ack('q', 'j1', undefined, JSON.stringify({ ok: true }));
    const record = await memory.getJobRecord('q', 'j1');
    expect(record?.state).toBe('completed');
    expect(record?.result).toEqual({ ok: true });
    await memory.disconnect();
  });
});

describe('MemoryQueue recurring copies', () => {
  it('delivers a recurring payload identically to RedisQueue', async () => {
    const memory = await connectedMemory();
    const client = new FakeRedisClient();
    const redis = new RedisQueue({ client });
    await redis.connect();
    try {
      const stored = row('r1', 'q', { n: 1 });
      await memory.storeRecurring('r1', everyMinute, stored.raw!, 0);
      await redis.storeRecurring('r1', everyMinute, stored.raw!, 0, 'epoch');
      client.serverNowMs = 60_000;
      const { due: fromMemory } = await memory.fetchRecurringDue(60_000);
      const { due: fromRedis } = await redis.fetchRecurringDue(0, () => 'epoch', active);
      expect(fromMemory).toHaveLength(1);
      expect(fromRedis).toHaveLength(1);
      expect(fromMemory[0]).toEqual(fromRedis[0]);
      expect(readRecurring('r1', fromMemory[0].raw)?.data).toEqual({ n: 1 });
    } finally {
      await memory.disconnect();
      await redis.disconnect();
    }
  });

  it('a producer mutation after addRecurring does not reach the occurrence or its next run', async () => {
    const memory = new MemoryQueue();
    const runtime = new FakeRuntimeServices(0);
    const service = new QueueService(memory, runtime, { pollIntervalMs: 100 });
    await service.connect();
    try {
      const data = { n: 1 };
      await service.addRecurring('q', data, { id: 'r1', cron: everyMinute });
      data.n = 999;
      await runtime.advanceMs(60_000);
      const [due] = await memory.reserve('q', 1, runtime.now());
      expect(due.data).toEqual({ n: 1 });
      const {
        due: [later],
      } = await memory.fetchRecurringDue(120_000);
      const again = readRecurring('r1', later.raw)?.data;
      expect(again).not.toBe(due.data);
      expect(again).toEqual({ n: 1 });
      expect(later.nextRunAtMs).toBe(120_000);
    } finally {
      await service.disconnect();
    }
  });

  it('rejects a recurring payload JSON cannot write, storing nothing', async () => {
    const memory = new MemoryQueue();
    const service = new QueueService(memory, new FakeRuntimeServices(0));
    await service.connect();
    try {
      await expect(service.addRecurring('q', { big: 1n }, { cron: everyMinute })).rejects.toThrow(
        TypeError,
      );
      expect(await service.listRecurring()).toHaveLength(0);
    } finally {
      await service.disconnect();
    }
  });
});
