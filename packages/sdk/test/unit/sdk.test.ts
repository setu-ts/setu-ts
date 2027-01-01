/**
 * Tests for `createClient()` factory.
 *
 * Covers defaults, injected timing, and validation errors.
 */

import { describe, expect, it } from 'vitest';
import { createClient } from '../../src/sdk.ts';
import { HttpClientError } from '../../src/errors.ts';
import type { ClientRetryPolicy, IClientTiming } from '../../src/http/contracts.ts';

const fakeTiming: IClientTiming = { now: () => 0, sleep: () => Promise.resolve() };

describe('createClient', () => {
  it('creates a client with required baseUrl', () => {
    const client = createClient({ baseUrl: 'https://api.example.com' });
    expect(typeof client.request).toEqual('function');
  });

  it('uses injected timing for retry backoff', async () => {
    // Asserting `typeof client.request === 'function'` proves nothing about
    // wiring — it is true whether or not the seam was passed through. Drive the
    // seam instead and observe the recorded sleeps.
    const sleeps: number[] = [];
    const timing: IClientTiming = {
      now: () => 0,
      sleep: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    };
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timing,
      // Jitter pinned to `'none'` so the recorded sleeps assert the seam
      // wiring exactly; the default full-jitter schedule has its own tests in
      // `retry-strategy.test.ts`.
      retry: { limit: 3, delayMs: 25, backoff: 'exponential', jitter: 'none' },
      fetch: () => Promise.resolve(new Response('', { status: 503 })),
    });

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(HttpClientError);
    expect(sleeps).toEqual([25, 50]);
  });

  it('defaults timing to a working implementation when omitted', async () => {
    // The regression this guards: `HttpClient` used to read `options.timing!`, so
    // if `createClient` stopped supplying the default, retry threw
    // `TypeError: Cannot read properties of undefined (reading 'sleep')` instead
    // of retrying. Nothing in the suite exercised that path.
    let attempts = 0;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      retry: { limit: 2, delayMs: 1, backoff: 'fixed' },
      fetch: () => {
        attempts++;
        return Promise.resolve(new Response('', { status: 503 }));
      },
    });

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(HttpClientError);
    // Two attempts means the default timing's `sleep` really ran between them.
    expect(attempts).toEqual(2);
  });

  it('applies default headers and the injected fetch', async () => {
    let seenAuth: string | null = null;
    let seenUrl = '';
    const client = createClient({
      baseUrl: 'https://api.example.com/v1/',
      headers: { Authorization: 'Bearer configured' },
      timing: fakeTiming,
      fetch: (input, init) => {
        seenUrl = String(input);
        seenAuth = new Headers(init?.headers).get('authorization');
        return Promise.resolve(
          new Response('{"ok":true}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      },
    });

    const res = await client.request<{ ok: boolean }>({ method: 'GET', path: 'users' });
    expect(seenAuth).toBe('Bearer configured');
    expect(seenUrl).toBe('https://api.example.com/v1/users');
    expect(res.data).toEqual({ ok: true });
  });

  it('honors a configured rate limit through the factory', async () => {
    const sleeps: number[] = [];
    let clock = 0;
    const timing: IClientTiming = {
      now: () => clock,
      sleep: (ms: number) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    };
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timing,
      rateLimit: { maxRequests: 1, windowMs: 1000 },
      fetch: () =>
        Promise.resolve(
          new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
        ),
    });

    await client.request({ method: 'GET', path: 'a' });
    await client.request({ method: 'GET', path: 'b' });
    // The second request waited out the window rather than going straight through.
    expect(sleeps).toEqual([1000]);
  });

  for (const limit of [Number.NaN, Infinity, -Infinity, 0, -1, 1.5, '2']) {
    it(`rejects invalid retry.limit ${String(limit)}`, () => {
      expect(() =>
        createClient({
          baseUrl: 'https://api.example.com',
          retry: { limit, delayMs: 100, backoff: 'fixed' } as unknown as ClientRetryPolicy,
        }),
      ).toThrow('retry.limit must be a positive safe integer');
    });
  }

  for (const delay of [Number.NaN, Infinity, -Infinity, -1, '100']) {
    it(`rejects invalid retry.delayMs ${String(delay)}`, () => {
      expect(() =>
        createClient({
          baseUrl: 'https://api.example.com',
          retry: { limit: 2, delayMs: delay, backoff: 'fixed' } as unknown as ClientRetryPolicy,
        }),
      ).toThrow('retry.delayMs must be a finite non-negative number');
    });
  }

  it('accepts zero and fractional retry delays', () => {
    for (const delay of [0, 0.5]) {
      const client = createClient({
        baseUrl: 'https://api.example.com',
        retry: { limit: 2, delayMs: delay, backoff: 'fixed' },
      });
      expect(typeof client.request).toEqual('function');
    }
  });

  it('accepts the maximum portable timer delay', () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      retry: { limit: 2, delayMs: 2_147_483_647, backoff: 'fixed' },
    });
    expect(typeof client.request).toEqual('function');
  });

  it('rejects a retry delay above the portable timer maximum', () => {
    expect(() =>
      createClient({
        baseUrl: 'https://api.example.com',
        retry: { limit: 2, delayMs: 2_147_483_648, backoff: 'fixed' },
      }),
    ).toThrow('retry.delayMs exceeds the maximum timer delay');
  });

  it('rejects an exponential policy whose derived maximum overflows', () => {
    expect(() =>
      createClient({
        baseUrl: 'https://api.example.com',
        retry: { limit: 1024, delayMs: 2, backoff: 'exponential' },
      }),
    ).toThrow('retry exponential backoff must remain finite');
  });

  it('rejects a finite exponential maximum above the portable timer maximum', () => {
    expect(() =>
      createClient({
        baseUrl: 'https://api.example.com',
        retry: { limit: 3, delayMs: 1_000_000_000, backoff: 'exponential' },
      }),
    ).toThrow('retry exponential backoff exceeds the maximum timer delay');
  });

  it('throws the shared RangeError when circuitBreaker.threshold < 1', () => {
    expect(() =>
      createClient({
        baseUrl: 'https://api.example.com',
        circuitBreaker: { threshold: 0, windowMs: 30_000, resetTimeoutMs: 10_000 },
      }),
    ).toThrow(
      new RangeError('circuitBreaker.threshold must be a positive safe integer; received 0'),
    );
  });

  it('accepts a rate circuitBreaker policy', () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      circuitBreaker: {
        failureRateThreshold: 50,
        minimumCalls: 10,
        windowMs: 30_000,
        resetTimeoutMs: 10_000,
      },
    });
    expect(typeof client.request).toBe('function');
  });

  it('throws when rateLimit.maxRequests < 1', () => {
    expect(() =>
      createClient({
        baseUrl: 'https://api.example.com',
        rateLimit: { maxRequests: 0, windowMs: 10_000 },
      }),
    ).toThrow(/rateLimit\.maxRequests.*at least 1/);
  });

  it('throws when rateLimit.windowMs <= 0', () => {
    expect(() =>
      createClient({
        baseUrl: 'https://api.example.com',
        rateLimit: { maxRequests: 5, windowMs: 0 },
      }),
    ).toThrow(/rateLimit\.windowMs.*at least 1/);
  });

  it('accepts valid retry policy', () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      retry: { limit: 3, delayMs: 100, backoff: 'exponential' },
    });
    expect(typeof client.request).toEqual('function');
  });

  it('accepts valid circuit breaker policy', () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      circuitBreaker: { threshold: 5, windowMs: 30_000, resetTimeoutMs: 10_000 },
    });
    expect(typeof client.request).toEqual('function');
  });

  it('accepts valid rate limit policy', () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      rateLimit: { maxRequests: 10, windowMs: 60_000 },
    });
    expect(typeof client.request).toEqual('function');
  });
});
