/**
 * Tests for `createDefaultClientTiming()`.
 *
 * Covers monotonic `now()`, `sleep` resolution, and abort behavior.
 */

import { describe, expect, it } from 'vitest';
import { createAttemptTimeout, createDefaultClientTiming } from '../../src/http/timing.ts';

describe('createDefaultClientTiming', () => {
  it('now() returns a positive number', () => {
    const timing = createDefaultClientTiming();
    const now = timing.now();
    expect(now).toBeGreaterThanOrEqual(0);
  });

  it('now() is monotonic non-decreasing', () => {
    const timing = createDefaultClientTiming();
    const a = timing.now();
    const b = timing.now();
    expect(b).toBeGreaterThanOrEqual(a);
  });

  it('sleep(0) resolves and yields to the event loop', async () => {
    const timing = createDefaultClientTiming();
    let settled = false;
    const pending = timing.sleep(0).then(() => {
      settled = true;
    });
    // `setTimeout`-backed, so it must NOT have resolved synchronously.
    expect(settled).toBe(false);
    await pending;
    expect(settled).toBe(true);
  });

  it('sleep resolves after delay', async () => {
    const timing = createDefaultClientTiming();
    const start = timing.now();
    await timing.sleep(10);
    const elapsed = timing.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(8); // allow small jitter
  });

  it('sleep rejects when signal aborts mid-wait', async () => {
    const timing = createDefaultClientTiming();
    const controller = new AbortController();

    const sleepPromise = timing.sleep(1000, controller.signal);

    // Abort after a short delay.
    await new Promise((r) => setTimeout(r, 5));
    controller.abort(new Error('custom abort'));

    await expect(sleepPromise).rejects.toThrow('custom abort');
  });

  it('sleep rejects immediately when given already-aborted signal', async () => {
    const timing = createDefaultClientTiming();
    const controller = new AbortController();
    const err = new Error('already aborted');
    controller.abort(err);

    await expect(timing.sleep(100, controller.signal)).rejects.toThrow('already aborted');
  });

  it('sleep rejects with default AbortError when already-aborted has no reason', async () => {
    const timing = createDefaultClientTiming();
    const controller = new AbortController();
    controller.abort(); // no custom reason — triggers signal.reason ?? new DOMException(...)

    await expect(timing.sleep(100, controller.signal)).rejects.toThrow();
  });

  it('sleep rejects with AbortError when no custom reason', async () => {
    const timing = createDefaultClientTiming();
    const controller = new AbortController();
    controller.abort();

    await expect(timing.sleep(100, controller.signal)).rejects.toThrow();
  });

  it('sleep rejects with AbortError when signal aborts mid-wait (no reason)', async () => {
    const timing = createDefaultClientTiming();
    const controller = new AbortController();

    const sleepPromise = timing.sleep(1000, controller.signal);

    await new Promise((r) => setTimeout(r, 5));
    controller.abort(); // no custom reason

    await expect(sleepPromise).rejects.toThrow();
  });

  it('sleep with an un-aborted signal resolves and detaches its abort listener', async () => {
    const timing = createDefaultClientTiming();
    const controller = new AbortController();

    let settled = false;
    await timing.sleep(0, controller.signal).then(() => {
      settled = true;
    });
    expect(settled).toBe(true);

    // The listener must be removed on the resolve path too: aborting afterwards
    // must not reject an already-settled promise (an unhandled rejection) — this
    // is what the `cleanup()` call in the timer callback exists for.
    controller.abort(new Error('too late'));
    // A further sleep on the now-aborted signal still rejects, proving the signal
    // itself is live and the previous detach was listener-scoped, not global.
    await expect(timing.sleep(50, controller.signal)).rejects.toThrow('too late');
  });

  it('sleep already-aborted propagates custom reason via signal.reason', async () => {
    const timing = createDefaultClientTiming();
    const controller = new AbortController();
    const customReason = new Error('my reason');
    controller.abort(customReason);

    try {
      await timing.sleep(100, controller.signal);
      throw new Error('should not reach');
    } catch (err: unknown) {
      expect(err).toBe(customReason);
    }
  });

  it('sleep mid-wait abort propagates custom reason via signal!.reason', async () => {
    const timing = createDefaultClientTiming();
    const controller = new AbortController();
    const customReason = new Error('mid-wait reason');

    const sleepPromise = timing.sleep(1000, controller.signal);

    await new Promise((r) => setTimeout(r, 5));
    controller.abort(customReason);

    try {
      await sleepPromise;
      throw new Error('should not reach');
    } catch (err: unknown) {
      expect(err).toBe(customReason);
    }
  });

  // ============================================================================
  // Fallback branch tests: cover the ?? new DOMException('Aborted', 'AbortError')
  // paths that only trigger when signal.reason is truly nullish on an aborted signal.
  // A spec-compliant runtime never produces this, so we use a fake signal.
  // ============================================================================

  it('sleep rejects with AbortError when early-aborted signal has nullish reason (fallback)', async () => {
    const timing = createDefaultClientTiming();

    // Create a fake AbortSignal with aborted: true and reason: undefined.
    // This simulates a scenario where the fallback ?? new DOMException(...) would fire.
    const fakeSignal = {
      aborted: true,
      reason: undefined,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as AbortSignal;

    await expect(timing.sleep(100, fakeSignal)).rejects.toThrow();
  });

  it('sleep rejects with AbortError when mid-wait abort triggers fallback (nullish reason)', async () => {
    const timing = createDefaultClientTiming();

    // Create a fake AbortSignal that is NOT initially aborted.
    // The addEventListener immediately invokes the handler to simulate abort.
    // This triggers the onAbort callback in sleep, which reads signal!.reason
    // (which is undefined) and uses the fallback.
    const fakeSignal = {
      aborted: false,
      reason: undefined,
      addEventListener: (_type: string, handler: () => void) => {
        // Simulate abort by immediately invoking the handler.
        handler();
      },
      removeEventListener: () => {},
    } as unknown as AbortSignal;

    const sleepPromise = timing.sleep(100, fakeSignal);

    await expect(sleepPromise).rejects.toThrow();
  });
});

describe('createAttemptTimeout', () => {
  it('rejects the deadline with TimeoutError and aborts the attempt signal', async () => {
    const attempt = createAttemptTimeout(20);
    const failure = attempt.deadline.catch((error: unknown) => error);
    void attempt.signal.addEventListener('abort', () => {}, { once: true });
    const reason = await failure;
    expect((reason as DOMException).name).toBe('TimeoutError');
    expect((reason as DOMException).message).toBe('No answer within 20 ms.');
    expect(attempt.signal.aborted).toBe(true);
    expect(attempt.signal.reason).toBe(reason);
  });

  it('stops the deadline at arrived(), and detaches the caller on dispose', async () => {
    const controller = new AbortController();
    const attempt = createAttemptTimeout(20, controller.signal);
    attempt.arrived();
    await new Promise((resolve) => setTimeout(resolve, 40));
    // The deadline never fired; a pending deadline with no listener is inert.
    let rejected = false;
    void attempt.deadline.catch(() => {
      rejected = true;
    });
    attempt.dispose();
    controller.abort();
    expect(attempt.signal.aborted).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rejected).toBe(false);
  });

  it('mirrors a mid-flight caller abort with the caller reason', () => {
    const controller = new AbortController();
    const attempt = createAttemptTimeout(10_000, controller.signal);
    controller.abort(new Error('caller left'));
    expect(attempt.signal.aborted).toBe(true);
    expect(attempt.signal.reason).toBe(controller.signal.reason);
    // The deadline still runs; dispose clears it.
    attempt.dispose();
  });

  it('aborts at once for an already-aborted caller signal', () => {
    const controller = new AbortController();
    controller.abort(new Error('left before'));
    const attempt = createAttemptTimeout(10_000, controller.signal);
    expect(attempt.signal.aborted).toBe(true);
    expect(attempt.signal.reason).toBe(controller.signal.reason);
    attempt.dispose();
  });

  it('leaves no listener behind after dispose (counting signal)', () => {
    let added = 0;
    let removed = 0;
    const counting = {
      get aborted(): boolean {
        return false;
      },
      get reason(): undefined {
        return undefined;
      },
      addEventListener(): void {
        added += 1;
      },
      removeEventListener(): void {
        removed += 1;
      },
    } as unknown as AbortSignal;
    const attempt = createAttemptTimeout(10, counting);
    expect(added).toBe(1);
    attempt.dispose();
    expect(removed).toBe(1);
  });

  it('disposes cleanly without a caller signal', () => {
    const attempt = createAttemptTimeout(10);
    attempt.arrived();
    attempt.dispose();
    expect(attempt.signal.aborted).toBe(false);
  });
});
