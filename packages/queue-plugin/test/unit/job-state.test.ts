/**
 * Plan M149 D2 — the stored job record on the Memory adapter, read back
 * through `IQueue.getJob`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IJob } from '@setu-ts/common';
import { JobStateUnavailableError } from '@setu-ts/common';

import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { UPDATE_PROGRESS_SCRIPT } from '../../src/adapters/redis-queue-scripts.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { FakeEvalRedisClient } from '../fixtures/fake-ioredis-client.ts';

describe('job state records (plan M149 D2)', () => {
  let runtime: FakeRuntimeServices;
  let adapter: MemoryQueue;
  let service: QueueService;

  beforeEach(() => {
    runtime = new FakeRuntimeServices(1_000);
    adapter = new MemoryQueue({ now: () => runtime.now() });
    service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
  });

  it('reads a completed job back: state, attempts, result and both timestamps', async () => {
    service.process('resize', () => Promise.resolve({ width: 640 }));
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);

    const record = await service.getJob('resize', id);
    expect(record).not.toBeNull();
    expect(record!.id).toBe(id);
    expect(record!.name).toBe('resize');
    expect(record!.state).toBe('completed');
    expect(record!.attempts).toBe(1);
    expect(record!.result).toEqual({ width: 640 });
    expect(record!.failure).toBeUndefined();
    expect(record!.enqueuedAt).toBeInstanceOf(Date);
    expect(record!.finishedAt).toBeInstanceOf(Date);
    await service.disconnect();
  });

  it('reads a failed job back with the thrown value name only', async () => {
    service.process('resize', () => Promise.reject(new RangeError('too large')));
    await service.connect();
    const id = await service.add('resize', {}, { maxAttempts: 1 });
    await runtime.advanceMs(200);

    const record = await service.getJob('resize', id);
    expect(record!.state).toBe('failed');
    expect(record!.failure).toEqual({ name: 'RangeError' });
    // The message never reaches the record: it may carry anything.
    expect(JSON.stringify(record)).not.toContain('too large');
    await service.disconnect();
  });

  it('keeps only bounded, identifier-shaped failure names', async () => {
    const valid = `lib.$${'x'.repeat(59)}`;
    const names = [valid, `${valid}x`, 'Failure with details', '1Error', 'Error\n', ''];
    // The thrown name is the case's own, so one processor serves every case.
    let thrownName = '';
    service.process('resize', () =>
      Promise.reject(Object.assign(new Error('failed'), { name: thrownName })),
    );
    await service.connect();
    try {
      for (const [index, name] of names.entries()) {
        thrownName = name;
        const id = await service.add('resize', {}, { maxAttempts: 1 });
        await runtime.advanceMs(200);
        expect(await service.getJob('resize', id)).toMatchObject({
          state: 'failed',
          failure: { name: index === 0 ? valid : 'Error' },
        });
      }
    } finally {
      await service.disconnect();
    }
  });

  it('keeps progress on the record while the job runs', async () => {
    const hold = Promise.withResolvers<void>();
    service.process('resize', async (job: IJob) => {
      await job.updateProgress(50);
      await hold.promise;
    });
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);

    const record = await service.getJob('resize', id);
    expect(record!.state).toBe('active');
    expect(record!.progress).toBe(50);
    hold.resolve();
    await service.disconnect();
  });

  it('keeps an object progress value on the record', async () => {
    const hold = Promise.withResolvers<void>();
    service.process('resize', async (job: IJob) => {
      await job.updateProgress({ step: 'resize', done: 3 });
      await hold.promise;
    });
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);

    expect((await service.getJob('resize', id))!.progress).toEqual({ step: 'resize', done: 3 });
    hold.resolve();
    await service.disconnect();
  });

  it('reports waiting and delayed states before the first delivery', async () => {
    service.process('resize', () => Promise.resolve());
    await service.connect();
    const dueNow = await service.add('resize', {});
    const delayed = await service.add('resize', {}, { delayMs: 5_000 });

    expect((await service.getJob('resize', dueNow))!.state).toBe('waiting');
    expect((await service.getJob('resize', delayed))!.state).toBe('delayed');
    await service.disconnect();
  });

  it('refuses to read records once the queue has stopped, saying so', async () => {
    service.process('resize', () => Promise.resolve());
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);
    expect((await service.getJob('resize', id))!.state).toBe('completed');
    await service.disconnect();
    await expect(service.getJob('resize', id)).rejects.toThrow(/the queue has stopped/);
  });

  it('reads records before the start: the adapter store answers', async () => {
    // A queue that was never started has no stopped store: the read answers
    // the adapter's own record store, which keeps nothing here.
    expect(await service.getJob('resize', 'never')).toBeNull();
  });

  it('still names the missing records with results: false, after the stop too', async () => {
    const stopped = new QueueService(new MemoryQueue({ now: () => runtime.now() }), runtime, {
      results: false,
    });
    await expect(stopped.getJob('resize', 'never')).rejects.toThrow(JobStateUnavailableError);
    await stopped.connect();
    await stopped.disconnect();
    await expect(stopped.getJob('resize', 'never')).rejects.toThrow(JobStateUnavailableError);
  });

  it('answers null for an id that was never enqueued', async () => {
    await adapter.connect();
    expect(await adapter.getJobRecord('resize', 'nope')).toBeNull();
    // A name nobody enqueued under is looked up without keeping anything for it.
    const kept = vi.spyOn(Map.prototype, 'set');
    try {
      expect(await adapter.getJobRecord('unknown', 'missing')).toBeNull();
      expect(kept).not.toHaveBeenCalled();
    } finally {
      kept.mockRestore();
    }
    await adapter.disconnect();
  });

  it('refuses a progress value out of range, not JSON, or too large', async () => {
    const progress: unknown[] = [];
    const errors: unknown[] = [];
    service.process('resize', async (job: IJob) => {
      const big = { big: 'x'.repeat(5_000) };
      for (const value of [-1, 101, Number.NaN, 'half', true, null, undefined, [1, 2], big]) {
        try {
          await job.updateProgress(value as never);
        } catch (error) {
          errors.push(error);
        }
      }
      await job.updateProgress(100);
      await job.updateProgress({ ok: true });
      progress.push('done');
    });
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(200);
    expect(errors).toHaveLength(9);
    for (const error of errors) expect(error).toBeInstanceOf(RangeError);
    await service.disconnect();
  });

  it('drops a result over the bound: the job completes, nothing stored, one warn per job', async () => {
    const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const log = vi.fn();
    runtime = new FakeRuntimeServices(1_000);
    adapter = new MemoryQueue({ now: () => runtime.now() });
    service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      logger: {
        error: log,
        warn: (m, meta) => warns.push({ message: m, ...(meta === undefined ? {} : { meta }) }),
      },
    });
    service.process('resize', () => Promise.resolve({ blob: 'x'.repeat(70_000) }));
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);

    const record = await service.getJob('resize', id);
    expect(record!.state).toBe('completed');
    expect(record!.result).toBeUndefined();
    expect(record!.failure).toEqual({ name: 'JobResultNotSerializableError' });
    expect(warns).toHaveLength(1);
    expect(warns[0]!.meta?.job).toBe(id);

    // A second over-bound completion is a different job id, so it warns again;
    // the SAME job never warns twice.
    const id2 = await service.add('resize', {});
    await runtime.advanceMs(200);
    expect(warns).toHaveLength(2);
    expect(warns[1]!.meta?.job).toBe(id2);
    await service.disconnect();
  });

  it.each([
    [
      'a throwing getter',
      () => ({
        get value(): never {
          throw new Error('cannot read result');
        },
      }),
    ],
    [
      'a revoked proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        // Nest it so promise resolution does not itself read the proxy's `then`.
        return { value: proxy };
      },
    ],
  ])('acknowledges once when encoding encounters %s', async (_label, makeResult) => {
    const ack = vi.spyOn(adapter, 'ack');
    const processor = vi.fn(makeResult);
    service.process('resize', processor);
    await service.connect();
    try {
      const id = await service.add('resize', {});
      await runtime.advanceMs(400);

      const record = await service.getJob('resize', id);
      expect(record).toMatchObject({
        state: 'completed',
        attempts: 1,
        failure: { name: 'JobResultNotSerializableError' },
      });
      expect(record?.result).toBeUndefined();
      expect(processor).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledExactlyOnceWith(
        'resize',
        id,
        id,
        undefined,
        'JobResultNotSerializableError',
      );
    } finally {
      await service.disconnect();
    }
  });

  it('refuses to store a result that does not round-trip as JSON (plan M149 R3)', async () => {
    class Unserializable {
      tag = 'instance';
    }
    const values: unknown[] = [12_345n, new Date('2026-01-01'), new Unserializable(), () => 'fn'];
    await service.connect();
    // One name per value: a job name holds one processor.
    const names = values.map((_value, index) => `unround-${index}`);
    for (const [index, name] of names.entries()) {
      service.process(name, () => Promise.resolve(values[index]));
      const id = await service.add(name, {});
      await runtime.advanceMs(200);
      const record = await service.getJob(name, id);
      expect(record!.state, `value ${index}`).toBe('completed');
      expect(record!.result, `value ${index}`).toBeUndefined();
      expect(record!.failure, `value ${index}`).toEqual({
        name: 'JobResultNotSerializableError',
      });
    }
    await service.disconnect();
  });

  it('keeps at most results.maxRecords finished records per name, oldest first out', async () => {
    adapter = new MemoryQueue({
      now: () => runtime.now(),
      results: { maxRecords: 2 },
    });
    service = new QueueService(adapter, runtime, { pollIntervalMs: 10 });
    service.process('resize', () => Promise.resolve('ok'));
    await service.connect();
    const ids = [];
    for (let i = 0; i < 4; i++) {
      ids.push(await service.add('resize', { i }));
      await runtime.advanceMs(50);
    }
    expect(await service.getJob('resize', ids[0]!)).toBeNull();
    expect(await service.getJob('resize', ids[1]!)).toBeNull();
    expect((await service.getJob('resize', ids[2]!))?.result).toBe('ok');
    expect((await service.getJob('resize', ids[3]!))?.result).toBe('ok');
    await service.disconnect();
  });

  it('drops completed records past retainCompletedMs and failed ones past retainFailedMs', async () => {
    adapter = new MemoryQueue({
      now: () => runtime.now(),
      results: { retainCompletedMs: 1_000, retainFailedMs: 10_000 },
    });
    service = new QueueService(adapter, runtime, { pollIntervalMs: 10 });
    service.process('quick', () => Promise.resolve('ok'));
    service.process('flaky', () => Promise.reject(new Error('no')));
    await service.connect();
    const completed = await service.add('quick', {});
    const failing = await service.add('flaky', {}, { maxAttempts: 1 });
    await runtime.advanceMs(200);

    expect((await service.getJob('quick', completed))?.state).toBe('completed');
    expect((await service.getJob('flaky', failing))?.state).toBe('failed');

    // 2 seconds later the completed record is past its retention; the failed
    // one is not.
    await runtime.advanceMs(2_000);
    expect(await service.getJob('quick', completed)).toBeNull();
    expect((await service.getJob('flaky', failing))?.state).toBe('failed');
    await service.disconnect();
  });

  it('keeps no records with results: false, and getJob refuses', async () => {
    adapter = new MemoryQueue({ now: () => runtime.now(), results: false });
    service = new QueueService(adapter, runtime, { pollIntervalMs: 10, results: false });
    service.process('resize', () => Promise.resolve('ok'));
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);

    await expect(service.getJob('resize', id)).rejects.toThrow(/does not support job records/);
    await service.disconnect();
  });

  it('keeps records by default and refuses getJob only where no store exists', async () => {
    await service.connect();
    const id = await service.add('resize', {});
    expect(await service.getJob('resize', id)).not.toBeNull();
    await service.disconnect();
  });

  it('a Redis adapter with results: false keeps no records and writes no progress (F2)', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client, results: false });
    await queue.connect();
    // No records: getJobRecord is absent, so QueueService.getJob refuses.
    expect(queue.getJobRecord).toBeUndefined();
    // The progress write is a no-op: no script runs.
    await queue.enqueue({
      id: 'j1',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
    });
    await expect(queue.updateJobProgress('email', 'j1', 'j1', '50')).resolves.toBeUndefined();
    expect(client.evals.some((call) => call[0] === UPDATE_PROGRESS_SCRIPT)).toBe(false);
    await queue.disconnect();
  });

  it('the Redis record is written by enqueue and read back field by field', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue({
      id: 'j9',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
    });
    // The record exists before any delivery: state waiting, zero attempts.
    const record = await queue.getJobRecord!('email', 'j9');
    expect(record).toMatchObject({ id: 'j9', name: 'email', state: 'waiting', attempts: 0 });
    expect(record?.enqueuedAt).toBeInstanceOf(Date);

    // An id with no record answers null.
    expect(await queue.getJobRecord!('email', 'missing')).toBeNull();
    await queue.disconnect();
  });

  it('reads a record that a consumer created for a job a producer enqueued without records', async () => {
    const client = new FakeEvalRedisClient();
    const producer = new RedisQueue({ client, results: false });
    const consumer = new RedisQueue({ client });
    await producer.connect();
    await consumer.connect();
    await producer.enqueue({
      id: 'j7',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
    });
    expect(await consumer.reserve('email', 1, 100)).toHaveLength(1);
    // The consumer's reserve wrote the record's state but not its identity.
    expect(await client.hget('queue:email:record:j7', 'id')).toBeNull();
    expect(await consumer.getJobRecord!('email', 'j7')).toMatchObject({
      id: 'j7',
      name: 'email',
      state: 'active',
      attempts: 1,
    });
    await producer.disconnect();
    await consumer.disconnect();
  });

  it('the record attempts match the processor-seen attempts after reclaims', async () => {
    const client = new FakeEvalRedisClient();
    // A short lease, so the test's clock jumps reclaim deterministically.
    const queue = new RedisQueue({ client, visibilityTimeoutMs: 1_000 });
    await queue.connect();
    await queue.enqueue({
      id: 'j2',
      name: 'email',
      data: {},
      attempts: 0,
      maxAttempts: 3,
      availableAtMs: 0,
    });
    // First lease: attempts 1. Let the lease expire; the reclaim bumps the
    // stalls. Two reclaim rounds → stalls 2.
    await queue.reserve('email', 1, 100);
    client.serverNowMs += 2_000;
    await queue.reserve('email', 1, 2_100);
    client.serverNowMs += 2_000;
    const leased = await queue.reserve('email', 1, 4_200);
    // The PROCESSOR sees max(payload,1) + stalls = 1 + 2 = 3.
    expect(leased[0]!.attempts).toBe(3);
    // The RECORD must say the SAME number (the stalls were seeded
    // into the base and then added again, recording one more than delivered).
    const record = await queue.getJobRecord!('email', 'j2');
    expect(record?.attempts).toBe(leased[0]!.attempts);
    expect(record?.attempts).toBe(3);
    await queue.disconnect();
  });
});
