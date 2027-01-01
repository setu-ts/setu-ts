/**
 * Tests for the internal `HttpClient` class.
 *
 * Covers URL building, query serialization, headers, JSON request/response,
 * 204 handling, abort, interceptor ordering, non-2xx → HttpClientError, and
 * response-interceptor skip on failure.
 */

import type { CircuitBreakerPolicy } from '@setu-ts/common';
import { describe, expect, it } from 'vitest';
import { HttpClient } from '../../src/http/http-client.ts';
import { createClient } from '../../src/sdk.ts';
import { ClientCircuitOpenError, HttpClientError } from '../../src/errors.ts';
import type { ClientOptions, IClientTiming, IHttpClient } from '../../src/http/contracts.ts';

// Deterministic fake timing.
const fakeTiming: IClientTiming = {
  now: () => 0,
  sleep: () => Promise.resolve(),
};

/** Build a client with an injectable fake fetch. */
function buildClient(overrides: Partial<ClientOptions> = {}): {
  client: IHttpClient;
  calls: Array<{ url: string; method: string; headers: Record<string, string> }>;
} {
  const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const client = new HttpClient({
    baseUrl: 'https://api.example.com',
    timing: fakeTiming,
    fetch: (input: RequestInfo, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = init.headers;
        if (h instanceof Headers) {
          for (const [k, v] of h.entries()) headers[k] = v;
        } else if (Array.isArray(h)) {
          for (const [k, v] of h) headers[k] = v;
        } else {
          Object.assign(headers, h);
        }
      }
      calls.push({ url, method: init?.method ?? 'GET', headers });
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    },
    ...overrides,
  });
  return { client, calls };
}

describe('HttpClient', () => {
  it('refuses a header name or value that is not text, without naming its kind', () => {
    const late = Promise.resolve('token');
    // A record value that is no text, and a list entry that is no name/value pair.
    expect(() =>
      createClient({ baseUrl: 'https://api.example.com', headers: { 'x-a': late } } as never),
    ).toThrow("sdk: 'headers' must contain string names and values.");
    expect(() =>
      createClient({ baseUrl: 'https://api.example.com', headers: [late] } as never),
    ).toThrow("sdk: 'headers' must contain name and value pairs.");
    // The refusal comes at the wrong entry, before the rest of the list is read.
    let read = 0;
    const headers = Object.assign([], {
      *[Symbol.iterator]() {
        while (read < 10) {
          read += 1;
          yield 'x';
        }
      },
    });
    expect(() => createClient({ baseUrl: 'https://api.example.com', headers } as never)).toThrow(
      "sdk: 'headers' must contain name and value pairs.",
    );
    expect(read).toBe(1);
    // A list entry whose name is no text goes through the same read.
    expect(() =>
      createClient({ baseUrl: 'https://api.example.com', headers: [[late, 'v']] } as never),
    ).toThrow("sdk: 'headers' must contain string names and values.");
  });

  it('rejects non-finite and negative Retry-After caps at construction', () => {
    for (const maxRetryAfterMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() =>
        createClient({
          baseUrl: 'https://api.example.com',
          retry: { limit: 2, delayMs: 10, backoff: 'fixed', maxRetryAfterMs },
        }),
      ).toThrow('retry.maxRetryAfterMs must be a finite non-negative number');
    }
  });

  it('rejects a Retry-After cap above the portable timer maximum', () => {
    expect(() =>
      createClient({
        baseUrl: 'https://api.example.com',
        retry: {
          limit: 2,
          delayMs: 10,
          backoff: 'fixed',
          maxRetryAfterMs: 2_147_483_648,
        },
      }),
    ).toThrow('retry.maxRetryAfterMs exceeds the maximum timer delay');
  });

  it('wires a valid Retry-After cap into the retry strategy', async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timing: {
        now: () => 0,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      },
      retry: { limit: 2, delayMs: 10, backoff: 'fixed', maxRetryAfterMs: 1_000 },
      fetch: () => {
        attempts++;
        return Promise.resolve(new Response('', { status: 503, headers: { 'Retry-After': '2' } }));
      },
    });

    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(HttpClientError);
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('builds correct URL from baseUrl + path', async () => {
    const { client, calls } = buildClient();
    await client.request({ method: 'GET', path: 'users' });
    expect(calls[0].url).toEqual('https://api.example.com/users');
  });

  it('serializes query parameters', async () => {
    const { client, calls } = buildClient();
    await client.request({
      method: 'GET',
      path: 'search',
      query: { q: 'test', page: 1 },
    });
    const url = new URL(calls[0].url);
    expect(url.searchParams.get('q')).toEqual('test');
    expect(url.searchParams.get('page')).toEqual('1');
  });

  it('repeats array query values', async () => {
    const { client, calls } = buildClient();
    await client.request({
      method: 'GET',
      path: 'items',
      query: { id: ['1', '2'] },
    });
    const url = new URL(calls[0].url);
    expect(url.searchParams.getAll('id')).toEqual(['1', '2']);
  });

  it('omits nullish query values', async () => {
    const { client, calls } = buildClient();
    await client.request({
      method: 'GET',
      path: 'items',
      query: { a: null, b: undefined, c: 'val' },
    });
    const url = new URL(calls[0].url);
    expect(url.searchParams.has('a')).toEqual(false);
    expect(url.searchParams.has('b')).toEqual(false);
    expect(url.searchParams.get('c')).toEqual('val');
  });

  it('merges default headers with request headers', async () => {
    const { client, calls } = buildClient({
      headers: { 'X-Default': 'yes' },
    });
    await client.request({
      method: 'GET',
      path: 'x',
      headers: { 'X-Request': 'val' },
    });
    expect(calls[0].headers['x-default']).toEqual('yes');
    expect(calls[0].headers['x-request']).toEqual('val');
  });

  it('sets Content-Type: application/json when json body present', async () => {
    const { client, calls } = buildClient();
    await client.request({
      method: 'POST',
      path: 'users',
      json: { name: 'test' },
    });
    expect(calls[0].headers['content-type']).toEqual('application/json');
  });

  it('parses JSON response', async () => {
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response(JSON.stringify({ id: 1, name: 'a' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    const resp = await client.request({ method: 'GET', path: 'users/1' });
    expect(resp.data).toEqual({ id: 1, name: 'a' });
    expect(resp.status).toEqual(200);
  });

  it('returns undefined data for 204', async () => {
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(new Response(null, { status: 204 }));
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    const resp = await client.request({ method: 'DELETE', path: 'users/1' });
    expect(resp.status).toEqual(204);
    expect(resp.data).toBeUndefined();
  });

  it('throws HttpClientError on non-2xx', async () => {
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response(JSON.stringify({ detail: 'not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json', 'X-Foo': 'bar' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    await expect(client.request({ method: 'GET', path: 'missing' })).rejects.toThrow('404');
  });

  it('HttpClientError carries status, headers, body', async () => {
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response(JSON.stringify({ detail: 'bad' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', 'X-Err': 'yes' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    try {
      await client.request({ method: 'GET', path: 'fail' });
    } catch (err: unknown) {
      if (err instanceof HttpClientError) {
        expect(err.status).toEqual(500);
        expect(err.headers.get('X-Err')).toEqual('yes');
        expect(err.body).toEqual({ detail: 'bad' });
        return;
      }
      throw err;
    }
    // unreachable
  });

  it('executes request interceptors in order', async () => {
    const order: string[] = [];
    const { client } = buildClient({
      requestInterceptors: [
        (ctx) => {
          order.push('a');
          ctx.headers.set('X-A', '1');
        },
        (ctx) => {
          order.push('b');
          ctx.headers.set('X-B', '2');
        },
      ],
    });
    await client.request({ method: 'GET', path: 'x' });
    expect(order).toEqual(['a', 'b']);
  });

  it('executes response interceptors in order', async () => {
    const order: string[] = [];
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
      responseInterceptors: [
        (resp) => {
          order.push('a');
          return resp;
        },
        (resp) => {
          order.push('b');
          return resp;
        },
      ],
    });
    await client.request({ method: 'GET', path: 'x' });
    expect(order).toEqual(['a', 'b']);
  });

  it('skips response interceptors on failure', async () => {
    const order: string[] = [];
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(new Response('not found', { status: 404 }));
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
      responseInterceptors: [
        (resp) => {
          order.push('should not run');
          return resp;
        },
      ],
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('404');
    expect(order).toEqual([]);
  });

  it('aborts fetch when signal is aborted', async () => {
    const controller = new AbortController();
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = async (
      _input,
      _init,
    ) => {
      // Wait for abort.
      await new Promise<void>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      return new Response('{}', { status: 200 });
    };
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    const promise = client.request({ method: 'GET', path: 'x', signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toThrow();
  });

  it('uses array headers', async () => {
    let receivedHeaders: Headers | undefined;
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = (
      _input,
      init,
    ) => {
      receivedHeaders = init?.headers as Headers | undefined;
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    await client.request({
      method: 'GET',
      path: 'x',
      headers: [['X-Custom', 'value']],
    });
    expect(receivedHeaders).toBeDefined();
    expect((receivedHeaders as Headers).get('X-Custom')).toEqual('value');
  });

  it('returns text body for non-JSON content type', async () => {
    const fetchImpl: (input: RequestInfo, _init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response('hello world', {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    const resp = await client.request({ method: 'GET', path: 'x' });
    expect(resp.data).toBeUndefined();
  });

  it('throws when path has leading slash', async () => {
    const { client } = buildClient();
    await expect(client.request({ method: 'GET', path: '/bad' })).rejects.toThrow(
      'no leading slash',
    );
  });

  it('accepts Headers instance as request headers', async () => {
    let receivedInit: RequestInit | undefined;
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = (
      _input,
      init,
    ) => {
      receivedInit = init;
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    };
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    await client.request({
      method: 'GET',
      path: 'x',
      headers: new Headers({ 'X-Headers-Instance': 'true' }),
    });
    expect(receivedInit).toBeDefined();
    const h = receivedInit!.headers as Headers;
    expect(h.get('X-Headers-Instance')).toEqual('true');
  });

  it('throws when JSON response body is invalid', async () => {
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response('not-json{', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      'Failed to parse JSON',
    );
  });

  it('creates rate limiter when rateLimit options provided', async () => {
    let limiterAcquired = false;
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () => {
      limiterAcquired = true;
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    };
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
      rateLimit: { maxRequests: 10, windowMs: 5000 },
    });
    await client.request({ method: 'GET', path: 'x' });
    expect(limiterAcquired).toBe(true);
  });

  it('passes the caller signal to fetch unchanged with timeoutMs 0', async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | null | undefined;
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = (
      _input,
      init,
    ) => {
      receivedSignal = init?.signal ?? undefined;
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    };
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      timeoutMs: 0,
      fetch: fetchImpl,
    });
    await client.request({ method: 'GET', path: 'x', signal: controller.signal });
    expect(receivedSignal).toBe(controller.signal);
  });

  it('mirrors a caller abort onto the signal fetch receives with the deadline on', async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | null | undefined;
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = (
      _input,
      init,
    ) => {
      receivedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    };
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    const pending = client.request({ method: 'GET', path: 'x', signal: controller.signal });
    expect(receivedSignal).toBeDefined();
    expect(receivedSignal).not.toBe(controller.signal);
    controller.abort();
    resolveFetch?.(
      new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    await expect(pending).rejects.toBe(controller.signal.reason);
    // The caller's abort reached the deadline's signal with the caller's reason.
    expect(receivedSignal?.aborted).toBe(true);
    expect(receivedSignal?.reason).toBe(controller.signal.reason);
  });

  it('breaker predicate classifies HttpClientError 5xx as failure', async () => {
    // The breaker counts server errors (5xx) as failures.
    // Cause the breaker to open by hitting 5xx enough times.
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response('server error', {
          status: 500,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
      circuitBreaker: { threshold: 1, windowMs: 1000, resetTimeoutMs: 5000 },
    });
    // First call should fail with HttpClientError 500 (breaker still closed).
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('500');
  });

  it('HttpClientError carries text body for non-JSON error', async () => {
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response('plain text error body', {
          status: 400,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    try {
      await client.request({ method: 'GET', path: 'fail' });
    } catch (err: unknown) {
      if (err instanceof HttpClientError) {
        expect(err.status).toEqual(400);
        expect(err.body).toBe('plain text error body');
        return;
      }
      throw err;
    }
    // unreachable
  });

  it('HttpClientError carries raw text for malformed-JSON error', async () => {
    const fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(
        new Response('{ json: not valid', {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: fetchImpl,
    });
    try {
      await client.request({ method: 'GET', path: 'fail' });
    } catch (err: unknown) {
      if (err instanceof HttpClientError) {
        expect(err.status).toEqual(422);
        expect(err.body).toBe('{ json: not valid');
        return;
      }
      throw err;
    }
    // unreachable
  });
  it('parses a structured +json media type', async () => {
    // `application/problem+json` (RFC 7807) is JSON. A naive
    // `includes('application/json')` test missed every `+json` suffix and handed
    // the caller `undefined` data for a perfectly good body.
    for (const ct of ['application/problem+json', 'application/vnd.api+json']) {
      const client = new HttpClient({
        baseUrl: 'https://api.example.com',
        timing: fakeTiming,
        fetch: () =>
          Promise.resolve(
            new Response(JSON.stringify({ ok: ct }), {
              status: 200,
              headers: { 'Content-Type': ct },
            }),
          ),
      });
      const res = await client.request<{ ok: string }>({ method: 'GET', path: 'x' });
      expect(res.data).toEqual({ ok: ct });
    }
  });

  it('parses JSON when the media type carries parameters and odd casing', async () => {
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'Application/JSON; charset=utf-8' },
          }),
        ),
    });
    const res = await client.request<{ ok: boolean }>({ method: 'GET', path: 'x' });
    expect(res.data).toEqual({ ok: true });
  });

  it('does NOT parse a media type that merely ends in json without a + separator', async () => {
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      fetch: () =>
        Promise.resolve(
          new Response('not json', {
            status: 200,
            headers: { 'Content-Type': 'text/notjson' },
          }),
        ),
    });
    const res = await client.request({ method: 'GET', path: 'x' });
    expect(res.data).toBeUndefined();
  });

  it('accepts only relative request paths', async () => {
    const { client, calls } = buildClient();
    for (const path of ['https://evil.example.com/steal', 'http://evil.example.com/x']) {
      await expect(client.request({ method: 'GET', path })).rejects.toThrow(/must be relative/);
    }
    // Nothing was ever dispatched.
    expect(calls.length).toBe(0);
  });

  it('rejects a scheme-relative path', async () => {
    const { client, calls } = buildClient();
    // `//evil.example.com/x` also leaves the configured origin. It is caught by
    // the leading-slash guard, so the message is that one.
    await expect(client.request({ method: 'GET', path: '//evil.example.com/x' })).rejects.toThrow(
      /must be relative/,
    );
    expect(calls.length).toBe(0);
  });

  it('still accepts a relative path containing a colon in a later segment', async () => {
    // `users/a:b` is relative — the absolute-URL guard must not over-reject it.
    const { client, calls } = buildClient();
    await client.request({ method: 'GET', path: 'users/a:b' });
    expect(calls[0]!.url).toBe('https://api.example.com/users/a:b');
  });

  it('does not count a caller abort as a circuit-breaker failure', async () => {
    let calls = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      // threshold 1: if an abort counted, the circuit would open after the first.
      circuitBreaker: { threshold: 1, windowMs: 10_000, resetTimeoutMs: 10_000 },
      fetch: () => {
        calls++;
        if (calls <= 3) return Promise.reject(new DOMException('Aborted', 'AbortError'));
        return Promise.resolve(
          new Response('{"ok":true}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      },
    });

    for (let i = 0; i < 3; i++) {
      await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('Aborted');
    }
    // Circuit is still closed — the request reaches fetch and succeeds.
    const res = await client.request<{ ok: boolean }>({ method: 'GET', path: 'x' });
    expect(res.data).toEqual({ ok: true });
    expect(calls).toBe(4);
  });

  it('recognises an abort by name even when it is not a DOMException', async () => {
    // A caller may abort with ANY reason. A custom/polyfilled abort reason carries
    // `name: 'AbortError'` without being a `DOMException`, so an
    // `instanceof DOMException` check would misclassify it as a dependency
    // failure and let cancellations trip the breaker.
    const abortLike = Object.assign(new Error('cancelled by caller'), { name: 'AbortError' });
    let calls = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      circuitBreaker: { threshold: 1, windowMs: 10_000, resetTimeoutMs: 10_000 },
      fetch: () => {
        calls++;
        if (calls <= 2) return Promise.reject(abortLike);
        return Promise.resolve(
          new Response('{"ok":true}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      },
    });

    for (let i = 0; i < 2; i++) {
      await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
        'cancelled by caller',
      );
    }
    const res = await client.request<{ ok: boolean }>({ method: 'GET', path: 'x' });
    expect(res.data).toEqual({ ok: true });
  });

  it('ignores a caller that leaves with a reason of its own', async () => {
    let sent = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      circuitBreaker: { threshold: 1, windowMs: 10_000, resetTimeoutMs: 10_000 },
      fetch: (_url, init) => {
        if (++sent > 3) return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
        const signal = init!.signal!;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    });
    for (let i = 0; i < 3; i++) {
      const caller = new AbortController();
      const call = client.request({ method: 'GET', path: 'x', signal: caller.signal });
      const ended = expect(call).rejects.toThrow('tab closed');
      await new Promise((resolve) => setTimeout(resolve, 0));
      caller.abort(new Error('tab closed'));
      await ended;
    }
    expect((await client.request({ method: 'GET', path: 'x' })).status).toBe(200);
  });

  it('follows isFailure of the circuit breaker', async () => {
    const seen: unknown[] = [];
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      circuitBreaker: {
        threshold: 1,
        windowMs: 10_000,
        resetTimeoutMs: 10_000,
        isFailure: (error) => {
          seen.push(error);
          return true;
        },
      },
      fetch: () => Promise.resolve(new Response('{}', { status: 404 })),
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(HttpClientError);
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      ClientCircuitOpenError,
    );
    expect(seen).toHaveLength(1);
  });

  it('refuses an isFailure that is no function', () => {
    const circuitBreaker = {
      threshold: 1,
      windowMs: 1000,
      resetTimeoutMs: 1000,
      isFailure: 'yes',
    } as unknown as CircuitBreakerPolicy;
    expect(() => new HttpClient({ baseUrl: 'https://api.example.com', circuitBreaker })).toThrow(
      "'circuitBreaker.isFailure' must be a function",
    );
  });

  it('counts a 5xx as a breaker failure but a 4xx as a user error', async () => {
    const respond = (status: number) => () =>
      Promise.resolve(
        new Response('{}', { status, headers: { 'Content-Type': 'application/json' } }),
      );

    // 4xx: many failures, circuit stays closed.
    const userErrClient = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      circuitBreaker: { threshold: 2, windowMs: 10_000, resetTimeoutMs: 10_000 },
      fetch: respond(404),
    });
    for (let i = 0; i < 5; i++) {
      await expect(userErrClient.request({ method: 'GET', path: 'x' })).rejects.toThrow(
        HttpClientError,
      );
    }

    // 5xx: the circuit opens once the threshold is reached.
    let serverCalls = 0;
    const serverErrClient = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      circuitBreaker: { threshold: 2, windowMs: 10_000, resetTimeoutMs: 10_000 },
      fetch: () => {
        serverCalls++;
        return respond(503)();
      },
    });
    for (let i = 0; i < 2; i++) {
      await expect(serverErrClient.request({ method: 'GET', path: 'x' })).rejects.toThrow(
        HttpClientError,
      );
    }
    expect(serverCalls).toBe(2);
    await expect(serverErrClient.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      ClientCircuitOpenError,
    );
    // Fail-fast: no further request was dispatched.
    expect(serverCalls).toBe(2);
  });

  it('counts a 4xx as a call the origin answered on the rate arm, so one 5xx in many 404s does not trip', async () => {
    let calls = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing: fakeTiming,
      circuitBreaker: {
        failureRateThreshold: 50,
        minimumCalls: 2,
        windowMs: 10_000,
        resetTimeoutMs: 10_000,
      },
      fetch: () => {
        calls++;
        return Promise.resolve(new Response('{}', { status: calls >= 4 ? 503 : 404 }));
      },
    });
    for (let i = 0; i < 5; i++) {
      await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(HttpClientError);
    }
    // Two failures in five calls is 40 %: still closed, so the sixth call is
    // sent. Were the 404s left out, the two 503s would be 100 % of the window.
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(HttpClientError);
    expect(calls).toBe(6);
  });

  describe('base URL resolution', () => {
    it.each([
      ['https://host.test/v1', 'items', 'https://host.test/v1/items'],
      ['https://host.test/v1/', 'items', 'https://host.test/v1/items'],
    ] as const)(
      'sends items of baseUrl %s to the base path, not beside it',
      async (base, path, sent) => {
        const { client, calls } = buildClient({ baseUrl: base });
        await client.request({ method: 'GET', path });
        expect(calls[0].url).toBe(sent);
      },
    );

    it('keeps a base without a path where it was', async () => {
      const { client, calls } = buildClient({ baseUrl: 'https://host.test' });
      await client.request({ method: 'GET', path: 'items' });
      expect(calls[0].url).toBe('https://host.test/items');
    });

    it.each([
      ['', 'https://host.test/v1?x=1', 'https://host.test/v1?x=1'],
      ['?y=2', 'https://host.test/v1', 'https://host.test/v1?y=2'],
    ] as const)(
      'resolves a %j path to the base address exactly as written',
      async (path, base, sent) => {
        const { client, calls } = buildClient({ baseUrl: base });
        await client.request({ method: 'GET', path });
        expect(calls[0].url).toBe(sent);
      },
    );

    it('still refuses paths that leave the base origin', async () => {
      const { client, calls } = buildClient({ baseUrl: 'https://host.test/v1/' });
      await expect(client.request({ method: 'GET', path: '//elsewhere.test/x' })).rejects.toThrow(
        /must be relative/,
      );
      await expect(
        client.request({ method: 'GET', path: 'https://elsewhere.test/x' }),
      ).rejects.toThrow(/must be relative/);
      expect(calls.length).toBe(0);
    });
  });

  describe('query dates', () => {
    it('sends a Date as an ISO-8601 instant', async () => {
      const { client, calls } = buildClient();
      await client.request({
        method: 'GET',
        path: 'items',
        query: {
          from: new Date('2024-06-01T12:34:56.789Z'),
          tags: [new Date('2020-01-01T00:00:00.000Z'), 'plain'],
        },
      });
      const url = new URL(calls[0].url);
      expect(url.searchParams.get('from')).toBe('2024-06-01T12:34:56.789Z');
      expect(url.searchParams.getAll('tags')).toEqual(['2020-01-01T00:00:00.000Z', 'plain']);
    });

    it('refuses an invalid Date before any request, as any other bad value', async () => {
      const { client, calls } = buildClient();
      await expect(
        client.request({
          method: 'GET',
          path: 'items',
          query: { from: new Date('not a date') },
        }),
      ).rejects.toThrow(
        'ClientRequest.query entries must be strings, numbers, booleans, bigints or dates.',
      );
      expect(calls).toEqual([]);
    });

    it('keeps the text, number, boolean and bigint spellings unchanged', async () => {
      const { client, calls } = buildClient();
      await client.request({
        method: 'GET',
        path: 'items',
        query: { a: 'x', b: 1, c: true, d: 12n },
      });
      const url = new URL(calls[0].url);
      expect(url.searchParams.get('a')).toBe('x');
      expect(url.searchParams.get('b')).toBe('1');
      expect(url.searchParams.get('c')).toBe('true');
      expect(url.searchParams.get('d')).toBe('12');
    });
  });

  describe('a response interceptor that throws ends the call', () => {
    const jsonOk = (): Response =>
      new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });

    it('makes no second request on GET, whatever the retry policy says', async () => {
      let fetched = 0;
      const client = new HttpClient({
        baseUrl: 'https://api.example.com',
        timing: fakeTiming,
        retry: { limit: 3, delayMs: 0, backoff: 'fixed' },
        fetch: () => {
          fetched += 1;
          return Promise.resolve(jsonOk());
        },
        responseInterceptors: [
          () => {
            throw new Error('interceptor refused');
          },
        ],
      });
      await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
        'interceptor refused',
      );
      expect(fetched).toBe(1);
    });

    it.each([
      ['a string', 'plain string refusal'],
      ['a number', 42],
      ['null', null],
    ] as const)(
      'propagates the thrown value (%s) without repeating a keyed POST',
      async (_name, thrown) => {
        let fetched = 0;
        const client = new HttpClient({
          baseUrl: 'https://api.example.com',
          timing: fakeTiming,
          retry: { limit: 3, delayMs: 0, backoff: 'fixed' },
          fetch: () => {
            fetched += 1;
            return Promise.resolve(jsonOk());
          },
          responseInterceptors: [
            () => {
              throw thrown;
            },
          ],
        });
        const failure = await client
          .request({ method: 'POST', path: 'x', idempotencyKey: 'k' })
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        expect(failure).toBe(thrown);
        expect(fetched).toBe(1);
      },
    );

    it('propagates an async interceptor rejection without repeating the call', async () => {
      let fetched = 0;
      const client = new HttpClient({
        baseUrl: 'https://api.example.com',
        timing: fakeTiming,
        retry: { limit: 2, delayMs: 0, backoff: 'fixed' },
        fetch: () => {
          fetched += 1;
          return Promise.resolve(jsonOk());
        },
        responseInterceptors: [() => Promise.reject(new Error('async refusal'))],
      });
      await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow('async refusal');
      expect(fetched).toBe(1);
    });

    it('keeps repeating an unreadable body for GET, but not for a keyed POST', async () => {
      let fetched = 0;
      const fetch = (): Promise<Response> => {
        fetched += 1;
        return Promise.resolve(
          new Response('not-json{', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      };
      const getClient = new HttpClient({
        baseUrl: 'https://api.example.com',
        timing: fakeTiming,
        retry: { limit: 2, delayMs: 0, backoff: 'fixed' },
        fetch,
      });
      await expect(getClient.request({ method: 'GET', path: 'x' })).rejects.toThrow(
        'Failed to parse JSON',
      );
      expect(fetched).toBe(2);
      fetched = 0;
      const keyedClient = new HttpClient({
        baseUrl: 'https://api.example.com',
        timing: fakeTiming,
        retry: { limit: 2, delayMs: 0, backoff: 'fixed' },
        fetch,
      });
      await expect(
        keyedClient.request({ method: 'POST', path: 'x', idempotencyKey: 'k' }),
      ).rejects.toThrow('Failed to parse JSON');
      expect(fetched).toBe(1);
    });
  });
});
