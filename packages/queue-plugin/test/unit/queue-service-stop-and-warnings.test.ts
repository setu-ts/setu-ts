/**
 * Service-level stop bounds: a drain bound of 0 still aborts running jobs,
 * and no late-warning timer outlives `disconnect`.
 */
import { batch } from '../fixtures/recurring.ts';
import { describe, expect, it, vi } from 'vitest';
import type { IJob } from '@setu-ts/common';
import { QueueShutdownError } from '@setu-ts/common';

import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

describe('QueueService stop bounds and warning sets', () => {
  it('a drain bound of 0 aborts running jobs at once', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue();
    const requeue = vi.spyOn(adapter, 'requeue');
    const onFailed = vi.fn();
    const service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      drainTimeoutMs: 0,
    });
    const signals: AbortSignal[] = [];
    service.process(
      'resize',
      (job: IJob) => {
        signals.push(job.signal);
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

    // The drain with bound 0 does not wait, but it MUST still abort the
    // running signal — that is what spares the processor a spent attempt.
    await service.drain();
    // Let the rejected processor's shutdown-requeue settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[0]!.reason).toBeInstanceOf(QueueShutdownError);
    expect(requeue).toHaveBeenCalledTimes(1);
    // The attempt count is unchanged — the shutdown never spent an attempt.
    expect(requeue.mock.calls[0]![3]).toBe(1);
    expect(onFailed).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it('pending late warnings are cancelled on stop', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({ now: () => runtime.now() });
    const warns: string[] = [];
    const service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      logger: { error: () => {}, warn: (m) => warns.push(m) },
    });
    let release: (() => void) | undefined;
    service.process(
      'resize',
      () => {
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { timeoutMs: 300 },
    );
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(400);
    // The deadline fired and the attempt settled: the late warning is pending.
    service.drain();
    // Stop cancels the pending late-warning timer.
    await service.disconnect();
    await runtime.advanceMs(2_000);
    expect(warns.filter((m) => m.includes('still running'))).toEqual([]);
    release?.();
  });

  it('a deadline that fires after stop arms no late-warning timer', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({ now: () => runtime.now() });
    const warns: string[] = [];
    const service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      drainTimeoutMs: 100,
      logger: { error: () => {}, warn: (m) => warns.push(m) },
    });
    // A processor that ignores its signal and never settles.
    service.process('resize', () => new Promise<void>(() => {}), { timeoutMs: 300 });
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(150);
    // The drain bound elapses before the job's deadline: stop completes with
    // the attempt still running.
    const stopping = service.disconnect();
    await runtime.advanceMs(150);
    await stopping;
    // Stop disarmed the running attempt's deadline: no timer is left.
    expect(runtime.timerCount).toBe(0);
    // Nothing fires after stop; no late-warning timer is armed either.
    await runtime.advanceMs(2_000);
    expect(warns.filter((m) => m.includes('still running'))).toEqual([]);
    expect(runtime.timerCount).toBe(0);
  });

  it('a stop that left work running does not hold the next connection drain', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({ now: () => runtime.now() });
    const warns: string[] = [];
    const service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      drainTimeoutMs: 1_000,
      logger: { error: () => {}, warn: (m) => warns.push(m) },
    });
    // A processor that ignores its signal and never settles.
    service.process('resize', () => new Promise<void>(() => {}));
    await service.connect();
    await service.add('resize', {});
    await runtime.advanceMs(150);
    const firstStop = service.disconnect();
    await runtime.advanceMs(1_000);
    await firstStop;
    expect(warns.filter((m) => m === 'queue drain timed out')).toHaveLength(1);

    await service.connect();
    let stopped = false;
    const secondStop = service.disconnect().then(() => {
      stopped = true;
    });
    // The second drain has nothing of its own to wait for.
    await runtime.advanceMs(10);
    expect(stopped).toBe(true);
    await secondStop;
    expect(warns.filter((m) => m === 'queue drain timed out')).toHaveLength(1);
  });

  it('a recurring tick left hung by a stop does not hold the next connection drain', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({ now: () => runtime.now() });
    const warns: string[] = [];
    const service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      drainTimeoutMs: 1_000,
      logger: { error: () => {}, warn: (m) => warns.push(m) },
    });
    // The first recurring read hangs on a stalled backend and never settles.
    vi.spyOn(adapter, 'fetchRecurringDue')
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue(batch());
    await service.connect();
    await runtime.advanceMs(150);
    const firstStop = service.disconnect();
    await runtime.advanceMs(1_000);
    await firstStop;
    expect(warns.filter((m) => m === 'queue drain timed out')).toHaveLength(1);

    await service.connect();
    let stopped = false;
    const secondStop = service.disconnect().then(() => {
      stopped = true;
    });
    // The second drain has no tick of its own to wait for.
    await runtime.advanceMs(10);
    expect(stopped).toBe(true);
    await secondStop;
    expect(warns.filter((m) => m === 'queue drain timed out')).toHaveLength(1);
  });
});
