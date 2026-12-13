/**
 * Plan M149 D1 — the per-attempt execution timeout, at the service level.
 *
 * The deadline aborts `IJob.signal` with a `JobTimeoutError` and settles the
 * attempt through the normal retry/dead-letter path AT ONCE, while the
 * processor keeps running: the concurrency slot stays held until it settles,
 * one warn per job names it a full `timeoutMs` later, and the attempt is
 * inert — a late settle settles nothing, and `updateProgress` neither writes
 * nor notifies (F1). The drain's bound aborts running jobs with a
 * `QueueShutdownError`, which requeues the attempt without spending an
 * attempt and without `onFailed` (R4).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IJob } from '@setu-ts/common';
import { JobTimeoutError, QueueShutdownError } from '@setu-ts/common';

import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { AttemptTimeout } from '../../src/processors/job-timeout.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import type { IRuntimeServices } from '@setu-ts/common';

/** A never-settling deferred, the hung processor every timeout test needs. */
function hung(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  return { promise, resolve: resolve as () => void, reject };
}

/** Builds a service with a manual clock and a memory adapter. */
function serviceWith(
  options: {
    pollIntervalMs?: number;
    drainTimeoutMs?: number;
    logger?: {
      error: (m: string, meta?: Record<string, unknown>) => void;
      warn?: (m: string, meta?: Record<string, unknown>) => void;
    };
  } = {},
): { service: QueueService; adapter: MemoryQueue; runtime: FakeRuntimeServices } {
  const runtime = new FakeRuntimeServices(1_000);
  const adapter = new MemoryQueue();
  const service = new QueueService(adapter, runtime, {
    pollIntervalMs: options.pollIntervalMs ?? 100,
    ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  return { service, adapter, runtime };
}

describe('job timeout (plan M149 D1)', () => {
  let runtime: FakeRuntimeServices;
  let adapter: MemoryQueue;
  let service: QueueService;

  beforeEach(() => {
    ({ service, adapter, runtime } = serviceWith());
  });

  it('aborts the signal with a JobTimeoutError and retries the attempt at once', async () => {
    const requeue = vi.spyOn(adapter, 'requeue');
    const signals: AbortSignal[] = [];
    let hungJob: { promise: Promise<void>; resolve: () => void } | undefined;
    service.process('resize', (job: IJob) => {
      signals.push(job.signal);
      hungJob = hung();
      return hungJob.promise;
    });
    await service.connect();
    await service.add('resize', {}, { timeoutMs: 500 });
    await runtime.advanceMs(600);

    // The signal aborted at the deadline, with the deadline's reason.
    const signal = signals[0]!;
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBeInstanceOf(JobTimeoutError);
    expect((signal.reason as JobTimeoutError).timeoutMs).toBe(500);
    // The attempt was retried at once — before the hung processor settled.
    expect(requeue).toHaveBeenCalledTimes(1);
    expect(requeue.mock.calls[0]![2]).toBeGreaterThanOrEqual(1_500);

    // The retry delivery starts while the first processor still hangs.
    hungJob?.resolve();
    await service.disconnect();
  });

  it('dead-letters through the normal path on the last attempt, with onFailed', async () => {
    const deadLetter = vi.spyOn(adapter, 'deadLetter');
    const onFailed = vi.fn();
    const hangs = [hung(), hung()];
    let attempt = 0;
    service.process(
      'resize',
      () => {
        attempt++;
        return hangs[attempt - 1]!.promise;
      },
      { timeoutMs: 500, onFailed },
    );
    await service.connect();
    await service.add('resize', {}, { timeoutMs: 500, maxAttempts: 2 });
    // Attempt 1 times out at the deadline and is retried with a 2000 ms
    // backoff. The abandoned processor then settles, freeing the slot.
    await runtime.advanceMs(3_200);
    hangs[0]!.resolve();
    // Attempt 2 is delivered, times out at its own deadline, and — this being
    // the last attempt — runs onFailed and is dead-lettered.
    await runtime.advanceMs(1_400);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onFailed.mock.calls[0]![1]).toBeInstanceOf(JobTimeoutError);
    expect(deadLetter).toHaveBeenCalledTimes(1);
    hangs[1]!.resolve();
    await service.disconnect();
  });

  it('holds the concurrency slot until the abandoned processor settles (concurrency 1)', async () => {
    // The reviewer's probe: concurrency 1, a `timeoutMs` far below the poll
    // cadence, a processor that NEVER settles, several jobs queued, and many
    // poll intervals. However many deadlines fire, at most ONE processor may
    // run at any moment — the slot is held until the abandoned processor
    // settles (plan M149 D1).
    let starts = 0;
    let runningNow = 0;
    let maxConcurrent = 0;
    service.process(
      'resize',
      () => {
        starts++;
        runningNow++;
        maxConcurrent = Math.max(maxConcurrent, runningNow);
        return new Promise<void>(() => {});
      },
      { concurrency: 1, timeoutMs: 200 },
    );
    await service.connect();
    for (let i = 0; i < 4; i++) await service.add('resize', { i });
    for (let i = 0; i < 30; i++) await runtime.advanceMs(100);

    expect(starts).toBe(1);
    expect(maxConcurrent).toBe(1);
    await service.disconnect();
  });

  it('the next job starts after the abandoned processor settles and frees the slot', async () => {
    let starts = 0;
    const first = hung();
    service.process(
      'resize',
      () => {
        starts++;
        return starts === 1 ? first.promise : Promise.resolve();
      },
      { concurrency: 1, timeoutMs: 200 },
    );
    await service.connect();
    await service.add('resize', {});
    for (let i = 0; i < 30; i++) await runtime.advanceMs(100);
    expect(starts).toBe(1);

    // The hung processor settles: the slot it was still holding frees, and
    // the queue proceeds to the next job.
    first.resolve();
    await runtime.advanceMs(1_000);
    expect(starts).toBe(2);
    await service.disconnect();
  });

  it('warns once per ATTEMPT, a full timeoutMs after the abort, while it still runs', async () => {
    const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const hang = hung();
    const { service: warned, runtime: warnedRuntime } = serviceWith({
      logger: {
        error: () => {},
        warn: (message, meta) => warns.push({ message, ...(meta === undefined ? {} : { meta }) }),
      },
    });
    warned.process('resize', () => hang.promise, { timeoutMs: 500 });
    await warned.connect();
    await warned.add('resize', {});
    await warnedRuntime.advanceMs(600);

    // Not yet: the warning names a processor STILL running one more
    // timeoutMs after the abort.
    expect(warns).toEqual([]);

    await warnedRuntime.advanceMs(500);
    expect(warns).toHaveLength(1);
    expect(warns[0]!.message).toContain('still running');
    expect(warns[0]!.meta?.timeoutMs).toBe(500);

    // Exactly once per job: further ticks add nothing.
    await warnedRuntime.advanceMs(2_000);
    expect(warns).toHaveLength(1);

    // A processor that settles in between is never warned about.
    const quiet = hung();
    const quietWarns: Array<{ message: string }> = [];
    const { service: quietService, runtime: quietRuntime } = serviceWith({
      logger: { error: () => {}, warn: (m) => quietWarns.push({ message: m }) },
    });
    quietService.process('resize', () => quiet.promise, { timeoutMs: 500 });
    await quietService.connect();
    await quietService.add('resize', {});
    await quietRuntime.advanceMs(600);
    quiet.resolve();
    await quietRuntime.advanceMs(500);
    expect(quietWarns).toEqual([]);
    await quietService.disconnect();

    hang.resolve();
    await warned.disconnect();
  });

  it('makes the timed-out attempt INERT: updateProgress writes nothing and notifies nobody (F1)', async () => {
    const onProgress = vi.fn();
    const progress = vi.spyOn(adapter, 'updateJobProgress');
    const seen: IJob[] = [];
    const hang = hung();
    service.process(
      'resize',
      async (job) => {
        seen.push(job);
        await job.updateProgress(50);
        onProgress.mockClear();
        await hang.promise;
      },
      { onProgress, timeoutMs: 500 },
    );
    await service.connect();
    await service.add('resize', {}, { timeoutMs: 500 });
    await runtime.advanceMs(600);

    // The pre-deadline progress was written and notified; after the deadline
    // the attempt is inert — the progress call resolves, writing and
    // notifying nothing.
    onProgress.mockClear();
    progress.mockClear();
    const job = seen[seen.length - 1]!;
    expect(job.signal.aborted).toBe(true);
    await expect(job.updateProgress(90)).resolves.toBeUndefined();
    expect(progress).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();

    hang.resolve();
    await service.disconnect();
  });

  it('runs no handler, writes no record and settles nothing on a late resolve (F1)', async () => {
    const deadLetter = vi.spyOn(adapter, 'deadLetter');
    const requeue = vi.spyOn(adapter, 'requeue');
    const onFailed = vi.fn();
    const onCompleted = vi.fn();
    let attempt = 0;
    let lateResolve: (() => void) | undefined;
    service.process(
      'resize',
      () => {
        attempt++;
        if (attempt === 1) {
          // The FIRST attempt hangs past the deadline and then resolves late.
          return new Promise<void>((resolve) => {
            lateResolve = resolve;
          });
        }
        return Promise.resolve();
      },
      { onFailed, onCompleted, timeoutMs: 500 },
    );
    await service.connect();
    await service.add('resize', {}, { timeoutMs: 500 });
    await runtime.advanceMs(600);
    expect(requeue).toHaveBeenCalledTimes(1);
    onFailed.mockClear();
    onCompleted.mockClear();
    requeue.mockClear();

    // The abandoned processor resolves LATE: nothing runs.
    lateResolve?.();
    await runtime.advanceMs(200);
    expect(onFailed).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
    expect(requeue).not.toHaveBeenCalled();
    expect(deadLetter).not.toHaveBeenCalled();

    // The second delivery still happens (the slot released), and completes.
    // The retry backoff for attempt 2 is 2000 ms.
    await runtime.advanceMs(2_600);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it('runs no handler and settles nothing on a late rejection (F1)', async () => {
    const onFailed = vi.fn();
    const onCompleted = vi.fn();
    let attempt = 0;
    let rejectLate: ((e: unknown) => void) | undefined;
    service.process(
      'resize',
      () => {
        attempt++;
        if (attempt === 1) {
          return new Promise<void>((_, reject) => {
            rejectLate = reject;
          });
        }
        return Promise.resolve();
      },
      { onFailed, onCompleted, timeoutMs: 500 },
    );
    await service.connect();
    await service.add('resize', {}, { timeoutMs: 500 });
    await runtime.advanceMs(600);
    onFailed.mockClear();
    onCompleted.mockClear();

    rejectLate?.(new Error('late failure'));
    await runtime.advanceMs(200);
    expect(onFailed).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();

    await service.disconnect();
  });

  it('hands onFailed the INERT job on the abandoned-job path (F1)', async () => {
    const onFailed = vi.fn((job: IJob): void => {
      void job;
    });
    const runtime2 = new FakeRuntimeServices(1_000);
    const adapter2 = new MemoryQueue();
    const service2 = new QueueService(adapter2, runtime2, { pollIntervalMs: 100 });
    service2.process('resize', () => Promise.resolve(), { onFailed });
    await service2.connect();
    // Enqueue a job whose attempts are already past the budget: the
    // abandoned-job path dead-letters it without running the processor.
    await service2.add('resize', {});
    const [stored] = await adapter2.reserve('resize', 1, runtime2.now());
    // Simulate the budget being lowered between deliveries: put the reserved
    // job back with attempts past maxAttempts.
    await adapter2.requeue('resize', stored!.id, runtime2.now(), 5, stored!.claimToken!);
    await runtime2.advanceMs(200);

    expect(onFailed).toHaveBeenCalledTimes(1);
    const job = onFailed.mock.calls[0]![0] as IJob;
    expect(job.signal.aborted).toBe(true);
    await expect(job.updateProgress(10)).resolves.toBeUndefined();
    await service2.disconnect();
  });

  it('applies the ProcessOptions default when the job carries no timeoutMs', async () => {
    const signals: AbortSignal[] = [];
    const hang = hung();
    service.process(
      'resize',
      (job) => {
        signals.push(job.signal);
        return hang.promise;
      },
      { timeoutMs: 400 },
    );
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(500);
    expect(signals[0]!.aborted).toBe(true);
    hang.resolve();
    await service.disconnect();
  });

  it('the per-job AddJobOptions.timeoutMs wins over the ProcessOptions default', async () => {
    const signals: AbortSignal[] = [];
    const hang = hung();
    service.process(
      'resize',
      (job) => {
        signals.push(job.signal);
        return hang.promise;
      },
      { timeoutMs: 5_000 },
    );
    await service.connect();
    await service.add('resize', {}, { timeoutMs: 300 });
    await runtime.advanceMs(400);
    expect(signals[0]!.aborted).toBe(true);
    hang.resolve();
    await service.disconnect();
  });

  it('leaves the signal un-aborted when neither option sets a timeout', async () => {
    const signals: AbortSignal[] = [];
    service.process('quick', (job) => {
      signals.push(job.signal);
      return Promise.resolve();
    });
    await service.connect();
    await service.add('quick', {});
    await runtime.advanceMs(200);
    expect(signals[0]!.aborted).toBe(false);
    await service.disconnect();
  });

  it('refuses a non-positive, non-whole or oversized timeoutMs at add and process', async () => {
    await service.connect();
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
      expect(() => service.process('a', () => Promise.resolve(), { timeoutMs })).toThrow(
        RangeError,
      );
      await expect(service.add('a', {}, { timeoutMs })).rejects.toThrow(RangeError);
    }
    await service.disconnect();
  });
});

describe('AttemptTimeout — the deadline, abort and late warning (plan M149 D1)', () => {
  /** A runtime that records every timer and fires them manually. */
  function manualRuntime(): IRuntimeServices & {
    fire(): void;
    cleared: number[];
  } {
    const pending: Array<{ handle: number; fn: () => void }> = [];
    const cleared: number[] = [];
    let next = 1;
    const runtime = {
      cleared,
      setTimeout: (fn: () => void, _ms: number) => {
        const handle = next++;
        pending.push({ handle, fn });
        return handle as never;
      },
      clearTimeout: (handle: never) => {
        cleared.push(handle as number);
        const index = pending.findIndex((p) => p.handle === (handle as unknown as number));
        if (index >= 0) pending.splice(index, 1);
      },
      setInterval: () => 0 as never,
      clearInterval: () => {},
      fire() {
        for (const { fn } of pending.splice(0)) fn();
      },
    };
    return runtime as IRuntimeServices & typeof runtime;
  }

  it('dispose disarms the deadline timer as the dispatch backstop', () => {
    const runtime = manualRuntime();
    const timeout = new AttemptTimeout({
      runtime,
      timeoutMs: 500,
      jobId: 'j1',
      jobName: 'resize',
      warn: () => {},
    });
    // Nothing settled and nothing fired: the timer is still armed, and the
    // backstop clears it.
    timeout.dispose();
    expect(runtime.cleared).toHaveLength(1);
    // Firing afterwards does nothing: the timer is gone.
    runtime.fire();
    expect(timeout.inert).toBe(false);
  });

  it('abortForShutdown keeps the deadline reason after the deadline fired', () => {
    const runtime = manualRuntime();
    const timeout = new AttemptTimeout({
      runtime,
      timeoutMs: 500,
      jobId: 'j1',
      jobName: 'resize',
      warn: () => {},
    });
    runtime.fire();
    expect(timeout.inert).toBe(true);
    expect(timeout.signal.reason).toBeInstanceOf(JobTimeoutError);

    // The drain's abort cannot retake a signal the deadline already owns.
    timeout.abortForShutdown();
    expect(timeout.signal.reason).toBeInstanceOf(JobTimeoutError);
  });

  it('a settle after the deadline disarms the late warning, and the warning fires once', () => {
    const warns: Array<{ job: string; name: string; timeoutMs: number }> = [];
    const runtime = manualRuntime();
    const timeout = new AttemptTimeout({
      runtime,
      timeoutMs: 500,
      jobId: 'j1',
      jobName: 'resize',
      warn: (_message, meta) =>
        warns.push(meta as { job: string; name: string; timeoutMs: number }),
    });

    // Deadline fires with the processor running: the late timer is armed.
    runtime.fire();
    // The processor settles late: the warning is disarmed before it can fire.
    timeout.processorSettled();
    runtime.fire();
    expect(warns).toEqual([]);

    // A fresh deadline that never sees a settle warns exactly once.
    new AttemptTimeout({
      runtime,
      timeoutMs: 500,
      jobId: 'j2',
      jobName: 'resize',
      warn: (_message, meta) =>
        warns.push(meta as { job: string; name: string; timeoutMs: number }),
    });
    runtime.fire();
    runtime.fire();
    runtime.fire();
    expect(warns).toEqual([{ job: 'j2', name: 'resize', timeoutMs: 500 }]);
  });

  it('a settle before the deadline keeps the deadline from firing at all', () => {
    const runtime = manualRuntime();
    const timeout = new AttemptTimeout({
      runtime,
      timeoutMs: 500,
      jobId: 'j1',
      jobName: 'resize',
      warn: () => {},
    });
    timeout.processorSettled();
    runtime.fire();
    expect(timeout.inert).toBe(false);
    expect(timeout.signal.aborted).toBe(false);
  });

  it('race rejects with the deadline and resolves with the processor, whichever settles first', async () => {
    const runtime = manualRuntime();
    const timeout = new AttemptTimeout({
      runtime,
      timeoutMs: 500,
      jobId: 'j1',
      jobName: 'resize',
      warn: () => {},
    });
    const never = new Promise<never>(() => {});
    const raced = timeout.race(never);
    runtime.fire();
    await expect(raced).rejects.toThrow(JobTimeoutError);

    const second = new AttemptTimeout({
      runtime,
      timeoutMs: 500,
      jobId: 'j2',
      jobName: 'resize',
      warn: () => {},
    });
    await expect(second.race(Promise.resolve('done'))).resolves.toBe('done');
  });
});

describe('shutdown abort (plan M149 R4)', () => {
  it('a timed-out attempt is not re-aborted: the deadline already owns the signal', async () => {
    const { service, runtime } = serviceWith({ drainTimeoutMs: 200 });
    const signals: AbortSignal[] = [];
    const hang = hung();
    service.process(
      'resize',
      (job) => {
        signals.push(job.signal);
        return hang.promise;
      },
      { timeoutMs: 300 },
    );
    await service.connect();
    await service.add('resize', {}, { timeoutMs: 300 });
    await runtime.advanceMs(400);
    expect(signals[0]!.reason).toBeInstanceOf(JobTimeoutError);

    // The drain bound then elapses: the signal keeps its first reason.
    const draining = service.drain();
    await runtime.advanceMs(300);
    await draining;
    expect(signals[0]!.reason).toBeInstanceOf(JobTimeoutError);
    hang.resolve();
    await service.disconnect();
  });

  it('aborts running jobs with QueueShutdownError when the drain bound elapses', async () => {
    const { service, runtime } = serviceWith({ drainTimeoutMs: 200 });
    const signals: AbortSignal[] = [];
    const hang = hung();
    service.process('resize', (job) => {
      signals.push(job.signal);
      return hang.promise;
    });
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(200);

    const draining = service.drain();
    await runtime.advanceMs(300);
    await draining;

    expect(signals[0]!.aborted).toBe(true);
    expect(signals[0]!.reason).toBeInstanceOf(QueueShutdownError);
    hang.resolve();
    await service.disconnect();
  });

  it('requeues an attempt that rejects with QueueShutdownError without spending an attempt or onFailed', async () => {
    const { service, adapter, runtime } = serviceWith({ drainTimeoutMs: 200 });
    const requeue = vi.spyOn(adapter, 'requeue');
    const onFailed = vi.fn();
    service.process(
      'resize',
      (job) => {
        // A processor that honours the signal rejects with its reason.
        return new Promise<void>((_, reject) => {
          job.signal.addEventListener('abort', () => reject(job.signal.reason));
        });
      },
      { onFailed },
    );
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(200);

    const draining = service.drain();
    await runtime.advanceMs(300);
    await draining;

    expect(requeue).toHaveBeenCalledTimes(1);
    // The attempt count is unchanged — the shutdown never spent an attempt,
    // so the redelivery sees the same count this delivery carried.
    expect(requeue.mock.calls[0]![3]).toBe(1);
    expect(onFailed).not.toHaveBeenCalled();

    // The job is back in the ready set at once, still on its first attempt.
    const redelivered = await adapter.reserve('resize', 1, runtime.now() + 10_000);
    expect(redelivered).toHaveLength(1);
    expect(redelivered[0]!.attempts).toBe(1);
    await service.disconnect();
  });

  it('the late warning timer is cancelled on settle and on stop', async () => {
    const warns: Array<{ job: string }> = [];
    const { service, runtime } = serviceWith({
      drainTimeoutMs: 0,
      logger: {
        error: () => {},
        warn: (_m: string, meta: Record<string, unknown> | undefined) =>
          warns.push({ job: String(meta?.job) }),
      },
    });
    let firstHang: (() => void) | undefined;
    let deliveries = 0;
    service.process(
      'resize',
      () => {
        deliveries++;
        if (deliveries === 1) {
          return new Promise<void>((resolve) => {
            firstHang = resolve;
          });
        }
        return Promise.resolve();
      },
      { timeoutMs: 300 },
    );
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(500);

    // The timer is armed (the warning fires one timeoutMs after the abort).
    await runtime.advanceMs(300);
    expect(warns).toHaveLength(1);

    // The abandoned processor settles: the warning timer is CLEARED, so a
    // later timer sweep does not re-warn (the timer is gone, not ref'd).
    firstHang?.();
    await runtime.advanceMs(3_000);
    expect(warns).toHaveLength(1);

    // And the queue still works afterwards: the retried delivery completed.
    expect(deliveries).toBe(2);
    await service.disconnect();
  });

  it('no deadline and no late warning are armed on the over-budget path', async () => {
    const runtime2 = new FakeRuntimeServices(1_000);
    const adapter2 = new MemoryQueue({ now: () => runtime2.now() });
    const warns2: string[] = [];
    const service2 = new QueueService(adapter2, runtime2, {
      pollIntervalMs: 100,
      logger: { error: () => {}, warn: (m: string) => warns2.push(m) },
    });
    const onFailed = vi.fn();
    service2.process('resize', () => Promise.resolve(), { onFailed });
    await service2.connect();
    await service2.add('resize', {});
    const [stored] = await adapter2.reserve('resize', 1, runtime2.now());
    await adapter2.requeue('resize', stored!.id, runtime2.now(), 5, stored!.claimToken!);
    // The attempt budget is now past: the abandoned path dead-letters without
    // running a processor. Advance several timeouts — no deadline was armed,
    // so no timeout warning can fire.
    await runtime2.advanceMs(2_000);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(warns2.filter((m) => m.includes('still running'))).toEqual([]);
    await service2.disconnect();
  });

  it('the late-warning callback stays inert if it runs after the attempt settled', () => {
    // Node can run an already-dequeued timer callback even after clearTimeout,
    // so the callback keeps its settled guard; drive it directly.
    const pending: Array<{ handle: number; fn: () => void }> = [];
    const cleared: number[] = [];
    let next = 1;
    const runtime = {
      setTimeout: (fn: () => void, _ms: number) => {
        const handle = next++;
        pending.push({ handle, fn });
        return handle as never;
      },
      clearTimeout: (handle: never) => {
        cleared.push(handle as number);
        const index = pending.findIndex((p) => p.handle === handle);
        if (index >= 0) pending.splice(index, 1);
      },
      setInterval: () => 0 as never,
      clearInterval: () => {},
    };
    const warns: Array<{ job: string }> = [];
    const timeout = new AttemptTimeout({
      runtime: runtime as never as IRuntimeServices,
      timeoutMs: 500,
      jobId: 'j1',
      jobName: 'resize',
      warn: (_message, meta) => warns.push({ job: String(meta?.job) }),
    });
    // Fire the deadline: the late timer is now the only pending one.
    for (const { fn } of pending.splice(0)) fn();
    expect(pending).toHaveLength(1);
    const lateCallback = pending[0]!.fn;
    // The attempt settles: the timer is disarmed — but a dequeued callback
    // can still run on Node, and it must stay inert.
    timeout.processorSettled();
    expect(cleared).toHaveLength(1);
    lateCallback();
    expect(warns).toEqual([]);
    timeout.dispose();
  });

  it('cancelLateWarning disarms the pending warning', () => {
    const pending: Array<{ handle: number; fn: () => void }> = [];
    let next = 1;
    const runtime = {
      setTimeout: (fn: () => void, _ms: number) => {
        const handle = next++;
        pending.push({ handle, fn });
        return handle as never;
      },
      clearTimeout: (handle: never) => {
        const index = pending.findIndex((p) => p.handle === handle);
        if (index >= 0) pending.splice(index, 1);
      },
      setInterval: () => 0 as never,
      clearInterval: () => {},
    };
    const timeout = new AttemptTimeout({
      runtime: runtime as never as IRuntimeServices,
      timeoutMs: 500,
      jobId: 'j1',
      jobName: 'resize',
      warn: () => {},
    });
    for (const { fn } of pending.splice(0)) fn();
    expect(timeout.pendingLateWarning).toBe(true);
    timeout.cancelLateWarning();
    expect(timeout.pendingLateWarning).toBe(false);
    // The deadline already owns the aborted signal.
    timeout.abortForShutdown();
  });

  it('the late timer reports done when it fires and when it settles or is cancelled', () => {
    // A monotonic-handle harness: reused slot numbers after splices would
    // let clearTimeout hit the WRONG timer.
    const pending: Array<{ handle: number; fn: () => void }> = [];
    let next = 1;
    let done = 0;
    const runtime = {
      setTimeout: (fn: () => void, _ms: number) => {
        const handle = next++;
        pending.push({ handle, fn });
        return handle as never;
      },
      clearTimeout: (handle: never) => {
        const index = pending.findIndex((p) => p.handle === handle);
        if (index >= 0) pending.splice(index, 1);
      },
      setInterval: () => 0 as never,
      clearInterval: () => {},
    };
    new AttemptTimeout({
      runtime: runtime as never as IRuntimeServices,
      timeoutMs: 500,
      jobId: 'j1',
      jobName: 'resize',
      onLateWarningDone: () => {
        done++;
      },
      warn: () => {},
    });
    // The deadline fires: the late timer arms (not done yet).
    for (const { fn } of pending.splice(0)) fn();
    expect(done).toBe(0);
    // The late timer fires: the warning is delivered and the timer is done.
    for (const { fn } of pending.splice(0)) fn();
    expect(done).toBe(1);

    // A second deadline whose attempt settles after the deadline fired: the
    // settle disarms the armed late timer and reports done, no warning.
    const second = new AttemptTimeout({
      runtime: runtime as never as IRuntimeServices,
      timeoutMs: 500,
      jobId: 'j2',
      jobName: 'resize',
      onLateWarningDone: () => {
        done++;
      },
      warn: () => {},
    });
    for (const { fn } of pending.splice(0)) fn();
    second.processorSettled();
    expect(done).toBe(2);

    // Cancelled with no timer armed: nothing is tracked, so nothing reports
    // done, and a deadline firing later arms NO timer (a deadline after
    // disconnect never holds the process).
    const third = new AttemptTimeout({
      runtime: runtime as never as IRuntimeServices,
      timeoutMs: 500,
      jobId: 'j3',
      jobName: 'resize',
      onLateWarningDone: () => {
        done++;
      },
      warn: () => {},
    });
    third.cancelLateWarning();
    expect(done).toBe(2);
    for (const { fn } of pending.splice(0)) fn();
    expect(done).toBe(2);
    expect(pending).toEqual([]);

    // Cancelled with the late timer armed: done is reported exactly once.
    const fourth = new AttemptTimeout({
      runtime: runtime as never as IRuntimeServices,
      timeoutMs: 500,
      jobId: 'j4',
      jobName: 'resize',
      onLateWarningDone: () => {
        done++;
      },
      warn: () => {},
    });
    for (const { fn } of pending.splice(0)) fn();
    expect(fourth.pendingLateWarning).toBe(true);
    fourth.cancelLateWarning();
    expect(done).toBe(3);
    expect(fourth.pendingLateWarning).toBe(false);
    expect(third.pendingLateWarning).toBe(false);
  });
});
