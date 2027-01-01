/**
 * Integration test for HTTP client resilience composition.
 *
 * Verifies that retry + circuit breaker + rate limiter work correctly
 * together against a fake fetch and fake timing.
 */

import { describe, expect, it } from 'vitest';
import { HttpClient } from '../../src/http/http-client.ts';
import { ClientCircuitOpenError, HttpClientError } from '../../src/errors.ts';
import type { ClientRetryPolicy, IClientTiming } from '../../src/http/contracts.ts';
import { createClient } from '../../src/sdk.ts';

function createTiming(): { timing: IClientTiming; timeNow: number; sleepDelays: number[] } {
  let timeNow = 0;
  const sleepDelays: number[] = [];
  const timing: IClientTiming = {
    now: () => timeNow,
    sleep: (ms: number) => {
      sleepDelays.push(ms);
      return Promise.resolve();
    },
  };
  return {
    timing,
    get timeNow() {
      return timeNow;
    },
    set timeNow(v: number) {
      timeNow = v;
    },
    sleepDelays,
  };
}

describe('client resilience composition', () => {
  it('retry-then-success scenario', async () => {
    const { timing } = createTiming();
    let attempts = 0;
    const fetchImpl = () => {
      attempts++;
      if (attempts < 3) {
        return Promise.resolve(
          new Response('', { status: 503, statusText: 'Service Unavailable' }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };

    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: fetchImpl,
      retry: { limit: 3, delayMs: 10, backoff: 'fixed' },
    });

    const resp = await client.request({ method: 'GET', path: 'x' });
    expect(resp.data).toEqual({ ok: true });
    expect(attempts).toEqual(3);
  });

  it('circuit opens after transient failures exhaust retries', async () => {
    const { timing } = createTiming();
    const fetchImpl = () =>
      Promise.resolve(new Response('', { status: 503, statusText: 'Service Unavailable' }));

    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: fetchImpl,
      retry: { limit: 2, delayMs: 10, backoff: 'fixed' },
      circuitBreaker: { threshold: 2, windowMs: 10_000, resetTimeoutMs: 5000 },
    });

    // First request: retries twice, then throws HttpClientError. Counts as 1 failure for breaker.
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');

    // Second request: retries twice, then throws. Counts as 2nd failure — breaker trips.
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');

    // Third request: breaker is open — should throw ClientCircuitOpenError before fetching.
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      ClientCircuitOpenError,
    );
  });

  it('HttpClientError (user error) does not trip breaker', async () => {
    const { timing } = createTiming();
    const fetchImpl = () =>
      Promise.resolve(
        new Response(JSON.stringify({ detail: 'bad input' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: fetchImpl,
      circuitBreaker: { threshold: 2, windowMs: 10_000, resetTimeoutMs: 5000 },
    });

    // Multiple 400s should not trip breaker (isFailure returns false for HttpClientError).
    await expect(client.request({ method: 'POST', path: 'x' })).rejects.toThrow(HttpClientError);
    await expect(client.request({ method: 'POST', path: 'x' })).rejects.toThrow(HttpClientError);
    await expect(client.request({ method: 'POST', path: 'x' })).rejects.toThrow(HttpClientError);

    // Should still work — breaker never tripped.
    await expect(client.request({ method: 'POST', path: 'x' })).rejects.toThrow(HttpClientError);
  });

  it('trips the breaker for the client origin and then fails fast without fetching', async () => {
    // This test used to be named "per-origin isolation — one origin open does not
    // affect another" and dispatched a fake fetch on the request URL. That branch
    // was unreachable: `baseUrl` is fixed, every `path` must be relative, and `..`
    // traversal cannot change origin, so ONE client only ever reaches ONE origin.
    // Cross-origin isolation is therefore not demonstrable through the public
    // surface — the honest claim is fail-fast for this client's own origin, and
    // the assertion below is that `fetch` stops being called.
    const { timing } = createTiming();
    let fetchCount = 0;
    const fetchImpl = () => {
      fetchCount++;
      return Promise.resolve(new Response('', { status: 503, statusText: 'Service Unavailable' }));
    };

    const client = new HttpClient({
      baseUrl: 'https://origin-a.example.com',
      timing,
      fetch: fetchImpl,
      retry: { limit: 1, delayMs: 10, backoff: 'fixed' },
      circuitBreaker: { threshold: 1, windowMs: 10_000, resetTimeoutMs: 5000 },
    });

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');
    expect(fetchCount).toEqual(1);

    // Open circuit: rejects BEFORE the transport, so the count does not move.
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      ClientCircuitOpenError,
    );
    expect(fetchCount).toEqual(1);
  });

  it('separate clients keep independent breaker state', async () => {
    // The closest honest analogue of per-origin isolation that the public surface
    // permits: two clients, two origins, independent breakers.
    const { timing } = createTiming();
    const down = new HttpClient({
      baseUrl: 'https://origin-a.example.com',
      timing,
      fetch: () =>
        Promise.resolve(new Response('', { status: 503, statusText: 'Service Unavailable' })),
      circuitBreaker: { threshold: 1, windowMs: 10_000, resetTimeoutMs: 5000 },
    });
    const healthy = new HttpClient({
      baseUrl: 'https://origin-b.example.com',
      timing,
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      circuitBreaker: { threshold: 1, windowMs: 10_000, resetTimeoutMs: 5000 },
    });

    await expect(down.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');
    await expect(down.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      ClientCircuitOpenError,
    );

    // The other client is unaffected.
    const res = await healthy.request<{ ok: boolean }>({ method: 'GET', path: 'x' });
    expect(res.data).toEqual({ ok: true });
  });

  it('non-retryable 4xx on GET is NOT retried (exactly 1 fetch)', async () => {
    const { timing, sleepDelays } = createTiming();
    let fetchCount = 0;
    const fetchImpl = () => {
      fetchCount++;
      return Promise.resolve(
        new Response(JSON.stringify({ detail: 'bad request' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };

    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: fetchImpl,
      retry: { limit: 3, delayMs: 10, backoff: 'fixed' },
    });

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(HttpClientError);
    expect(fetchCount).toEqual(1);
    expect(sleepDelays).toEqual([]);
  });

  it('429 with Retry-After delta-seconds honors the delay', async () => {
    const { timing, sleepDelays } = createTiming();
    let attempts = 0;
    const fetchImpl = () => {
      attempts++;
      if (attempts < 2) {
        return Promise.resolve(
          new Response('', {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'Retry-After': '30' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };

    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: fetchImpl,
      retry: {
        limit: 3,
        delayMs: 10,
        backoff: 'fixed',
        maxRetryAfterMs: 30_000,
      },
    });

    const resp = await client.request({ method: 'GET', path: 'x' });
    expect(resp.data).toEqual({ ok: true });
    expect(attempts).toEqual(2);
    // Retry-After: 30 → 30000ms, overrides the base delay of 10.
    expect(sleepDelays).toEqual([30000]);
  });

  it('surfaces an over-cap Retry-After response without sleeping or retrying', async () => {
    const { timing, sleepDelays } = createTiming();
    let attempts = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: () => {
        attempts++;
        return Promise.resolve(
          new Response('', {
            status: 429,
            headers: { 'Retry-After': '60' },
          }),
        );
      },
      retry: { limit: 2, delayMs: 100, backoff: 'exponential' },
    });

    try {
      await client.request({ method: 'GET', path: 'x' });
      throw new Error('expected the 429 to surface');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpClientError);
      expect((error as HttpClientError).status).toBe(429);
      expect((error as HttpClientError).headers.get('retry-after')).toBe('60');
    }
    expect(attempts).toBe(1);
    expect(sleepDelays).toEqual([]);
  });

  it('refuses an invalid retry policy on direct construction', () => {
    const { timing } = createTiming();
    const build = (retry: ClientRetryPolicy) => () =>
      new HttpClient({ baseUrl: 'https://api.example.com', timing, fetch, retry });

    expect(build({ limit: 0, delayMs: 10, backoff: 'fixed' })).toThrow(
      'retry.limit must be a positive safe integer',
    );
    expect(build({ limit: 1, delayMs: 2_147_483_648, backoff: 'fixed' })).toThrow(
      'retry.delayMs exceeds the maximum timer delay',
    );
    expect(build({ limit: 1, delayMs: 10, backoff: 'fixed', maxRetryAfterMs: Infinity })).toThrow(
      'retry.maxRetryAfterMs must be a finite non-negative number',
    );
  });

  it('keeps the validated cap when the caller mutates its retry object later', async () => {
    const { timing, sleepDelays } = createTiming();
    let attempts = 0;
    const retry = { limit: 2, delayMs: 10, backoff: 'fixed' as const, maxRetryAfterMs: 1_000 };
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: () => {
        attempts++;
        return Promise.resolve(new Response('', { status: 429, headers: { 'Retry-After': '60' } }));
      },
      retry,
    });

    // Raising the cap after construction must not let the 60 s hint through.
    retry.maxRetryAfterMs = 120_000;

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(HttpClientError);
    expect(attempts).toBe(1);
    expect(sleepDelays).toEqual([]);
  });

  it('trips a rate breaker through createClient and then fails fast without fetching', async () => {
    const { timing } = createTiming();
    let fetchCount = 0;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: () => {
        fetchCount++;
        const status = fetchCount % 2 === 0 ? 503 : 200;
        return Promise.resolve(new Response('{}', { status }));
      },
      circuitBreaker: {
        failureRateThreshold: 50,
        minimumCalls: 4,
        windowMs: 10_000,
        resetTimeoutMs: 5000,
      },
    });

    await client.request({ method: 'GET', path: 'x' });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');
    await client.request({ method: 'GET', path: 'x' });
    // Fourth call: four calls in the window, two failed — 50 % trips.
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');
    expect(fetchCount).toBe(4);

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      ClientCircuitOpenError,
    );
    expect(fetchCount).toBe(4);
  });

  it('refuses an invalid circuit-breaker policy on direct construction', () => {
    const { timing } = createTiming();
    expect(
      () =>
        new HttpClient({
          baseUrl: 'https://api.example.com',
          timing,
          fetch,
          circuitBreaker: {
            failureRateThreshold: 50,
            minimumCalls: 0,
            windowMs: 1000,
            resetTimeoutMs: 0,
          },
        }),
    ).toThrow(
      new RangeError('circuitBreaker.minimumCalls must be a positive safe integer; received 0'),
    );
  });

  it('keeps the validated breaker policy when the caller mutates it later', async () => {
    const { timing } = createTiming();
    let fetchCount = 0;
    const policy = { threshold: 1, windowMs: 10_000, resetTimeoutMs: 5000 };
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: () => {
        fetchCount++;
        return Promise.resolve(new Response('', { status: 503 }));
      },
      circuitBreaker: policy,
    });

    // Raised before the first request builds the origin's breaker: the copy
    // taken at construction still trips on one failure.
    policy.threshold = 100;

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      ClientCircuitOpenError,
    );
    expect(fetchCount).toBe(1);
  });

  it('takes a policy whose fields are inherited and keeps it for every request', async () => {
    const { timing } = createTiming();
    let fetchCount = 0;
    const policy = Object.create({ threshold: 1, windowMs: 10_000, resetTimeoutMs: 5000 }) as {
      threshold: number;
      windowMs: number;
      resetTimeoutMs: number;
    };
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timing,
      fetch: () => {
        fetchCount++;
        return Promise.resolve(new Response('', { status: 503 }));
      },
      circuitBreaker: policy,
    });

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      ClientCircuitOpenError,
    );
    expect(fetchCount).toBe(1);
  });

  it.each([null, false, 0, ''])(
    'treats a falsy circuitBreaker (%j) from JavaScript as no breaker',
    async (value) => {
      const { timing } = createTiming();
      let fetchCount = 0;
      const client = createClient({
        baseUrl: 'https://api.example.com',
        timing,
        fetch: () => {
          fetchCount++;
          return Promise.resolve(new Response('', { status: 503 }));
        },
        circuitBreaker: value as unknown as {
          threshold: number;
          windowMs: number;
          resetTimeoutMs: number;
        },
      });
      for (let i = 0; i < 3; i++) {
        await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('503');
      }
      expect(fetchCount).toBe(3);
    },
  );
});
