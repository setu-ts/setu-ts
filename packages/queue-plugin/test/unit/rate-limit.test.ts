/**
 * Plan M149 D5 — the per-name start-rate limit, and every refusal the
 * adapters without the feature make by name.
 */
/*
 * The fake transports reproduce async SDK shapes whose stubs need no await;
 * the methods stay async so the fakes type-check against the adapters.
 */
/* eslint-disable require-await */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JobPriorityUnsupportedError, QueueRateLimitUnsupportedError } from '@setu-ts/common';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { SqsQueue } from '../../src/adapters/sqs-queue.ts';
import { QueueService, resolveLimiter } from '../../src/services/queue-service.ts';
import { FakeEvalRedisClient, FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

describe('the memory rate limit (plan M149 D5)', () => {
  let runtime: FakeRuntimeServices;
  let adapter: MemoryQueue;
  let service: QueueService;

  beforeEach(() => {
    runtime = new FakeRuntimeServices(1_000);
    adapter = new MemoryQueue({ now: () => runtime.now() });
    service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
  });

  it('starts at most `max` jobs in any `durationMs` window', async () => {
    const started: number[] = [];
    service.process(
      'email',
      () => {
        started.push(started.length + 1);
        return Promise.resolve();
      },
      { limiter: { max: 2, durationMs: 1_000 }, concurrency: 5 },
    );
    await service.connect();
    for (let i = 0; i < 5; i++) await service.add('email', { i });
    // One poll: at most 2 starts in the window.
    await runtime.advanceMs(200);
    expect(started.length).toBe(2);

    // Still held inside the window.
    await runtime.advanceMs(700);
    expect(started.length).toBe(2);

    // The window slides: the first starts age out and the rest begin.
    await runtime.advanceMs(400);
    expect(started.length).toBeGreaterThanOrEqual(3);
    await runtime.advanceMs(2_000);
    expect(started.length).toBe(5);
    await service.disconnect();
  });

  it('a held-back job keeps its attempt count', async () => {
    let deliveries = 0;
    const requeue = vi.spyOn(adapter, 'requeue');
    service.process(
      'email',
      () => {
        deliveries++;
        return Promise.resolve();
      },
      { limiter: { max: 1, durationMs: 10_000 } },
    );
    await service.connect();
    await service.add('email', {});
    await service.add('email', {});
    await runtime.advanceMs(200);
    // The first job started and completed; the second is still waiting.
    expect(deliveries).toBe(1);
    await expect(adapter.depths('email')).resolves.toMatchObject({ ready: 1 });
    // Nothing failed: the held-back job was never delivered, so no attempt
    // was spent on it and no requeue ran.
    expect(requeue).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it('refuses a limiter that is not a whole number of at least 1', async () => {
    for (const limiter of [
      { max: 0, durationMs: 100 },
      { max: 1.5, durationMs: 100 },
      { max: 1, durationMs: 0 },
      { max: 1, durationMs: Number.NaN },
    ]) {
      expect(() => service.process('email', () => Promise.resolve(), { limiter })).toThrow(
        RangeError,
      );
    }
  });
});

describe('the rate-limit and priority refusals (plan M149 D4, D5, F2)', () => {
  it('RabbitMQ refuses the limiter with QueueRateLimitUnsupportedError', () => {
    const adapter = new RabbitMqQueue(new FakeRuntimeServices(), {
      client: {
        createChannel: async () => {
          throw new Error('unused');
        },
        close: async () => {},
      },
    });
    const service = new QueueService(adapter, new FakeRuntimeServices());
    expect(() =>
      service.process('email', () => Promise.resolve(), { limiter: { max: 1, durationMs: 1_000 } }),
    ).toThrow(QueueRateLimitUnsupportedError);
  });

  it('SQS refuses the limiter with QueueRateLimitUnsupportedError', () => {
    const adapter = new SqsQueue(new FakeRuntimeServices(), {
      queues: { email: 'https://sqs.local/email' },
      client: {
        send: async () => ({}),
        receive: async () => ({ messages: [] }),
        delete: async () => ({}),
        changeVisibility: async () => ({}),
        close: async () => {},
      } as never,
    });
    const service = new QueueService(adapter, new FakeRuntimeServices());
    expect(() =>
      service.process('email', () => Promise.resolve(), { limiter: { max: 1, durationMs: 1_000 } }),
    ).toThrow(QueueRateLimitUnsupportedError);
  });

  it('Redis without eval refuses a priority above 0 at add (F2)', async () => {
    const queue = new RedisQueue({ client: new FakeRedisClient() });
    await queue.connect();
    await expect(
      queue.enqueue({
        id: 'j1',
        name: 'email',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
        priority: 3,
      }),
    ).rejects.toBeInstanceOf(JobPriorityUnsupportedError);
    // Priority 0 works without eval.
    await expect(
      queue.enqueue({
        id: 'j2',
        name: 'email',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
      }),
    ).resolves.toBeUndefined();
    await queue.disconnect();
  });

  it('Redis without eval keeps no job records and no depths script (F2)', async () => {
    const queue = new RedisQueue({ client: new FakeRedisClient() });
    await queue.connect();
    expect(queue.getJobRecord).toBeUndefined();
    await queue.disconnect();
  });

  it('Redis reserves from the highest level down, and depths sums the levels (F3)', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue({
      id: 'low',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
    });
    await queue.enqueue({
      id: 'high',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
      priority: 9,
    });
    const depths = await queue.depths!('email');
    expect(depths.ready).toBe(2);

    const reserved = await queue.reserve('email', 1, 100);
    expect(reserved.map((job) => job.id)).toEqual(['high']);
    const after = await queue.depths!('email');
    expect(after.ready).toBe(1);
    await queue.disconnect();
  });

  it('the reclaim puts an expired job back at its own level (F3)', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client, visibilityTimeoutMs: 1000 });
    await queue.connect();
    await queue.enqueue({
      id: 'j1',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
      priority: 5,
    });
    await queue.reserve('email', 1, 100);

    // The lease expires; the next reserve reclaims the job to level 5 and
    // leases it again from there.
    client.serverNowMs += 2_000;
    const again = await queue.reserve('email', 1, 3_000);
    expect(again.map((job) => job.id)).toEqual(['j1']);
    expect(again[0]!.priority).toBe(5);
    await queue.disconnect();
  });

  it('each reserve prunes and counts with its own limiter; a differing one warns once per value', async () => {
    const client = new FakeEvalRedisClient();
    // A lease far longer than the test horizon, so the reclaim cannot
    // confound the window's answer.
    const warnsA: string[] = [];
    const warnsB: string[] = [];
    const queue = new RedisQueue({
      client,
      visibilityTimeoutMs: 2_000_000_000,
      reportWarning: (message) => warnsA.push(message),
    });
    const queue2 = new RedisQueue({
      client,
      visibilityTimeoutMs: 2_000_000_000,
      reportWarning: (message) => warnsB.push(message),
    });
    await queue.connect();
    await queue2.connect();
    for (const id of ['j1', 'j2', 'j3', 'j4', 'j5', 'j6', 'j7', 'j8']) {
      await queue.enqueue({
        id,
        name: 'email',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
      });
    }

    // A reserves with {max: 3, durationMs: 1000}: the window starts empty, so
    // three leases fit and the setting is stored as last-seen (no warn).
    const first = await queue.reserve('email', 10, 100, {
      limiter: { max: 3, durationMs: 1_000 },
    });
    expect(first).toHaveLength(3);
    expect(warnsA).toEqual([]);

    // B registers a DIFFERENT limiter: it prunes and counts with its OWN
    // values ({5, 1000} — the window holds 3, room 2), so two more leases fit,
    // and the differing setting warns ONCE.
    const second = await queue2.reserve('email', 10, 100, {
      limiter: { max: 5, durationMs: 1_000 },
    });
    expect(second).toHaveLength(2);
    expect(warnsB).toHaveLength(1);
    expect(warnsA).toEqual([]);
    expect(warnsB[0]).toContain('differs from the last-seen');

    // A reserves again with {3, 1000}: the window now holds 5 leases within
    // the last second (its own prune/count), so nothing fits — and the stored
    // last-seen setting is B's, so A now warns once too.
    const third = await queue.reserve('email', 10, 100, {
      limiter: { max: 3, durationMs: 1_000 },
    });
    expect(third).toEqual([]);
    // A's last-seen is now B's setting, so A warns once for ITS differing
    // value too (each instance warns once per value).
    expect(warnsA).toHaveLength(1);
    expect(warnsB).toHaveLength(1);

    // The same reserve does NOT warn again: once per name and value.
    const fourth = await queue2.reserve('email', 10, 100, {
      limiter: { max: 5, durationMs: 1_000 },
    });
    expect(fourth).toEqual([]);
    expect(warnsB).toHaveLength(1);
    expect(warnsA).toHaveLength(1);

    // No limiter on the reserve: no window is consulted.
    client.serverNowMs += 120_000;
    const fifth = await queue.reserve('email', 10, 120_100);
    expect(fifth).toHaveLength(3);
    expect(warnsA).toHaveLength(1);
    expect(warnsB).toHaveLength(1);
    await queue.disconnect();
  });

  it('a Redis client without eval refuses a limiter at process AND at reserve', async () => {
    const noEval = new FakeRedisClient();
    const queue = new RedisQueue({ client: noEval });
    await queue.connect();
    // supportsRateLimit reports false once the eval-less client is known.
    expect(queue.supportsRateLimit).toBe(false);

    const service = new QueueService(queue, new FakeRuntimeServices());
    expect(() =>
      service.process('email', () => Promise.resolve(), {
        limiter: { max: 10, durationMs: 60_000 },
      }),
    ).toThrow(QueueRateLimitUnsupportedError);

    // The reserve refuses too — covering the window where a direct reserve
    // call carries a limiter without having gone through process().
    await expect(
      queue.reserve('email', 1, 100, { limiter: { max: 10, durationMs: 60_000 } }),
    ).rejects.toThrow(QueueRateLimitUnsupportedError);
    await queue.disconnect();
  });

  it('the limiter registration stores a validated SNAPSHOT', () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({ now: () => runtime.now() });
    const service = new QueueService(adapter, runtime);
    // null from JavaScript is the documented RangeError, not a TypeError.
    expect(() =>
      service.process('email', () => Promise.resolve(), { limiter: null as never }),
    ).toThrow(RangeError);

    // The stored limiter is a frozen snapshot: mutating the caller's object
    // afterwards cannot change what #rateRoom and the Lua script read.
    const caller = { max: 2, durationMs: 1_000 };
    const stored = resolveLimiter(caller);
    caller.max = Number.NaN;
    expect(stored.max).toBe(2);
    expect(Object.isFrozen(stored)).toBe(true);
    // And a mutated object is REFUSED when it is presented again, rather than
    // silently accepted (or read unvalidated).
    expect(() => resolveLimiter(caller)).toThrow(RangeError);
    expect(() => service.process('email', () => Promise.resolve(), { limiter: caller })).toThrow(
      RangeError,
    );
  });
});
