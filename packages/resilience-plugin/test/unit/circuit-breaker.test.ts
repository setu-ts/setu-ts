import { describe, expect, it } from 'vitest';
import type { CircuitBreakerPolicy } from '@setu-ts/common';
import { CircuitBreaker } from '../../src/patterns/circuit-breaker.ts';
import { CircuitOpenError } from '../../src/errors.ts';

const POLICY: CircuitBreakerPolicy = { threshold: 3, windowMs: 1000, resetTimeoutMs: 5000 };

/** A controllable monotonic clock. */
function clock(start = 0): { now: number; hrtime: () => number } {
  const state = { now: start, hrtime: () => 0 };
  state.hrtime = () => state.now;
  return state;
}

const boom = () => Promise.reject(new Error('boom'));

/** Lets a call reach its gated function before the test drives the next step. */
async function flush(): Promise<void> {
  for (let n = 0; n < 10; n++) await Promise.resolve();
}

async function expectReject(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

describe('CircuitBreaker', () => {
  it('reads each policy field once, so a getter cannot change the checked cooldown', async () => {
    const c = clock();
    let reads = 0;
    const policy = {
      threshold: 1,
      windowMs: 1000,
      get resetTimeoutMs() {
        reads++;
        return reads === 1 ? 500 : Number.NaN;
      },
    } as CircuitBreakerPolicy;
    const breaker = new CircuitBreaker(policy, c.hrtime);
    expect(reads).toBe(1);
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('open');
    c.now = 500;
    expect(breaker.state).toBe('half-open');
  });

  it('trips closed → open once threshold failures fall inside the window', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    expect(breaker.state).toBe('closed');
    await expectReject(breaker.execute(boom));
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('open');
  });

  it('does not trip when failures are spread beyond the rolling window', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    await expectReject(breaker.execute(boom));
    c.now = 2000;
    await expectReject(breaker.execute(boom));
    c.now = 4000;
    await expectReject(breaker.execute(boom));
    // Each failure aged out the previous ones, so the count never reached 3.
    expect(breaker.state).toBe('closed');
  });

  it('fails fast with CircuitOpenError without invoking fn while open', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('open');

    let calls = 0;
    const counted = () => {
      calls++;
      return Promise.resolve('ok');
    };
    c.now = 1000; // < resetTimeoutMs
    const err = await expectReject(breaker.execute(counted));
    expect(err instanceof CircuitOpenError).toBe(true);
    expect(calls).toBe(0);
  });

  it('state getter reports half-open lazily once the cooldown elapses', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('open');
    c.now = 4999;
    expect(breaker.state).toBe('open');
    c.now = 5000;
    expect(breaker.state).toBe('half-open');
  });

  it('a successful half-open trial closes the breaker and clears the window', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;
    const result = await breaker.execute(() => Promise.resolve('recovered'));
    expect(result).toBe('recovered');
    expect(breaker.state).toBe('closed');
    // Window cleared: two fresh failures must not trip (would need 3).
    await expectReject(breaker.execute(boom));
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
  });

  it('a failed half-open trial re-opens and resets the cooldown', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;
    await expectReject(breaker.execute(boom)); // half-open trial fails
    expect(breaker.state).toBe('open');
    // openedAt reset to 5000: still open until 10000.
    c.now = 9999;
    const err = await expectReject(breaker.execute(() => Promise.resolve('x')));
    expect(err instanceof CircuitOpenError).toBe(true);
    c.now = 10000;
    expect(breaker.state).toBe('half-open');
  });

  it('allows only a single half-open probe; concurrent calls fail fast', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;

    let release: (v: string) => void = () => {};
    const gated = () =>
      new Promise<string>((resolve) => {
        release = resolve;
      });

    const first = breaker.execute(gated); // enters half-open probe, pending
    await Promise.resolve();
    const err = await expectReject(breaker.execute(() => Promise.resolve('second')));
    expect(err instanceof CircuitOpenError).toBe(true);

    release('done');
    expect(await first).toBe('done');
    expect(breaker.state).toBe('closed');
  });

  it('refuses a second call while the trial is young, and admits the next one at resetTimeoutMs', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;

    let releaseTrial: (v: string) => void = () => {};
    const first = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseTrial = resolve;
        }),
    );
    await flush();

    // Younger than resetTimeoutMs: refused.
    const refused = await expectReject(breaker.execute(() => Promise.resolve('second')));
    expect(refused instanceof CircuitOpenError).toBe(true);

    // At the trial age, the call becomes the new trial; a third call is refused again.
    c.now = 5000 + POLICY.resetTimeoutMs;
    let releaseSecond: (v: string) => void = () => {};
    const second = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseSecond = resolve;
        }),
    );
    await flush();
    const stillRefused = await expectReject(breaker.execute(() => Promise.resolve('third')));
    expect(stillRefused instanceof CircuitOpenError).toBe(true);

    releaseTrial('late');
    releaseSecond('new');
    expect(await first).toBe('late');
    expect(await second).toBe('new');
    expect(breaker.state).toBe('closed');
  });

  /** Opens the breaker, admits a trial, then a second one that replaces it. */
  async function replacedTrial(): Promise<{
    c: ReturnType<typeof clock>;
    breaker: CircuitBreaker;
    calls: { settled: Promise<string>; resolve: (v: string) => void; reject: (e: Error) => void }[];
  }> {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    const calls = [];
    for (const at of [5000, 5000 + POLICY.resetTimeoutMs]) {
      c.now = at;
      const gate = Promise.withResolvers<string>();
      const settled = breaker.execute(() => gate.promise);
      calls.push({ settled, resolve: gate.resolve, reject: gate.reject });
      await flush();
    }
    return { c, breaker, calls };
  }

  it('a replaced trial that succeeds closes the circuit, and the newer one can no longer open it', async () => {
    const { breaker, calls } = await replacedTrial();
    calls[0]!.resolve('late');
    expect(await calls[0]!.settled).toBe('late');
    expect(breaker.state).toBe('closed');

    calls[1]!.reject(new Error('newer failed'));
    await expect(calls[1]!.settled).rejects.toThrow('newer failed');
    expect(breaker.state).toBe('closed');
    // Its failure entered no window either: threshold - 1 fresh ones do not trip.
    for (let i = 0; i < POLICY.threshold - 1; i++) await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
  });

  it.each([1000, 0])(
    'a trial closes the circuit after a call from before it opened failed meanwhile (resetTimeoutMs %i)',
    async (resetTimeoutMs) => {
      const c = clock();
      const breaker = new CircuitBreaker(
        { threshold: 2, windowMs: 60_000, resetTimeoutMs },
        c.hrtime,
      );
      const early = Promise.withResolvers<string>();
      const earlySettled = breaker.execute(() => early.promise);
      for (let i = 0; i < 2; i++) await expectReject(breaker.execute(boom));

      c.now = 1500;
      const trial = Promise.withResolvers<string>();
      const trialSettled = breaker.execute(() => trial.promise);
      await flush();
      c.now = 1600;
      early.reject(new Error('early failed'));
      await expect(earlySettled).rejects.toThrow('early failed');
      c.now = 1700;
      trial.resolve('up');
      expect(await trialSettled).toBe('up');

      c.now = 1701;
      expect(breaker.state).toBe('closed');
      expect(await breaker.execute(() => Promise.resolve('next'))).toBe('next');
    },
  );

  it('a trial that never settles is replaced, and the newer one closes the circuit', async () => {
    const { breaker, calls } = await replacedTrial();
    calls[1]!.resolve('new');
    expect(await calls[1]!.settled).toBe('new');
    expect(breaker.state).toBe('closed');
  });

  it('the newer trial that succeeds after the close leaves the failure window alone', async () => {
    const { breaker, calls } = await replacedTrial();
    calls[0]!.resolve('late');
    await calls[0]!.settled;
    for (let i = 0; i < POLICY.threshold - 1; i++) await expectReject(breaker.execute(boom));

    calls[1]!.resolve('new');
    expect(await calls[1]!.settled).toBe('new');
    // The recorded failures still count: one more trips the circuit.
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('open');
  });

  it('closes under steady traffic when a healthy call takes longer than resetTimeoutMs', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(
      { threshold: 1, windowMs: 10_000, resetTimeoutMs: 100 },
      c.hrtime,
    );
    await expectReject(breaker.execute(boom));
    const running: { endsAt: number; done: (v: string) => void }[] = [];
    let served = 0;
    let refused = 0;
    // One call every 10 ms for 3 s; each answers after 150 ms.
    for (c.now = 110; c.now < 3110; c.now += 10) {
      for (const call of running.filter((r) => r.endsAt === c.now)) call.done('ok');
      await flush();
      void breaker
        .execute(() => new Promise<string>((done) => running.push({ endsAt: c.now + 150, done })))
        .then(
          () => served++,
          () => refused++,
        );
      await flush();
    }
    expect(breaker.state).toBe('closed');
    // Only the calls beside the first trials are refused: 150 ms of them.
    expect(refused).toBeLessThan(15);
    expect(served).toBeGreaterThan(250);
  });

  it('a replaced trial that fails later leaves the circuit closed with an empty window', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;

    const resolvers: ((v: string) => void)[] = [];
    const rejectors: ((error: unknown) => void)[] = [];
    const gated = () =>
      new Promise<string>((resolve, reject) => {
        resolvers.push(resolve);
        rejectors.push(reject);
      });

    const first = breaker.execute(gated);
    await flush();
    c.now = 5000 + POLICY.resetTimeoutMs;
    const second = breaker.execute(gated);
    await flush();

    // The new trial closes the circuit first.
    resolvers[1]!('recovered');
    expect(await second).toBe('recovered');
    expect(breaker.state).toBe('closed');

    // The replaced trial fails afterwards: nothing changes. The window stays
    // empty — threshold - 1 fresh failures do not trip it.
    rejectors[0]!(new Error('late'));
    await expect(first).rejects.toThrow('late');
    expect(breaker.state).toBe('closed');
    for (let i = 0; i < POLICY.threshold - 1; i++) await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
  });

  it('a replaced trial that succeeds later leaves the circuit open for the full cooldown', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;

    const resolvers: ((v: string) => void)[] = [];
    const rejectors: ((error: unknown) => void)[] = [];
    const gated = () =>
      new Promise<string>((resolve, reject) => {
        resolvers.push(resolve);
        rejectors.push(reject);
      });

    const first = breaker.execute(gated);
    await flush();
    c.now = 5000 + POLICY.resetTimeoutMs;
    const second = breaker.execute(gated);
    await flush();

    // The new trial fails and re-opens, restarting the cooldown from here.
    rejectors[1]!(new Error('still down'));
    await expect(second).rejects.toThrow('still down');
    expect(breaker.state).toBe('open');

    // The replaced trial succeeds afterwards: the circuit stays open until the
    // restarted cooldown has fully elapsed.
    resolvers[0]!('late');
    expect(await first).toBe('late');
    c.now = 5000 + POLICY.resetTimeoutMs * 2 - 1;
    const refused = await expectReject(breaker.execute(() => Promise.resolve('x')));
    expect(refused instanceof CircuitOpenError).toBe(true);
    c.now = 5000 + POLICY.resetTimeoutMs * 2;
    expect(breaker.state).toBe('half-open');
  });

  it('a trial that nobody replaced still counts when it ends after its age', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;

    let release: (v: string) => void = () => {};
    const trial = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    await flush();
    // The trial grows older than resetTimeoutMs, with no replacement admitted.
    c.now = 5000 + POLICY.resetTimeoutMs + 10;

    release('late-but-current');
    expect(await trial).toBe('late-but-current');
    expect(breaker.state).toBe('closed');
  });

  it('with resetTimeoutMs 0, a concurrent call is refused until the trial is windowMs old', async () => {
    const policy: CircuitBreakerPolicy = { threshold: 1, windowMs: 700, resetTimeoutMs: 0 };
    const c = clock();
    const breaker = new CircuitBreaker(policy, c.hrtime);
    await expectReject(breaker.execute(boom));

    let release: (v: string) => void = () => {};
    const trial = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    await flush();

    // Younger than `windowMs`: refused.
    c.now = 699;
    const refused = await expectReject(breaker.execute(() => Promise.resolve('second')));
    expect(refused instanceof CircuitOpenError).toBe(true);

    // At `windowMs` the call replaces the trial.
    c.now = 700;
    let releaseSecond: (v: string) => void = () => {};
    const second = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseSecond = resolve;
        }),
    );
    await flush();
    c.now = 701;
    const thirdRefused = await expectReject(breaker.execute(() => Promise.resolve('third')));
    expect(thirdRefused instanceof CircuitOpenError).toBe(true);

    release('late');
    releaseSecond('new');
    expect(await trial).toBe('late');
    expect(await second).toBe('new');
    expect(breaker.state).toBe('closed');
  });

  it('each caller receives its own result while trials overlap', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;

    const releases: ((v: string) => void)[] = [];
    const gated = () =>
      new Promise<string>((resolve) => {
        releases.push(resolve);
      });

    const first = breaker.execute(gated);
    await flush();
    c.now = 5000 + POLICY.resetTimeoutMs;
    const second = breaker.execute(gated);
    await flush();

    releases[1]!('second-answer');
    releases[0]!('first-answer');
    expect(await second).toBe('second-answer');
    expect(await first).toBe('first-answer');
  });
});

describe('CircuitBreaker — the rate arm', () => {
  const rate = { failureRateThreshold: 50, minimumCalls: 4, windowMs: 1000, resetTimeoutMs: 5000 };
  const ok = () => Promise.resolve('ok');
  it('waits for minimumCalls even with all failures, then trips at the minimum', async () => {
    const breaker = new CircuitBreaker(rate, () => 0);
    for (let n = 0; n < 3; n++) {
      await expect(breaker.execute(boom)).rejects.toThrow('boom');
      expect(breaker.state).toBe('closed');
    }
    await expect(breaker.execute(boom)).rejects.toThrow('boom');
    expect(breaker.state).toBe('open');
  });
  it('records successes and trips at exactly the configured rate', async () => {
    const breaker = new CircuitBreaker(rate, () => 0);
    await breaker.execute(ok);
    await expectReject(breaker.execute(boom));
    await breaker.execute(ok);
    expect(breaker.state).toBe('closed');
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('open');
  });
  it('expires old buckets on the clock and clears the window after a successful probe', async () => {
    const c = clock(99);
    const breaker = new CircuitBreaker({ ...rate, resetTimeoutMs: 50 }, c.hrtime);
    for (let n = 0; n < 3; n++) await expectReject(breaker.execute(boom));
    c.now = 1000; // bucket 0 expires, even though the calls are only 901 ms old
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
    for (let n = 0; n < 3; n++) await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('open');
    c.now = 1050; // old failures are still fresh: recovery must reset them
    expect(await breaker.execute(ok)).toBe('ok');
    for (let n = 0; n < 3; n++) await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
  });
  it('does not trip at 50 percent with one failure in three at high volume', async () => {
    const breaker = new CircuitBreaker(rate, () => 0);
    for (let n = 0; n < 1000; n++) {
      await breaker.execute(ok);
      await breaker.execute(ok);
      await expectReject(breaker.execute(boom));
    }
    expect(breaker.state).toBe('closed');
  });
  it('records neither an already aborted call nor one its caller left mid-flight', async () => {
    const breaker = new CircuitBreaker({ ...rate, minimumCalls: 2 }, () => 0);
    const before = new AbortController();
    const reason = new Error('cancelled');
    before.abort(reason);
    let invoked = 0;
    await expect(
      breaker.execute(() => {
        invoked++;
        return boom();
      }, before.signal),
    ).rejects.toBe(reason);
    expect(invoked).toBe(0);
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
    const active = new CircuitBreaker({ ...rate, minimumCalls: 2 }, () => 0);
    await active.execute(ok);
    const during = new AbortController();
    const pending = active.execute(
      (signal) =>
        new Promise<never>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
      during.signal,
    );
    during.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(active.state).toBe('closed');
    // One success and one failure: the call its caller left is not a third.
    await expectReject(active.execute(boom));
    expect(active.state).toBe('open');
  });
});

it('records success when a protected call ignores a mid-flight abort and resolves', async () => {
  const breaker = new CircuitBreaker(
    { threshold: 1, windowMs: 1000, resetTimeoutMs: 1000 },
    () => 0,
  );
  const controller = new AbortController();
  await expect(
    breaker.execute(() => {
      controller.abort(new Error('cancelled'));
      return Promise.resolve('ok');
    }, controller.signal),
  ).resolves.toBe('ok');
  expect(breaker.state).toBe('closed');
});

describe('what counts as a failure', () => {
  const missing = (): Promise<never> =>
    Promise.reject(Object.assign(new Error('no such record'), { status: 404 }));

  it('stays closed however many calls are answered with a 4xx', async () => {
    const breaker = new CircuitBreaker(POLICY, clock().hrtime);
    for (let i = 0; i < 10; i++) await expectReject(breaker.execute(missing));
    expect(breaker.state).toBe('closed');
    expect(await breaker.execute(() => Promise.resolve('found'))).toBe('found');
  });

  it('stays closed however many callers leave, whatever their reason', async () => {
    const breaker = new CircuitBreaker(POLICY, clock().hrtime);
    for (let i = 0; i < 10; i++) {
      const caller = new AbortController();
      const call = breaker.execute(
        (signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
        caller.signal,
      );
      caller.abort(new Error('tab closed'));
      await expectReject(call);
    }
    expect(breaker.state).toBe('closed');
  });

  it('counts a 4xx as an answered call on the rate arm', async () => {
    const policy = {
      failureRateThreshold: 50,
      minimumCalls: 4,
      windowMs: 1000,
      resetTimeoutMs: 5000,
    };
    const breaker = new CircuitBreaker(policy, clock().hrtime);
    for (let i = 0; i < 6; i++) await expectReject(breaker.execute(missing));
    await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
  });

  it('lets the next call try again after a trial that says nothing about recovery', async () => {
    const c = clock();
    const breaker = new CircuitBreaker(POLICY, c.hrtime);
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(boom));
    c.now = 5000;
    await expectReject(breaker.execute(missing));
    expect(breaker.state).toBe('half-open');
    expect(await breaker.execute(() => Promise.resolve('ok'))).toBe('ok');
    expect(breaker.state).toBe('closed');
  });

  it('follows isFailure, called on the policy that supplied it', async () => {
    const policy = {
      ...POLICY,
      counted: 404,
      isFailure(error: unknown): boolean {
        return (error as { status?: number }).status === this.counted;
      },
    };
    const breaker = new CircuitBreaker(policy, clock().hrtime);
    for (let i = 0; i < 5; i++) await expectReject(breaker.execute(boom));
    expect(breaker.state).toBe('closed');
    for (let i = 0; i < 3; i++) await expectReject(breaker.execute(missing));
    expect(breaker.state).toBe('open');
  });

  it('refuses an isFailure that is no function', () => {
    const policy = { ...POLICY, isFailure: true } as unknown as CircuitBreakerPolicy;
    expect(() => new CircuitBreaker(policy, clock().hrtime)).toThrow(/isFailure/);
  });
});
