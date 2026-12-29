import { describe, expect, it } from 'vitest';
import type { CircuitBreakerPolicy } from '@setu-ts/common';
import { CircuitBreaker } from '../../src/patterns/circuit-breaker.ts';
import { CircuitOpenError } from '../../src/errors.ts';

const POLICY: CircuitBreakerPolicy = { threshold: 3, timeout: 1000, resetTimeout: 5000 };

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
      timeout: 1000,
      get resetTimeout() {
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
    c.now = 1000; // < resetTimeout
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

  it('refuses a second call while the trial is young, and admits the next one at resetTimeout', async () => {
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

    // Younger than resetTimeout: refused.
    const refused = await expectReject(breaker.execute(() => Promise.resolve('second')));
    expect(refused instanceof CircuitOpenError).toBe(true);

    // At the trial age, the call becomes the new trial; a third call is refused again.
    c.now = 5000 + POLICY.resetTimeout;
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

  it('a replaced trial that succeeds later leaves the circuit half-open while the new one runs', async () => {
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
    c.now = 5000 + POLICY.resetTimeout;
    const second = breaker.execute(gated);
    await flush();
    expect(releases.length).toBe(2);

    // The replaced trial settles with success while the new one still runs.
    releases[0]!('late');
    expect(await first).toBe('late');
    expect(breaker.state).toBe('half-open');
    const refused = await expectReject(breaker.execute(() => Promise.resolve('third')));
    expect(refused instanceof CircuitOpenError).toBe(true);

    releases[1]!('new');
    expect(await second).toBe('new');
    expect(breaker.state).toBe('closed');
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
    c.now = 5000 + POLICY.resetTimeout;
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
    c.now = 5000 + POLICY.resetTimeout;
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
    c.now = 5000 + POLICY.resetTimeout * 2 - 1;
    const refused = await expectReject(breaker.execute(() => Promise.resolve('x')));
    expect(refused instanceof CircuitOpenError).toBe(true);
    c.now = 5000 + POLICY.resetTimeout * 2;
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
    // The trial grows older than resetTimeout, with no replacement admitted.
    c.now = 5000 + POLICY.resetTimeout + 10;

    release('late-but-current');
    expect(await trial).toBe('late-but-current');
    expect(breaker.state).toBe('closed');
  });

  it('with resetTimeout 0, a concurrent call is refused until the trial is timeout old', async () => {
    const policy: CircuitBreakerPolicy = { threshold: 1, timeout: 700, resetTimeout: 0 };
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

    // Younger than `timeout`: refused.
    c.now = 699;
    const refused = await expectReject(breaker.execute(() => Promise.resolve('second')));
    expect(refused instanceof CircuitOpenError).toBe(true);

    // At `timeout` the call replaces the trial.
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
    c.now = 5000 + POLICY.resetTimeout;
    const second = breaker.execute(gated);
    await flush();

    releases[1]!('second-answer');
    releases[0]!('first-answer');
    expect(await second).toBe('second-answer');
    expect(await first).toBe('first-answer');
  });
});

describe('CircuitBreaker — the rate arm', () => {
  const rate = { failureRateThreshold: 50, minimumCalls: 4, timeout: 1000, resetTimeout: 5000 };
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
    const breaker = new CircuitBreaker({ ...rate, resetTimeout: 50 }, c.hrtime);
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
  it('does not record an already aborted call, but records a mid-flight abort', async () => {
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
    expect(active.state).toBe('open');
  });
});

it('records success when a protected call ignores a mid-flight abort and resolves', async () => {
  const breaker = new CircuitBreaker({ threshold: 1, timeout: 1000, resetTimeout: 1000 }, () => 0);
  const controller = new AbortController();
  await expect(
    breaker.execute(() => {
      controller.abort(new Error('cancelled'));
      return Promise.resolve('ok');
    }, controller.signal),
  ).resolves.toBe('ok');
  expect(breaker.state).toBe('closed');
});
