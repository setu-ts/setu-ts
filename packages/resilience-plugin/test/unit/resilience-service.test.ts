import { describe, expect, it } from 'vitest';
import type { CircuitBreakerPolicy, IResilienceService, WrapOptions } from '@setu-ts/common';
import { ResilienceService } from '../../src/services/resilience-service.ts';
import { BulkheadFullError, CircuitOpenError, TimeoutError } from '../../src/errors.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import { INVALID_BREAKER_POLICIES } from '../fixtures/breaker-policies.ts';
import { breakerPolicyRangeError, withRetryHint } from '@setu-ts/common';
import { ResiliencePlugin } from '../../src/plugin/resilience-plugin.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import type { ResiliencePluginOptions } from '../../src/interfaces/index.ts';

it.each(INVALID_BREAKER_POLICIES)(
  'refuses invalid explicit breaker %s at wrap',
  (_label, policy) => {
    const service = new ResilienceService(new FakeRuntime());
    expect(() => service.wrap(() => Promise.resolve('unused'), { circuitBreaker: policy })).toThrow(
      breakerPolicyRangeError(policy)!,
    );
  },
);

it('uses the same non-default rate trips through explicit and registered default policies', async () => {
  const policy = { failureRateThreshold: 75, minimumCalls: 4, windowMs: 700, resetTimeoutMs: 123 };
  const outcomes: string[][] = [];
  for (const useDefault of [false, true]) {
    const runtime = new FakeRuntime();
    const { ctx, registeredServices } = createFakeContext(runtime);
    ResiliencePlugin({ defaultCircuitBreaker: policy }).register(ctx);
    const service = useDefault
      ? (registeredServices.get('resilience') as IResilienceService)
      : new ResilienceService(runtime);
    let calls = 0;
    const guarded = service.wrap(
      () => (++calls === 1 ? Promise.resolve('ok') : Promise.reject(new Error('boom'))),
      { circuitBreaker: useDefault ? true : policy },
    );
    const seen: string[] = [];
    for (let n = 0; n < 5; n++) {
      seen.push(
        await guarded().catch((error: unknown) =>
          error instanceof CircuitOpenError ? 'open' : 'boom',
        ),
      );
    }
    expect(calls).toBe(4);
    outcomes.push(seen);
  }
  expect(outcomes).toEqual([
    ['ok', 'boom', 'boom', 'boom', 'open'],
    ['ok', 'boom', 'boom', 'boom', 'open'],
  ]);
});

const CB: CircuitBreakerPolicy = { threshold: 3, windowMs: 1000, resetTimeoutMs: 5000 };
const boom = () => Promise.reject(new Error('boom'));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function expectReject(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

describe('ResilienceService.wrap', () => {
  it('records the inner timeout rejection even when the protected function later resolves', async () => {
    const service = new ResilienceService(new FakeRuntime());
    const work = deferred<string>();
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return work.promise;
      },
      { timeoutMs: 5, circuitBreaker: { threshold: 1, windowMs: 1000, resetTimeoutMs: 5000 } },
    );
    await expect(guarded()).rejects.toBeInstanceOf(TimeoutError);
    work.resolve('late success');
    await work.promise;
    await expect(guarded()).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls).toBe(1);
  });
  it('records success when a retry succeeds after an inner timeout', async () => {
    const service = new ResilienceService(new FakeRuntime());
    const hung = deferred<string>();
    let calls = 0;
    const guarded = service.wrap(() => (++calls === 1 ? hung.promise : Promise.resolve('ok')), {
      timeoutMs: 5,
      retry: { limit: 2, delayMs: 1, backoff: 'fixed' },
      circuitBreaker: { threshold: 1, windowMs: 1000, resetTimeoutMs: 5000 },
    });
    expect(await guarded()).toBe('ok');
    expect(calls).toBe(2);
    // threshold 1: a recorded failure would open the breaker and refuse this call.
    expect(await guarded()).toBe('ok');
    expect(calls).toBe(3);
  });
  it('returns a callable that passes through when no patterns are selected', async () => {
    const service = new ResilienceService(new FakeRuntime());
    const guarded = service.wrap(() => Promise.resolve('plain'));
    expect(await guarded()).toBe('plain');
  });

  it('treats explicit false the same as absent (no layer)', async () => {
    const service = new ResilienceService(new FakeRuntime());
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return Promise.resolve('x');
      },
      { circuitBreaker: false, retry: false, bulkhead: false },
    );
    expect(await guarded()).toBe('x');
    expect(calls).toBe(1);
  });

  it('shares one circuit breaker across invocations (state persists)', async () => {
    const service = new ResilienceService(new FakeRuntime());
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return boom();
      },
      { circuitBreaker: CB },
    );

    // Three failing calls trip the shared breaker.
    for (let i = 0; i < 3; i++) await expectReject(guarded());
    expect(calls).toBe(3);

    // The 4th call fails fast without invoking fn — proving shared state.
    const err = await expectReject(guarded());
    expect(err instanceof CircuitOpenError).toBe(true);
    expect(calls).toBe(3);
  });

  it('resolves circuitBreaker: true from defaultCircuitBreaker', async () => {
    const service = new ResilienceService(new FakeRuntime(), { defaultCircuitBreaker: CB });
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return boom();
      },
      { circuitBreaker: true },
    );
    for (let i = 0; i < 3; i++) await expectReject(guarded());
    const err = await expectReject(guarded());
    expect(err instanceof CircuitOpenError).toBe(true);
    expect(calls).toBe(3);
  });

  it('resolves retry: true from defaultRetry', async () => {
    const runtime = new FakeRuntime();
    const service = new ResilienceService(runtime, {
      defaultRetry: { limit: 3, delayMs: 10, backoff: 'fixed' },
    });
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return calls < 3 ? boom() : Promise.resolve('ok');
      },
      { retry: true },
    );
    expect(await guarded()).toBe('ok');
    expect(calls).toBe(3);
    expect(runtime.armedDelays).toEqual([10, 10]);
  });

  it('refuses a timeout a runtime timer cannot honour, before any call', () => {
    const service = new ResilienceService(new FakeRuntime());
    for (const timeout of [0, -1, NaN, Infinity, 2147483648]) {
      let calls = 0;
      expect(() =>
        service.wrap(
          () => {
            calls++;
            return Promise.resolve('ok');
          },
          { timeoutMs: timeout },
        ),
      ).toThrow(
        'resilience.wrap timeoutMs: must be a finite number above 0 and at most 2147483647 ms',
      );
      expect(calls).toBe(0);
    }
  });

  it('accepts timeouts of 1 ms and 2147483647 ms', () => {
    const service = new ResilienceService(new FakeRuntime());
    for (const timeout of [1, 2147483647]) {
      expect(() => service.wrap(() => Promise.resolve('ok'), { timeoutMs: timeout })).not.toThrow();
    }
  });

  it('refuses a per-wrap bulkhead policy, before any call', () => {
    const service = new ResilienceService(new FakeRuntime());
    let calls = 0;
    expect(() =>
      service.wrap(
        () => {
          calls++;
          return Promise.resolve('ok');
        },
        { bulkhead: { maxConcurrent: 0 } },
      ),
    ).toThrow('bulkhead: maxConcurrent must be a safe integer of at least 1, or Infinity');
    expect(calls).toBe(0);
  });

  it('keeps the defaultBulkhead it was created with when the object changes later', async () => {
    const defaultBulkhead = { maxConcurrent: 2, maxQueue: 1 };
    const { ctx, registeredServices } = createFakeContext();
    ResiliencePlugin({ defaultBulkhead }).register(ctx);
    const service = registeredServices.get('resilience') as IResilienceService;

    defaultBulkhead.maxConcurrent = 0;
    defaultBulkhead.maxQueue = 0;

    let release: (value: string) => void = () => undefined;
    const held = new Promise<string>((resolve) => {
      release = resolve;
    });
    const call = service.wrap(() => held, { bulkhead: true });
    // Two run and one waits, as configured; the fourth finds the queue full.
    const accepted = [call(), call(), call()];
    await expect(call()).rejects.toThrow(BulkheadFullError);
    release('ok');
    await expect(Promise.all(accepted)).resolves.toEqual(['ok', 'ok', 'ok']);
  });

  it('runs three concurrent calls end to end with Infinity bulkhead limits', async () => {
    const service = new ResilienceService(new FakeRuntime(), {
      defaultBulkhead: { maxConcurrent: Infinity, maxQueue: Infinity },
    });
    let calls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<string>((resolve) => {
          setTimeout(() => {
            inFlight--;
            resolve('ok');
          }, 5);
        });
      },
      { bulkhead: true },
    );

    const results = await Promise.all([guarded(), guarded(), guarded()]);
    expect(results).toEqual(['ok', 'ok', 'ok']);
    expect(calls).toBe(3);
    expect(maxInFlight).toBe(3);
  });

  it('resolves bulkhead: true from defaultBulkhead', async () => {
    const service = new ResilienceService(new FakeRuntime(), {
      defaultBulkhead: { maxConcurrent: 1, maxQueue: 0 },
    });
    const d1 = deferred<string>();
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return d1.promise;
      },
      { bulkhead: true },
    );

    const p1 = guarded();
    const err = await expectReject(guarded());
    expect(err instanceof BulkheadFullError).toBe(true);
    d1.resolve('done');
    expect(await p1).toBe('done');
    expect(calls).toBe(1);
  });

  it('throws when circuitBreaker: true has no defaultCircuitBreaker', () => {
    const service = new ResilienceService(new FakeRuntime());
    expect(() => service.wrap(boom, { circuitBreaker: true })).toThrow(
      'circuitBreaker: true requires defaultCircuitBreaker',
    );
  });

  it('throws when retry: true has no defaultRetry', () => {
    const service = new ResilienceService(new FakeRuntime());
    expect(() => service.wrap(boom, { retry: true })).toThrow('retry: true requires defaultRetry');
  });

  it('throws when bulkhead: true has no defaultBulkhead', () => {
    const service = new ResilienceService(new FakeRuntime());
    expect(() => service.wrap(boom, { bulkhead: true })).toThrow(
      'bulkhead: true requires defaultBulkhead',
    );
  });

  it('short-circuits: an open breaker stops retry and fn (call-count frozen)', async () => {
    const service = new ResilienceService(new FakeRuntime());
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return boom();
      },
      {
        circuitBreaker: { threshold: 1, windowMs: 1000, resetTimeoutMs: 5000 },
        retry: { limit: 3, delayMs: 1, backoff: 'fixed' },
        timeoutMs: 50,
      },
    );

    // First invocation: retry runs 3 attempts, the whole retry counts as ONE
    // breaker failure, tripping the threshold-1 breaker open.
    await expectReject(guarded());
    expect(calls).toBe(3);

    // Second invocation: breaker open → fails fast, retry and fn never run.
    const err = await expectReject(guarded());
    expect(err instanceof CircuitOpenError).toBe(true);
    expect(calls).toBe(3);
  });

  it('short-circuits: a full bulkhead leaves the breaker and fn untouched', async () => {
    const service = new ResilienceService(new FakeRuntime());
    const d1 = deferred<string>();
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return d1.promise;
      },
      {
        bulkhead: { maxConcurrent: 1, maxQueue: 0 },
        circuitBreaker: { threshold: 1, windowMs: 1000, resetTimeoutMs: 5000 },
      },
    );

    const p1 = guarded(); // occupies the only slot; fn entered (calls === 1)
    const err = await expectReject(guarded()); // shed before breaker/fn
    expect(err instanceof BulkheadFullError).toBe(true);
    expect(calls).toBe(1);

    d1.resolve('ok');
    expect(await p1).toBe('ok');
  });

  it('gives each retry attempt its own timeout, so a slow attempt is retried', async () => {
    const service = new ResilienceService(new FakeRuntime());
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        // First attempt hangs (times out); second resolves promptly.
        return calls === 1 ? new Promise<string>(() => {}) : Promise.resolve('recovered');
      },
      {
        retry: { limit: 2, delayMs: 1, backoff: 'fixed' },
        timeoutMs: 5,
      },
    );
    expect(await guarded()).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('a bare timeout layer rejects a hanging call with TimeoutError', async () => {
    const service = new ResilienceService(new FakeRuntime());
    const guarded = service.wrap(() => new Promise<string>(() => {}), { timeoutMs: 5 });
    const err = await expectReject(guarded());
    expect(err instanceof TimeoutError).toBe(true);
  });
});

describe('ResilienceService cancellation', () => {
  it('still accepts a zero-argument protected call and a zero-argument invocation', async () => {
    const service = new ResilienceService(new FakeRuntime());
    // The pre-cancellation call shape, unchanged.
    const guarded = service.wrap(() => Promise.resolve('legacy'));
    expect(await guarded()).toBe('legacy');
  });

  it('aborts the protected call signal when the timeout deadline elapses', async () => {
    const service = new ResilienceService(new FakeRuntime());
    let observed: AbortSignal | undefined;
    const guarded = service.wrap(
      (signal) => {
        observed = signal;
        return new Promise<string>(() => {});
      },
      { timeoutMs: 5 },
    );

    await expect(guarded()).rejects.toBeInstanceOf(TimeoutError);
    expect(observed?.aborted).toBe(true);
    expect(observed?.reason instanceof TimeoutError).toBe(true);
  });

  it('propagates an outer abort into the protected call', async () => {
    const service = new ResilienceService(new FakeRuntime());
    const controller = new AbortController();
    let observed: AbortSignal | undefined;

    const guarded = service.wrap(
      (signal) => {
        observed = signal;
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
      { timeoutMs: 10_000 },
    );

    const pending = guarded(controller.signal);
    const reason = new Error('caller cancelled');
    controller.abort(reason);

    await expect(pending).rejects.toThrow('caller cancelled');
    expect(observed?.aborted).toBe(true);
  });

  it('gives each invocation a live signal when the caller supplies none', async () => {
    const service = new ResilienceService(new FakeRuntime());
    const seen: boolean[] = [];
    const guarded = service.wrap((signal) => {
      seen.push(signal.aborted);
      return Promise.resolve('ok');
    });
    await guarded();
    await guarded();
    expect(seen).toEqual([false, false]);
  });

  it('threads the outer signal through every configured layer', async () => {
    const service = new ResilienceService(new FakeRuntime(), {
      defaultBulkhead: { maxConcurrent: 1, maxQueue: 1 },
    });
    const controller = new AbortController();
    controller.abort(new Error('cancelled up front'));

    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return Promise.resolve('never');
      },
      {
        bulkhead: true,
        circuitBreaker: CB,
        retry: { limit: 3, delayMs: 10, backoff: 'fixed' },
        timeoutMs: 1000,
      },
    );

    // The bulkhead is outermost, so an already-aborted signal is refused there
    // and no inner layer — and certainly not the call — ever runs.
    await expect(guarded(controller.signal)).rejects.toThrow('cancelled up front');
    expect(calls).toBe(0);
  });
});

describe('ResilienceService refuses an already-aborted signal', () => {
  const CONFIGS: ReadonlyArray<readonly [string, Parameters<ResilienceService['wrap']>[1]]> = [
    ['no layers', {}],
    ['timeout only', { timeoutMs: 1000 }],
    ['retry only', { retry: { limit: 3, delayMs: 1, backoff: 'fixed' } }],
    ['bulkhead only', { bulkhead: { maxConcurrent: 1, maxQueue: 1 } }],
    ['circuitBreaker only', { circuitBreaker: CB }],
    [
      'every layer',
      {
        timeoutMs: 1000,
        retry: { limit: 3, delayMs: 1, backoff: 'fixed' },
        bulkhead: { maxConcurrent: 1, maxQueue: 1 },
        circuitBreaker: CB,
      },
    ],
  ];

  for (const [label, options] of CONFIGS) {
    it(`rejects without invoking fn — ${label}`, async () => {
      const service = new ResilienceService(new FakeRuntime());
      const controller = new AbortController();
      const reason = new Error('caller gave up');
      controller.abort(reason);

      let started = false;
      const guarded = service.wrap(() => {
        started = true;
        return Promise.resolve('ok');
      }, options);

      // Uniform across every configuration: a caller that already cancelled
      // must never get a successful result, and the work must never start.
      let caught: unknown;
      try {
        await guarded(controller.signal);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(reason);
      expect(started).toBe(false);
    });
  }
});

describe('ResilienceService hardened callable is promise-returning', () => {
  it('rejects rather than throwing synchronously for an aborted signal', () => {
    // `HardenedCall<T>` declares `Promise<T>`. A synchronous throw would make
    // `guarded(sig).catch(...)` raise instead of catch.
    const service = new ResilienceService(new FakeRuntime());
    const controller = new AbortController();
    controller.abort(new Error('gone'));
    const guarded = service.wrap(() => Promise.resolve('ok'), { timeoutMs: 10 });

    let settled: string | undefined;
    expect(() => {
      const pending = guarded(controller.signal);
      expect(pending).toBeInstanceOf(Promise);
      pending.catch((error: Error) => {
        settled = error.message;
      });
    }).not.toThrow();

    return Promise.resolve().then(() => {
      expect(settled).toBe('gone');
    });
  });
});

describe('ResilienceService.policy', () => {
  it('returns a frozen policy object', () => {
    const service = new ResilienceService(new FakeRuntime());
    const policy = service.policy();
    expect(Object.isFrozen(policy)).toBe(true);
    expect(typeof policy.execute).toBe('function');
  });

  it('refuses an invalid policy at policy() time, before any call is made', () => {
    const service = new ResilienceService(new FakeRuntime());
    const invalid: CircuitBreakerPolicy = { threshold: 0, windowMs: 1000, resetTimeoutMs: 5000 };
    // The chain is resolved and validated INSIDE policy(): the refusal is
    // synchronous there, so no execute — and therefore no protected call —
    // can ever observe it. (The parity table below asserts the same refusal
    // for wrap() with the protected-call count at zero.)
    expect(() => service.policy({ circuitBreaker: invalid })).toThrow(
      breakerPolicyRangeError(invalid)!,
    );
  });

  it('execute honours the retry hint first and the numeric status otherwise', async () => {
    const retryOptions = {
      retry: { limit: 3, delayMs: 1, backoff: 'fixed' },
    } satisfies WrapOptions;

    /** Runs one erroring call through a fresh policy and counts the attempts. */
    const attemptsFor = async (error: Error): Promise<number> => {
      const service = new ResilienceService(new FakeRuntime());
      let calls = 0;
      const policy = service.policy(retryOptions);
      await expectReject(
        policy.execute(() => {
          calls++;
          return Promise.reject(error);
        }),
      );
      return calls;
    };

    // A hinted 503 that is NOT retryable ends the sequence at one attempt.
    const hintedFinal = withRetryHint(Object.assign(new Error('x'), { status: 503 }), {
      retryable: false,
    });
    expect(await attemptsFor(hintedFinal)).toBe(1);
    // A hinted 404 that IS retryable runs to the limit.
    const hintedRetryable = withRetryHint(Object.assign(new Error('x'), { status: 404 }), {
      retryable: true,
    });
    expect(await attemptsFor(hintedRetryable)).toBe(3);
    // Without a hint the status decides: a 4xx caller fault runs once...
    expect(await attemptsFor(Object.assign(new Error('x'), { status: 404 }))).toBe(1);
    // ...and a 5xx runs to the limit.
    expect(await attemptsFor(Object.assign(new Error('x'), { status: 503 }))).toBe(3);
  });
});

/** One parity case's resolved value or refused error, as class + message. */
type ParityOutcome =
  | { readonly kind: 'value'; readonly value: string }
  | { readonly kind: 'error'; readonly name: string; readonly message: string };

interface ParityCase {
  readonly name: string;
  readonly pluginOptions: ResiliencePluginOptions;
  readonly wrapOptions: WrapOptions;
  /** The protected call's behaviour, by this call's 1-based invocation count. */
  readonly behaviour: (call: number) => Promise<string>;
  /** How many times the hardened call / `execute` is invoked. */
  readonly invocations: number;
  /** How many times the protected call must run. */
  readonly expectedCalls: number;
  /**
   * The outcome sequence both entry points must produce. `${ENTRY}` in a
   * message stands for the entry point the refusal names.
   */
  readonly expectedOutcomes: readonly ParityOutcome[];
}

interface ParityRun {
  readonly outcomes: readonly ParityOutcome[];
  readonly calls: number;
  readonly armedDelays: readonly number[];
}

/** The class + message a parity outcome pins for a refused value. */
function errorOutcome(error: unknown): ParityOutcome {
  return error instanceof Error
    ? { kind: 'error', name: error.name, message: error.message }
    : { kind: 'error', name: typeof error, message: String(error) };
}

function settle(promise: Promise<string>): Promise<ParityOutcome> {
  return promise.then(
    (value): ParityOutcome => ({ kind: 'value', value }),
    (error: unknown): ParityOutcome => errorOutcome(error),
  );
}

/**
 * Placeholder for the entry point a build-time refusal names:
 * `resilience.wrap` through `wrap()`, `resilience.policy` through `policy()`.
 */
const ENTRY = '<entry>';

/** The expected outcomes with `ENTRY` replaced by the entry point's name. */
function outcomesFor(
  outcomes: readonly ParityOutcome[],
  entry: 'resilience.wrap' | 'resilience.policy',
): ParityOutcome[] {
  return outcomes.map((outcome) =>
    outcome.kind === 'error'
      ? { ...outcome, message: outcome.message.replaceAll(ENTRY, entry) }
      : outcome,
  );
}

/** A NON-default plugin configuration: the behaviour rows, and some refusal rows, run under it. */
const PARITY_PLUGIN_OPTIONS: ResiliencePluginOptions = {
  defaultRetry: { limit: 5, delayMs: 40, backoff: 'exponential', jitter: 'none' },
};

const INVALID_PARITY_BREAKER: CircuitBreakerPolicy = {
  threshold: 0,
  windowMs: 1000,
  resetTimeoutMs: 5000,
};

const PARITY_CASES: readonly ParityCase[] = [
  {
    name: 'success',
    pluginOptions: PARITY_PLUGIN_OPTIONS,
    wrapOptions: {},
    behaviour: () => Promise.resolve('ok'),
    invocations: 1,
    expectedCalls: 1,
    expectedOutcomes: [{ kind: 'value', value: 'ok' }],
  },
  {
    name: 'failure retried then success',
    pluginOptions: PARITY_PLUGIN_OPTIONS,
    wrapOptions: { retry: { limit: 3, delayMs: 1, backoff: 'fixed' } },
    behaviour: (call) =>
      call < 3 ? Promise.reject(new Error('transient')) : Promise.resolve('ok'),
    invocations: 1,
    expectedCalls: 3,
    expectedOutcomes: [{ kind: 'value', value: 'ok' }],
  },
  {
    name: 'retry: true takes the plugin defaultRetry',
    pluginOptions: PARITY_PLUGIN_OPTIONS,
    wrapOptions: { retry: true },
    behaviour: (call) =>
      call < 3 ? Promise.reject(new Error('transient')) : Promise.resolve('ok'),
    invocations: 1,
    expectedCalls: 3,
    expectedOutcomes: [{ kind: 'value', value: 'ok' }],
  },
  {
    name: 'timeoutMs',
    pluginOptions: PARITY_PLUGIN_OPTIONS,
    wrapOptions: { timeoutMs: 5 },
    behaviour: () => new Promise<string>(() => {}),
    invocations: 1,
    expectedCalls: 1,
    expectedOutcomes: [{ kind: 'error', name: 'TimeoutError', message: 'Operation timed out' }],
  },
  {
    name: 'breaker open after threshold',
    pluginOptions: PARITY_PLUGIN_OPTIONS,
    wrapOptions: { circuitBreaker: { threshold: 2, windowMs: 1000, resetTimeoutMs: 5000 } },
    behaviour: () => Promise.reject(new Error('boom')),
    invocations: 3,
    expectedCalls: 2,
    expectedOutcomes: [
      { kind: 'error', name: 'Error', message: 'boom' },
      { kind: 'error', name: 'Error', message: 'boom' },
      { kind: 'error', name: 'CircuitOpenError', message: 'Circuit breaker is open' },
    ],
  },
  {
    name: 'invalid policy refused with a RangeError',
    pluginOptions: PARITY_PLUGIN_OPTIONS,
    wrapOptions: { circuitBreaker: INVALID_PARITY_BREAKER },
    behaviour: () => Promise.resolve('unused'),
    invocations: 0,
    expectedCalls: 0,
    expectedOutcomes: [
      {
        kind: 'error',
        name: 'RangeError',
        message: breakerPolicyRangeError(INVALID_PARITY_BREAKER)!.message,
      },
    ],
  },
  {
    name: 'invalid timeout refused, naming the entry point',
    pluginOptions: PARITY_PLUGIN_OPTIONS,
    wrapOptions: { timeoutMs: 0 },
    behaviour: () => Promise.resolve('unused'),
    invocations: 0,
    expectedCalls: 0,
    expectedOutcomes: [
      {
        kind: 'error',
        name: 'RangeError',
        message: `${ENTRY} timeoutMs: must be a finite number above 0 and at most 2147483647 ms`,
      },
    ],
  },
  {
    name: 'circuitBreaker: true with no default refused, naming the entry point',
    pluginOptions: {},
    wrapOptions: { circuitBreaker: true },
    behaviour: () => Promise.resolve('unused'),
    invocations: 0,
    expectedCalls: 0,
    expectedOutcomes: [
      {
        kind: 'error',
        name: 'Error',
        message: `${ENTRY}: circuitBreaker: true requires defaultCircuitBreaker in ResiliencePlugin options`,
      },
    ],
  },
  {
    name: 'bulkhead: true with no default refused, naming the entry point',
    pluginOptions: {},
    wrapOptions: { bulkhead: true },
    behaviour: () => Promise.resolve('unused'),
    invocations: 0,
    expectedCalls: 0,
    expectedOutcomes: [
      {
        kind: 'error',
        name: 'Error',
        message: `${ENTRY}: bulkhead: true requires defaultBulkhead in ResiliencePlugin options`,
      },
    ],
  },
  {
    name: 'retry object with no default and no limit refused, naming the entry point',
    pluginOptions: {},
    wrapOptions: { retry: { backoff: 'fixed' } },
    behaviour: () => Promise.resolve('unused'),
    invocations: 0,
    expectedCalls: 0,
    expectedOutcomes: [
      {
        kind: 'error',
        name: 'Error',
        message:
          `${ENTRY}: a retry policy object requires defaultRetry in ResiliencePlugin ` +
          'options, or must carry limit and delayMs itself',
      },
    ],
  },
  {
    name: 'invalid retry limit refused, naming the entry point',
    pluginOptions: {},
    wrapOptions: { retry: { limit: 0, delayMs: 1, backoff: 'fixed' } },
    behaviour: () => Promise.resolve('unused'),
    invocations: 0,
    expectedCalls: 0,
    expectedOutcomes: [
      {
        kind: 'error',
        name: 'RangeError',
        message: `${ENTRY} retry: limit must be a safe integer greater than or equal to 1`,
      },
    ],
  },
  {
    name: 'true with no default refused with an Error',
    pluginOptions: { defaultBulkhead: { maxConcurrent: 3, maxQueue: 2 } },
    wrapOptions: { retry: true },
    behaviour: () => Promise.resolve('unused'),
    invocations: 0,
    expectedCalls: 0,
    expectedOutcomes: [
      {
        kind: 'error',
        name: 'Error',
        message: `${ENTRY}: retry: true requires defaultRetry in ResiliencePlugin options`,
      },
    ],
  },
];

/** Drives ONE case through `wrap(fn, o)()` or `policy(o).execute(fn)`. */
async function runParityCase(usePolicy: boolean, testCase: ParityCase): Promise<ParityRun> {
  const runtime = new FakeRuntime();
  const service = new ResilienceService(runtime, testCase.pluginOptions);
  let calls = 0;
  const fn = (): Promise<string> => {
    calls++;
    return testCase.behaviour(calls);
  };
  const outcomes: ParityOutcome[] = [];
  try {
    if (usePolicy) {
      const policy = service.policy(testCase.wrapOptions);
      for (let n = 0; n < testCase.invocations; n++) {
        outcomes.push(await settle(policy.execute(fn)));
      }
    } else {
      const guarded = service.wrap(fn, testCase.wrapOptions);
      for (let n = 0; n < testCase.invocations; n++) {
        outcomes.push(await settle(guarded()));
      }
    }
  } catch (error) {
    // A build-time refusal: both entry points must throw the same error.
    outcomes.push(errorOutcome(error));
  }
  return { outcomes, calls, armedDelays: [...runtime.armedDelays] };
}

describe('ResilienceService wrap/policy parity', () => {
  // §3.2: both entry points funnel through ONE chain, so for each row they
  // must produce identical outcomes, identical protected-call counts and
  // identical armed timer delays (the resolved retry/timeout policy, jitter
  // 'none' included). The behaviour rows share one NON-default plugin
  // configuration; the refusal rows set the options their refusal needs.
  for (const testCase of PARITY_CASES) {
    it(`runs "${testCase.name}" identically through wrap() and policy().execute()`, async () => {
      const viaWrap = await runParityCase(false, testCase);
      const viaPolicy = await runParityCase(true, testCase);
      expect(viaWrap.outcomes).toEqual(outcomesFor(testCase.expectedOutcomes, 'resilience.wrap'));
      expect(viaPolicy.outcomes).toEqual(
        outcomesFor(testCase.expectedOutcomes, 'resilience.policy'),
      );
      expect(viaWrap.calls).toBe(testCase.expectedCalls);
      expect(viaPolicy.calls).toBe(testCase.expectedCalls);
      expect(viaPolicy.armedDelays).toEqual(viaWrap.armedDelays);
    });
  }
});

describe('ResilienceService wrap state isolation', () => {
  // §3.6 negative: `wrap` keeps its per-callable state. Two wraps with the
  // same breaker options do NOT share a breaker — opening one leaves the
  // other closed and still invoking its fn.
  it('gives each wrap() its own breaker — opening one leaves the other closed', async () => {
    const service = new ResilienceService(new FakeRuntime());
    let firstCalls = 0;
    let secondCalls = 0;
    const first = service.wrap(
      () => {
        firstCalls++;
        return boom();
      },
      { circuitBreaker: CB },
    );
    const second = service.wrap(
      () => {
        secondCalls++;
        return boom();
      },
      { circuitBreaker: CB },
    );

    // Drive the FIRST wrap's breaker to open.
    for (let i = 0; i < 3; i++) await expectReject(first());
    const err = await expectReject(first());
    expect(err instanceof CircuitOpenError).toBe(true);
    expect(firstCalls).toBe(3);

    // The second wrap is unaffected: its own breaker is still closed, so its
    // fn still runs.
    await expectReject(second());
    expect(secondCalls).toBe(1);
  });
});

describe('ResilienceService bulkhead keep-alive', () => {
  it('hands each admitted call to waitUntil, absorbed, and the handed promise resolves only after the call settles', async () => {
    const handed: Promise<unknown>[] = [];
    const runtime = Object.assign(new FakeRuntime(), {
      waitUntil: (promise: Promise<unknown>): void => {
        handed.push(promise);
      },
    });
    const service = new ResilienceService(runtime);
    const policy = service.policy({ bulkhead: { maxConcurrent: 1, maxQueue: 1 } });
    const gate = deferred<string>();
    const own = new Error('call failed');

    const held = policy.execute(() => gate.promise);
    const failing = policy.execute(() => Promise.reject(own));
    for (let n = 0; n < 5; n++) await Promise.resolve();
    // One hand-over per admitted call: the queued call included, the shed one excluded.
    expect(handed.length).toBe(2);
    const outcomes: string[] = [];
    for (const promise of handed) {
      void promise.then(
        () => {
          outcomes.push('resolved');
        },
        () => {
          outcomes.push('rejected');
        },
      );
    }
    expect(outcomes).toEqual([]);

    gate.resolve('go');
    expect(await held).toBe('go');
    // Each caller keeps their own outcome.
    await expect(failing).rejects.toBe(own);
    for (let n = 0; n < 20; n++) await Promise.resolve();
    // The handed promises carry no rejection: they resolve, the queued one
    // only once its slot freed and its call settled.
    expect(outcomes).toEqual(['resolved', 'resolved']);
  });

  it('a runtime without waitUntil changes nothing', async () => {
    const service = new ResilienceService(new FakeRuntime());
    const policy = service.policy({ bulkhead: { maxConcurrent: 1, maxQueue: 1 } });
    const gate = deferred<string>();
    const held = policy.execute(() => gate.promise);
    const queued = policy.execute(() => Promise.resolve('admitted'));
    gate.resolve('go');
    expect(await held).toBe('go');
    expect(await queued).toBe('admitted');
  });
});

describe('ResilienceService request hold', () => {
  it.each([
    ['cloudflare-workers', 1],
    ['node', 0],
    ['deno', 0],
    ['bun', 0],
  ] as const)('on %s a queued call holds %i timer of the runtime', async (platform, timers) => {
    const pending = new Set<unknown>();
    const runtime = new FakeRuntime();
    const set = runtime.setTimeout.bind(runtime);
    const clear = runtime.clearTimeout.bind(runtime);
    Object.assign(runtime, {
      platform: () => platform,
      setTimeout: (callback: () => void, ms: number) => {
        const handle = set(callback, ms);
        pending.add(handle);
        return handle;
      },
      clearTimeout: (handle: Parameters<typeof clear>[0]) => {
        pending.delete(handle);
        clear(handle);
      },
    });
    const policy = new ResilienceService(runtime).policy({
      bulkhead: { maxConcurrent: 1, maxQueue: 1 },
    });
    const gate = deferred<string>();
    const running = policy.execute(() => gate.promise);
    const waiting = policy.execute(() => Promise.resolve('second'));
    for (let n = 0; n < 5; n++) await Promise.resolve();
    expect(pending.size).toBe(timers);
    gate.resolve('first');
    expect(await running).toBe('first');
    expect(await waiting).toBe('second');
    expect(pending.size).toBe(0);
  });
});
