/**
 * The retry policy — jitter, cap and predicate — as the plugin
 * resolves, merges and applies it: `defaultRetryOn`'s status table (one row
 * per status source), a custom `retryOn` winning, full jitter through the
 * service with a stubbed Math.random, `maxDelayMs` capping, partials merging over
 * `defaultRetry`, and the merge refusals.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IResilienceService, RetryPolicy } from '@setu-ts/common';
import { withHttpStatusHint, withRetryHint } from '@setu-ts/common';
import { defaultRetryOn, runWithRetry, validateRetryPolicy } from '../../src/patterns/retry.ts';
import { ResiliencePlugin } from '../../src/plugin/resilience-plugin.ts';
import { ResilienceService } from '../../src/services/resilience-service.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';

const TIMER_MAX = 2_147_483_647;

afterEach(() => {
  vi.restoreAllMocks();
});

interface StatusRow {
  readonly name: string;
  readonly error: unknown;
  readonly retried: boolean;
}

/**
 * One row per status source — numeric `statusCode`, numeric `status`, the
 * `common` status hint — and the read order between them. A 4xx other than
 * 408, 425 and 429 ends the sequence; everything else retries.
 */
const statusRows: readonly StatusRow[] = [
  { name: 'statusCode 400', error: { statusCode: 400 }, retried: false },
  { name: 'statusCode 404', error: { statusCode: 404 }, retried: false },
  { name: 'statusCode 422', error: { statusCode: 422 }, retried: false },
  { name: 'statusCode 408', error: { statusCode: 408 }, retried: true },
  { name: 'statusCode 425', error: { statusCode: 425 }, retried: true },
  { name: 'statusCode 429', error: { statusCode: 429 }, retried: true },
  { name: 'statusCode 500', error: { statusCode: 500 }, retried: true },
  { name: 'statusCode 503', error: { statusCode: 503 }, retried: true },
  { name: 'status 400', error: { status: 400 }, retried: false },
  { name: 'status 404', error: { status: 404 }, retried: false },
  { name: 'status 422', error: { status: 422 }, retried: false },
  { name: 'status 408', error: { status: 408 }, retried: true },
  { name: 'status 425', error: { status: 425 }, retried: true },
  { name: 'status 429', error: { status: 429 }, retried: true },
  { name: 'status 500', error: { status: 500 }, retried: true },
  { name: 'status 503', error: { status: 503 }, retried: true },
  {
    name: 'hint 400',
    error: withHttpStatusHint(new Error('x'), {
      status: 400,
      title: 'Bad Request',
      detail: 'd',
    }),
    retried: false,
  },
  {
    name: 'hint 404',
    error: withHttpStatusHint(new Error('x'), { status: 404, title: 'Not Found', detail: 'd' }),
    retried: false,
  },
  {
    name: 'hint 422',
    error: withHttpStatusHint(new Error('x'), {
      status: 422,
      title: 'Unprocessable',
      detail: 'd',
    }),
    retried: false,
  },
  {
    name: 'hint 408',
    error: withHttpStatusHint(new Error('x'), { status: 408, title: 'Timeout', detail: 'd' }),
    retried: true,
  },
  {
    name: 'hint 429',
    error: withHttpStatusHint(new Error('x'), {
      status: 429,
      title: 'Too Many',
      detail: 'd',
    }),
    retried: true,
  },
  {
    name: 'hint 503',
    error: withHttpStatusHint(new Error('x'), {
      status: 503,
      title: 'Unavailable',
      detail: 'd',
    }),
    retried: true,
  },
  // The read order: a numeric statusCode beats a numeric status, which beats
  // the hint.
  {
    name: 'statusCode 500 beats status 404',
    error: { statusCode: 500, status: 404 },
    retried: true,
  },
  {
    name: 'statusCode 404 beats status 500',
    error: { statusCode: 404, status: 500 },
    retried: false,
  },
  {
    name: 'status 404 beats hint 500',
    error: Object.assign(
      withHttpStatusHint(new Error('x'), {
        status: 500,
        title: 'Server Error',
        detail: 'd',
      }),
      { status: 404 },
    ),
    retried: false,
  },
  // NaN and non-numbers are not statuses: the read falls through.
  {
    name: 'NaN statusCode falls through to status 404',
    error: { statusCode: NaN, status: 404 },
    retried: false,
  },
  { name: 'string statusCode is not a status', error: { statusCode: '404' }, retried: true },
  // Errors carrying no status at all.
  { name: 'plain Error', error: new Error('transient'), retried: true },
  { name: 'non-object throw', error: 'transport', retried: true },
];

describe('defaultRetryOn through the retry loop', () => {
  for (const row of statusRows) {
    it(row.name, async () => {
      const runtime = new FakeRuntime();
      let calls = 0;
      let caught: unknown;
      try {
        await runWithRetry(
          () => {
            calls++;
            return Promise.reject(row.error);
          },
          { limit: 3, delayMs: 10, backoff: 'fixed' },
          runtime,
        );
      } catch (error) {
        caught = error;
      }
      expect(calls).toBe(row.retried ? 3 : 1);
      expect(caught).toBe(row.error);
      expect(runtime.armedDelays.length).toBe(row.retried ? 2 : 0);
    });
  }

  it('answers the predicate directly', () => {
    expect(defaultRetryOn({ statusCode: 404 })).toBe(false);
    expect(defaultRetryOn({ status: 429 })).toBe(true);
    expect(defaultRetryOn(new Error('x'))).toBe(true);
    expect(defaultRetryOn(undefined)).toBe(true);
  });

  it('treats a throwing status getter as no status, and still reports the original error', async () => {
    const runtime = new FakeRuntime();
    const original = {
      get statusCode(): number {
        throw new Error('getter boom');
      },
    };
    let calls = 0;
    let caught: unknown;
    try {
      await runWithRetry(
        () => {
          calls++;
          return Promise.reject(original);
        },
        { limit: 3, delayMs: 10, backoff: 'fixed' },
        runtime,
      );
    } catch (error) {
      caught = error;
    }
    // The getter must not be able to make the retry decision the fault: a
    // throwing read counts as "no status", so the default retries, and the
    // sequence ends with the ORIGINAL error — never the getter's.
    expect(caught).toBe(original);
    expect(calls).toBe(3);
  });

  it.each([true, false])(
    'uses the abort reason without sleeping when retryOn aborts and returns %s',
    async (decision) => {
      const runtime = new FakeRuntime();
      const controller = new AbortController();
      const reason = new Error('predicate cancelled');
      const call = vi.fn(() => Promise.reject(new Error('attempt failed')));
      await expect(
        runWithRetry(
          call,
          {
            limit: 2,
            delayMs: 60_000,
            retryOn: () => {
              controller.abort(reason);
              return decision;
            },
          },
          runtime,
          controller.signal,
        ),
      ).rejects.toBe(reason);
      expect(call).toHaveBeenCalledOnce();
      expect(runtime.armedDelays).toEqual([]);
    },
  );

  it('ends on abort while an asynchronous retryOn has not answered', async () => {
    const controller = new AbortController();
    const reason = new Error('caller left');
    const run = runWithRetry(
      () => Promise.reject(new Error('attempt failed')),
      {
        limit: 2,
        delayMs: 10,
        retryOn: (() => new Promise<boolean>(() => {})) as unknown as RetryPolicy['retryOn'] & {},
      },
      new FakeRuntime(),
      controller.signal,
    );
    setTimeout(() => controller.abort(reason), 0);
    await expect(run).rejects.toBe(reason);
  });

  it.each(['limit', 'delayMs', 'backoff', 'jitter', 'maxDelayMs', 'retryOn'])(
    'refuses explicit null for %s even when a default is available',
    (field) => {
      const runtime = new FakeRuntime();
      const service = new ResilienceService(runtime, {
        defaultRetry: {
          limit: 3,
          delayMs: 10,
          backoff: 'fixed',
          jitter: 'none',
          maxDelayMs: 100,
          retryOn: () => true,
        },
      });
      const retry = { [field]: null } as unknown as RetryPolicy;
      expect(() => service.wrap(() => Promise.resolve(1), { retry })).toThrow(RangeError);
    },
  );

  it('ends the sequence on abort even when retryOn would retry', async () => {
    const runtime = new FakeRuntime();
    const controller = new AbortController();
    let calls = 0;
    let caught: unknown;
    try {
      await runWithRetry(
        () => {
          calls++;
          controller.abort(new Error('cancelled mid-flight'));
          return Promise.reject(new Error('boom'));
        },
        { limit: 3, delayMs: 10, backoff: 'fixed', retryOn: () => true },
        runtime,
        controller.signal,
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('cancelled mid-flight');
    expect(calls).toBe(1);
    expect(runtime.armedDelays).toEqual([]);
  });
});

/**
 * The retry hint is the default predicate's FIRST source: when the error
 * carries the brand, its `retryable` is the answer and no status field is
 * read. Each row below makes the two rules DISAGREE on purpose — a status
 * that says one thing and a marker that says the opposite — so the tests pin
 * the precedence in both directions rather than one rule that either source
 * would satisfy.
 */
describe('the retry hint beats the status fields', () => {
  /** An error carrying BOTH a marker and a numeric status. */
  const branded = (retryable: boolean, status: number): Error =>
    withRetryHint(Object.assign(new Error('failed'), { status }), { retryable });

  it('stops retrying on a { retryable: false } marker even with status 503', async () => {
    const runtime = new FakeRuntime();
    const error = branded(false, 503);
    let calls = 0;
    let caught: unknown;
    try {
      await runWithRetry(
        () => {
          calls++;
          return Promise.reject(error);
        },
        { limit: 3, delayMs: 10, backoff: 'fixed' },
        runtime,
      );
    } catch (caughtError) {
      caught = caughtError;
    }
    // The status alone would retry (5xx); the marker ends the sequence after
    // the first attempt, with no backoff armed and the ORIGINAL error kept.
    expect(calls).toBe(1);
    expect(caught).toBe(error);
    expect(runtime.armedDelays).toEqual([]);
  });

  it('retries on a { retryable: true } marker even with status 404', async () => {
    const runtime = new FakeRuntime();
    const error = branded(true, 404);
    let calls = 0;
    let caught: unknown;
    try {
      await runWithRetry(
        () => {
          calls++;
          return Promise.reject(error);
        },
        { limit: 3, delayMs: 10, backoff: 'fixed' },
        runtime,
      );
    } catch (caughtError) {
      caught = caughtError;
    }
    // The status alone would refuse (4xx); the marker repeats it to the limit.
    expect(calls).toBe(3);
    expect(caught).toBe(error);
    expect(runtime.armedDelays).toEqual([10, 10]);
  });

  it('still refuses a plain status 404 that carries no marker', async () => {
    // The control for the precedence above: with no brand, the status rule
    // answers exactly as it did before the marker existed.
    const runtime = new FakeRuntime();
    const error = Object.assign(new Error('failed'), { status: 404 });
    let calls = 0;
    let caught: unknown;
    try {
      await runWithRetry(
        () => {
          calls++;
          return Promise.reject(error);
        },
        { limit: 3, delayMs: 10, backoff: 'fixed' },
        runtime,
      );
    } catch (caughtError) {
      caught = caughtError;
    }
    expect(calls).toBe(1);
    expect(caught).toBe(error);
    expect(runtime.armedDelays).toEqual([]);
  });

  it('applies the marker through the plugin wrap, counting the calls', async () => {
    const { ctx, registeredServices } = createFakeContext();
    ResiliencePlugin().register(ctx);
    const service = registeredServices.get('resilience') as IResilienceService;
    for (const [retryable, attempts] of [
      [false, 1],
      [true, 3],
    ] as const) {
      const error = withRetryHint(new Error('failed'), { retryable });
      let calls = 0;
      const guarded = service.wrap(
        () => {
          calls++;
          return Promise.reject(error);
        },
        { retry: { limit: 3, delayMs: 1 } },
      );
      await expect(guarded()).rejects.toBe(error);
      expect(calls).toBe(attempts);
    }
  });
});

describe('a custom retryOn', () => {
  it('wins over the default predicate for a refused status', async () => {
    const runtime = new FakeRuntime();
    let calls = 0;
    let caught: unknown;
    try {
      await runWithRetry(
        () => {
          calls++;
          return Promise.reject({ statusCode: 404 });
        },
        { limit: 3, delayMs: 10, backoff: 'fixed', retryOn: () => true },
        runtime,
      );
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(3);
    expect(caught).toEqual({ statusCode: 404 });
  });

  it('can refuse what the default would retry, and sees the error', async () => {
    const runtime = new FakeRuntime();
    const failure = new TypeError('bad payload');
    const seen: unknown[] = [];
    let calls = 0;
    let caught: unknown;
    try {
      await runWithRetry(
        () => {
          calls++;
          return Promise.reject(failure);
        },
        {
          limit: 3,
          delayMs: 10,
          backoff: 'fixed',
          retryOn: (error) => {
            seen.push(error);
            return error instanceof RangeError;
          },
        },
        runtime,
      );
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(1);
    expect(caught).toBe(failure);
    expect(seen).toEqual([failure]);
  });
});

describe('the service applies the schedule', () => {
  it('applies full jitter through the service with a stubbed Math.random', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const runtime = new FakeRuntime();
    const service = new ResilienceService(runtime, {
      defaultRetry: { limit: 3, delayMs: 100, backoff: 'exponential' },
    });
    let calls = 0;
    const result = await service.wrap(
      () => {
        calls++;
        return calls < 3 ? Promise.reject(new Error('transient')) : Promise.resolve('ok');
      },
      { retry: true },
    )();
    expect(result).toBe('ok');
    // Full jitter from [0, base]: floor(0.5 * 101) = 50, floor(0.5 * 201) = 100.
    // Without jitter these would be 100 and 200.
    expect(runtime.armedDelays).toEqual([50, 100]);
  });

  it("waits the exact base with jitter 'none'", async () => {
    const runtime = new FakeRuntime();
    const service = new ResilienceService(runtime, {
      defaultRetry: { limit: 3, delayMs: 100, backoff: 'exponential', jitter: 'none' },
    });
    let calls = 0;
    let caught: unknown;
    try {
      await service.wrap(
        () => {
          calls++;
          return Promise.reject(new Error('transient'));
        },
        { retry: true },
      )();
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('transient');
    expect(calls).toBe(3);
    expect(runtime.armedDelays).toEqual([100, 200]);
  });

  it('caps the schedule at maxDelayMs', async () => {
    const runtime = new FakeRuntime();
    const service = new ResilienceService(runtime, {
      defaultRetry: {
        limit: 4,
        delayMs: 1000,
        backoff: 'exponential',
        maxDelayMs: 1500,
        jitter: 'none',
      },
    });
    let calls = 0;
    let caught: unknown;
    try {
      await service.wrap(
        () => {
          calls++;
          return Promise.reject(new Error('transient'));
        },
        { retry: true },
      )();
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('transient');
    expect(calls).toBe(4);
    expect(runtime.armedDelays).toEqual([1000, 1500, 1500]);
  });
});

describe('partial policies', () => {
  it('merges a partial over defaultRetry', async () => {
    const runtime = new FakeRuntime();
    const service = new ResilienceService(runtime, {
      defaultRetry: { limit: 3, delayMs: 100, backoff: 'fixed' },
    });
    let calls = 0;
    let caught: unknown;
    try {
      await service.wrap(
        () => {
          calls++;
          return Promise.reject(new Error('transient'));
        },
        { retry: { delayMs: 250 } },
      )();
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('transient');
    // limit and backoff come from the default, delay from the partial.
    expect(calls).toBe(3);
    expect(runtime.armedDelays).toEqual([250, 250]);
  });

  it('lets the partial override any default field', async () => {
    const runtime = new FakeRuntime();
    const service = new ResilienceService(runtime, {
      defaultRetry: { limit: 4, delayMs: 100, backoff: 'fixed' },
    });
    let calls = 0;
    let caught: unknown;
    try {
      await service.wrap(
        () => {
          calls++;
          return Promise.reject(new Error('transient'));
        },
        { retry: { limit: 2, delayMs: 0 } },
      )();
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toBe('transient');
    expect(calls).toBe(2);
    expect(runtime.armedDelays).toEqual([0]);
  });

  it('carries a partial retryOn through the merge', async () => {
    const runtime = new FakeRuntime();
    const service = new ResilienceService(runtime, {
      defaultRetry: { limit: 3, delayMs: 0, backoff: 'fixed' },
    });
    let calls = 0;
    let caught: unknown;
    try {
      await service.wrap(
        () => {
          calls++;
          return Promise.reject({ statusCode: 500 });
        },
        { retry: { retryOn: () => false } },
      )();
    } catch (error) {
      caught = error;
    }
    expect(caught).toEqual({ statusCode: 500 });
    expect(calls).toBe(1);
  });

  it('refuses a partial without defaultRetry and without limit or delay', () => {
    const service = new ResilienceService(new FakeRuntime());
    expect(() => service.wrap(() => Promise.resolve(1), { retry: { delayMs: 100 } })).toThrow(
      /limit and delay/,
    );
    expect(() => service.wrap(() => Promise.resolve(1), { retry: { limit: 2 } })).toThrow(
      /limit and delay/,
    );
  });

  it('accepts a self-sufficient policy object with no default configured', async () => {
    const runtime = new FakeRuntime();
    const service = new ResilienceService(runtime);
    let calls = 0;
    const result = await service.wrap(
      () => {
        calls++;
        return calls < 2 ? Promise.reject(new Error('transient')) : Promise.resolve('ok');
      },
      { retry: { limit: 2, delayMs: 10, backoff: 'fixed' } },
    )();
    expect(result).toBe('ok');
    expect(calls).toBe(2);
    expect(runtime.armedDelays).toEqual([10]);
  });

  it('validates the copy, not the caller object: a getter cannot swap its limit', async () => {
    const runtime = new FakeRuntime();
    let limitReads = 0;
    const getterPolicy: RetryPolicy = {
      get limit(): number {
        limitReads++;
        // The FIRST read is the policy; every later read is a swap attempt.
        return limitReads === 1 ? 3 : 1_000_000;
      },
      delayMs: 0,
      backoff: 'fixed',
    };
    const service = new ResilienceService(runtime, { defaultRetry: getterPolicy });
    // The abort guard exists only so a broken build cannot run a million
    // attempts: the sequence must end at the FIRST read's limit (3), which is
    // also the getter's single read count.
    const controller = new AbortController();
    let calls = 0;
    let caught: unknown;
    try {
      await service.wrap(
        () => {
          calls++;
          if (calls >= 5) controller.abort(new Error('sequence guard'));
          return Promise.reject(new Error('transient'));
        },
        { retry: true },
      )(controller.signal);
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(3);
    expect(limitReads).toBe(1);
    expect((caught as Error).message).toBe('transient');
  });
});

describe('validateRetryPolicy — maxDelayMs, jitter and retryOn', () => {
  it('accepts in-range values', () => {
    expect(() =>
      validateRetryPolicy({ limit: 2, delayMs: 10, backoff: 'fixed', maxDelayMs: 0 }, 'test'),
    ).not.toThrow();
    expect(() =>
      validateRetryPolicy(
        { limit: 2, delayMs: 10, backoff: 'fixed', maxDelayMs: TIMER_MAX },
        'test',
      ),
    ).not.toThrow();
    expect(() =>
      validateRetryPolicy({ limit: 2, delayMs: 10, backoff: 'fixed', jitter: 'none' }, 'test'),
    ).not.toThrow();
    expect(() =>
      validateRetryPolicy({ limit: 2, delayMs: 10, backoff: 'fixed', jitter: 'full' }, 'test'),
    ).not.toThrow();
  });

  it('refuses an out-of-range maxDelayMs with a RangeError', () => {
    for (const maxDelayMs of [-1, NaN, Infinity, TIMER_MAX + 1]) {
      expect(() =>
        validateRetryPolicy({ limit: 2, delayMs: 10, backoff: 'fixed', maxDelayMs }, 'test'),
      ).toThrow(RangeError);
    }
  });

  it('refuses an unknown jitter with a RangeError', () => {
    // The union type cannot express a JavaScript caller's wrong value.
    expect(() =>
      validateRetryPolicy(
        { limit: 2, delayMs: 10, backoff: 'fixed', jitter: 'half' as never },
        'test',
      ),
    ).toThrow(RangeError);
  });

  it('refuses a present retryOn that is not a function, at wrap time', () => {
    const service = new ResilienceService(new FakeRuntime());
    // The union type cannot express a JavaScript caller's wrong value.
    expect(() =>
      service.wrap(() => Promise.resolve(1), {
        retry: { limit: 2, delayMs: 0, backoff: 'fixed', retryOn: true as never },
      }),
    ).toThrow(RangeError);
    expect(() =>
      service.wrap(() => Promise.resolve(1), {
        retry: { limit: 2, delayMs: 0, backoff: 'fixed', retryOn: true as never },
      }),
    ).toThrow(/retryOn must be a function/);
  });

  it('refuses an invalid maxDelayMs at wrap time', () => {
    const service = new ResilienceService(new FakeRuntime());
    expect(() =>
      service.wrap(() => Promise.resolve(1), {
        retry: { limit: 2, delayMs: 10, backoff: 'fixed', maxDelayMs: -5 },
      }),
    ).toThrow(RangeError);
  });
});
