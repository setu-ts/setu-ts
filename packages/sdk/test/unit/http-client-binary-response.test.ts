/**
 * `ClientRequest.binaryResponse` (M143k §3.2, §3.15): a non-JSON 2xx body is
 * returned as a `Blob`, JSON is still parsed, an event stream is never read
 * whole, and the empty-body cases stay `undefined`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { HttpClient } from '../../src/http/http-client.ts';
import { createClient } from '../../src/sdk.ts';
import type { ClientOptions, IClientTiming } from '../../src/http/contracts.ts';

const timing: IClientTiming = { now: () => 0, sleep: () => Promise.resolve() };

/** A client whose fetch answers one fixed response. */
function clientFor(response: Response, overrides: Partial<ClientOptions> = {}): HttpClient {
  return new HttpClient({
    baseUrl: 'https://api.example.com',
    timing,
    fetch: () => Promise.resolve(response),
    ...overrides,
  });
}

describe('ClientRequest.binaryResponse', () => {
  it('returns a Blob with its bytes and type for a non-JSON 2xx', async () => {
    const cases: ReadonlyArray<readonly [string, BodyInit, Uint8Array]> = [
      ['application/octet-stream', new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])],
      ['text/plain', 'hello', new TextEncoder().encode('hello')],
      [
        'image/png',
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      ],
    ];
    for (const [contentType, body, expected] of cases) {
      const client = clientFor(
        new Response(body, { status: 200, headers: { 'Content-Type': contentType } }),
      );
      const res = await client.request<Blob>({ method: 'GET', path: 'x', binaryResponse: true });
      const data = res.data;
      expect(data).toBeInstanceOf(Blob);
      if (!(data instanceof Blob)) throw new Error('expected a Blob');
      expect(data.type).toBe(contentType);
      expect(new Uint8Array(await data.arrayBuffer())).toEqual(expected);
    }
  });

  it('still parses JSON, including every +json suffix', async () => {
    for (const contentType of [
      'application/json',
      'application/problem+json',
      'application/vnd.api+json',
    ]) {
      const client = clientFor(
        new Response(JSON.stringify({ ok: contentType }), {
          status: 200,
          headers: { 'Content-Type': contentType },
        }),
      );
      const res = await client.request<{ ok: string }>({
        method: 'GET',
        path: 'x',
        binaryResponse: true,
      });
      expect(res.data).toEqual({ ok: contentType });
    }
  });

  it('never reads an event stream whole', async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: x\n\n'));
        // Never closed: awaiting the body would hang this test.
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = clientFor(
      new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );
    const res = await client.request({ method: 'GET', path: 'x', binaryResponse: true });
    expect(res.data).toBeUndefined();
    expect(cancelled).toBe(true);
  });

  it('returns a Blob when the response has no Content-Type', async () => {
    // A string body would make Response add `text/plain`; bytes leave the header unset.
    const response = new Response(new TextEncoder().encode('raw'), { status: 200 });
    expect(response.headers.get('Content-Type')).toBeNull();
    const client = clientFor(response);
    const res = await client.request<Blob>({ method: 'GET', path: 'x', binaryResponse: true });
    expect(res.data).toBeInstanceOf(Blob);
    if (!(res.data instanceof Blob)) throw new Error('expected a Blob');
    expect(res.data.type).toBe('');
    expect(await res.data.text()).toBe('raw');
  });

  it('returns a size-0 Blob for an empty body with a non-204 status', async () => {
    const client = clientFor(
      new Response('', { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }),
    );
    const res = await client.request<Blob>({ method: 'GET', path: 'x', binaryResponse: true });
    expect(res.data).toBeInstanceOf(Blob);
    if (!(res.data instanceof Blob)) throw new Error('expected a Blob');
    expect(res.data.size).toBe(0);
  });

  it('returns undefined for 204, 205, HEAD and Content-Length: 0', async () => {
    const responses: Response[] = [
      new Response(null, { status: 204 }),
      new Response(null, { status: 205 }),
      new Response(null, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }),
      new Response('', {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '0' },
      }),
    ];
    const methods = ['GET', 'GET', 'HEAD', 'GET'];
    for (const [index, response] of responses.entries()) {
      const client = clientFor(response);
      const res = await client.request({
        method: methods[index],
        path: 'x',
        binaryResponse: true,
      });
      expect(res.data).toBeUndefined();
    }
  });

  it('does not retry a keyed POST whose Blob read failed', async () => {
    const failure = new Error('stream failed');
    let calls = 0;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timing,
      retry: { limit: 3, delayMs: 1, backoff: 'fixed' },
      fetch: () => {
        calls++;
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(failure);
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/octet-stream' } },
          ),
        );
      },
    });
    await expect(
      client.request({
        method: 'POST',
        path: 'x',
        idempotencyKey: 'mine',
        binaryResponse: true,
      }),
    ).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  it('leaves a text/plain body undefined without the flag', async () => {
    const client = clientFor(
      new Response('hello', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
    );
    const res = await client.request({ method: 'GET', path: 'x' });
    expect(res.data).toBeUndefined();
  });

  it('passes the Blob to response interceptors', async () => {
    let seen: unknown;
    const client = clientFor(
      new Response('bytes', {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
      {
        responseInterceptors: [
          (response) => {
            seen = response.data;
            return response;
          },
        ],
      },
    );
    await client.request({ method: 'GET', path: 'x', binaryResponse: true });
    expect(seen).toBeInstanceOf(Blob);
  });
});
