import { describe, expect, it, vi } from 'vitest';
import type { Lease } from '../../src/lease/lease.ts';
import { CallTimeout, timed } from '../../src/loop/timed.ts';

function fakeLease() {
  const controller = new AbortController();
  const timers = new Map<number, () => void>();
  const runtime = {
    setTimeout: vi.fn((work: () => void) => {
      timers.set(timers.size + 1, work);
      return timers.size;
    }),
    clearTimeout: vi.fn((handle: number) => timers.delete(handle)),
  };
  const fire = (): void => {
    for (const work of timers.values()) work();
  };
  return { lease: { controller, runtime } as unknown as Lease, controller, runtime, timers, fire };
}

describe('timed', () => {
  it('does not start the call when the holder is already cancelled', async () => {
    const { lease, controller, timers } = fakeLease();
    const reason = new Error('lease lost');
    controller.abort(reason);
    const work = vi.fn(() => Promise.resolve('done'));
    await expect(timed(lease, 50, work)).rejects.toBe(reason);
    expect(work).not.toHaveBeenCalled();
    expect(timers.size).toBe(0);
  });

  it('gives the result and clears the timer', async () => {
    const { lease, timers, runtime } = fakeLease();
    await expect(timed(lease, 50, () => Promise.resolve('done'))).resolves.toBe('done');
    expect(runtime.setTimeout).toHaveBeenCalledWith(expect.any(Function), 50);
    expect(timers.size).toBe(0);
  });

  it('sets no timer without a limit', async () => {
    const { lease, runtime } = fakeLease();
    await expect(timed(lease, undefined, () => Promise.resolve('done'))).resolves.toBe('done');
    expect(runtime.setTimeout).not.toHaveBeenCalled();
    expect(runtime.clearTimeout).not.toHaveBeenCalled();
  });

  it('ends a call that ignores its signal at the limit', async () => {
    const { lease, fire } = fakeLease();
    let signal: AbortSignal | undefined;
    const call = timed(lease, 50, (given) => {
      signal = given;
      return new Promise<never>(() => {});
    });
    fire();
    await expect(call).rejects.toBeInstanceOf(CallTimeout);
    expect(signal?.aborted).toBe(true);
  });

  it('ends a running call with the reason of the cancelled holder', async () => {
    const { lease, controller } = fakeLease();
    const reason = new Error('cancelled');
    const call = timed(lease, undefined, () => new Promise<never>(() => {}));
    controller.abort(reason);
    await expect(call).rejects.toBe(reason);
  });
});
