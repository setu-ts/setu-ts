/**
 * Tests for internal retry strategy.
 *
 * Covers backoff values, method classification, status-class decisions,
 * Retry-After delta-seconds parsing, abort non-retry, and error propagation.
 *
 * Uses `HttpClientError` (the real error type emitted by `HttpClient`) rather
 * than raw `Response` rejections, so the tests exercise the live classification
 * path.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { OutboundRequestRefusedError } from '@setu-ts/common';
import { runWithRetry, validateRetryPolicy } from '../../src/retry/retry-strategy.ts';
import { HttpClientError } from '../../src/errors.ts';
import type { ClientRetryPolicy, IClientTiming } from '../../src/http/contracts.ts';
import { HttpClient } from '../../src/http/http-client.ts';
import { createClient } from '../../src/sdk.ts';

const TIMER_MAX = 2_147_483_647;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createTiming(): { timing: IClientTiming; sleepCalls: Array<{ ms: number }> } {
  const sleepCalls: Array<{ ms: number }> = [];
  const timing: IClientTiming = {
    now: () => 0,
    sleep: (ms) => {
      sleepCalls.push({ ms });
      return Promise.resolve();
    },
  };
  return { timing, sleepCalls };
}

function httpError(status: number, headers: Record<string, string> = {}): HttpClientError {
  return new HttpClientError(`HTTP ${status}`, status, new Headers(headers), undefined);
}

describe('runWithRetry', () => {
  it('returns result on first success', async () => {
    const { timing, sleepCalls } = createTiming();
    const result = await runWithRetry(
      () => Promise.resolve(42),
      { limit: 3, delayMs: 100, backoff: 'fixed' },
      'GET',
      timing,
    );
    expect(result).toEqual(42);
    expect(sleepCalls).toEqual([]);
  });

  it('retries on transport rejection (GET)', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 3) return Promise.reject(new Error('network'));
      return Promise.resolve('ok');
    };
    const result = await runWithRetry(
      fn,
      { limit: 3, delayMs: 50, backoff: 'fixed' },
      'GET',
      timing,
    );
    expect(result).toEqual('ok');
    expect(sleepCalls.length).toEqual(2);
    expect(sleepCalls[0].ms).toEqual(50);
    expect(sleepCalls[1].ms).toEqual(50);
  });

  describe('a guarded outbound refusal is permanent', () => {
    const reasons = [
      'protocol',
      'address',
      'redirect',
      'response-too-large',
      'request-too-large',
      'credentials',
    ] as const;

    it.each(reasons)(
      'is never retried for reason %s, on any method, keyed or not',
      async (reason) => {
        for (const [method, keyed] of [
          ['GET', false],
          ['POST', false],
          ['POST', true],
        ] as const) {
          const { timing, sleepCalls } = createTiming();
          const refusal = new OutboundRequestRefusedError(reason, 'https://hooks.example.com');
          const fn = vi.fn(() => Promise.reject(refusal));
          // Before, every non-HttpClientError was a retryable transport failure.
          await expect(
            runWithRetry(
              fn,
              { limit: 3, delayMs: 50, backoff: 'fixed' },
              method,
              timing,
              undefined,
              keyed,
            ),
          ).rejects.toBe(refusal);
          expect(fn).toHaveBeenCalledTimes(1);
          expect(sleepCalls).toEqual([]);
        }
      },
    );

    it('is recognised by its name alone, as a second copy of its module spells it', async () => {
      const { timing, sleepCalls } = createTiming();
      const refusal = { name: 'OutboundRequestRefusedError', reason: 'address' };
      const fn = vi.fn(() => Promise.reject(refusal));
      await expect(
        runWithRetry(fn, { limit: 3, delayMs: 50, backoff: 'fixed' }, 'GET', timing),
      ).rejects.toBe(refusal);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(sleepCalls).toEqual([]);
    });

    it('is not repeated when its reason throws on read', async () => {
      const { timing } = createTiming();
      const refusal = {
        name: 'OutboundRequestRefusedError',
        get reason(): never {
          throw new Error('unreadable');
        },
      };
      const fn = vi.fn(() => Promise.reject(refusal));
      await expect(
        runWithRetry(fn, { limit: 3, delayMs: 50, backoff: 'fixed' }, 'GET', timing),
      ).rejects.toBe(refusal);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('does not mistake a similarly named error, or a refusal-shaped value, for one', async () => {
      for (const error of [
        { name: 'OutboundRequestRefusedError2', reason: 'address' },
        { name: 'Error', reason: 'address' },
        { message: 'OutboundRequestRefusedError' },
      ]) {
        const { timing, sleepCalls } = createTiming();
        const fn = vi.fn(() => Promise.reject(error));
        await expect(
          runWithRetry(fn, { limit: 2, delayMs: 50, backoff: 'fixed' }, 'GET', timing),
        ).rejects.toBe(error);
        expect(fn).toHaveBeenCalledTimes(2);
        expect(sleepCalls).toEqual([{ ms: 50 }]);
      }
    });

    it('reaches the retry loop unwrapped through the client, so it fetches once', async () => {
      // Nothing between the fetch seam and the retry loop wraps a rejection.
      const refusal = new OutboundRequestRefusedError('address', 'https://api.example.com');
      const fetch = vi.fn(() => Promise.reject(refusal));
      const client = createClient({
        baseUrl: 'https://api.example.com',
        timing: createTiming().timing,
        retry: { limit: 3, delayMs: 5, backoff: 'fixed' },
        fetch,
      });
      await expect(client.request({ method: 'GET', path: 'x' })).rejects.toBe(refusal);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });

  it('uses exponential backoff', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 3) return Promise.reject(new Error('network'));
      return Promise.resolve('ok');
    };
    // Jitter pinned to `'none'` so the growth is asserted by value; the
    // default full-jitter schedule has its own test below.
    await runWithRetry(
      fn,
      { limit: 3, delayMs: 100, backoff: 'exponential', jitter: 'none' },
      'GET',
      timing,
    );
    expect(sleepCalls[0].ms).toEqual(100); // 100 * 2^0
    expect(sleepCalls[1].ms).toEqual(200); // 100 * 2^1
  });

  it('jitters the exponential wait through the shared schedule', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 3) return Promise.reject(new Error('network'));
      return Promise.resolve('ok');
    };
    // The default exponential policy jitters fully: floor(0.5 * 101) = 50,
    // floor(0.5 * 201) = 100 — half of the unjittered 100 and 200.
    await runWithRetry(fn, { limit: 3, delayMs: 100, backoff: 'exponential' }, 'GET', timing);
    expect(sleepCalls[0].ms).toEqual(50);
    expect(sleepCalls[1].ms).toEqual(100);
  });

  it('caps the exponential schedule at maxDelayMs', async () => {
    const { timing, sleepCalls } = createTiming();
    await expect(
      runWithRetry(
        () => Promise.reject(new Error('network')),
        { limit: 4, delayMs: 1000, backoff: 'exponential', maxDelayMs: 1500, jitter: 'none' },
        'GET',
        timing,
      ),
    ).rejects.toThrow('network');
    expect(sleepCalls.map((call) => call.ms)).toEqual([1000, 1500, 1500]);
  });

  it('keeps exponential backoff growing past the int32 shift boundary', async () => {
    const { timing, sleepCalls } = createTiming();
    // `1 << (attempt - 1)` coerces its operand to int32: attempt 32 shifts by 31
    // and yields a NEGATIVE multiplier, and attempt 33 wraps back to 1. `2 **`
    // keeps growing, so every delay must stay positive; the shared schedule
    // then caps each wait at the timer maximum once the growth passes it.
    await expect(
      runWithRetry(
        () => Promise.reject(new Error('network')),
        { limit: 36, delayMs: 1, backoff: 'exponential', jitter: 'none' },
        'GET',
        timing,
      ),
    ).rejects.toThrow('network');

    expect(sleepCalls.length).toEqual(35);
    for (const [i, call] of sleepCalls.entries()) {
      expect(call.ms).toEqual(Math.min(2 ** i, TIMER_MAX));
      expect(call.ms).toBeGreaterThan(0);
    }
    // The specific values that the shift implementation got wrong: past the
    // boundary the schedule grows no further — every wait sits at the cap.
    expect(sleepCalls[31]!.ms).toEqual(TIMER_MAX);
    expect(sleepCalls[32]!.ms).toEqual(TIMER_MAX);
  });

  it('does not retry unsafe method (POST)', async () => {
    const { timing } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      return Promise.reject(new Error('network'));
    };
    await expect(
      runWithRetry(fn, { limit: 3, delayMs: 10, backoff: 'fixed' }, 'POST', timing),
    ).rejects.toThrow('network');
    expect(attempts).toEqual(1);
  });

  it('does not retry PATCH method', async () => {
    const { timing } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      return Promise.reject(new Error('network'));
    };
    await expect(
      runWithRetry(fn, { limit: 3, delayMs: 10, backoff: 'fixed' }, 'PATCH', timing),
    ).rejects.toThrow('network');
    expect(attempts).toEqual(1);
  });

  it('retries 5xx status', async () => {
    const { timing } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) return Promise.reject(httpError(500));
      return Promise.resolve('ok');
    };
    await runWithRetry(fn, { limit: 2, delayMs: 10, backoff: 'fixed' }, 'GET', timing);
    expect(attempts).toEqual(2);
  });

  it('does not retry 4xx non-retryable status (400)', async () => {
    const { timing } = createTiming();
    const fn = () => Promise.reject(httpError(400));
    await expect(
      runWithRetry(fn, { limit: 3, delayMs: 10, backoff: 'fixed' }, 'GET', timing),
    ).rejects.toBeInstanceOf(HttpClientError);
  });

  it('honors Retry-After delta-seconds', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) {
        return Promise.reject(httpError(429, { 'Retry-After': '3' }));
      }
      return Promise.resolve('ok');
    };
    await runWithRetry(
      fn,
      { limit: 2, delayMs: 10, backoff: 'fixed', maxRetryAfterMs: 3000 },
      'GET',
      timing,
    );
    // Retry-After: 3 → 3000ms, overrides base delay of 10.
    expect(sleepCalls[0].ms).toEqual(3000);
  });

  it('surfaces a Retry-After beyond the explicit cap without sleeping', async () => {
    const { timing, sleepCalls } = createTiming();
    const error = httpError(429, { 'Retry-After': '60' });
    await expect(
      runWithRetry(
        () => Promise.reject(error),
        { limit: 2, delayMs: 100, backoff: 'fixed', maxRetryAfterMs: 500 },
        'GET',
        timing,
      ),
    ).rejects.toBe(error);
    expect(sleepCalls).toEqual([]);
  });

  it('defaults the cap to the largest exponential policy backoff', async () => {
    const { timing, sleepCalls } = createTiming();
    await expect(
      runWithRetry(
        () => Promise.reject(httpError(503, { 'Retry-After': '1' })),
        { limit: 3, delayMs: 100, backoff: 'exponential' },
        'GET',
        timing,
      ),
    ).rejects.toBeInstanceOf(HttpClientError);
    expect(sleepCalls).toEqual([]);
  });

  it('bounds the default Retry-After cap at maxDelayMs', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      return Promise.reject(httpError(429, { 'Retry-After': '86400' }));
    };
    // The uncapped growth would be 100 * 2^49 — far past the 5000ms cap, so
    // a 24-hour Retry-After surfaces instead of replacing the backoff.
    await expect(
      runWithRetry(
        fn,
        { limit: 50, delayMs: 100, backoff: 'exponential', maxDelayMs: 5000 },
        'GET',
        timing,
      ),
    ).rejects.toBeInstanceOf(HttpClientError);
    expect(attempts).toEqual(1);
    expect(sleepCalls).toEqual([]);
  });

  it('keeps the default cap finite when the exponential growth overflows', async () => {
    const { timing, sleepCalls } = createTiming();
    // 1 * 2 ** 1024 is Infinity; the cap bounds the default, so a large
    // Retry-After still surfaces instead of being honored without bound.
    await expect(
      runWithRetry(
        () => Promise.reject(httpError(429, { 'Retry-After': '86400' })),
        { limit: 1025, delayMs: 1, backoff: 'exponential', maxDelayMs: 500 },
        'GET',
        timing,
      ),
    ).rejects.toBeInstanceOf(HttpClientError);
    expect(sleepCalls).toEqual([]);
  });

  it('gives a zero-delay policy a zero bound, so a positive Retry-After is not honored', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      return Promise.reject(httpError(429, { 'Retry-After': '5' }));
    };
    // `0 * 2 ** 1024` is NaN — a NaN bound would honor EVERY Retry-After. The
    // zero-delay policy's largest schedule delay is 0, so none is.
    await expect(
      runWithRetry(fn, { limit: 1025, delayMs: 0, backoff: 'exponential' }, 'GET', timing),
    ).rejects.toBeInstanceOf(HttpClientError);
    expect(attempts).toEqual(1);
    expect(sleepCalls).toEqual([]);
  });

  it('lets an explicit maxRetryAfterMs win over the computed bound', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) {
        return Promise.reject(httpError(429, { 'Retry-After': '2' }));
      }
      return Promise.resolve('ok');
    };
    // The computed bound is 0 (zero delay), yet the explicit cap honors the
    // hint — the explicit value keeps winning, unchanged.
    const result = await runWithRetry(
      fn,
      { limit: 2, delayMs: 0, backoff: 'fixed', maxRetryAfterMs: 5000 },
      'GET',
      timing,
    );
    expect(result).toEqual('ok');
    expect(sleepCalls[0].ms).toEqual(2000);
  });

  it('honors Retry-After delta-seconds of 30 (30000ms)', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) {
        return Promise.reject(httpError(429, { 'Retry-After': '30' }));
      }
      return Promise.resolve('ok');
    };
    await runWithRetry(
      fn,
      { limit: 2, delayMs: 10, backoff: 'fixed', maxRetryAfterMs: 30000 },
      'GET',
      timing,
    );
    expect(sleepCalls[0].ms).toEqual(30000);
  });

  it('honors an HTTP-date Retry-After measured from the answer Date header', async () => {
    // Server time, not the local clock: the Date header anchors the wait, so
    // the delta is exact whatever the machine's clock reads.
    const dateHeader = new Date(1_800_000_000_000).toUTCString();
    const retryAfter = new Date(1_800_000_000_000 + 5_000).toUTCString();
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) {
        return Promise.reject(httpError(429, { 'Retry-After': retryAfter, Date: dateHeader }));
      }
      return Promise.resolve('ok');
    };
    await runWithRetry(
      fn,
      { limit: 2, delayMs: 10, backoff: 'fixed', maxRetryAfterMs: 5_000 },
      'GET',
      timing,
    );
    expect(sleepCalls[0].ms).toEqual(5000);
  });

  it('waits until an HTTP-date Retry-After by the system clock without a Date header', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const retryAfter = new Date(1_800_000_002_000).toUTCString();
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) return Promise.reject(httpError(429, { 'Retry-After': retryAfter }));
      return Promise.resolve('ok');
    };
    await runWithRetry(
      fn,
      { limit: 2, delayMs: 10, backoff: 'fixed', maxRetryAfterMs: 5_000 },
      'GET',
      timing,
    );
    expect(sleepCalls[0].ms).toBe(2_000);
  });

  it('clamps a past HTTP-date Retry-After to zero, with and without a Date header', async () => {
    const past = new Date(0).toUTCString();
    const future = new Date(Date.now() + 60_000).toUTCString();
    for (const headers of [{ 'Retry-After': past }, { 'Retry-After': past, Date: future }]) {
      const { timing, sleepCalls } = createTiming();
      let attempts = 0;
      const fn = () => {
        attempts++;
        if (attempts < 2) return Promise.reject(httpError(429, headers));
        return Promise.resolve('ok');
      };
      await runWithRetry(
        fn,
        { limit: 2, delayMs: 10, backoff: 'fixed', maxRetryAfterMs: 5_000 },
        'GET',
        timing,
      );
      expect(attempts).toEqual(2);
      expect(sleepCalls[0].ms).toEqual(0);
    }
  });

  it('surfaces an HTTP-date Retry-After beyond the cap without sleeping', async () => {
    const retryAfter = new Date(Date.now() + 60_000).toUTCString();
    const { timing, sleepCalls } = createTiming();
    const error = httpError(429, { 'Retry-After': retryAfter });
    await expect(
      runWithRetry(
        () => Promise.reject(error),
        { limit: 2, delayMs: 100, backoff: 'fixed', maxRetryAfterMs: 1_000 },
        'GET',
        timing,
      ),
    ).rejects.toBe(error);
    expect(sleepCalls).toEqual([]);
  });

  it('falls back to the system clock when the Date header is not a readable date', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const retryAfter = new Date(1_800_000_002_000).toUTCString();
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) {
        return Promise.reject(httpError(429, { 'Retry-After': retryAfter, Date: 'not a date' }));
      }
      return Promise.resolve('ok');
    };
    await runWithRetry(
      fn,
      { limit: 2, delayMs: 10, backoff: 'fixed', maxRetryAfterMs: 5_000 },
      'GET',
      timing,
    );
    expect(sleepCalls[0].ms).toBe(2_000);
  });

  it.each([
    ['a two-digit year', 'Sun, 06 Nov 94 08:49:37 GMT'],
    ['a non-GMT zone', 'Sun, 06 Nov 1994 08:49:37 UTC'],
    ['no weekday', '06 Nov 1994 08:49:37 GMT'],
    ['a one-digit day', 'Sun, 6 Nov 1994 08:49:37 GMT'],
    ['an impossible day', 'Sun, 32 Nov 1994 08:49:37 GMT'],
    ['a day the month does not have', 'Wed, 30 Feb 2050 08:49:37 GMT'],
    ['prose', 'tomorrow'],
  ])('keeps treating an unreadable date form (%s) as no hint', async (_name, value) => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) return Promise.reject(httpError(429, { 'Retry-After': value }));
      return Promise.resolve('ok');
    };
    await runWithRetry(fn, { limit: 2, delayMs: 42, backoff: 'fixed' }, 'GET', timing);
    expect(attempts).toEqual(2);
    expect(sleepCalls[0].ms).toEqual(42);
  });

  it('rejects fractional Retry-After (falls back to computed backoff)', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) {
        return Promise.reject(httpError(429, { 'Retry-After': '3.5' }));
      }
      return Promise.resolve('ok');
    };
    await runWithRetry(fn, { limit: 2, delayMs: 42, backoff: 'fixed' }, 'GET', timing);
    expect(sleepCalls[0].ms).toEqual(42);
  });

  for (const malformed of ['1e3', '+3', '0x10']) {
    it(`rejects non-decimal Retry-After ${malformed} (falls back to computed backoff)`, async () => {
      const { timing, sleepCalls } = createTiming();
      let attempts = 0;
      const fn = () => {
        attempts++;
        if (attempts < 2) {
          return Promise.reject(httpError(429, { 'Retry-After': malformed }));
        }
        return Promise.resolve('ok');
      };
      await runWithRetry(fn, { limit: 2, delayMs: 42, backoff: 'fixed' }, 'GET', timing);
      expect(attempts).toEqual(2);
      expect(sleepCalls[0].ms).toEqual(42);
    });
  }

  it('rejects empty Retry-After (falls back to computed backoff)', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) {
        return Promise.reject(httpError(429, { 'Retry-After': '' }));
      }
      return Promise.resolve('ok');
    };
    await runWithRetry(fn, { limit: 2, delayMs: 42, backoff: 'fixed' }, 'GET', timing);
    expect(sleepCalls[0].ms).toEqual(42);
  });

  it('does not retry when abort signal is fired', async () => {
    const { timing } = createTiming();
    const controller = new AbortController();
    const fn = () => {
      controller.abort();
      return Promise.reject(new Error('network'));
    };
    await expect(
      runWithRetry(
        fn,
        { limit: 3, delayMs: 10, backoff: 'fixed' },
        'GET',
        timing,
        controller.signal,
      ),
    ).rejects.toThrow('network');
  });

  it('propagates last error when all attempts exhausted', async () => {
    const { timing } = createTiming();
    const fn = () => Promise.reject(new Error('persistent failure'));
    await expect(
      runWithRetry(fn, { limit: 2, delayMs: 10, backoff: 'fixed' }, 'GET', timing),
    ).rejects.toThrow('persistent failure');
  });

  it('retries 408 status', async () => {
    const { timing } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) return Promise.reject(httpError(408));
      return Promise.resolve('ok');
    };
    await runWithRetry(fn, { limit: 2, delayMs: 10, backoff: 'fixed' }, 'GET', timing);
    expect(attempts).toEqual(2);
  });

  it('retries 425 status', async () => {
    const { timing } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) return Promise.reject(httpError(425));
      return Promise.resolve('ok');
    };
    await runWithRetry(fn, { limit: 2, delayMs: 10, backoff: 'fixed' }, 'GET', timing);
    expect(attempts).toEqual(2);
  });

  it('retries 429 status', async () => {
    const { timing } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 2) return Promise.reject(httpError(429));
      return Promise.resolve('ok');
    };
    await runWithRetry(fn, { limit: 2, delayMs: 10, backoff: 'fixed' }, 'GET', timing);
    expect(attempts).toEqual(2);
  });

  it('non-retryable 4xx (403) does not retry', async () => {
    const { timing } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      return Promise.reject(httpError(403));
    };
    await expect(
      runWithRetry(fn, { limit: 3, delayMs: 10, backoff: 'fixed' }, 'GET', timing),
    ).rejects.toBeInstanceOf(HttpClientError);
    expect(attempts).toEqual(1);
  });
});

describe('validateRetryPolicy — jitter, maxDelayMs and the overflow refusals', () => {
  it('accepts a policy without backoff and waits the fixed delay', async () => {
    expect(() => validateRetryPolicy({ limit: 3, delayMs: 10 })).not.toThrow();
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      if (attempts < 3) return Promise.reject(new Error('network'));
      return Promise.resolve('ok');
    };
    await runWithRetry(fn, { limit: 3, delayMs: 10 }, 'GET', timing);
    expect(attempts).toEqual(3);
    expect(sleepCalls).toEqual([{ ms: 10 }, { ms: 10 }]);
  });

  it('bounds the default Retry-After cap at the fixed delay without backoff', async () => {
    const { timing, sleepCalls } = createTiming();
    let attempts = 0;
    const fn = () => {
      attempts++;
      return Promise.reject(httpError(429, { 'Retry-After': '60' }));
    };
    // The schedule without backoff is fixed at `delayMs`, so a hint beyond it
    // surfaces instead of replacing the backoff.
    await expect(runWithRetry(fn, { limit: 3, delayMs: 30 }, 'GET', timing)).rejects.toBeInstanceOf(
      HttpClientError,
    );
    expect(attempts).toEqual(1);
    expect(sleepCalls).toEqual([]);
  });

  it('accepts in-range jitter and maxDelayMs values', () => {
    expect(() =>
      validateRetryPolicy({ limit: 3, delayMs: 10, backoff: 'exponential', jitter: 'none' }),
    ).not.toThrow();
    expect(() =>
      validateRetryPolicy({ limit: 3, delayMs: 10, backoff: 'exponential', jitter: 'full' }),
    ).not.toThrow();
    expect(() =>
      validateRetryPolicy({ limit: 3, delayMs: 10, backoff: 'fixed', maxDelayMs: 0 }),
    ).not.toThrow();
    expect(() =>
      validateRetryPolicy({ limit: 3, delayMs: 10, backoff: 'fixed', maxDelayMs: TIMER_MAX }),
    ).not.toThrow();
  });

  it('refuses an out-of-range maxDelayMs', () => {
    for (const maxDelayMs of [-1, NaN, Infinity, TIMER_MAX + 1]) {
      expect(() =>
        validateRetryPolicy({ limit: 3, delayMs: 10, backoff: 'fixed', maxDelayMs }),
      ).toThrow(/maxDelayMs/);
    }
  });

  it.each(['linear', null])('rejects invalid backoff %s with RangeError', (backoff) => {
    const validate = () =>
      validateRetryPolicy({ limit: 3, delayMs: 10, backoff: backoff as never });
    expect(validate).toThrow(RangeError);
    expect(validate).toThrow("retry.backoff must be 'fixed' or 'exponential'");
  });

  it('refuses an unknown jitter', () => {
    // The union type cannot express a JavaScript caller's wrong value.
    expect(() =>
      validateRetryPolicy({ limit: 3, delayMs: 10, backoff: 'fixed', jitter: 'half' as never }),
    ).toThrow(/jitter/);
  });

  it('skips the exponential-overflow refusals when maxDelayMs caps the schedule', () => {
    // Uncapped this policy overflows (100 * 2^39); the cap bounds every wait,
    // so the overflow refusals no longer apply.
    expect(() =>
      validateRetryPolicy({ limit: 40, delayMs: 100, backoff: 'exponential', maxDelayMs: 500 }),
    ).not.toThrow();
    expect(() => validateRetryPolicy({ limit: 40, delayMs: 100, backoff: 'exponential' })).toThrow(
      /exponential backoff exceeds the maximum timer delay/,
    );
  });

  it('still refuses a finite exponential overflow without maxDelayMs', () => {
    // 100 * 2^32 is finite but past the timer maximum.
    expect(() => validateRetryPolicy({ limit: 33, delayMs: 100, backoff: 'exponential' })).toThrow(
      /exponential backoff exceeds the maximum timer delay/,
    );
  });

  it('still refuses a non-finite exponential schedule without maxDelayMs', () => {
    // 1 * 2^1024 is Infinity.
    expect(() => validateRetryPolicy({ limit: 1025, delayMs: 1, backoff: 'exponential' })).toThrow(
      /exponential backoff must remain finite/,
    );
  });
});

describe('validateRetryPolicy — inherited retry policy fields', () => {
  class GetterPolicy {
    get limit(): number {
      return 3;
    }
    get delayMs(): number {
      return 10;
    }
    get backoff(): 'fixed' {
      return 'fixed';
    }
  }

  async function count503Attempts(policy: ClientRetryPolicy): Promise<number> {
    const { timing } = createTiming();
    let attempts = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: () => {
        attempts++;
        return Promise.resolve(
          new Response('', { status: 503, statusText: 'Service Unavailable' }),
        );
      },
      retry: policy,
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');
    return attempts;
  }

  it('keeps fields behind getters and retries a 503 three times', async () => {
    const policy: ClientRetryPolicy = new GetterPolicy();
    expect(validateRetryPolicy(policy)).toEqual({ limit: 3, delayMs: 10, backoff: 'fixed' });
    expect(Object.isFrozen(validateRetryPolicy(policy))).toBe(true);
    expect(await count503Attempts(policy)).toEqual(3);
  });

  it('keeps fields inherited through Object.create and retries a 503 three times', async () => {
    const policy: ClientRetryPolicy = Object.create({
      limit: 3,
      delayMs: 10,
      backoff: 'fixed',
    }) as ClientRetryPolicy;
    expect(validateRetryPolicy(policy)).toEqual({ limit: 3, delayMs: 10, backoff: 'fixed' });
    expect(await count503Attempts(policy)).toEqual(3);
  });

  it('keeps fields of a plain object and retries a 503 three times', async () => {
    const policy: ClientRetryPolicy = { limit: 3, delayMs: 10, backoff: 'fixed' };
    expect(validateRetryPolicy(policy)).toEqual({ limit: 3, delayMs: 10, backoff: 'fixed' });
    expect(await count503Attempts(policy)).toEqual(3);
  });
});
