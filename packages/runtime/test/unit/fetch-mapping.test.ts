/**
 * Tests for the shared web-standard request/response mapping.
 *
 * @module
 */

import { RequestBodyTooLargeError } from '../../src/index.ts';
import {
  mapSnapshotToWebResponse,
  mapWebRequestToFrameworkRequest,
  mapWebRequestWithTarget,
  releasesOnRefusal,
} from '../../src/adapters/shared/fetch-mapping.ts';
import { CloudflareWorkersHttpAdapter } from '../../src/adapters/workers/cf-http-adapter.ts';
import { createTestContext } from '@setu-ts/testing';
import { afterEach, describe, expect, it } from 'vitest';
import type { FormBody, IRequest, ResponseSnapshot } from '@setu-ts/common';
import { UnsupportedFormEncodingError } from '@setu-ts/common';

describe('V12-139 in-process undici FormData refusal', () => {
  const faults: unknown[] = [];
  const record = (error: unknown): void => {
    faults.push(error);
  };
  afterEach(() => {
    process.off('uncaughtException', record);
    process.off('unhandledRejection', record);
    faults.length = 0;
  });
  /** An oversized undici FormData request, as `app.fetch(new Request(...))` builds it. */
  function formRequest(): Request {
    const form = new FormData();
    form.set('first', 'x'.repeat(1024));
    form.set('file', new Blob(['y'.repeat(64 * 1024)]), 'file.txt');
    form.set('last', 'end');
    return new Request('http://localhost/upload', { method: 'POST', body: form });
  }
  it('V12-139 refuses an over-limit FormData without an asynchronous process fault', async () => {
    process.on('uncaughtException', record);
    process.on('unhandledRejection', record);
    const request = formRequest();
    await expect(mapWebRequestToFrameworkRequest(request, 1).bytes()).rejects.toBeInstanceOf(
      RequestBodyTooLargeError,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(faults).toEqual([]);
    expect(request.body?.locked).toBe(false);
  });
  it('V12-139 refuses through a non-Node adapter on a Node host without a process fault', async () => {
    process.on('uncaughtException', record);
    process.on('unhandledRejection', record);
    // RuntimePlugin({ platform }) can force the Workers adapter on Node; its fetch has no peer.
    const adapter = new CloudflareWorkersHttpAdapter(undefined, { maxBodyBytes: 1 });
    let refused: unknown;
    adapter.setHandler(async (request) => {
      refused = await request.bytes().catch((error: unknown) => error);
      return createTestContext().response;
    });
    await adapter.fetch(formRequest());
    expect(refused).toBeInstanceOf(RequestBodyTooLargeError);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(faults).toEqual([]);
  });
  const undici = 'multipart/form-data; boundary=----formdata-undici-012345678901';
  it.each([
    [undici, undefined, false],
    [undici, '127.0.0.1', true],
    ['application/octet-stream', undefined, true],
    ['multipart/form-data; boundary=----1234567890', undefined, true],
    ['multipart/form-data; boundary=----WebKitFormBoundaryabc', undefined, true],
    ['multipart/form-data; boundary="----formdata-undici-012345678901"', undefined, true],
    [`${undici}; charset=utf-8`, undefined, true],
    ['Multipart/Form-Data; boundary=----formdata-undici-012345678901', undefined, false],
    ['multipart/form-data; boundary=----formdata-undici-01234567890', undefined, true],
    [undefined, undefined, true],
  ])('on Node, cancellation for %s with peer %s is %s', async (contentType, peer, expected) => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    });
    const raw = new Request('http://localhost/', {
      method: 'POST',
      body: stream,
      duplex: 'half',
      headers: contentType ? { 'content-type': contentType } : {},
    } as RequestInit);
    await expect(mapWebRequestToFrameworkRequest(raw, 1, peer).bytes()).rejects.toBeInstanceOf(
      RequestBodyTooLargeError,
    );
    expect(cancelled).toBe(expected);
    if (!cancelled) await stream.cancel();
  });
  // Bun, Deno and Workers can serve a request with no peer, so a peer-less body still cancels.
  it.each([
    ['node', {}, true],
    ['bun', { Bun: {} }, false],
    ['deno', { Deno: {} }, false],
    ['workers', { caches: {}, navigator: { userAgent: 'Cloudflare-Workers' } }, false],
  ])('on a %s host, a peer-less undici FormData releases: %s', (_host, globals, expected) => {
    expect(releasesOnRefusal(undefined, undici, globals as typeof globalThis)).toBe(expected);
    expect(releasesOnRefusal('127.0.0.1', undici, globals as typeof globalThis)).toBe(false);
    expect(releasesOnRefusal(undefined, null, globals as typeof globalThis)).toBe(false);
  });
});

describe('fetch-mapping original diagnostics targets', () => {
  for (const [target, path] of [
    ['/v1/status', '/v1/status'],
    ['/v1/./status', '/v1/./status'],
    ['/x/../v1/status', '/x/../v1/status'],
    ['/v1\\status', '/v1\\status'],
    ['/v1/status?', '/v1/status'],
    ['/v1/status#secret', '/v1/status'],
    ['/v1/status?after=0#fragment', '/v1/status'],
  ]) {
    it(`retains ${target} beside the native request and keeps the identity guard`, () => {
      const raw = new Request('http://irrelevant.example/normalized', {
        headers: { 'x-proof': 'kept' },
      });
      const url = `http://127.0.0.1:4919${target}`;
      const mapped = mapWebRequestWithTarget(raw, url, '::ffff:127.0.0.1');
      expect(mapped.url).toBe(url);
      expect(mapped.path).toBe(path);
      expect(mapped.raw).toBe(raw);
      expect(mapped.headers.get('x-proof')).toBe('kept');
      expect(mapped.ip).toBe('127.0.0.1');
      mapped.user = { id: 'first' };
      expect(() => {
        mapped.user = { id: 'second' };
      }).toThrow();
      expect(mapped.user?.id).toBe('first');
      expect(Object.getPrototypeOf(mapped)).toBe(
        Object.getPrototypeOf(mapWebRequestToFrameworkRequest(raw)),
      );
    });
  }
  it('also maps a target without a peer', () => {
    expect(
      mapWebRequestWithTarget(new Request('http://unused/'), 'http://127.0.0.1:4919/').ip,
    ).toBeUndefined();
  });
});

describe('fetch-mapping socket peers', () => {
  it('keeps one request shape with and without a peer', () => {
    const raw = new Request('http://localhost/');
    const withPeer = mapWebRequestToFrameworkRequest(raw, undefined, '192.0.2.1');
    const withoutPeer = mapWebRequestToFrameworkRequest(raw);
    expect(withPeer.ip).toBe('192.0.2.1');
    expect(withoutPeer.ip).toBeUndefined();
    expect(Object.getPrototypeOf(withPeer)).toBe(Object.getPrototypeOf(withoutPeer));
    expect(Object.hasOwn(withPeer, 'ip')).toBe(true);
    expect(Object.hasOwn(withoutPeer, 'ip')).toBe(true);
    expect(Object.keys(withPeer)).toEqual(Object.keys(withoutPeer));
  });
  it('normalizes only mapped dotted-quad peers', () => {
    for (const [input, expected] of [
      ['::ffff:10.1.2.3', '10.1.2.3'],
      ['::FFFF:10.1.2.3', '10.1.2.3'],
      ['::ffff:abcd', '::ffff:abcd'],
      ['2001:db8::1', '2001:db8::1'],
      ['::ffff:999.1.2.3', '::ffff:999.1.2.3'],
      ['::ffff:1.2.3', '::ffff:1.2.3'],
      ['::ffff:255.249.199.99', '255.249.199.99'],
      ['', undefined],
      ['127.0.0.1', '127.0.0.1'],
    ]) {
      expect(
        mapWebRequestToFrameworkRequest(new Request('http://localhost/'), undefined, input).ip,
      ).toBe(expected);
    }
  });
});

/**
 * Reads the form off a served request. `mapWebRequestToFrameworkRequest`
 * ALWAYS provides the accessor; the guard keeps the optional member's type
 * honest at the call site without a non-null assertion.
 */
function readForm(request: IRequest): Promise<FormBody> {
  const read = request.formData;
  if (read === undefined) {
    return Promise.reject(new Error('the served request must provide formData()'));
  }
  return read.call(request);
}

// ---------------------------------------------------------------------------
// mapWebRequestToFrameworkRequest — field mapping
// ---------------------------------------------------------------------------

describe('fetch-mapping | field mapping', () => {
  it('maps method, url, path, headers from a web Request', async () => {
    const body = JSON.stringify({ key: 'value' });
    const request = new Request('https://example.com/api/users?page=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Custom': 'abc' },
      body,
    });

    const frameworkRequest = await mapWebRequestToFrameworkRequest(request);

    expect(frameworkRequest.method).toBe('POST');
    expect(frameworkRequest.url).toBe('https://example.com/api/users?page=1');
    expect(frameworkRequest.path).toBe('/api/users');
    expect(frameworkRequest.headers.get('content-type')).toBe('application/json');
    expect(frameworkRequest.headers.get('x-custom')).toBe('abc');
  });

  it('forwards native Request.signal to IRequest.signal', async () => {
    const ac = new AbortController();
    const nativeReq = new Request('https://example.com/', { signal: ac.signal });
    const frameworkRequest = await mapWebRequestToFrameworkRequest(nativeReq);
    // Verify the signal property is present and is the same object (identity)
    expect(frameworkRequest.signal).toBeDefined();
    expect(frameworkRequest.signal).toBe(nativeReq.signal);
    expect(frameworkRequest.signal?.aborted).toBe(false);

    // Abort branch: aborting should propagate through identity
    ac.abort();
    expect(frameworkRequest.signal?.aborted).toBe(true);
  });

  it('ip is undefined on the mapped request', async () => {
    const request = new Request('https://example.com/');
    const frameworkRequest = await mapWebRequestToFrameworkRequest(request);
    expect(frameworkRequest.ip).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// mapWebRequestToFrameworkRequest — idempotent body access
// ---------------------------------------------------------------------------

describe('fetch-mapping | idempotent body access', () => {
  it('json(), text(), bytes() are idempotent', async () => {
    const body = JSON.stringify({ foo: 'bar' });
    const request = new Request('https://example.com/', {
      method: 'PUT',
      body,
    });

    const frameworkRequest = await mapWebRequestToFrameworkRequest(request);

    const jsonResult = await frameworkRequest.json<{ foo: string }>();
    expect(jsonResult).toEqual({ foo: 'bar' });

    // Second call must still work
    const jsonResult2 = await frameworkRequest.json();
    expect(jsonResult2).toEqual({ foo: 'bar' });

    const textResult = await frameworkRequest.text();
    expect(textResult).toBe(body);

    const bytesResult = await frameworkRequest.bytes();
    const expectedBytes = new TextEncoder().encode(body);
    expect(bytesResult).toEqual(expectedBytes);

    // Third json call
    const jsonResult3 = await frameworkRequest.json();
    expect(jsonResult3).toEqual({ foo: 'bar' });
  });

  it('handles empty body', async () => {
    const request = new Request('https://example.com/', { method: 'GET' });
    const frameworkRequest = await mapWebRequestToFrameworkRequest(request);

    expect(await frameworkRequest.text()).toBe('');
    expect(await frameworkRequest.bytes()).toEqual(new Uint8Array(0));
  });
});

// ---------------------------------------------------------------------------
// CONCURRENT body access. Every test above awaits one read before starting
// the next, which is why the lazy rewrite could break the documented
// idempotency contract and still ship green: the first implementation cached
// the RESOLVED bytes, so two concurrent readers both saw an empty cache, both
// called `Request.arrayBuffer()`, and the second rejected with
// `Body already consumed` because a non-empty fetch body is one-shot.
// ---------------------------------------------------------------------------

describe('fetch-mapping | concurrent body access', () => {
  const payload = JSON.stringify({ v: 1 });
  const makeRequest = (): Request =>
    new Request('https://example.com/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });

  it('text() and bytes() started concurrently both resolve', async () => {
    const frameworkRequest = mapWebRequestToFrameworkRequest(makeRequest());

    const [text, bytes] = await Promise.all([frameworkRequest.text(), frameworkRequest.bytes()]);

    expect(text).toBe(payload);
    expect(bytes).toEqual(new TextEncoder().encode(payload));
  });

  it('three concurrent readers make exactly ONE native body read', async () => {
    const raw = makeRequest();
    let nativeReads = 0;
    const original = raw.arrayBuffer.bind(raw);
    Object.defineProperty(raw, 'arrayBuffer', {
      value: (): Promise<ArrayBuffer> => {
        nativeReads++;
        return original();
      },
    });

    const frameworkRequest = mapWebRequestToFrameworkRequest(raw);
    const [a, b, c] = await Promise.all([
      frameworkRequest.json<{ v: number }>(),
      frameworkRequest.text(),
      frameworkRequest.bytes(),
    ]);

    expect(nativeReads).toBe(1);
    expect(a).toEqual({ v: 1 });
    expect(b).toBe(payload);
    expect(c).toEqual(new TextEncoder().encode(payload));
  });

  it('concurrent readers share one resolved instance', async () => {
    const frameworkRequest = mapWebRequestToFrameworkRequest(makeRequest());

    const [first, second] = await Promise.all([frameworkRequest.bytes(), frameworkRequest.bytes()]);

    expect(first).toBe(second);
  });

  it('a concurrent read on a bodyless GET needs no native read at all', async () => {
    const raw = new Request('https://example.com/x');
    let nativeReads = 0;
    const original = raw.arrayBuffer.bind(raw);
    Object.defineProperty(raw, 'arrayBuffer', {
      value: (): Promise<ArrayBuffer> => {
        nativeReads++;
        return original();
      },
    });

    const frameworkRequest = mapWebRequestToFrameworkRequest(raw);
    const [text, bytes] = await Promise.all([frameworkRequest.text(), frameworkRequest.bytes()]);

    expect(nativeReads).toBe(0);
    expect(text).toBe('');
    expect(bytes).toEqual(new Uint8Array(0));
  });
});

// ---------------------------------------------------------------------------
// mapSnapshotToWebResponse — status, headers, body variants
// ---------------------------------------------------------------------------

describe('fetch-mapping | snapshot→Response', () => {
  it('uses a buffered initializer hint without reading the live Headers view', async () => {
    const snapshot: ResponseSnapshot = {
      streaming: false,
      status: 201,
      get headers(): Headers {
        throw new Error('the lazy headers view must not be read on the fast path');
      },
      body: 'created',
      responseInit: {
        headers: { 'content-type': 'text/plain', 'x-response-path': 'fast' },
      },
    };

    const response = mapSnapshotToWebResponse(snapshot);

    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.get('x-response-path')).toBe('fast');
    expect(await response.text()).toBe('created');
  });

  it('uses a streaming initializer hint without draining the stream', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'));
        controller.close();
      },
    });
    const snapshot: ResponseSnapshot = {
      streaming: true,
      status: 200,
      get headers(): Headers {
        throw new Error('the lazy headers view must not be read on the fast path');
      },
      body: stream,
      responseInit: { headers: [['content-type', 'text/plain']] },
    };

    const response = mapSnapshotToWebResponse(snapshot);

    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(await response.text()).toBe('chunk');
  });

  it('with string body', () => {
    const headers = new Headers();
    headers.set('content-type', 'text/plain');

    const snapshot: ResponseSnapshot = { streaming: false, status: 200, headers, body: 'hello' };
    const response = mapSnapshotToWebResponse(snapshot);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.get('transfer-encoding')).toBeNull();
  });

  it('with Uint8Array body', () => {
    const headers = new Headers();
    const bytes = new Uint8Array([1, 2, 3]);

    const snapshot: ResponseSnapshot = { streaming: false, status: 200, headers, body: bytes };
    const response = mapSnapshotToWebResponse(snapshot);

    expect(response.status).toBe(200);
  });

  it('with null body', () => {
    const headers = new Headers();

    const snapshot: ResponseSnapshot = { streaming: false, status: 204, headers, body: null };
    const response = mapSnapshotToWebResponse(snapshot);

    expect(response.status).toBe(204);
  });

  it('preserves multiple headers', () => {
    const headers = new Headers();
    headers.append('set-cookie', 'a=1');
    headers.append('set-cookie', 'b=2');

    const snapshot: ResponseSnapshot = { streaming: false, status: 200, headers, body: null };
    const response = mapSnapshotToWebResponse(snapshot);

    expect(response.status).toBe(200);
  });

  // C2 test: multi-valued Set-Cookie headers must NOT be flattened
  it('preserves multiple Set-Cookie headers (C2)', () => {
    const headers = new Headers();
    headers.append('set-cookie', 'access=xyz; Path=/; HttpOnly');
    headers.append('set-cookie', 'refresh=abc; Path=/auth; HttpOnly');
    headers.set('content-type', 'application/json');

    const snapshot: ResponseSnapshot = { streaming: false, status: 200, headers, body: '{}' };
    const response = mapSnapshotToWebResponse(snapshot);

    // Use getSetCookie() which returns an array of all Set-Cookie values
    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBe(2);
    expect(cookies).toContain('access=xyz; Path=/; HttpOnly');
    expect(cookies).toContain('refresh=abc; Path=/auth; HttpOnly');
  });

  // M42: streaming snapshot passes ReadableStream through
  it('passes ReadableStream body through for streaming snapshots', async () => {
    const headers = new Headers();
    headers.set('content-type', 'text/event-stream');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: hello\n\n'));
        controller.close();
      },
    });

    const snapshot: ResponseSnapshot = {
      streaming: true,
      status: 200,
      headers,
      body: stream,
    };
    const response = mapSnapshotToWebResponse(snapshot);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');

    // Verify the stream is readable and yields the expected chunk
    const reader = response.body!.getReader();
    const { value, done } = await reader.read();
    expect(done).toBe(false);
    expect(value).toEqual(new TextEncoder().encode('data: hello\n\n'));
    const { done: done2 } = await reader.read();
    expect(done2).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Integration: Request→IRequest→snapshot→Response round-trip
// ---------------------------------------------------------------------------

describe('fetch-mapping | null-body statuses', () => {
  /**
   * `new Response(body, { status })` throws
   * `TypeError: Response with null body status cannot have body` for 204, 205
   * and 304. The framework's response model does not prevent a handler from
   * writing a body at one of those, and the throw happened in the adapter
   * AFTER the pipeline, so no middleware and no `errorHandler` could catch it.
   */
  const buffered = (status: number, body: Uint8Array | string | null): ResponseSnapshot => ({
    streaming: false,
    status,
    headers: new Headers(),
    body,
  });

  it('drops a buffered body at 204, 205 and 304 instead of throwing', async () => {
    for (const status of [204, 205, 304]) {
      const res = mapSnapshotToWebResponse(buffered(status, '{"a":1}'));
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('');
    }
  });

  it('drops an EMPTY body too — presence is what the constructor rejects, not length', async () => {
    // The likeliest real shapes: `status(204).send(new Uint8Array(0))` and
    // `status(204).text('')`. Both carry a body that is present but empty.
    for (const body of [new Uint8Array(0), '']) {
      const res = mapSnapshotToWebResponse(buffered(204, body));
      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');
    }
  });

  it('leaves the neighbouring statuses untouched', async () => {
    for (const status of [200, 203, 206, 303, 305, 404]) {
      const res = mapSnapshotToWebResponse(buffered(status, 'kept'));
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('kept');
    }
  });

  it('preserves headers on a dropped-body response', () => {
    const headers = new Headers({ 'x-trace': 'abc' });
    headers.append('set-cookie', 'a=1');
    headers.append('set-cookie', 'b=2');
    const res = mapSnapshotToWebResponse({ streaming: false, status: 204, headers, body: 'x' });
    expect(res.status).toBe(204);
    expect(res.headers.get('x-trace')).toBe('abc');
    expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });

  it('CANCELS a dropped stream body, so its source is released rather than leaked', async () => {
    let cancelled = false;
    let cancelReason: unknown;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('never sent'));
      },
      cancel(reason) {
        cancelled = true;
        cancelReason = reason;
      },
    });

    const res = mapSnapshotToWebResponse({
      streaming: true,
      status: 204,
      headers: new Headers(),
      body,
    });
    expect(res.status).toBe(204);
    // `cancel()` resolves asynchronously; yield once so the underlying
    // source's own `cancel` has run.
    await Promise.resolve();
    expect(cancelled).toBe(true);
    expect(cancelReason).toBeUndefined();
    expect(body.locked).toBe(false);
  });

  it('survives a stream whose cancel rejects — a valid response must not become a throw', async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        throw new Error('source refused to close');
      },
    });
    const res = mapSnapshotToWebResponse({
      streaming: true,
      status: 205,
      headers: new Headers(),
      body,
    });
    expect(res.status).toBe(205);
    expect(await res.text()).toBe('');
    // Yield so the swallowed rejection settles before the test ends; an
    // unhandled rejection here would fail the run.
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe('fetch-mapping | formData (M94b)', () => {
  const enc = new TextEncoder();

  function formRequest(contentType: string, body: string): Request {
    return new Request('https://example.com/form', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
    });
  }

  function multipartBody(parts: string[], boundary: string): string {
    return parts.map((part) => `--${boundary}\r\n${part}\r\n`).join('') + `--${boundary}--\r\n`;
  }

  it('reads a urlencoded body with web semantics', async () => {
    const request = mapWebRequestToFrameworkRequest(
      formRequest('application/x-www-form-urlencoded', 'a=1&b=&a=2'),
    );
    const form = await readForm(request);
    expect(form.get('a')).toBe('1');
    expect(form.getAll('a')).toEqual(['1', '2']);
    expect(form.get('b')).toBe('');
  });

  it('reads a multipart body, discriminating file from text on the filename', async () => {
    const body = multipartBody(
      [
        'Content-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nDATA',
        'Content-Disposition: form-data; name="note"\r\n\r\nhello',
      ],
      'fb',
    );
    const request = mapWebRequestToFrameworkRequest(
      formRequest('multipart/form-data; boundary=fb', body),
    );
    const form = await readForm(request);
    expect(form.get('file')).toEqual({
      filename: 'a.txt',
      mimeType: 'text/plain',
      data: enc.encode('DATA'),
    });
    expect(form.get('note')).toBe('hello');
  });

  it('two CONCURRENT formData() calls return the same reference', async () => {
    // The cache holds the in-flight promise; caching the resolved value
    // instead would let two concurrent readers each parse its own object.
    const request = mapWebRequestToFrameworkRequest(
      formRequest('application/x-www-form-urlencoded', 'a=1'),
    );
    const [first, second] = await Promise.all([readForm(request), readForm(request)]);
    expect(first).toBe(second);
  });

  it('a rejection is cached: a non-form body keeps rejecting identically', async () => {
    const request = mapWebRequestToFrameworkRequest(formRequest('application/json', '{}'));
    await expect(readForm(request)).rejects.toThrow(UnsupportedFormEncodingError);
    await expect(readForm(request)).rejects.toThrow(UnsupportedFormEncodingError);
  });

  it('bytes() still resolves after a form read (the memoized read is shared)', async () => {
    const request = mapWebRequestToFrameworkRequest(
      formRequest('application/x-www-form-urlencoded', 'a=1'),
    );
    await readForm(request);
    expect(await request.bytes()).toEqual(enc.encode('a=1'));
  });

  it('a bodyless GET performs no read, and its form read refuses with the 415', async () => {
    const request = mapWebRequestToFrameworkRequest(
      new Request('https://example.com/', { method: 'GET' }),
    );
    await expect(readForm(request)).rejects.toThrow(UnsupportedFormEncodingError);
    expect(await request.bytes()).toEqual(new Uint8Array(0));
  });
});

describe('fetch-mapping | full round-trip', () => {
  it('preserves method, headers, body', async () => {
    const body = '{"data":"test"}';
    const request = new Request('https://example.com/echo', {
      method: 'PATCH',
      headers: { 'X-Request-Id': '123' },
      body,
    });

    const frameworkRequest = await mapWebRequestToFrameworkRequest(request);
    const jsonBody = await frameworkRequest.json();
    expect(jsonBody).toEqual({ data: 'test' });

    const snapshot: ResponseSnapshot = {
      streaming: false,
      status: 201,
      headers: new Headers({ Location: '/echo/1' }),
      body: 'created',
    };

    const response = mapSnapshotToWebResponse(snapshot);
    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe('/echo/1');
  });
});

describe('fetch-mapping | formData reads the PUBLIC headers (M94b review)', () => {
  it('honours a middleware rewriting content-type onto a form type', async () => {
    // The native request says text/plain; a middleware normalizes it. Reading
    // the native object made this throw the 415 while the kernel's inject()
    // and MockRequest — which read their public headers — parsed it: the three
    // producers disagreeing is what the one shared parse exists to prevent.
    const request = mapWebRequestToFrameworkRequest(
      new Request('http://test.local/f', { method: 'POST', body: 'a=1&b=2' }),
    );
    request.headers.set('content-type', 'application/x-www-form-urlencoded');

    const form = await request.formData!();
    expect([...form.entries()]).toEqual([
      ['a', '1'],
      ['b', '2'],
    ]);
  });

  it('honours a middleware rewriting content-type AWAY from a form type', async () => {
    const request = mapWebRequestToFrameworkRequest(
      new Request('http://test.local/f', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'a=1',
      }),
    );
    request.headers.set('content-type', 'application/json');

    await expect(request.formData!()).rejects.toThrow(UnsupportedFormEncodingError);
  });
});

describe('mapWebRequestToFrameworkRequest identity guard', () => {
  it('guards user, tenant and locale through the request prototype', () => {
    const request = mapWebRequestToFrameworkRequest(new Request('http://localhost/'));
    expect(['user', 'tenant', 'locale'].filter((field) => Object.hasOwn(request, field))).toEqual(
      [],
    );
    request.user = { id: 'first', roles: [] };
    expect(() => {
      request.user = { id: 'second', roles: [] };
    }).toThrow('ctx.request.user has already been set');
    expect(request.user.id).toBe('first');
    expect(Object.keys(request)).not.toContain('user');
  });
});

describe('M131b 3.4 body read failures', () => {
  for (const cap of [undefined, 100]) {
    for (const cause of [
      new Error('aborted CANARY'),
      new DOMException('CANARY', 'AbortError'),
      'CANARY',
    ]) {
      it(`brands a failed body read with cap ${cap} and cause ${String(cause)}`, async () => {
        const { RequestBodyReadError } = await import('../../src/index.ts');
        const { httpStatusHintOf } = await import('@setu-ts/common');
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(cause);
          },
        });
        const raw = new Request('http://test/', {
          method: 'POST',
          body: stream,
          duplex: 'half',
        } as RequestInit);
        const request = mapWebRequestToFrameworkRequest(raw, cap);
        const failure = await request.bytes().catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(RequestBodyReadError);
        expect((failure as Error).cause).toBe(cause);
        expect(httpStatusHintOf(failure)).toMatchObject({
          status: 400,
          detail: 'The request body could not be read; the client closed the connection.',
        });
        expect((failure as Error).message).not.toContain('CANARY');
        await expect(request.text()).rejects.toBe(failure);
      });
    }
  }
  it('maps Bun native size rejection to 413', async () => {
    const { RequestBodyTooLargeError } = await import('../../src/index.ts');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('Request body exceeded maxRequestBodySize'));
      },
    });
    const raw = new Request('http://test/', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);
    await expect(mapWebRequestToFrameworkRequest(raw, 100).bytes()).rejects.toBeInstanceOf(
      RequestBodyTooLargeError,
    );
  });
});

it('M131b 3.4 maps an uncapped Bun native size refusal without inventing a limit', async () => {
  const { RequestBodyTooLargeError } = await import('../../src/index.ts');
  const { httpStatusHintOf } = await import('@setu-ts/common');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error('Request body exceeded maxRequestBodySize'));
    },
  });
  const raw = new Request('http://test/', {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit);
  const error = await mapWebRequestToFrameworkRequest(raw)
    .bytes()
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(RequestBodyTooLargeError);
  expect((error as InstanceType<typeof RequestBodyTooLargeError>).maxBodyBytes).toBe(Infinity);
  expect(httpStatusHintOf(error)).toMatchObject({
    status: 413,
    detail: 'Request body exceeds the runtime maximum size.',
  });
});

it.each([undefined, 100])(
  'M131b 3.4 brands reader acquisition failures with cap %s',
  async (cap) => {
    const { RequestBodyReadError } = await import('../../src/index.ts');
    const raw = new Request('http://test/', { method: 'POST', body: 'locked' });
    const reader = raw.body!.getReader();
    try {
      await expect(mapWebRequestToFrameworkRequest(raw, cap).bytes()).rejects.toBeInstanceOf(
        RequestBodyReadError,
      );
    } finally {
      reader.releaseLock();
    }
  },
);

it.each([
  ['a string', 'x'.repeat(50)],
  ['a view of another type', new Uint16Array(1)],
])('refuses %s in a body under a cap, instead of reading on', async (_name, chunk) => {
  const { RequestBodyReadError } = await import('../../src/index.ts');
  let pulls = 0;
  const body = new ReadableStream<unknown>(
    {
      pull(controller) {
        controller.enqueue(pulls++ === 0 ? chunk : new Uint8Array(50));
        if (pulls === 5) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const raw = new Request('http://test/', { method: 'POST', body, duplex: 'half' } as RequestInit);
  const error = await mapWebRequestToFrameworkRequest(raw, 10)
    .bytes()
    .catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(RequestBodyReadError);
  expect((error as Error).cause).toBeInstanceOf(TypeError);
  expect(pulls).toBe(1);
});

describe('a served signal whose host aborts with plain text', () => {
  /** Maps a request the way the Node adapter serves it. */
  function served(raw: Request): IRequest {
    return mapWebRequestToFrameworkRequest(raw, undefined, undefined, {
      scheme: 'http',
      rebindAbortReason: true,
    });
  }

  /** The signal of a mapped request, which a real web Request always carries. */
  function signalOf(request: IRequest): AbortSignal {
    const signal = request.signal;
    if (signal === undefined) throw new Error('the mapped request carries no signal');
    return signal;
  }

  it('raises a client that left as the platform AbortError', () => {
    const controller = new AbortController();
    const raw = new Request('http://localhost/left', { signal: controller.signal });
    const request = served(raw);
    controller.abort('Error: aborted');
    const signal = signalOf(request);
    expect(signal.aborted).toBe(true);
    const reason = signal.reason as { name?: string } | undefined;
    expect(reason?.name).toBe('AbortError');
    let thrown: unknown;
    try {
      signal.throwIfAborted();
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { name?: string }).name).toBe('AbortError');
  });

  it('keeps a reason of its own unchanged', () => {
    const controller = new AbortController();
    const raw = new Request('http://localhost/left', { signal: controller.signal });
    const request = served(raw);
    const mine = new Error('stopping on purpose');
    controller.abort(mine);
    expect(signalOf(request).reason).toBe(mine);
  });

  it('reports the AbortError when the raw signal had already aborted at first read', () => {
    const controller = new AbortController();
    const raw = new Request('http://localhost/left', { signal: controller.signal });
    controller.abort('Error: aborted');
    const signal = signalOf(served(raw));
    expect(signal.aborted).toBe(true);
    expect((signal.reason as { name?: string }).name).toBe('AbortError');
  });

  it('hands one bridged signal out however often it is read', () => {
    const raw = new Request('http://localhost/live');
    const request = served(raw);
    const signal = signalOf(request);
    expect(signalOf(request)).toBe(signal);
    expect(signal.aborted).toBe(false);
  });

  it('leaves an in-process request its own signal and reason', () => {
    const controller = new AbortController();
    const raw = new Request('http://localhost/left', { signal: controller.signal });
    const request = mapWebRequestToFrameworkRequest(raw);
    const mine = new Error('stopping on purpose');
    controller.abort(mine);
    // undici hands its own signal wrapper out; what the request must keep is
    // the caller's reason, unchanged.
    const signal = signalOf(request);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(mine);
  });
});
