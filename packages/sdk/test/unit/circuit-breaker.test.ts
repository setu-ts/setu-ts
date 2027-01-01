/**
 * Tests for the internal circuit breaker.
 *
 * Covers rolling-window trip, open→reject, half-open recovery,
 * injected classifier outcomes, the common breaker window, and concurrent probe rejection.
 */

import { describe, expect, it } from 'vitest';
import { createCircuitBreaker } from '../../src/circuit-breaker/circuit-breaker.ts';
import { ClientCircuitOpenError } from '../../src/errors.ts';
import type { IClientTiming } from '../../src/http/contracts.ts';

describe('createCircuitBreaker', () => {
  it('allows calls in closed state', async () => {
    const timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 3, windowMs: 1000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );
    const result = await cb.execute(() => Promise.resolve('ok'));
    expect(result).toEqual('ok');
  });

  it('trips open after threshold failures within window', async () => {
    const timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 3, windowMs: 1000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );

    for (let i = 0; i < 3; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail');
    }

    await expect(cb.execute(() => Promise.resolve('ok'))).rejects.toThrow(ClientCircuitOpenError);
  });

  it('half-open after resetTimeoutMs allows one probe', async () => {
    let timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 2000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );

    // Trip the breaker.
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail');
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail');

    // Advance past reset windowMs but before window expiry → half-open.
    timeNow = 600;

    // Probe succeeds → recovery.
    const result = await cb.execute(() => Promise.resolve('recovered'));
    expect(result).toEqual('recovered');

    // Back to closed.
    const result2 = await cb.execute(() => Promise.resolve('closed'));
    expect(result2).toEqual('closed');
  });

  it('a failed half-open probe reopens the circuit and RESTARTS the cooldown', async () => {
    let timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 5000, resetTimeoutMs: 2000 },
      timing,
      () => 'failure',
    );
    let calls = 0;
    const failing = () => {
      calls++;
      return Promise.reject(new Error('still down'));
    };

    // Trip the breaker at t=0.
    await expect(cb.execute(failing)).rejects.toThrow('still down');
    await expect(cb.execute(failing)).rejects.toThrow('still down');
    expect(calls).toBe(2);

    // Advance past resetTimeoutMs → one probe is admitted, and it fails.
    timeNow = 2001;
    await expect(cb.execute(failing)).rejects.toThrow('still down');
    expect(calls).toBe(3);

    // The failed probe restarted the cooldown from t=2001, so the very next call
    // must fail FAST rather than probe the dead dependency again. Before this was
    // fixed the cooldown was measured from the oldest failure (t=0), which had
    // already elapsed, so every subsequent call re-probed.
    timeNow = 2002;
    await expect(cb.execute(failing)).rejects.toThrow(ClientCircuitOpenError);
    expect(calls).toBe(3);

    // Once the restarted cooldown elapses, a probe is admitted again.
    timeNow = 4002;
    await expect(cb.execute(failing)).rejects.toThrow('still down');
    expect(calls).toBe(4);
  });

  it('stays open for resetTimeoutMs even when the failure window is shorter', async () => {
    let timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    // `windowMs` (rolling window) is deliberately SHORTER than `resetTimeoutMs`.
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 1000, resetTimeoutMs: 10_000 },
      timing,
      () => 'failure',
    );
    let calls = 0;
    const failing = () => {
      calls++;
      return Promise.reject(new Error('down'));
    };

    await expect(cb.execute(failing)).rejects.toThrow('down');
    await expect(cb.execute(failing)).rejects.toThrow('down');
    expect(calls).toBe(2);

    // Past the 1000ms failure window but far short of the 10s cooldown. When the
    // cooldown was measured from the oldest failure, the window expiring here
    // silently CLOSED the circuit and the half-open state was unreachable.
    timeNow = 1500;
    await expect(cb.execute(failing)).rejects.toThrow(ClientCircuitOpenError);
    expect(calls).toBe(2);

    // Still open just before the cooldown elapses.
    timeNow = 9999;
    await expect(cb.execute(failing)).rejects.toThrow(ClientCircuitOpenError);
    expect(calls).toBe(2);

    // Cooldown elapsed → exactly one probe admitted.
    timeNow = 10_000;
    const result = await cb.execute(() => Promise.resolve('recovered'));
    expect(result).toEqual('recovered');
  });

  it('a probe rejecting with a non-counting error leaves the circuit probeable', async () => {
    let timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 5000, resetTimeoutMs: 500 },
      timing,
      (err: unknown) =>
        err instanceof Error && err.message === 'user-error' ? 'ignore' : 'failure',
    );

    // Trip on two counting failures.
    await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');
    await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');

    // Cooldown elapses; the probe throws a NON-counting error.
    timeNow = 600;
    await expect(cb.execute(() => Promise.reject(new Error('user-error')))).rejects.toThrow(
      'user-error',
    );

    // The cooldown was not restarted (nothing was counted), and the in-flight
    // flag was released, so the next call is admitted as a fresh probe.
    let probed = false;
    const result = await cb.execute(() => {
      probed = true;
      return Promise.resolve('ok');
    });
    expect(probed).toBe(true);
    expect(result).toEqual('ok');
  });

  it('ages failures out of the rolling window so a slow drip never trips', async () => {
    let timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 3, windowMs: 1000, resetTimeoutMs: 5000 },
      timing,
      () => 'failure',
    );

    // One failure every 900ms: never three inside any 1000ms window.
    for (const t of [0, 900, 1800, 2700, 3600]) {
      timeNow = t;
      await expect(cb.execute(() => Promise.reject(new Error('blip')))).rejects.toThrow('blip');
    }

    // Still closed — the call reaches `fn`.
    timeNow = 4500;
    let reached = false;
    await cb.execute(() => {
      reached = true;
      return Promise.resolve('ok');
    });
    expect(reached).toBe(true);
  });

  it('rejects concurrent calls during half-open', async () => {
    let timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 2000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );

    // Trip.
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail');
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail');

    // Advance past reset windowMs.
    timeNow = 600;

    // Start a probe (simulated by a long-running promise).
    const probePromise = cb.execute(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('ok'), 50)),
    );

    // Concurrent call should be rejected.
    await expect(cb.execute(() => Promise.resolve('concurrent'))).rejects.toThrow(
      ClientCircuitOpenError,
    );

    // Let probe complete.
    const result = await probePromise;
    expect(result).toEqual('ok');
  });

  it('a rejection the classifier ignores does not count as failure', async () => {
    const timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 1000, resetTimeoutMs: 500 },
      timing,
      (err: unknown) =>
        err instanceof Error && err.message === 'not-counted' ? 'ignore' : 'failure',
    );

    await expect(cb.execute(() => Promise.reject(new Error('not-counted')))).rejects.toThrow(
      'not-counted',
    );
    await expect(cb.execute(() => Promise.reject(new Error('not-counted')))).rejects.toThrow(
      'not-counted',
    );

    // Should still be closed — errors not counted.
    const result = await cb.execute(() => Promise.resolve('ok'));
    expect(result).toEqual('ok');
  });

  it('a rejection the classifier marks a failure counts', async () => {
    const timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 1000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );

    await expect(cb.execute(() => Promise.reject(new Error('counted')))).rejects.toThrow('counted');
    await expect(cb.execute(() => Promise.reject(new Error('counted')))).rejects.toThrow('counted');

    // Should be open.
    await expect(cb.execute(() => Promise.resolve('ok'))).rejects.toThrow(ClientCircuitOpenError);
  });

  it('old failures expire outside window', async () => {
    let timeNow = 0;
    const timing: IClientTiming = {
      now: () => timeNow,
      sleep: () => Promise.resolve(),
    };
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 1000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );

    // Two failures at t=0.
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail');
    await expect(cb.execute(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail');

    // Advance past failure window.
    timeNow = 2000;

    // Should be closed again — failures expired.
    const result = await cb.execute(() => Promise.resolve('ok'));
    expect(result).toEqual('ok');
  });

  it('a success between failures does not clear them: the count arm trips within windowMs', async () => {
    let timeNow = 0;
    const timing: IClientTiming = { now: () => timeNow, sleep: () => Promise.resolve() };
    const cb = createCircuitBreaker(
      { threshold: 3, windowMs: 1000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );
    for (const at of [0, 100]) {
      timeNow = at;
      await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');
      timeNow = at + 50;
      await expect(cb.execute(() => Promise.resolve('ok'))).resolves.toBe('ok');
    }
    timeNow = 200;
    await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');
    // The third failure (at 200) tripped the circuit despite the successes.
    await expect(cb.execute(() => Promise.resolve('ok'))).rejects.toThrow(ClientCircuitOpenError);
  });

  it('a call admitted while closed that succeeds after the trip leaves the circuit open', async () => {
    const timing: IClientTiming = { now: () => 0, sleep: () => Promise.resolve() };
    const cb = createCircuitBreaker(
      { threshold: 1, windowMs: 1000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );
    let release: (value: string) => void = () => {};
    const slow = cb.execute(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');
    release('late');
    await expect(slow).resolves.toBe('late');
    await expect(cb.execute(() => Promise.resolve('ok'))).rejects.toThrow(ClientCircuitOpenError);
  });

  it('the rate arm trips on the failure rate and then fails fast', async () => {
    const timing: IClientTiming = { now: () => 0, sleep: () => Promise.resolve() };
    const cb = createCircuitBreaker(
      { failureRateThreshold: 50, minimumCalls: 4, windowMs: 1000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );
    await cb.execute(() => Promise.resolve('ok'));
    await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');
    await cb.execute(() => Promise.resolve('ok'));
    await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');
    let called = false;
    await expect(
      cb.execute(() => {
        called = true;
        return Promise.resolve('ok');
      }),
    ).rejects.toThrow(
      new ClientCircuitOpenError('Circuit breaker open for origin; 2 failures in window'),
    );
    expect(called).toBe(false);
  });

  it('rejections classified as success sit in the rate denominator; ignored ones do not', async () => {
    const timing: IClientTiming = { now: () => 0, sleep: () => Promise.resolve() };
    const outcome = (error: unknown) =>
      error instanceof Error && error.message === 'not-found'
        ? 'success'
        : error instanceof Error && error.message === 'aborted'
          ? 'ignore'
          : 'failure';
    const policy = {
      failureRateThreshold: 50,
      minimumCalls: 3,
      windowMs: 1000,
      resetTimeoutMs: 500,
    };

    const answered = createCircuitBreaker(policy, timing, outcome);
    for (const message of ['not-found', 'not-found', 'down']) {
      await expect(answered.execute(() => Promise.reject(new Error(message)))).rejects.toThrow(
        message,
      );
    }
    // One failure in three calls: closed.
    await expect(answered.execute(() => Promise.resolve('ok'))).resolves.toBe('ok');

    const left = createCircuitBreaker(policy, timing, outcome);
    for (const message of ['aborted', 'aborted', 'down', 'down']) {
      await expect(left.execute(() => Promise.reject(new Error(message)))).rejects.toThrow(message);
    }
    // Aborts did not count toward minimumCalls: two calls, so still closed.
    await expect(left.execute(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('a failed probe then a refused call reports one failure in the window', async () => {
    let timeNow = 0;
    const timing: IClientTiming = { now: () => timeNow, sleep: () => Promise.resolve() };
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 10_000, resetTimeoutMs: 500 },
      timing,
      () => 'failure',
    );
    await expect(cb.execute(() => Promise.reject(new Error('a')))).rejects.toThrow('a');
    await expect(cb.execute(() => Promise.reject(new Error('b')))).rejects.toThrow('b');
    timeNow = 600;
    await expect(cb.execute(() => Promise.reject(new Error('probe')))).rejects.toThrow('probe');
    await expect(cb.execute(() => Promise.resolve('ok'))).rejects.toThrow(
      new ClientCircuitOpenError('Circuit breaker open for origin; 1 failures in window'),
    );
  });

  it('a probe rejected with a success outcome leaves the circuit probeable', async () => {
    let timeNow = 0;
    const timing: IClientTiming = { now: () => timeNow, sleep: () => Promise.resolve() };
    const cb = createCircuitBreaker(
      { threshold: 1, windowMs: 10_000, resetTimeoutMs: 500 },
      timing,
      (error) => (error instanceof Error && error.message === 'not-found' ? 'success' : 'failure'),
    );
    await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');
    timeNow = 600;
    await expect(cb.execute(() => Promise.reject(new Error('not-found')))).rejects.toThrow(
      'not-found',
    );
    // Not closed by the 4xx probe and not reopened: the next call is a probe.
    await expect(cb.execute(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });
});

describe('createCircuitBreaker — the single probe and its replacement', () => {
  /** Lets a call reach its gated function before the test drives the next step. */
  async function flush(): Promise<void> {
    for (let n = 0; n < 10; n++) await Promise.resolve();
  }

  const timing = (timeNow: () => number): IClientTiming => ({
    now: timeNow,
    sleep: () => Promise.resolve(),
  });

  it('refuses a second call while the probe is young, and admits the next one at resetTimeoutMs', async () => {
    let timeNow = 0;
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 5000, resetTimeoutMs: 500 },
      timing(() => timeNow),
      () => 'failure',
    );
    const down = () => Promise.reject(new Error('down'));
    await expect(cb.execute(down)).rejects.toThrow('down');
    await expect(cb.execute(down)).rejects.toThrow('down');

    timeNow = 600;
    let releaseFirst: (v: string) => void = () => {};
    const first = cb.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    await flush();

    await expect(cb.execute(() => Promise.resolve('second'))).rejects.toThrow(
      'Circuit breaker half-open; probe in flight',
    );

    // At the probe age the call becomes the new probe; a third call is refused again.
    timeNow = 600 + 500;
    let releaseSecond: (v: string) => void = () => {};
    const second = cb.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseSecond = resolve;
        }),
    );
    await flush();
    await expect(cb.execute(() => Promise.resolve('third'))).rejects.toThrow(
      'Circuit breaker half-open; probe in flight',
    );

    releaseFirst('late');
    releaseSecond('new');
    expect(await first).toBe('late');
    expect(await second).toBe('new');
    // The new probe closed the circuit.
    expect(await cb.execute(() => Promise.resolve('closed'))).toBe('closed');
  });

  const down = () => Promise.reject(new Error('down'));

  /** Opens the breaker, admits a probe, then a second one that replaces it. */
  async function replacedProbe() {
    let timeNow = 0;
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 5000, resetTimeoutMs: 500 },
      timing(() => timeNow),
      (error) => (error instanceof Error && error.message === 'not-found' ? 'success' : 'failure'),
    );
    for (let n = 0; n < 2; n++) await expect(cb.execute(down)).rejects.toThrow('down');
    const calls = [];
    for (const at of [600, 1100]) {
      timeNow = at;
      const gate = Promise.withResolvers<string>();
      const settled = cb.execute(() => gate.promise);
      calls.push({ settled, resolve: gate.resolve, reject: gate.reject });
      await flush();
    }
    return { cb, calls };
  }

  it('a replaced probe that succeeds closes the circuit, and the newer one can no longer open it', async () => {
    const { cb, calls } = await replacedProbe();
    calls[0]!.resolve('late');
    expect(await calls[0]!.settled).toBe('late');
    expect(await cb.execute(() => Promise.resolve('closed'))).toBe('closed');

    calls[1]!.reject(new Error('newer failed'));
    await expect(calls[1]!.settled).rejects.toThrow('newer failed');
    // Its failure entered no window either: one fresh failure does not trip.
    await expect(cb.execute(down)).rejects.toThrow('down');
    expect(await cb.execute(() => Promise.resolve('still closed'))).toBe('still closed');
  });

  it.each([1000, 0])(
    'a probe closes the circuit after a call from before it opened failed meanwhile (resetTimeoutMs %i)',
    async (resetTimeoutMs) => {
      let timeNow = 0;
      const cb = createCircuitBreaker(
        { threshold: 2, windowMs: 60_000, resetTimeoutMs },
        timing(() => timeNow),
        () => 'failure',
      );
      const early = Promise.withResolvers<string>();
      const earlySettled = cb.execute(() => early.promise);
      for (let n = 0; n < 2; n++) await expect(cb.execute(down)).rejects.toThrow('down');

      timeNow = 1500;
      const probe = Promise.withResolvers<string>();
      const probeSettled = cb.execute(() => probe.promise);
      await flush();
      timeNow = 1600;
      early.reject(new Error('early failed'));
      await expect(earlySettled).rejects.toThrow('early failed');
      timeNow = 1700;
      probe.resolve('up');
      expect(await probeSettled).toBe('up');

      timeNow = 1701;
      expect(await cb.execute(() => Promise.resolve('next'))).toBe('next');
    },
  );

  it('a probe that never settles is replaced, and the newer one closes the circuit', async () => {
    const { cb, calls } = await replacedProbe();
    calls[1]!.resolve('new');
    expect(await calls[1]!.settled).toBe('new');
    const both = [cb.execute(() => Promise.resolve('a')), cb.execute(() => Promise.resolve('b'))];
    expect(await Promise.all(both)).toEqual(['a', 'b']);
  });

  it('the newer probe that succeeds after the close leaves the failure window alone', async () => {
    const { cb, calls } = await replacedProbe();
    calls[0]!.resolve('late');
    await calls[0]!.settled;
    await expect(cb.execute(down)).rejects.toThrow('down');

    calls[1]!.resolve('new');
    expect(await calls[1]!.settled).toBe('new');
    // The recorded failure still counts: one more trips the circuit.
    await expect(cb.execute(down)).rejects.toThrow('down');
    await expect(cb.execute(() => Promise.resolve('x'))).rejects.toThrow(
      'Circuit breaker open for origin; 2 failures in window',
    );
  });

  it('a replaced probe that succeeds closes a circuit its newer probe left half-open', async () => {
    const { cb, calls } = await replacedProbe();
    // A 4xx answer neither closes nor reopens the circuit.
    calls[1]!.reject(new Error('not-found'));
    await expect(calls[1]!.settled).rejects.toThrow('not-found');
    calls[0]!.resolve('late');
    await calls[0]!.settled;

    // Closed: two calls run side by side, where a half-open circuit admits one.
    const both = [cb.execute(() => Promise.resolve('a')), cb.execute(() => Promise.resolve('b'))];
    expect(await Promise.all(both)).toEqual(['a', 'b']);
  });

  it('closes under steady traffic when a healthy call takes longer than resetTimeoutMs', async () => {
    let timeNow = 0;
    const cb = createCircuitBreaker(
      { threshold: 1, windowMs: 10_000, resetTimeoutMs: 100 },
      timing(() => timeNow),
      () => 'failure',
    );
    await expect(cb.execute(down)).rejects.toThrow('down');
    const running: { endsAt: number; done: (v: string) => void }[] = [];
    let served = 0;
    let refused = 0;
    // One call every 10 ms for 3 s; each answers after 150 ms.
    for (timeNow = 110; timeNow < 3110; timeNow += 10) {
      for (const call of running.filter((r) => r.endsAt === timeNow)) call.done('ok');
      await flush();
      const endsAt = timeNow + 150;
      void cb
        .execute(() => new Promise<string>((done) => running.push({ endsAt, done })))
        .then(
          () => served++,
          () => refused++,
        );
      await flush();
    }
    // Only the calls beside the first probes are refused: 150 ms of them.
    expect(refused).toBeLessThan(15);
    expect(served).toBeGreaterThan(250);
  });

  it('a replaced probe that fails later leaves the circuit closed with an empty window', async () => {
    let timeNow = 0;
    const cb = createCircuitBreaker(
      { threshold: 3, windowMs: 5000, resetTimeoutMs: 500 },
      timing(() => timeNow),
      () => 'failure',
    );
    const down = () => Promise.reject(new Error('down'));
    for (let n = 0; n < 3; n++) await expect(cb.execute(down)).rejects.toThrow('down');
    timeNow = 600;

    const resolvers: ((v: string) => void)[] = [];
    const rejectors: ((error: unknown) => void)[] = [];
    const gated = () =>
      new Promise<string>((resolve, reject) => {
        resolvers.push(resolve);
        rejectors.push(reject);
      });
    const first = cb.execute(gated);
    await flush();
    timeNow = 1100;
    const second = cb.execute(gated);
    await flush();

    // The new probe closes the circuit first.
    resolvers[1]!('recovered');
    expect(await second).toBe('recovered');

    // The replaced probe fails afterwards: the circuit stays closed and the
    // window stays empty — threshold - 1 fresh failures do not trip it.
    rejectors[0]!(new Error('late'));
    await expect(first).rejects.toThrow('late');
    for (let n = 0; n < 2; n++) await expect(cb.execute(down)).rejects.toThrow('down');
    expect(await cb.execute(() => Promise.resolve('still closed'))).toBe('still closed');
  });

  it('a replaced probe that succeeds later leaves the circuit open for the full cooldown', async () => {
    let timeNow = 0;
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 5000, resetTimeoutMs: 500 },
      timing(() => timeNow),
      () => 'failure',
    );
    const down = () => Promise.reject(new Error('down'));
    await expect(cb.execute(down)).rejects.toThrow('down');
    await expect(cb.execute(down)).rejects.toThrow('down');
    timeNow = 600;

    const resolvers: ((v: string) => void)[] = [];
    const rejectors: ((error: unknown) => void)[] = [];
    const gated = () =>
      new Promise<string>((resolve, reject) => {
        resolvers.push(resolve);
        rejectors.push(reject);
      });
    const first = cb.execute(gated);
    await flush();
    timeNow = 1100;
    const second = cb.execute(gated);
    await flush();

    // The new probe fails and reopens, restarting the cooldown from here.
    rejectors[1]!(new Error('still down'));
    await expect(second).rejects.toThrow('still down');

    // The replaced probe succeeds afterwards: the circuit stays open until
    // the restarted cooldown has fully elapsed.
    resolvers[0]!('late');
    expect(await first).toBe('late');
    timeNow = 1100 + 500 - 1;
    await expect(cb.execute(() => Promise.resolve('early'))).rejects.toThrow(
      'Circuit breaker open for origin; 1 failures in window',
    );
    timeNow = 1100 + 500;
    expect(await cb.execute(() => Promise.resolve('probed'))).toBe('probed');
  });

  it('with resetTimeoutMs 0, a concurrent call is refused until the probe is windowMs old', async () => {
    let timeNow = 0;
    const cb = createCircuitBreaker(
      { threshold: 1, windowMs: 700, resetTimeoutMs: 0 },
      timing(() => timeNow),
      () => 'failure',
    );
    await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down');

    let releaseFirst: (v: string) => void = () => {};
    const first = cb.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    await flush();

    timeNow = 699;
    await expect(cb.execute(() => Promise.resolve('second'))).rejects.toThrow(
      'Circuit breaker half-open; probe in flight',
    );

    // At `windowMs` the call replaces the probe.
    timeNow = 700;
    let releaseSecond: (v: string) => void = () => {};
    const second = cb.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseSecond = resolve;
        }),
    );
    await flush();
    timeNow = 701;
    await expect(cb.execute(() => Promise.resolve('third'))).rejects.toThrow(
      'Circuit breaker half-open; probe in flight',
    );

    releaseFirst('late');
    releaseSecond('new');
    expect(await first).toBe('late');
    expect(await second).toBe('new');
  });

  it('each caller receives its own result while probes overlap', async () => {
    let timeNow = 0;
    const cb = createCircuitBreaker(
      { threshold: 2, windowMs: 5000, resetTimeoutMs: 500 },
      timing(() => timeNow),
      () => 'failure',
    );
    const down = () => Promise.reject(new Error('down'));
    await expect(cb.execute(down)).rejects.toThrow('down');
    await expect(cb.execute(down)).rejects.toThrow('down');
    timeNow = 600;

    const releases: ((v: string) => void)[] = [];
    const gated = () =>
      new Promise<string>((resolve) => {
        releases.push(resolve);
      });
    const first = cb.execute(gated);
    await flush();
    timeNow = 1100;
    const second = cb.execute(gated);
    await flush();

    releases[1]!('second-answer');
    releases[0]!('first-answer');
    expect(await second).toBe('second-answer');
    expect(await first).toBe('first-answer');
  });
});
