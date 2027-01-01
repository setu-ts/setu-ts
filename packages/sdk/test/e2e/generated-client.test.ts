import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';
/**
 * End-to-end test for generated client code against the REAL `HttpClient`.
 *
 * Builds the client via `createClient({ baseUrl, fetch })` with an injected
 * fake `fetch`, then invokes generated methods end-to-end. This proves the
 * generated client runs against the real client (not a hand-rolled fake) and
 * that generated paths are relative and correctly formatted.
 */

import { describe, expect, it } from 'vitest';
import { createClient, HttpClientError } from '../../src/index.ts';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createApi, isGetUserByIdError } from '../fixtures/generated-client.ts';
import type { NotFound } from '../fixtures/generated-client.ts';
import { createApi as createParamsApi } from '../fixtures/params-client.ts';
import * as redirectClient from '../fixtures/redirect-client.ts';
import type { ClientResponse } from '../../src/index.ts';

function makeFetch(handler: (req: Request) => Response | Promise<Response>) {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    return Promise.resolve(handler(req));
  };
}

describe('generated-client e2e', () => {
  it('generates a required key once, reuses it on retry, and accepts a per-call key', async () => {
    const keys: (string | null)[] = [];
    const client = createClient({
      baseUrl: 'https://api.example.com',
      retry: { limit: 2, delayMs: 0, backoff: 'fixed' },
      fetch: makeFetch(async (req) => {
        expect(req.method).toBe('POST');
        expect(await req.json()).toEqual({ item: 'book' });
        keys.push(req.headers.get('X-Order-Key'));
        expect(req.headers.has('Idempotency-Key')).toBe(false);
        return keys.length === 1
          ? new Response(null, { status: 503 })
          : new Response(null, { status: 204 });
      }),
    });
    const api = createApi(client);
    const body = { item: 'book' };
    expect((await api.createOrder({ body })).status).toBe(204);
    expect((await api.createOrder({ body }, { idempotencyKey: 'k' })).status).toBe(204);
    expect(keys[0]).toEqual(expect.any(String));
    expect(keys[0]).not.toBe('');
    expect(keys).toEqual([keys[0], keys[0], 'k']);
  });

  it('returns the bytes of a declared binary download as a Blob', async () => {
    const bytes = new Uint8Array([0, 128, 255]);
    const api = createApi(
      createClient({
        baseUrl: 'https://api.example.com',
        fetch: makeFetch(
          () => new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }),
        ),
      }),
    );
    const response: ClientResponse<Blob> = await api.download();
    expect(response.data).toBeInstanceOf(Blob);
    expect(new Uint8Array(await response.data!.arrayBuffer())).toEqual(bytes);
  });

  it('sends JSON object parts with a MIME type and preserves JSON-only file parts', async () => {
    const file = new File(['{"file":true}'], 'data.json', { type: 'application/json' });
    const api = createApi(
      createClient({
        baseUrl: 'https://api.example.com',
        fetch: makeFetch(async (req) => {
          const form = await req.formData();
          const metadata = form.get('metadata');
          const upload = form.get('file');
          expect(metadata).toBeInstanceOf(Blob);
          expect(upload).toBeInstanceOf(File);
          if (!(metadata instanceof Blob) || !(upload instanceof File)) {
            throw new Error('Expected two multipart file entries');
          }
          expect(metadata.type).toBe('application/json');
          expect(await metadata.text()).toBe('{"name":"Ada"}');
          expect(upload.name).toBe('data.json');
          expect(upload.type).toBe('application/json');
          expect(await upload.text()).toBe('{"file":true}');
          return new Response(null, { status: 204 });
        }),
      }),
    );
    await api.upload({ body: { metadata: { name: 'Ada' }, file } });
  });

  it('passes FormData and caller-created JSON Blobs through unchanged', async () => {
    const observed: RequestInit['body'][] = [];
    const api = createApi(
      createClient({
        baseUrl: 'https://api.example.com',
        fetch: (input, init) => {
          observed.push(init?.body);
          return makeFetch(async (req) => {
            const metadata = (await req.formData()).get('metadata');
            expect(metadata).toBeInstanceOf(Blob);
            if (!(metadata instanceof Blob)) throw new Error('Expected a JSON Blob');
            expect(metadata.type).toBe('application/vnd.example+json');
            expect(await metadata.text()).toBe('{"original":true}');
            return new Response(null, { status: 204 });
          })(input, init);
        },
      }),
    );
    const metadata = new Blob(['{"original":true}'], { type: 'application/vnd.example+json' });
    const file = new File(['{}'], 'data.json', { type: 'application/json' });
    const form = new FormData();
    form.append('metadata', metadata);
    form.append('file', file);
    await api.upload({ body: form });
    await api.upload({ body: { metadata, file } });
    expect(observed[0]).toBe(form);
  });

  it('omits optional multipart bodies and optional JSON fields that were not supplied', async () => {
    const observed: Request[] = [];
    const api = createApi(
      createClient({
        baseUrl: 'https://api.example.com',
        fetch: makeFetch((req) => {
          observed.push(req);
          return new Response(null, { status: 204 });
        }),
      }),
    );
    await api.upload();
    await api.upload({});
    await api.upload({ body: { file: new Blob(['{}'], { type: 'application/json' }) } });
    expect(observed.map((req) => req.body === null)).toEqual([true, true, false]);
    expect((await observed[2]!.formData()).has('metadata')).toBe(false);
  });

  it('keeps the per-call key in the configured header across a 503 retry', async () => {
    const keys: (string | null)[] = [];
    const client = createClient({
      baseUrl: 'https://api.example.com',
      idempotency: { header: 'X-Operation-Key' },
      retry: { limit: 2, delayMs: 0, backoff: 'fixed' },
      fetch: makeFetch((req) => {
        keys.push(req.headers.get('X-Operation-Key'));
        return keys.length === 1
          ? new Response('busy', { status: 503 })
          : Response.json({ id: '1', name: 'Ada' });
      }),
    });
    const response = await createApi(client).getUserById('1', { idempotencyKey: 'order-123' });
    expect(response.data).toEqual({ id: '1', name: 'Ada' });
    expect(keys).toEqual(['order-123', 'order-123']);
  });

  it('refuses a malformed per-call key before any network call', async () => {
    let calls = 0;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch(() => {
        calls++;
        return Response.json({ id: '1', name: 'Ada' });
      }),
    });
    const api = createApi(client);
    for (const key of ['bad\r\nX-Injected: 1', 'quote"', '']) {
      await expect(api.getUserById('1', { idempotencyKey: key })).rejects.toBeInstanceOf(
        RangeError,
      );
    }
    expect(calls).toBe(0);
  });

  it('passes the per-call signal to fetch and aborts an in-flight request', async () => {
    const controller = new AbortController();
    let observedSignal: AbortSignal | null | undefined;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          observedSignal = init?.signal;
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
          controller.abort(new DOMException('cancelled', 'AbortError'));
        }),
    });
    await expect(
      createApi(client).getUserById('1', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(observedSignal?.aborted).toBe(true);
  });

  it('sends no key when the per-call options are omitted', async () => {
    const keys: (string | null)[] = [];
    const client = createClient({
      baseUrl: 'https://api.example.com',
      idempotency: {},
      fetch: makeFetch((req) => {
        keys.push(req.headers.get('Idempotency-Key'));
        return Response.json([]);
      }),
    });
    await createApi(client).listUsers();
    expect(keys).toEqual([null]);
  });

  it('does not forward extra JavaScript caller properties from per-call options', async () => {
    const methods: string[] = [];
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch((req) => {
        methods.push(req.method);
        return Response.json([]);
      }),
    });
    const request = { idempotencyKey: 'safe-key', method: 'DELETE' };
    await createApi(client).listUsers(undefined, request);
    expect(methods).toEqual(['GET']);
  });

  it('follows a real 303 and exposes only the target response', async () => {
    const port = await nodeUnusedPort();

    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.router.get('/redirect', (ctx) => ctx.response.redirect('/target', 303));
    app.router.get('/target', (ctx) => ctx.response.json({ followed: true }));
    await app.start({ hostname: '127.0.0.1', port });
    try {
      const client = createClient({ baseUrl: `http://127.0.0.1:${port}` });
      const response = await redirectClient.createApi(client).followRedirect();
      expect(response.status).toBe(200);
      expect(response.data).toEqual({ followed: true });
    } finally {
      await app.stop();
    }
  });

  it('narrows an unfollowed 303 (no Location) through the generated guard', async () => {
    const port = await nodeUnusedPort();

    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.router.get('/redirect', (ctx) => ctx.response.status(303).text('no location'));
    await app.start({ hostname: '127.0.0.1', port });
    try {
      const client = createClient({ baseUrl: `http://127.0.0.1:${port}` });
      const error = await redirectClient
        .createApi(client)
        .followRedirect()
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(redirectClient.isFollowRedirectError(error)).toBe(true);
      if (redirectClient.isFollowRedirectError(error)) expect(error.status).toBe(303);
    } finally {
      await app.stop();
    }
  });

  it('calls a generated GET method through createClient with injected fetch', async () => {
    let lastUrl = '';
    let lastMethod = '';
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch((req) => {
        lastUrl = req.url;
        lastMethod = req.method;
        return new Response(JSON.stringify({ id: '1', name: 'Test User' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    });

    const api = createApi(client);
    const resp: ClientResponse<{ id: string; name: string }> = await api.getUserById('1');

    expect(lastMethod).toBe('GET');
    // Path must be relative (no leading slash) — HttpClient rejects leading slash.
    expect(lastUrl).toBe('https://api.example.com/users/1');
    expect(resp.data).toEqual({ id: '1', name: 'Test User' });
  });

  it('forwards query params through generated code with relative path', async () => {
    let lastUrl = '';
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch((req) => {
        lastUrl = req.url;
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    });

    const api = createApi(client);
    const resp = await api.listUsers({ page: 2, limit: 10 });

    expect(lastUrl).toBe('https://api.example.com/users?page=2&limit=10');
    expect(resp.data).toEqual([]);
  });

  it('propagates a non-2xx response as HttpClientError through generated code', async () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch(
        () =>
          new Response(JSON.stringify({ detail: 'not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    });

    const api = createApi(client);
    await expect(api.getUserById('999')).rejects.toThrow();
  });

  it('substitutes a path placeholder that shares a segment with literal text', async () => {
    let lastUrl = '';
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch((req) => {
        lastUrl = req.url;
        return new Response(JSON.stringify({ size: 12 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    });

    const api = createParamsApi(client);
    // `/tenants/{tenantId}/files/{fileId}.json` — the second placeholder is not a
    // whole segment, and used to be emitted as the literal text `{fileId}.json`.
    const resp = await api.downloadFileMetadata('acme', 'report 1');

    expect(lastUrl).toBe('https://api.example.com/tenants/acme/files/report%201.json');
    expect(resp.data).toEqual({ size: 12 });
  });

  it('stringifies a non-string header and omits an unset optional header', async () => {
    let headerNames: string[] = [];
    let retryCount: string | null = null;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch((req) => {
        headerNames = [...req.headers.keys()];
        retryCount = req.headers.get('x-retry-count');
        return new Response(null, { status: 204 });
      }),
    });

    const api = createParamsApi(client);
    // `X-Retry-Count` has an `integer` schema; only it is supplied.
    await api.pingService({ xRetryCount: 3 });

    expect(retryCount).toBe('3');
    expect(headerNames).not.toContain('x-api-key');
  });

  it('sends a required query parameter and required JSON body', async () => {
    let lastUrl = '';
    let lastBody = '';
    let contentType: string | null = null;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch(async (req) => {
        lastUrl = req.url;
        contentType = req.headers.get('content-type');
        lastBody = await req.text();
        return new Response(JSON.stringify({ id: 'u1' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    });

    const api = createParamsApi(client);
    // `opts` is REQUIRED here because both `format` and the body are required.
    const resp = await api.createReport({ format: 'csv', body: { id: 'u1', age: 30 } });

    expect(lastUrl).toBe('https://api.example.com/reports?format=csv');
    expect(contentType).toBe('application/json');
    expect(JSON.parse(lastBody)).toEqual({ id: 'u1', age: 30 });
    expect(resp.data).toEqual({ id: 'u1' });
  });
});

describe('typed error responses (X11-7)', () => {
  it('narrows a real thrown HttpClientError to its DECLARED body type', async () => {
    // The types are real, not decorative: `body` is `NotFound` inside the
    // guard, where before this it was `unknown` for every declared 4xx.
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch(
        () =>
          new Response(JSON.stringify({ code: 'gone', detail: 'no such user' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    });

    try {
      await createApi(client).getUserById('1');
      throw new Error('expected the 404 to throw');
    } catch (e) {
      expect(isGetUserByIdError(e)).toBe(true);
      if (!isGetUserByIdError(e)) return;
      if (e.status === 404) {
        // Compile-time: assigning to `NotFound` only type-checks because the
        // guard narrowed `body` by the literal status.
        const body: NotFound = e.body;
        expect(body.code).toBe('gone');
        expect(body.detail).toBe('no such user');
        // The NEGATIVE half, and the only assertion that proves the emitted
        // body type is PRECISE rather than merely present: `conflictingId`
        // belongs to the 409 arm. An over-wide arm — `unknown` widened back, or
        // a `Record<string, unknown>` — would satisfy every runtime assertion
        // in this file while typing nothing, and an unused `@ts-expect-error`
        // is itself a compile error, so this cannot rot into a no-op.
        /* eslint-disable @typescript-eslint/no-unused-expressions -- the access is the type assertion */
        // @ts-expect-error - the 404 body carries no `conflictingId`
        e.body.conflictingId;
        /* eslint-enable @typescript-eslint/no-unused-expressions */
      } else {
        throw new Error(`unexpected status ${e.status}`, { cause: e });
      }
    }
  });

  it('narrows the OTHER arm to its own body shape', async () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch(
        () =>
          new Response(JSON.stringify({ conflictingId: 'u2' }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    });

    try {
      await createApi(client).getUserById('1');
      throw new Error('expected the 409 to throw');
    } catch (e) {
      if (!isGetUserByIdError(e) || e.status !== 409)
        throw new Error('expected a 409 arm', { cause: e });
      const id: string = e.body.conflictingId;
      expect(id).toBe('u2');
    }
  });

  it('reports false for a status the document does not declare', async () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: makeFetch(() => new Response('nope', { status: 500 })),
    });

    try {
      await createApi(client).getUserById('1');
      throw new Error('expected the 500 to throw');
    } catch (e) {
      expect(e).toBeInstanceOf(HttpClientError);
      expect(isGetUserByIdError(e)).toBe(false);
    }
  });
});
