import { describe, expect, it, vi } from 'vitest';
import { createBatchAccumulator } from '../../src/brokers/batch-accumulator.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { unhandledDuring } from '../fixtures/rejecting-log.ts';

/**
 * The accumulate-under-`maxWaitMs` buffer of M149 D8 (plan §3.17 R6):
 * `createBatchAccumulator` buffers the arms with no native batch primitive
 * under `maxWaitMs`. The `maxSize` splitter (`chunkBatch`) now lives in
 * `@setu-ts/common` and is tested there (M149 I6).
 */
describe('createBatchAccumulator', () => {
  it('flushes when the buffer reaches maxSize', () => {
    const { runtime } = clockRuntime();
    const onFlush = vi.fn((_items: readonly number[]) => Promise.resolve());
    const accumulator = createBatchAccumulator<number>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 3,
      maxWaitMs: 1000,
      onFlush,
    });

    accumulator.add(1);
    accumulator.add(2);
    expect(onFlush).not.toHaveBeenCalled();
    accumulator.add(3);

    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0]?.[0]).toEqual([1, 2, 3]);
  });

  it('flushes a partial batch after maxWaitMs', async () => {
    const { runtime, advance, timerCount } = clockRuntime();
    const onFlush = vi.fn((_items: readonly number[]) => Promise.resolve());
    const accumulator = createBatchAccumulator<number>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 10,
      maxWaitMs: 500,
      onFlush,
    });

    accumulator.add(1);
    accumulator.add(2);
    expect(onFlush).not.toHaveBeenCalled();

    await advance(499);
    expect(onFlush).not.toHaveBeenCalled();
    await advance(1);

    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0]?.[0]).toEqual([1, 2]);
    expect(timerCount()).toBe(0);
  });

  it('arms the wait bound from the FIRST item of an idle buffer, not the last', async () => {
    const { runtime, advance } = clockRuntime();
    const onFlush = vi.fn((_items: readonly number[]) => Promise.resolve());
    const accumulator = createBatchAccumulator<number>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 10,
      maxWaitMs: 500,
      onFlush,
    });

    accumulator.add(1);
    await advance(300);
    // A later arrival must NOT restart the wait: the bound is the longest wait
    // before a PARTIAL batch is delivered, measured from the first item.
    accumulator.add(2);
    await advance(200);

    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0]?.[0]).toEqual([1, 2]);
  });

  it('serializes flushes: one batch in flight, arrivals drained after it', async () => {
    const { runtime } = clockRuntime();
    const inFlight: number[] = [];
    let concurrent = 0;
    const gate = Promise.withResolvers<void>();
    const onFlush = vi.fn((items: readonly number[]) => {
      concurrent += 1;
      inFlight.push(items.length);
      if (inFlight.length === 1) {
        // Hold the FIRST flush until the test releases it; the second must
        // not start before then.
        return gate.promise.then(() => {
          concurrent -= 1;
        });
      }
      return Promise.resolve().then(() => {
        concurrent -= 1;
      });
    });
    const accumulator = createBatchAccumulator<number>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 2,
      maxWaitMs: 1000,
      onFlush,
    });

    accumulator.add(1);
    accumulator.add(2); // flush #1 starts, held by the gate
    accumulator.add(3);
    accumulator.add(4); // buffer reaches maxSize, but the drain is busy

    // Yield so the held flush is observably in flight.
    for (let index = 0; index < 10; index++) await Promise.resolve();
    expect(inFlight).toEqual([2]);

    gate.resolve();
    for (let index = 0; index < 10; index++) await Promise.resolve();

    // The buffered arrivals drained AFTER the first flush finished.
    expect(inFlight).toEqual([2, 2]);
    expect(concurrent).toBe(0);
  });

  it('observes a rejecting onFlush so it can never end the process unhandled', async () => {
    const { runtime, advance } = clockRuntime();
    let flushes = 0;
    // A plain function: a spy would mark the promise it returns as handled.
    const onFlush = (): Promise<void> => {
      flushes++;
      return Promise.reject(new Error('broker defect'));
    };
    const accumulator = createBatchAccumulator<number>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 1,
      maxWaitMs: 100,
      onFlush,
    });

    // The rejection is observed inside the drain, and the remaining items stay
    // for the next flush.
    const unhandled = await unhandledDuring(async () => {
      accumulator.add(1);
      await advance(100);
      accumulator.add(2);
      await advance(100);
    });

    expect(flushes).toBe(2);
    expect(unhandled).toEqual([]);
  });

  it('dispose clears the wait timer and drops the buffer without flushing', async () => {
    const { runtime, advance, timerCount } = clockRuntime();
    const onFlush = vi.fn((_items: readonly number[]) => Promise.resolve());
    const accumulator = createBatchAccumulator<number>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 10,
      maxWaitMs: 500,
      onFlush,
    });

    accumulator.add(1);
    accumulator.dispose();
    await advance(1000);

    expect(onFlush).not.toHaveBeenCalled();
    expect(timerCount()).toBe(0);
  });
  it('leaves no wait timer armed after dispose when an item arrived during a flush', async () => {
    const { runtime, timerCount } = clockRuntime();
    const first = Promise.withResolvers<void>();
    let flushes = 0;
    const onFlush = vi.fn((_items: readonly string[]) =>
      ++flushes === 1 ? first.promise : undefined,
    );
    const accumulator = createBatchAccumulator<string>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 2,
      maxWaitMs: 1000,
      onFlush,
    });

    accumulator.add('a');
    accumulator.add('b');
    // `c` and `d` arrive while [a, b] is flushing: `c` arms the wait timer,
    // `d` completes a batch, which flushes once [a, b] has settled.
    accumulator.add('c');
    accumulator.add('d');
    first.resolve();
    for (let index = 0; index < 50; index++) await Promise.resolve();
    expect(onFlush.mock.calls.map((call) => call[0])).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    accumulator.add('e');
    accumulator.dispose();

    // Pre-fix `c`'s timer stayed armed once [c, d] flushed, was orphaned
    // when `e` armed its own, and survived dispose.
    expect(timerCount()).toBe(0);
  });

  it('a partial batch arriving during a flush waits out its wait bound', async () => {
    const { runtime, advance, timerCount } = clockRuntime();
    const first = Promise.withResolvers<void>();
    let flushes = 0;
    const onFlush = vi.fn((_items: readonly string[]) =>
      ++flushes === 1 ? first.promise : undefined,
    );
    const accumulator = createBatchAccumulator<string>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 2,
      maxWaitMs: 1000,
      onFlush,
    });

    accumulator.add('a');
    accumulator.add('b');
    accumulator.add('c');
    first.resolve();
    for (let index = 0; index < 50; index++) await Promise.resolve();
    // [c] is partial: it is not flushed the moment [a, b] settles.
    expect(onFlush).toHaveBeenCalledTimes(1);

    await advance(1000);
    expect(onFlush.mock.calls.map((call) => call[0])).toEqual([['a', 'b'], ['c']]);
    expect(timerCount()).toBe(0);
  });

  it('a wait bound that expires during a flush delivers the partial batch after it', async () => {
    const { runtime, advance, timerCount } = clockRuntime();
    const first = Promise.withResolvers<void>();
    let flushes = 0;
    const onFlush = vi.fn((_items: readonly string[]) =>
      ++flushes === 1 ? first.promise : undefined,
    );
    const accumulator = createBatchAccumulator<string>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 2,
      maxWaitMs: 1000,
      onFlush,
    });

    accumulator.add('a');
    accumulator.add('b');
    accumulator.add('c');
    // The flush of [a, b] outlives `c`'s wait bound.
    await advance(1000);
    expect(onFlush).toHaveBeenCalledTimes(1);
    first.resolve();
    for (let index = 0; index < 50; index++) await Promise.resolve();

    expect(onFlush.mock.calls.map((call) => call[0])).toEqual([['a', 'b'], ['c']]);
    expect(timerCount()).toBe(0);
  });

  it('a batch completed after the last drain pass, before the flush ends, still flushes', async () => {
    const { runtime } = clockRuntime();
    const first = Promise.withResolvers<void>();
    let flushes = 0;
    const onFlush = vi.fn((_items: readonly string[]) =>
      ++flushes === 1 ? first.promise : undefined,
    );
    const accumulator = createBatchAccumulator<string>({
      clock: {
        setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => runtime.clearTimeout(handle),
      },
      maxSize: 1,
      maxWaitMs: 1000,
      onFlush,
    });

    accumulator.add('a');
    first.resolve();
    // The drain's last pass has returned; `b` lands before the flush is
    // marked finished, so its own size trigger finds the flush still running.
    await Promise.resolve();
    await Promise.resolve();
    accumulator.add('b');
    for (let index = 0; index < 50; index++) await Promise.resolve();

    expect(onFlush.mock.calls.map((call) => call[0])).toEqual([['a'], ['b']]);
  });
});
