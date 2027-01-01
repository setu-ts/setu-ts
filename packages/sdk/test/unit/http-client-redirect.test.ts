/**
 * Tests for the manual redirects of a request whose API key the bundled
 * `createApiKeyAuthInterceptor` set.
 *
 * Covers the fetch-standard follow rules (status table, method and body
 * rewrite, stripped headers, limit, fragment), the refusals (another origin,
 * a non-http(s) address, credentials in the target, an unreadable Location,
 * past the limit, a hidden redirect), a redirect status without Location, the
 * marking scope of the interceptor, and the retry and breaker treatment.
 * The real-socket half lives in `test/e2e/api-key-redirect.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import { HttpClient } from '../../src/http/http-client.ts';
import { HttpClientError } from '../../src/errors.ts';
import {
  createApiKeyAuthInterceptor,
  createBearerAuthInterceptor,
  requestCarriesApiKey,
} from '../../src/auth/auth-interceptor.ts';
import type { ClientRequestContext, ClientOptions } from '../../src/http/contracts.ts';

const BASE = 'https://api.example.com';
const REDIRECT_REFUSAL =
  'The request carries an API key and was redirected to another address. ' +
  'Call the final address directly.';

/** A queued-response fetch that records every call. */
function queuedFetch(responses: Response[]): {
  fetch: NonNullable<ClientOptions['fetch']>;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch: NonNullable<ClientOptions['fetch']> = (input, init) => {
    const response = responses.shift();
    if (response === undefined) throw new Error('unexpected extra fetch');
    calls.push({ url: String(input), init: init ?? {} });
    return Promise.resolve(response);
  };
  return { fetch, calls };
}

/** A same-origin redirect answer; a `null` body keeps the platform from adding headers. */
function redirect(status: number, location: string): Response {
  return new Response(null, { status, headers: { Location: location } });
}

function keyedClient(fetch: NonNullable<ClientOptions['fetch']>): HttpClient {
  return new HttpClient({
    baseUrl: BASE,
    fetch,
    requestInterceptors: [createApiKeyAuthInterceptor('secret')],
  });
}

describe('manual redirects for a key-protected request', () => {
  it('marks exactly the context the interceptor set the key on', async () => {
    const interceptor = createApiKeyAuthInterceptor('secret');
    const marked: ClientRequestContext = { url: new URL(`${BASE}/`), headers: new Headers() };
    const other: ClientRequestContext = { url: new URL(`${BASE}/`), headers: new Headers() };
    const supplied: ClientRequestContext = {
      url: new URL(`${BASE}/`),
      headers: new Headers({ 'X-API-Key': 'caller-key' }),
    };
    expect(requestCarriesApiKey(marked)).toBe(false);
    await interceptor(marked);
    // The marking is this context's alone: other requests, and a request whose
    // key header the caller supplied (so the interceptor kept quiet), are not
    // marked by it.
    expect(requestCarriesApiKey(marked)).toBe(true);
    expect(requestCarriesApiKey(other)).toBe(false);
    await interceptor(supplied);
    expect(requestCarriesApiKey(supplied)).toBe(false);
  });

  it('follows a same-origin 307 and keeps method and body', async () => {
    const { fetch, calls } = queuedFetch([
      redirect(307, '/target'),
      new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ]);
    const client = keyedClient(fetch);
    const response = await client.request({
      method: 'POST',
      path: 'x',
      json: { a: 1 },
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[0].init.redirect).toBe('manual');
    expect(calls[1].url).toBe(`${BASE}/target`);
    expect(calls[1].init.redirect).toBe('manual');
    expect(calls[1].init.method).toBe('POST');
    expect(calls[1].init.body).toBe(JSON.stringify({ a: 1 }));
    expect(new Headers(calls[1].init.headers).get('content-type')).toBe('application/json');
  });

  it('rewrites a 302 into GET without the body and its headers', async () => {
    const { fetch, calls } = queuedFetch([
      redirect(302, '/target'),
      new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ]);
    const client = new HttpClient({
      baseUrl: BASE,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '7',
        'Content-Encoding': 'gzip',
        'Content-Language': 'en',
        'Content-Location': '/original',
        'X-Keep': 'yes',
      },
      fetch,
      requestInterceptors: [createApiKeyAuthInterceptor('secret')],
    });
    await client.request({ method: 'POST', path: 'x', json: { a: 1 } });
    const hop = calls[1]!;
    expect(hop.init.method).toBe('GET');
    expect(hop.init.body).toBeUndefined();
    const headers = new Headers(hop.init.headers);
    for (const name of [
      'content-type',
      'content-length',
      'content-encoding',
      'content-language',
      'content-location',
    ]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(headers.get('x-keep')).toBe('yes');
  });

  it('applies the rewrite rules whatever the case of the method', async () => {
    const hop = async (method: string, status: number): Promise<RequestInit> => {
      const { fetch, calls } = queuedFetch([
        redirect(status, '/target'),
        new Response(null, { status: 204 }),
      ]);
      const json = method === 'head' ? undefined : { a: 1 };
      await keyedClient(fetch).request({ method, path: 'x', json });
      return calls[1]!.init;
    };
    const post = await hop('post', 302);
    expect(post.method).toBe('GET');
    expect(post.body).toBeUndefined();
    expect((await hop('head', 303)).method).toBe('head');
  });

  it('rewrites 303 into GET for POST and PUT, and leaves GET and HEAD alone', async () => {
    const follow = async (method: string, status: number): Promise<string> => {
      const { fetch, calls } = queuedFetch([
        redirect(status, '/target'),
        new Response(null, { status: 204 }),
      ]);
      const client = keyedClient(fetch);
      await client.request({ method, path: 'x', json: method === 'HEAD' ? undefined : { a: 1 } });
      return `${method} ${status} -> ${calls[1]!.init.method}`;
    };
    // 301 and 302 rewrite POST only; 303 rewrites everything but GET and HEAD.
    expect(await follow('POST', 301)).toBe('POST 301 -> GET');
    expect(await follow('POST', 303)).toBe('POST 303 -> GET');
    expect(await follow('PUT', 303)).toBe('PUT 303 -> GET');
    expect(await follow('DELETE', 303)).toBe('DELETE 303 -> GET');
    expect(await follow('GET', 303)).toBe('GET 303 -> GET');
    expect(await follow('HEAD', 303)).toBe('HEAD 303 -> HEAD');
    // 307 and 308 keep every method.
    expect(await follow('PATCH', 308)).toBe('PATCH 308 -> PATCH');
    expect(await follow('DELETE', 307)).toBe('DELETE 307 -> DELETE');
  });

  it('follows a Location with a fragment', async () => {
    const { fetch, calls } = queuedFetch([
      redirect(307, '/target#section'),
      new Response(null, { status: 204 }),
    ]);
    const client = keyedClient(fetch);
    await client.request({ method: 'GET', path: 'x' });
    expect(calls[1]!.url).toBe(`${BASE}/target#section`);
  });

  it('cancels the redirect answer body before following', async () => {
    let cancelled = false;
    const answer = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }),
      { status: 307, headers: { Location: '/target' } },
    );
    const { fetch, calls } = queuedFetch([answer, new Response(null, { status: 204 })]);
    const client = keyedClient(fetch);
    await client.request({ method: 'GET', path: 'x' });
    expect(calls).toHaveLength(2);
    expect(cancelled).toBe(true);
  });

  it('refuses a redirect to another origin without fetching there', async () => {
    const { fetch, calls } = queuedFetch([redirect(302, 'https://elsewhere.example.com/target')]);
    const client = keyedClient(fetch);
    const error = await client.request({ method: 'GET', path: 'x' }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpClientError);
    const refusal = error as HttpClientError;
    expect(refusal.message).toBe(REDIRECT_REFUSAL);
    expect(refusal.status).toBe(302);
    expect(refusal.headers.get('location')).toBe('https://elsewhere.example.com/target');
    expect(refusal.body).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['a non-http(s) address', 'ftp://api.example.com/target'],
    ['credentials in the target', 'https://user:pass@api.example.com/target'],
    ['a scheme-relative address', '//elsewhere.example.com/target'],
  ])('refuses %s', async (_name, location) => {
    const { fetch, calls } = queuedFetch([redirect(307, location)]);
    const client = keyedClient(fetch);
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(REDIRECT_REFUSAL);
    expect(calls).toHaveLength(1);
  });

  it('refuses an unreadable Location', async () => {
    const unreadable = {
      status: 308,
      type: 'default',
      headers: {
        get: () => {
          throw new Error('unreadable');
        },
      },
      body: null,
    } as unknown as Response;
    const { fetch, calls } = queuedFetch([unreadable]);
    const client = keyedClient(fetch);
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(REDIRECT_REFUSAL);
    expect(calls).toHaveLength(1);
  });

  it('refuses a hidden redirect answer', async () => {
    const hidden = {
      status: 0,
      type: 'opaqueredirect',
      headers: new Headers(),
      body: null,
    } as unknown as Response;
    const { fetch, calls } = queuedFetch([hidden]);
    const client = keyedClient(fetch);
    const error = await client.request({ method: 'GET', path: 'x' }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpClientError);
    expect((error as HttpClientError).message).toBe(REDIRECT_REFUSAL);
    expect((error as HttpClientError).status).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('refuses with Too many redirects past twenty follows', async () => {
    const responses: Response[] = [];
    for (let hop = 0; hop <= 20; hop++) responses.push(redirect(307, `/hop${hop + 1}`));
    const { fetch, calls } = queuedFetch(responses);
    const client = keyedClient(fetch);
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(
      'Too many redirects.',
    );
    // Initial request plus twenty follows; the twenty-first redirect answer
    // is refused instead of followed.
    expect(calls).toHaveLength(21);
  });

  it('handles a redirect status without Location like any other non-2xx answer', async () => {
    const { fetch, calls } = queuedFetch([new Response('gone', { status: 302 })]);
    const client = keyedClient(fetch);
    const error = await client.request({ method: 'GET', path: 'x' }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpClientError);
    const failure = error as HttpClientError;
    expect(failure.status).toBe(302);
    expect(failure.body).toBe('gone');
    expect(failure.message).not.toBe(REDIRECT_REFUSAL);
    expect(calls).toHaveLength(1);
  });

  it('never retries the refusal and does not count it as a breaker failure', async () => {
    const { fetch, calls } = queuedFetch([
      redirect(302, 'https://elsewhere.example.com/target'),
      new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ]);
    const client = new HttpClient({
      baseUrl: BASE,
      fetch,
      retry: { limit: 3, delayMs: 0, backoff: 'fixed' },
      circuitBreaker: { threshold: 1, windowMs: 10_000, resetTimeoutMs: 10_000 },
      requestInterceptors: [createApiKeyAuthInterceptor('secret')],
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toThrow(REDIRECT_REFUSAL);
    // The circuit is still closed: the next request reaches the transport.
    const response = await client.request({ method: 'GET', path: 'x' });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('leaves requests without that interceptor at automatic redirects', async () => {
    const follow = async (options: Partial<ClientOptions>): Promise<RequestInit> => {
      const { fetch, calls } = queuedFetch([new Response(null, { status: 204 })]);
      const client = new HttpClient({ baseUrl: BASE, fetch, ...options });
      await client.request({ method: 'GET', path: 'x' });
      return calls[0]!.init;
    };
    // No interceptor at all.
    expect((await follow({})).redirect).toBeUndefined();
    // A bearer interceptor is not an API key.
    expect(
      (await follow({ requestInterceptors: [createBearerAuthInterceptor('token')] })).redirect,
    ).toBeUndefined();
    // A caller-supplied key header is not this interceptor's own key.
    expect(
      (
        await follow({
          headers: { 'X-API-Key': 'caller-key' },
          requestInterceptors: [createApiKeyAuthInterceptor('secret')],
        })
      ).redirect,
    ).toBeUndefined();
  });

  it('uses manual redirects on every attempt of a keyed request', async () => {
    const responses: Response[] = [
      redirect(307, '/hop'),
      new Response('', { status: 503 }),
      redirect(307, '/hop'),
      new Response(null, { status: 204 }),
    ];
    const { fetch, calls } = queuedFetch(responses);
    const client = new HttpClient({
      baseUrl: BASE,
      fetch,
      retry: { limit: 2, delayMs: 0, backoff: 'fixed' },
      requestInterceptors: [createApiKeyAuthInterceptor('secret')],
    });
    // Attempt 1: the followed 503 fails and is retried; attempt 2 follows its
    // own chain to the 204.
    const response = await client.request({ method: 'GET', path: 'x' });
    expect(response.status).toBe(204);
    expect(calls).toHaveLength(4);
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(calls[2]!.init.redirect).toBe('manual');
    expect(calls[3]!.url).toBe(`${BASE}/hop`);
  });

  it('follows automatically again for a later request without a key', async () => {
    const { fetch, calls } = queuedFetch([
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
    ]);
    const client = keyedClient(fetch);
    await client.request({ method: 'GET', path: 'x' });
    expect(calls[0]!.init.redirect).toBe('manual');
    // A fresh request context carries no marking until the interceptor runs.
    await client.request({ method: 'GET', path: 'y' });
    expect(calls[1]!.init.redirect).toBe('manual');
  });

  it('keeps the deadline running across the redirect hops of one attempt', async () => {
    // Both hops answer in time on their own; the attempt as a whole runs past
    // the deadline, so it expires while the second hop is in flight.
    const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const fetch: NonNullable<ClientOptions['fetch']> = (input) =>
      delay(40).then(() =>
        String(input).endsWith('/target')
          ? new Response(null, { status: 204 })
          : redirect(307, '/target'),
      );
    const client = new HttpClient({
      baseUrl: BASE,
      timeoutMs: 50,
      fetch,
      requestInterceptors: [createApiKeyAuthInterceptor('secret')],
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });
});
