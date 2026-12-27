import { describe, expect, it, vi } from 'vitest';
import { endAfterHandlers, HandlerDrain } from '../../src/brokers/handler-drain.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

describe('waiting for running deliveries', () => {
  it('waits for one phase only, until its last delivery settles', async () => {
    const { runtime, timerCount } = clockRuntime();
    const drain = new HandlerDrain(runtime);
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    void drain.track('shared', first.promise);
    void drain.track('shared', second.promise);
    void drain.track('rest', new Promise(() => {}));

    let left: number | undefined;
    const waiting = drain.wait('shared', 1_000).then((count) => (left = count));
    first.resolve();
    await first.promise;
    await Promise.resolve();
    expect(left).toBeUndefined();
    second.resolve();
    await waiting;
    expect(left).toBe(0);
    expect(drain.running('rest')).toBe(1);
    expect(timerCount()).toBe(0);
  });

  it('counts a rejected delivery as finished and leaves its rejection to the caller', async () => {
    const drain = new HandlerDrain(clockRuntime().runtime);
    const failure = new Error('handler');
    const tracked = drain.track('rest', Promise.reject(failure));
    await expect(tracked).rejects.toBe(failure);
    expect(drain.running('rest')).toBe(0);
    await expect(drain.wait('rest', 1_000)).resolves.toBe(0);
  });

  it('returns the number still running at the bound', async () => {
    const { runtime, advance, timerCount } = clockRuntime();
    const drain = new HandlerDrain(runtime);
    void drain.track('shared', new Promise(() => {}));
    void drain.track('shared', new Promise(() => {}));
    const waiting = drain.wait('shared', 500);
    await advance(499);
    expect(timerCount()).toBe(1);
    await advance(1);
    await expect(waiting).resolves.toBe(2);
  });

  it.each([0, -5])('does not wait with a bound of %d', async (bound) => {
    const { runtime, timerCount } = clockRuntime();
    const drain = new HandlerDrain(runtime);
    void drain.track('shared', new Promise(() => {}));
    await expect(drain.wait('shared', bound)).resolves.toBe(1);
    expect(timerCount()).toBe(0);
  });

  it('wakes two waits at the same moment', async () => {
    const drain = new HandlerDrain(clockRuntime().runtime);
    const work = Promise.withResolvers<void>();
    void drain.track('rest', work.promise);
    const waits = Promise.all([drain.wait('rest', 100), drain.wait('rest', 200)]);
    work.resolve();
    await expect(waits).resolves.toEqual([0, 0]);
  });
});

describe('ending one subscription', () => {
  const subscription = (left: number, finish: () => Promise<void>) => ({
    stop: vi.fn(),
    idle: vi.fn(() => Promise.resolve(left)),
    finish: vi.fn(finish),
  });
  const refuse = (): Promise<void> => Promise.reject(new Error('socket closed'));

  it('passes on what closing it failed with', async () => {
    await expect(endAfterHandlers(subscription(0, refuse))).rejects.toThrow('socket closed');
  });

  it('returns without a handler that goes on, and closes it later, whatever that gives', async () => {
    const ending = subscription(1, refuse);
    await expect(endAfterHandlers(ending)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(ending.finish).toHaveBeenCalledOnce());
    expect(ending.idle.mock.calls).toEqual([[5000], [1000]]);
  });
});
