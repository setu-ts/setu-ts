/**
 * Stopping: the recognition of a rejection that answers the drain's abort,
 * driven through the service, and every answer an open reserve can give while
 * the stop runs.
 */
import { describe, expect, it, vi } from 'vitest';
import { JobTimeoutError, QueueShutdownError } from '@setu-ts/common';
import type { IJob } from '@setu-ts/common';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

/** A stored job for `name`, with the attempt count it carries. */
function job(id: string, attempts = 0): StoredJob {
  return { id, name: 'work', data: {}, attempts, maxAttempts: 3, availableAtMs: 0 };
}

function harness(options: { drainTimeoutMs?: number; retryDelayMs?: number } = {}) {
  const runtime = new FakeRuntimeServices(1_000);
  const adapter = new MemoryQueue();
  const reserve = vi.spyOn(adapter, 'reserve');
  const requeue = vi.spyOn(adapter, 'requeue');
  const deadLetter = vi.spyOn(adapter, 'deadLetter');
  const disconnectAdapter = vi.spyOn(adapter, 'disconnect');
  const warn = vi.fn();
  const error = vi.fn();
  const service = new QueueService(adapter, runtime, {
    pollIntervalMs: 100,
    ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
    ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
    logger: { error, warn, info: vi.fn() },
  });
  return {
    runtime,
    adapter,
    reserve,
    requeue,
    deadLetter,
    disconnectAdapter,
    warn,
    error,
    service,
  };
}

describe('recognition at the service level', () => {
  it('a shutdown error thrown while nothing stops: 3 attempts, one onFailed', async () => {
    const { runtime, requeue, deadLetter, service } = harness({ retryDelayMs: 1 });
    const onFailed = vi.fn();
    service.process(
      'work',
      () => {
        throw new QueueShutdownError();
      },
      { onFailed },
    );
    await service.connect();
    await service.add('work', {});
    await runtime.advanceMs(400);
    expect(requeue).toHaveBeenCalledTimes(2);
    expect(deadLetter).toHaveBeenCalledTimes(1);
    expect(onFailed).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it('the time limit reached during the drain, before the abort, spends the attempt', async () => {
    const { runtime, requeue, service } = harness({ drainTimeoutMs: 2000 });
    const signals: AbortSignal[] = [];
    const onFailed = vi.fn();
    service.process(
      'work',
      (live: IJob) => {
        signals.push(live.signal);
        return new Promise<void>(() => {});
      },
      { timeoutMs: 500, onFailed },
    );
    await service.connect();
    await service.add('work', {});
    await runtime.advanceMs(200);
    const stopped = service.disconnect();
    // The deadline (600) fires while the drain waits; its abort would come at 1200.
    await runtime.advanceMs(500);
    await stopped;
    expect(signals[0]!.reason).toBeInstanceOf(JobTimeoutError);
    // A normal failure: the next attempt number, and the default backoff.
    expect(requeue).toHaveBeenCalledTimes(1);
    expect(requeue.mock.calls[0]![3]).toBe(2);
    expect(requeue.mock.calls[0]![5]).toBe(2000);
    expect(onFailed).not.toHaveBeenCalled();
  });
});

describe('jobs taken but not started', () => {
  it('a reserve that answers before the stop dispatches as usual', async () => {
    const { runtime, requeue, service } = harness();
    const processor = vi.fn();
    service.process('work', processor);
    await service.connect();
    await service.add('work', {});
    await runtime.advanceMs(200);
    expect(processor).toHaveBeenCalledTimes(1);
    expect(requeue).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it('a reserve that answers during the stop gives each job back before the store closes', async () => {
    const { runtime, reserve, requeue, disconnectAdapter, service } = harness({
      drainTimeoutMs: 5000,
    });
    const order: string[] = [];
    requeue.mockImplementation(() => {
      order.push('requeue');
      return Promise.resolve();
    });
    disconnectAdapter.mockImplementation(() => {
      order.push('disconnect');
      return Promise.resolve();
    });
    const answer = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockReturnValue(answer.promise);
    const processor = vi.fn();
    service.process('work', processor);
    await service.connect();
    await runtime.advanceMs(100);
    const stopped = service.disconnect();
    answer.resolve([job('a'), job('b', 2)]);
    await stopped;
    expect(processor).not.toHaveBeenCalled();
    // Each job goes back with wait 0 and its own attempt number.
    expect(requeue).toHaveBeenCalledTimes(2);
    expect(requeue.mock.calls[0]).toEqual(['work', 'a', expect.any(Number), 0, 'a', 0, true]);
    expect(requeue.mock.calls[1]).toEqual(['work', 'b', expect.any(Number), 2, 'b', 0, true]);
    // Before the adapter disconnects.
    expect(order).toEqual(['requeue', 'requeue', 'disconnect']);
  });

  it('a reserve that answers after the bound is dropped: nothing on the closed store', async () => {
    const { runtime, reserve, requeue, disconnectAdapter, service } = harness({
      drainTimeoutMs: 100,
    });
    const answer = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockReturnValue(answer.promise);
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    const stopped = service.disconnect();
    await runtime.advanceMs(100);
    await runtime.advanceMs(1000);
    expect(disconnectAdapter).toHaveBeenCalledTimes(1);
    answer.resolve([job('late')]);
    await runtime.advanceMs(100);
    await stopped;
    expect(requeue).not.toHaveBeenCalled();
  });

  it('a reserve that rejects during the stop is reported once, and the stop finishes', async () => {
    const { runtime, reserve, warn, service } = harness({ drainTimeoutMs: 1000 });
    const answer = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockReturnValue(answer.promise);
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    const stopped = service.disconnect();
    answer.reject(new Error('offline'));
    await stopped;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toBe('queue reserve failed');
  });

  it('a reserve that answers with no jobs holds the stop no longer than needed', async () => {
    const { runtime, reserve, service } = harness({ drainTimeoutMs: 2000 });
    reserve.mockResolvedValue([]);
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    const start = runtime.now();
    await service.disconnect();
    expect(runtime.now() - start).toBeLessThan(1000);
    expect(runtime.timerCount).toBe(0);
  });

  it('a failing give-back is reported once, the other job still goes back, the stop finishes', async () => {
    const { runtime, reserve, requeue, error, service } = harness({
      drainTimeoutMs: 5000,
    });
    const answer = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockReturnValue(answer.promise);
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    requeue.mockImplementation((_name: string, id: string) =>
      id === 'a' ? Promise.reject(new Error('store closed')) : Promise.resolve(),
    );
    const stopped = service.disconnect();
    answer.resolve([job('a'), job('b')]);
    await stopped;
    expect(requeue).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toBe('queue reserve job give-back failed');
  });

  it('a give-back that never answers ends at the bound, and the stop finishes', async () => {
    const { runtime, reserve, requeue, disconnectAdapter, service } = harness({
      drainTimeoutMs: 5000,
    });
    const answer = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockReturnValue(answer.promise);
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    requeue.mockReturnValue(new Promise<void>(() => {}));
    const stopped = service.disconnect();
    answer.resolve([job('a')]);
    await runtime.advanceMs(1200);
    await stopped;
    expect(disconnectAdapter).toHaveBeenCalledTimes(1);
  });

  it('waits at most 1000 ms more for an open reserve with drainTimeoutMs 0', async () => {
    const { runtime, reserve, requeue, disconnectAdapter, service } = harness({
      drainTimeoutMs: 0,
    });
    const answer = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockReturnValue(answer.promise);
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    const stopped = service.disconnect();
    await runtime.advanceMs(1200);
    await stopped;
    expect(disconnectAdapter).toHaveBeenCalledTimes(1);
    expect(requeue).not.toHaveBeenCalled();
  });

  it('an SQS long poll ends through abortReserves and adds no wait', async () => {
    const { runtime, reserve, adapter, warn, error, service } = harness({
      drainTimeoutMs: 5000,
    });
    let cancel: ((error: Error) => void) | undefined;
    reserve.mockImplementation(
      () =>
        new Promise<readonly StoredJob[]>((_resolve, reject) => {
          cancel = reject;
        }),
    );
    const abortReserves = vi.fn(() => cancel?.(new Error('SqsQueue is draining')));
    Object.assign(adapter, { abortReserves });
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    const start = runtime.now();
    await service.disconnect();
    expect(abortReserves).toHaveBeenCalledTimes(1);
    // The cancelled poll is not a failure of the backend.
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(runtime.now() - start).toBeLessThan(1000);
  });

  it('two disconnects at once, then a connect: the new connection is untouched by the late answer', async () => {
    const { runtime, reserve, requeue, adapter, service } = harness({ drainTimeoutMs: 2000 });
    const answer = Promise.withResolvers<readonly StoredJob[]>();
    let firstCall = true;
    const realReserve = MemoryQueue.prototype.reserve;
    reserve.mockImplementation(function (
      this: unknown,
      name: string,
      limit: number,
      nowMs: number,
    ) {
      if (firstCall) {
        firstCall = false;
        return answer.promise;
      }
      return realReserve.call(adapter, name, limit, nowMs);
    });
    const processor = vi.fn();
    service.process('work', processor);
    await service.connect();
    await runtime.advanceMs(100);
    const first = service.disconnect();
    const second = service.disconnect();
    await runtime.advanceMs(2100);
    await runtime.advanceMs(1100);
    await Promise.all([first, second]);
    await service.connect();
    // The old generation's answer arrives after the new connection began.
    answer.resolve([job('old')]);
    await runtime.advanceMs(200);
    expect(processor).not.toHaveBeenCalled();
    expect(requeue).not.toHaveBeenCalled();
    // The new connection serves its own jobs.
    await service.add('work', {});
    await runtime.advanceMs(200);
    expect(processor).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it.each([0, 2000])(
    'waits for a slow give-back of a reserve that answers after the drain ended (drain %i ms)',
    async (drainTimeoutMs) => {
      const { runtime, reserve, requeue, disconnectAdapter, service } = harness({
        drainTimeoutMs,
      });
      const order: string[] = [];
      requeue.mockImplementation(async () => {
        await new Promise<void>((done) => runtime.setTimeout(done, 300));
        order.push('given back');
      });
      disconnectAdapter.mockImplementation(() => {
        order.push('disconnect');
        return Promise.resolve();
      });
      const answer = Promise.withResolvers<readonly StoredJob[]>();
      reserve.mockReturnValue(answer.promise);
      service.process('work', vi.fn());
      await service.connect();
      await runtime.advanceMs(100);
      const stopped = service.disconnect();
      await runtime.advanceMs(drainTimeoutMs + 200);
      answer.resolve([job('a')]);
      await runtime.advanceMs(200);
      expect(order).toEqual([]);
      await runtime.advanceMs(200);
      await stopped;
      expect(order).toEqual(['given back', 'disconnect']);
      expect(runtime.timerCount).toBe(0);
    },
  );

  it('polls a name on the next connection although its old reserve never answers', async () => {
    const { runtime, reserve, service } = harness({ drainTimeoutMs: 0 });
    const old = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockReturnValueOnce(old.promise);
    const processor = vi.fn();
    service.process('work', processor);
    await service.connect();
    await runtime.advanceMs(100);
    const stopped = service.disconnect();
    await runtime.advanceMs(1200);
    await stopped;

    await service.connect();
    await service.add('work', {});
    await runtime.advanceMs(200);
    expect(processor).toHaveBeenCalledTimes(1);

    // The old answer ends no reserve of the new connection: one runs at a time.
    const open = Promise.withResolvers<readonly StoredJob[]>();
    reserve.mockClear();
    reserve.mockReturnValue(open.promise);
    await runtime.advanceMs(100);
    expect(reserve).toHaveBeenCalledTimes(1);
    old.resolve([job('old')]);
    await runtime.advanceMs(300);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(processor).toHaveBeenCalledTimes(1);
    open.resolve([]);
    await service.disconnect();
  });

  it('a preparation that ends after the stop leaves the next connection alone', async () => {
    const { runtime, reserve, adapter, service } = harness({ drainTimeoutMs: 0 });
    const first = Promise.withResolvers<void>();
    const prepareConsumer = vi
      .fn<(name: string) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockRejectedValue(new Error('refused'));
    Object.assign(adapter, { prepareConsumer });
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    const stopped = service.disconnect();
    await runtime.advanceMs(1200);
    await stopped;

    await service.connect();
    await runtime.advanceMs(200);
    expect(prepareConsumer).toHaveBeenCalledTimes(2);
    first.resolve();
    await runtime.advanceMs(500);
    expect(reserve).not.toHaveBeenCalled();
    // Refused once for this connection, and not asked again.
    expect(prepareConsumer).toHaveBeenCalledTimes(2);
    await service.disconnect();
  });

  it('takes no job after a preparation that ends during the stop', async () => {
    const { runtime, reserve, adapter, service } = harness({ drainTimeoutMs: 5000 });
    const prepared = Promise.withResolvers<void>();
    Object.assign(adapter, { prepareConsumer: () => prepared.promise });
    service.process('work', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    const stopped = service.disconnect();
    prepared.resolve();
    await stopped;
    expect(reserve).not.toHaveBeenCalled();
  });
});
