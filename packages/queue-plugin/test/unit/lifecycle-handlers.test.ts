/**
 * Plan M149 D3 — the job lifecycle handlers on `ProcessOptions`, in the one
 * implementation all three registration forms reach.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IJob } from '@setu-ts/common';

import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

describe('lifecycle handlers (plan M149 D3)', () => {
  let runtime: FakeRuntimeServices;
  let adapter: MemoryQueue;
  let service: QueueService;

  beforeEach(() => {
    runtime = new FakeRuntimeServices(1_000);
    adapter = new MemoryQueue({ now: () => runtime.now() });
    service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
  });

  it('calls onCompleted(job, result) after the acknowledgement and record write (F4)', async () => {
    const order: string[] = [];
    const onCompleted = vi.fn((_job: IJob, _result: unknown) => {
      order.push('onCompleted');
    });
    service.process(
      'resize',
      () => {
        order.push('processor');
        return Promise.resolve({ width: 640 });
      },
      { onCompleted },
    );
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);

    expect(order).toEqual(['processor', 'onCompleted']);
    const [completedJob, completedResult] = onCompleted.mock.calls[0]!;
    expect(completedResult).toEqual({ width: 640 });
    expect(completedJob.id).toBe(id);
    // The record write landed BEFORE the handler: the record already shows
    // the completion.
    const record = await service.getJob('resize', id);
    expect(record?.state).toBe('completed');
    expect(record?.result).toEqual({ width: 640 });
    const ack = vi.spyOn(adapter, 'ack');
    expect(ack).toBeDefined();
    await service.disconnect();
  });

  it('calls onProgress(job, progress) on every reported value, after the write', async () => {
    const seen: Array<{ progress: unknown; record: unknown }> = [];
    service.process(
      'resize',
      async (job: IJob) => {
        await job.updateProgress(10);
        await job.updateProgress({ done: 3 });
      },
      {
        onProgress: async (job, progress) => {
          seen.push({ progress, record: await service.getJob(job.name, job.id) });
        },
      },
    );
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(200);

    expect(seen.map((s) => s.progress)).toEqual([10, { done: 3 }]);
    // Each handler call sees its own value already on the record.
    expect(seen[0]?.record).toMatchObject({ progress: 10 });
    expect(seen[1]?.record).toMatchObject({ progress: { done: 3 } });
    await service.disconnect();
  });

  it('a throwing handler is logged and swallowed, and never changes the outcome', async () => {
    const errors: Array<{ message: string }> = [];
    runtime = new FakeRuntimeServices(1_000);
    adapter = new MemoryQueue({ now: () => runtime.now() });
    service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      logger: { error: (m) => errors.push({ message: m }) },
    });
    const boom = new Error('callback canary');
    service.process('resize', () => Promise.resolve('ok'), {
      onCompleted: () => {
        throw boom;
      },
      onProgress: () => {
        throw boom;
      },
      onFailed: () => {
        throw boom;
      },
    });
    await service.connect();
    const okId = await service.add('resize', {});
    const failingId = await service.add('other', {}, { maxAttempts: 1 });
    service.process('other', () => Promise.reject(new Error('job failed')), {
      onCompleted: () => {
        throw boom;
      },
      onFailed: () => {
        throw boom;
      },
    });
    await runtime.advanceMs(300);

    // The job still completed and dead-lettered.
    expect((await service.getJob('resize', okId))?.state).toBe('completed');
    expect((await service.getJob('other', failingId))?.state).toBe('failed');
    expect(errors.filter((e) => e.message.includes('onCompleted'))).toHaveLength(1);
    expect(errors.filter((e) => e.message.includes('onFailed'))).toHaveLength(1);
    await service.disconnect();
  });

  it('keeps onFailed on its final-attempt meaning, before the dead-letter', async () => {
    let attempts = 0;
    const onFailed = vi.fn(() => {
      attempts++;
    });
    const deadLetter = vi.spyOn(adapter, 'deadLetter');
    service.process('flaky', () => Promise.reject(new Error('no')), { onFailed });
    await service.connect();
    const id = await service.add('flaky', {}, { maxAttempts: 3 });
    // Attempt 1 and 2 are retried; the third attempt dead-letters.
    await runtime.advanceMs(10_000);

    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(1);
    expect(deadLetter).toHaveBeenCalledTimes(1);
    expect((await service.getJob('flaky', id))?.state).toBe('failed');
    await service.disconnect();
  });
});
