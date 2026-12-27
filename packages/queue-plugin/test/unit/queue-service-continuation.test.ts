/**
 * How soon a worker takes its next job, and what a drain does with the jobs
 * still running: the poll interval is for an empty queue, and a job that
 * honours its signal settles before the queue disconnects.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

const POLL_MS = 1000;

/** A runtime that keeps its 0 ms timers, so a test runs them without moving the clock. */
class SteppedRuntime extends FakeRuntimeServices {
  readonly soon = new Map<number, () => void>();
  #next = -1;

  override setTimeout(fn: () => void, ms: number): number {
    if (ms !== 0) return super.setTimeout(fn, ms) as number;
    this.soon.set(this.#next, fn);
    return this.#next--;
  }

  override clearTimeout(handle: number): void {
    if (!this.soon.delete(handle)) super.clearTimeout(handle);
  }

  /** Runs what is waiting for a new task, and what that starts, up to `rounds`. */
  async settle(rounds = 100): Promise<void> {
    for (let round = 0; round < rounds; round++) {
      for (let i = 0; i < 40; i++) await Promise.resolve();
      if (this.soon.size === 0) return;
      const due = [...this.soon.values()];
      this.soon.clear();
      for (const fn of due) fn();
    }
  }
}

async function setup(options: { drainTimeoutMs?: number; jobs?: number; name?: string } = {}) {
  const runtime = new SteppedRuntime(0);
  const adapter = new MemoryQueue();
  const reserve = vi.spyOn(adapter, 'reserve');
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const service = new QueueService(adapter, runtime as unknown as IRuntimeServices, {
    pollIntervalMs: POLL_MS,
    logger,
    ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
  });
  await service.connect();
  for (let n = 0; n < (options.jobs ?? 0); n++) await service.add(options.name ?? 'build', { n });
  const requeue = vi.spyOn(adapter, 'requeue');
  return { runtime, adapter, reserve, requeue, logger, service };
}

describe('a worker with work waiting', () => {
  it('runs a backlog after one poll, in order, one at a time', async () => {
    const { runtime, reserve, service } = await setup({ jobs: 20 });
    const seen: number[] = [];
    let running = 0;
    let most = 0;
    service.process<{ n: number }>('build', async (job) => {
      most = Math.max(most, ++running);
      await Promise.resolve();
      seen.push(job.data.n);
      running--;
    });

    await runtime.advanceMs(POLL_MS);
    await runtime.settle();

    expect(seen).toEqual(Array.from({ length: 20 }, (_, n) => n));
    expect(most).toBe(1);
    // Twenty that found a job, then one that found none and ended the run.
    expect(reserve).toHaveBeenCalledTimes(21);
    expect(runtime.soon.size).toBe(0);
    await service.disconnect();
  });

  it('polls an empty queue once per interval', async () => {
    const { runtime, reserve, service } = await setup();
    service.process('build', vi.fn());
    await runtime.advanceMs(3 * POLL_MS);
    await runtime.settle();
    expect(reserve).toHaveBeenCalledTimes(3);
    await service.disconnect();
  });

  it('fills free slots when a reserve returns fewer jobs than it was asked for', async () => {
    const { runtime, reserve, service } = await setup();
    const waiting = Array.from({ length: 5 }, (_, n): StoredJob => ({
      id: `j${n}`,
      name: 'build',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
    }));
    reserve.mockImplementation((() => Promise.resolve(waiting.splice(0, 2))) as never);
    const processor = vi.fn(() => new Promise<void>(() => {}));
    service.process('build', processor, { concurrency: 10 });

    await runtime.advanceMs(POLL_MS);
    await runtime.settle();

    expect(processor).toHaveBeenCalledTimes(5);
    expect(reserve.mock.calls.map(([, limit]) => limit)).toEqual([10, 8, 6, 5]);
    await service.disconnect();
  });

  it('stops continuing when a reserve fails, until the next poll', async () => {
    const { runtime, reserve, service, logger } = await setup({ jobs: 3 });
    const processor = vi.fn();
    service.process('build', processor);
    let calls = 0;
    reserve.mockImplementation(function (this: MemoryQueue, ...args) {
      return ++calls === 2
        ? Promise.reject(new Error('down'))
        : MemoryQueue.prototype.reserve.apply(this, args);
    } as typeof MemoryQueue.prototype.reserve);

    await runtime.advanceMs(POLL_MS);
    await runtime.settle();
    expect([processor.mock.calls.length, calls]).toEqual([1, 2]);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    await runtime.advanceMs(POLL_MS);
    await runtime.settle();
    expect(processor).toHaveBeenCalledTimes(3);
    await service.disconnect();
  });

  it('keeps to a rate limit', async () => {
    const { runtime, service } = await setup({ jobs: 6 });
    const processor = vi.fn();
    service.process('build', processor, { limiter: { max: 2, durationMs: 5000 } });
    await runtime.advanceMs(POLL_MS);
    await runtime.settle();
    expect(processor).toHaveBeenCalledTimes(2);
    await runtime.advanceMs(5000);
    await runtime.settle();
    expect(processor).toHaveBeenCalledTimes(4);
    await service.disconnect();
  });

  it('lets other names and other timers run between two jobs', async () => {
    const { runtime, service } = await setup({ jobs: 3 });
    await service.add('mail', {});
    const order: string[] = [];
    service.process('build', () => {
      order.push('build');
      if (order.length === 1) runtime.setTimeout(() => order.push('timer'), 0);
    });
    service.process('mail', () => void order.push('mail'));
    await runtime.advanceMs(POLL_MS);
    await runtime.settle();
    expect(order).toEqual(['build', 'mail', 'timer', 'build', 'build']);
    await service.disconnect();
  });

  it('takes nothing more once a drain starts, and leaves no timer', async () => {
    const { runtime, reserve, service } = await setup({ jobs: 5, drainTimeoutMs: 1000 });
    const processor = vi.fn();
    service.process('build', processor);
    await runtime.advanceMs(POLL_MS);
    expect([processor.mock.calls.length, runtime.soon.size]).toEqual([1, 1]);

    await service.drain();

    expect([runtime.soon.size, runtime.timerCount]).toEqual([0, 0]);
    await service.disconnect();
    await runtime.settle();
    expect(processor).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(1);
  });
});

describe('the end of a drain', () => {
  /** A processor that stops `stopMs` after its signal, recording when the signal came. */
  const stops =
    (runtime: SteppedRuntime, aborted: number[], stopMs: number) =>
    (job: { readonly signal: AbortSignal }): Promise<void> =>
      new Promise((_, reject) => {
        const stop = (): void => {
          aborted.push(runtime.now());
          runtime.setTimeout(() => reject(job.signal.reason), stopMs);
        };
        if (job.signal.aborted) stop();
        else job.signal.addEventListener('abort', stop);
      });

  it.each([
    [10_000, 9000],
    [2000, 1000],
    [1000, 500],
    [1, 0],
  ])('with drainTimeoutMs %i aborts a running job after %i ms', async (drainTimeoutMs, after) => {
    const { runtime, adapter, service } = await setup({ jobs: 1, drainTimeoutMs });
    const requeue = vi.spyOn(adapter, 'requeue');
    const aborted: number[] = [];
    service.process('build', stops(runtime, aborted, after === 0 ? 0 : 100));
    await runtime.advanceMs(POLL_MS);
    const start = runtime.now();

    const stopped = service.disconnect();
    if (after === 0) await runtime.settle();
    await runtime.advanceMs(drainTimeoutMs);
    await stopped;

    expect(aborted).toEqual([start + after]);
    // Settled inside the bound, with the attempt it had.
    expect(requeue).toHaveBeenCalledTimes(1);
    expect(requeue.mock.calls[0]![3]).toBe(1);
    expect(runtime.timerCount).toBe(0);
  });

  it('gives a job back when its reserve answers after the abort', async () => {
    const { runtime, reserve, requeue, service } = await setup({ drainTimeoutMs: 2000 });
    const answer = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockImplementation((() => answer.promise) as never);
    const aborted: number[] = [];
    service.process('build', stops(runtime, aborted, 100));
    await runtime.advanceMs(POLL_MS);
    const stopped = service.disconnect();
    await runtime.advanceMs(1500);
    answer.resolve([
      { id: 'late', name: 'build', data: {}, attempts: 1, maxAttempts: 3, availableAtMs: 0 },
    ]);
    await runtime.advanceMs(500);
    await stopped;
    // The job was taken but never started: it goes back with its own attempt
    // number and no wait, and no handler ever runs to be aborted.
    expect(aborted).toEqual([]);
    expect(requeue).toHaveBeenCalledTimes(1);
    expect(requeue.mock.calls[0]![3]).toBe(1);
    expect(requeue.mock.calls[0]![5]).toBe(0);
  });

  it('runs jobs unaborted after the next connect', async () => {
    const { runtime, service } = await setup({ drainTimeoutMs: 0 });
    await service.disconnect();
    await service.connect();
    await service.add('build', {});
    const aborted: boolean[] = [];
    service.process('build', (job) => void aborted.push(job.signal.aborted));
    await runtime.advanceMs(POLL_MS);
    expect(aborted).toEqual([false]);
    await service.disconnect();
  });
});
