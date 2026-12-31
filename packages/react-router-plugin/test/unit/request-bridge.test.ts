/**
 * Tests for the request/response bridge.
 *
 * Verifies GET carries no body, POST forwards buffered bytes, and web
 * Response → IResponse write-back covers buffered, streaming, and Set-Cookie
 * branches.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { HandlerResult } from '@setu-ts/common';
import { REQUEST_ORIGIN_STATE_KEY } from '@setu-ts/common';
import type { PopulateLoadContext, SsrRequestHandler } from '../../src/interfaces/index.ts';
import { bridgeRequestToRR } from '../../src/handler/request-bridge.ts';
import { servicesContext, userContext } from '../../src/handler/context-keys.ts';
import {
  createFakeLoadContextFactory,
  FakeRouterContextProvider,
} from '../fixtures/fake-handler.ts';

describe('request-bridge', () => {
  it('passes the public URL to loaders and keeps the URL without publication', async () => {
    const { ctx } = buildCtx();
    let received = '';
    const handler: SsrRequestHandler = (request) => {
      received = request.url;
      return Promise.resolve(new Response('ok'));
    };
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());
    expect(received).toBe(ctx.request.url);
    ctx.state.set(REQUEST_ORIGIN_STATE_KEY, { protocol: 'https', host: 'public.example' });
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());
    expect(received).toBe('https://public.example/');
  });

  it('sends the bytes of a response whose body is not a web stream', async () => {
    const { ctx, respState } = buildCtx();
    // A fetch polyfill's Response keeps its body in a stream type of its own.
    const response = Object.defineProperty(new Response('page', { status: 201 }), 'body', {
      value: {},
    });
    await bridgeRequestToRR(ctx, () => Promise.resolve(response), createFakeLoadContextFactory());
    expect(respState.status).toBe(201);
    expect(respState.streamed).toBe(false);
    expect(new TextDecoder().decode(respState.sent)).toBe('page');
  });

  // Build a minimal IRequestContext mock capturing response state.
  function buildCtx(overrides?: { method?: string; body?: Uint8Array }): {
    ctx: Parameters<typeof bridgeRequestToRR>[0];
    respState: {
      status: number;
      headers: Map<string, string>;
      setCookies: string[];
      streamed: boolean;
      sent: Uint8Array | undefined;
    };
  } {
    const controller = new AbortController();
    const respState = {
      status: 200,
      headers: new Map<string, string>(),
      setCookies: [] as string[],
      streamed: false,
      sent: undefined as Uint8Array | undefined,
    };

    const handlerResult: HandlerResult = {
      __handlerResult: true,
    } as HandlerResult;

    const method = overrides?.method ?? 'GET';

    return {
      ctx: {
        id: 'r1',
        request: {
          method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS',
          url: 'http://localhost/',
          path: '/',
          headers: new Headers(),
          json: (): Promise<Record<string, unknown>> => Promise.resolve({}),
          text: (): Promise<string> => Promise.resolve(''),
          bytes: (): Promise<Uint8Array> => Promise.resolve(overrides?.body ?? new Uint8Array()),
        },
        response: {
          status(c: number) {
            respState.status = c;
            return this;
          },
          header(name: string, value: string) {
            if (name.toLowerCase() !== 'set-cookie') {
              respState.headers.set(name, value);
            }
            return this;
          },
          appendHeader(name: string, value: string) {
            const lower = name.toLowerCase();
            if (lower === 'set-cookie') {
              respState.setCookies.push(value);
            } else {
              // Track appended non-cookie headers
              const existing = respState.headers.get(name);
              if (existing) {
                respState.headers.set(name, existing + ', ' + value);
              } else {
                respState.headers.set(name, value);
              }
            }
            return this;
          },
          send(b?: Uint8Array | undefined) {
            respState.sent = b;
            return handlerResult;
          },
          stream(_s: ReadableStream) {
            respState.streamed = true;
            return handlerResult;
          },
          json(_b: unknown) {
            return handlerResult;
          },
          text(_b: string) {
            return handlerResult;
          },
          redirect(_u: string) {
            return handlerResult;
          },
          snapshot() {
            return { streaming: false, body: null };
          },
        } as never,
        services: {} as never,
        params: {},
        query: {},
        state: new Map(),
        startTime: 0,
        signal: controller.signal,
      } as never,
      respState,
    };
  }

  it('GET request builds a Request with NO body and does not throw', async () => {
    let receivedMethod = '';
    let hasBody = false;

    const handler: SsrRequestHandler = (_req) => {
      receivedMethod = _req.method;
      hasBody = _req.body !== null;
      return Promise.resolve(new Response('<html></html>'));
    };

    const { ctx } = buildCtx({ method: 'GET' });
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(receivedMethod).toBe('GET');
    expect(hasBody).toBe(false);
  });

  it('POST request forwards buffered body to the handler', async () => {
    const postBody = new TextEncoder().encode(JSON.stringify({ key: 'val' }));
    let receivedBody = '';

    const handler: SsrRequestHandler = async (_req) => {
      receivedBody = await _req.text();
      return new Response('ok');
    };

    const { ctx } = buildCtx({ method: 'POST', body: postBody });
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(receivedBody).toBe(JSON.stringify({ key: 'val' }));
  });

  it('buffered Response maps correctly (status captured)', async () => {
    const handler: SsrRequestHandler = () =>
      Promise.resolve(
        new Response('<html>SSR</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      );

    const { ctx, respState } = buildCtx({ method: 'GET' });
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(respState.status).toBe(200);
  });

  it('streaming Response sets streamed flag on ctx.response', async () => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('streamed'));
        c.close();
      },
    });

    const handler: SsrRequestHandler = () =>
      Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );

    const { ctx, respState } = buildCtx({ method: 'GET' });
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(respState.streamed).toBe(true);
  });

  it('Set-Cookie headers are emitted via appendHeader', async () => {
    const handler: SsrRequestHandler = (_req) => {
      // handler receives request; we do not assert on it here
      const resp = new Response('<html>ok</html>');
      resp.headers.append('Set-Cookie', 'session=abc; HttpOnly');
      resp.headers.append('Set-Cookie', 'token=xyz; Secure');
      return Promise.resolve(resp);
    };

    const { ctx, respState } = buildCtx({ method: 'GET' });
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(respState.setCookies).toContain('session=abc; HttpOnly');
    expect(respState.setCookies).toContain('token=xyz; Secure');
  });

  it("a route's Cache-Control replaces the value already set; other headers still append", async () => {
    const handler: SsrRequestHandler = () => {
      const resp = new Response('<html>ok</html>');
      resp.headers.set('Cache-Control', 'public, s-maxage=60');
      resp.headers.set('Vary', 'Accept-Language');
      resp.headers.append('Set-Cookie', 'a=1');
      resp.headers.append('Set-Cookie', 'b=2');
      return Promise.resolve(resp);
    };

    const { ctx, respState } = buildCtx({ method: 'GET' });
    // The session plugin marked the page before the route ran.
    respState.headers.set('cache-control', 'private, no-store');
    respState.headers.set('vary', 'Cookie');
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(respState.headers.get('cache-control')).toBe('public, s-maxage=60');
    expect(respState.headers.get('vary')).toBe('Cookie, Accept-Language');
    expect(respState.setCookies).toEqual(['a=1', 'b=2']);
  });

  it('built Request carries ctx.request.method/url/headers', async () => {
    let receivedMethod = '';
    let receivedUrl = '';
    let receivedContentType = '';

    const handler: SsrRequestHandler = (_req) => {
      receivedMethod = _req.method;
      receivedUrl = _req.url;
      receivedContentType = _req.headers.get('Content-Type') ?? '';
      return Promise.resolve(new Response('ok'));
    };

    const { ctx } = buildCtx({ method: 'POST' });
    ctx.request.headers.set('Content-Type', 'application/json');
    (ctx.request as { url: string }).url = 'http://localhost/foo?bar=1';

    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(receivedMethod).toBe('POST');
    expect(receivedUrl).toBe('http://localhost/foo?bar=1');
    expect(receivedContentType).toBe('application/json');
  });

  it('passes the provider built by the factory, not a plain object', async () => {
    // Regression: react-router@8 answers 500 Unexpected Server Error unless the
    // context is a real RouterContextProvider instance.
    let capturedContext: unknown = null;

    const handler: SsrRequestHandler = (_req, loadContext) => {
      capturedContext = loadContext;
      return Promise.resolve(new Response('ok'));
    };

    const { ctx } = buildCtx({ method: 'GET' });
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(capturedContext).toBeInstanceOf(FakeRouterContextProvider);
  });

  it('populateLoadContext augments the defaults rather than replacing them', async () => {
    const requestIdContext = { defaultValue: null } as { defaultValue: string | null };
    let capturedContext: FakeRouterContextProvider | null = null;

    const handler: SsrRequestHandler = (_req, loadContext) => {
      capturedContext = loadContext as FakeRouterContextProvider;
      return Promise.resolve(new Response('ok'));
    };

    const populate: PopulateLoadContext = (c, context) => {
      context.set(requestIdContext, c.id);
    };

    const { ctx } = buildCtx({ method: 'GET' });
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory(), populate);

    expect(capturedContext).not.toBe(null);
    // The app value landed...
    expect(capturedContext!.get(requestIdContext)).toBe('r1');
    // ...and the plugin defaults survived it.
    expect(capturedContext!.get(servicesContext)).toBe(ctx.services);
    expect(capturedContext!.get(userContext)).toBe(null);
  });

  it('builds a fresh provider per request so values never leak between requests', async () => {
    const leakKey = { defaultValue: null } as { defaultValue: string | null };
    const seen: (string | null)[] = [];
    let first = true;

    const handler: SsrRequestHandler = (_req, loadContext) => {
      const context = loadContext as FakeRouterContextProvider;
      seen.push(context.get(leakKey));
      if (first) {
        context.set(leakKey, 'from-request-1');
        first = false;
      }
      return Promise.resolve(new Response('ok'));
    };

    const factory = createFakeLoadContextFactory();
    await bridgeRequestToRR(buildCtx({ method: 'GET' }).ctx, handler, factory);
    await bridgeRequestToRR(buildCtx({ method: 'GET' }).ctx, handler, factory);

    expect(seen).toEqual([null, null]);
  });

  it('ctx.signal is wired into the web Request', async () => {
    let receivedSignal: AbortSignal | undefined;

    const { ctx, respState } = buildCtx({ method: 'GET' });
    const handler: SsrRequestHandler = (_req) => {
      receivedSignal = _req.signal as AbortSignal | undefined;
      return Promise.resolve(new Response('ok'));
    };

    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    // Signal was already connected; assert no thrown exception confirms wiring.
    expect(respState.status).toBe(200);
    expect(receivedSignal).toBeDefined();
    expect(receivedSignal!.aborted).toBe(false);
  });
  it('sends no body for a bodyless 204 response', async () => {
    const { ctx, respState } = buildCtx();
    let sent: readonly unknown[] | undefined;
    ctx.response.send = (...body) => {
      sent = body;
      return { __handlerResult: true } as HandlerResult;
    };
    await bridgeRequestToRR(
      ctx,
      () => Promise.resolve(new Response(null, { status: 204 })),
      createFakeLoadContextFactory(),
    );
    expect(respState.status).toBe(204);
    // An empty byte array would be given a content type.
    expect(sent).toEqual([]);
    expect(respState.streamed).toBe(false);
  });
});

/**
 * Additional dedicated test for abort signal propagation (A6 focused).
 */
describe('request-bridge abort signal', () => {
  function buildAbortCtx(): {
    ctx: Parameters<typeof bridgeRequestToRR>[0];
    controller: AbortController;
  } {
    const controller = new AbortController();
    return {
      ctx: {
        id: 'r1',
        request: {
          method: 'GET' as const,
          url: 'http://localhost/',
          path: '/',
          headers: new Headers(),
          json: (): Promise<Record<string, unknown>> => Promise.resolve({}),
          text: (): Promise<string> => Promise.resolve(''),
          bytes: (): Promise<Uint8Array> => Promise.resolve(new Uint8Array()),
        },
        response: {
          status(_c: number) {
            return this;
          },
          header(_n: string, _v: string) {
            return this;
          },
          appendHeader(_n: string, _v: string) {
            return this;
          },
          send() {
            return { __handlerResult: true } as never;
          },
          stream() {
            return { __handlerResult: true } as never;
          },
          json() {
            return { __handlerResult: true } as never;
          },
          text() {
            return { __handlerResult: true } as never;
          },
          redirect() {
            return { __handlerResult: true } as never;
          },
          snapshot() {
            return { streaming: false, body: null };
          },
        } as never,
        services: {} as never,
        params: {},
        query: {},
        state: new Map(),
        startTime: 0,
        signal: controller.signal,
      } as never,
      controller,
    };
  }

  it('ctx.signal is wired into the web Request (A6)', async () => {
    const { ctx } = buildAbortCtx();
    let receivedSignal: AbortSignal | undefined;

    const handler: SsrRequestHandler = (_req) => {
      receivedSignal = _req.signal as AbortSignal | undefined;
      return Promise.resolve(new Response('ok'));
    };

    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(receivedSignal).toBeDefined();
    expect(receivedSignal!.aborted).toBe(false);
  });

  it('aborting Controller propagates to bridged Request.signal.aborted (A6)', async () => {
    const { ctx, controller } = buildAbortCtx();
    let receivedSignal: AbortSignal | undefined;

    const handler: SsrRequestHandler = (_req) => {
      receivedSignal = _req.signal as AbortSignal | undefined;
      return Promise.resolve(new Response('ok'));
    };

    // Abort BEFORE awaiting handler
    controller.abort();

    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(receivedSignal).toBeDefined();
    expect(receivedSignal!.aborted).toBe(true);
  });
});

/**
 * The urlencoded body rewrite in the bridge (form-bytes.ts): a slow form body
 * is handed to the runtime spelled out, with the declared length following the
 * new bytes, and `ctx.request` is never touched.
 */
describe('request-bridge urlencoded body rewrite', () => {
  const encoder = new TextEncoder();

  /** `count` distinct bare pair names, joined with `&`. */
  function barePad(count: number): string {
    return Array.from({ length: count }, (_, index) => `b${index}`).join('&');
  }

  function buildPostCtx(body: Uint8Array): Parameters<typeof bridgeRequestToRR>[0] {
    const handlerResult = { __handlerResult: true } as HandlerResult;
    return {
      id: 'r1',
      request: {
        method: 'POST' as const,
        url: 'http://localhost/',
        path: '/',
        headers: new Headers(),
        json: (): Promise<Record<string, unknown>> => Promise.resolve({}),
        text: (): Promise<string> => Promise.resolve(''),
        bytes: (): Promise<Uint8Array> => Promise.resolve(body),
      },
      response: {
        status() {
          return this;
        },
        header() {
          return this;
        },
        appendHeader() {
          return this;
        },
        send() {
          return handlerResult;
        },
        stream() {
          return handlerResult;
        },
        json() {
          return handlerResult;
        },
        text() {
          return handlerResult;
        },
        redirect() {
          return handlerResult;
        },
        snapshot() {
          return { streaming: false, body: null };
        },
      } as never,
      services: {} as never,
      params: {},
      query: {},
      state: new Map(),
      startTime: 0,
      signal: new AbortController().signal,
    } as never;
  }

  it('rewrites 1001 bare pairs: the handler reads the same entries and the declared length follows the bytes', async () => {
    const body = encoder.encode(`intent=save&${barePad(1001)}`);
    const ctx = buildPostCtx(body);
    ctx.request.headers.set('content-type', 'application/x-www-form-urlencoded');
    ctx.request.headers.set('content-length', String(body.byteLength));

    let entries: [string, FormDataEntryValue][] = [];
    let declared = '';
    let received = -1;
    const handler: SsrRequestHandler = async (request) => {
      entries = [...(await request.clone().formData())];
      declared = request.headers.get('content-length') ?? '';
      received = (await request.arrayBuffer()).byteLength;
      return Promise.resolve(new Response('ok'));
    };
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    const original = await new Response(body, {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    }).formData();
    expect(entries).toEqual([...original]);
    // One `=` for each name that had none.
    expect(received).toBe(body.byteLength + 1001);
    expect(declared).toBe(String(received));
    // The original request's header is unchanged.
    expect(ctx.request.headers.get('content-length')).toBe(String(body.byteLength));
  });

  it('hands a small form through byte for byte', async () => {
    const ctx = buildPostCtx(encoder.encode('a=1&b=2'));
    ctx.request.headers.set('content-type', 'application/x-www-form-urlencoded');
    let text = '';
    const handler: SsrRequestHandler = async (request) => {
      text = await request.text();
      return Promise.resolve(new Response('ok'));
    };
    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());
    expect(text).toBe('a=1&b=2');
  });
});

/**
 * Multi-value non-cookie header round-trip (A7).
 */
describe('request-bridge multi-value headers', () => {
  function buildCtxWithHeadersCapture(): {
    ctx: Parameters<typeof bridgeRequestToRR>[0];
    capturedNonCookieHeaders: Map<string, string[]>;
  } {
    const controller = new AbortController();
    const capturedNonCookieHeaders = new Map<string, string[]>();

    return {
      ctx: {
        id: 'r1',
        request: {
          method: 'GET' as const,
          url: 'http://localhost/',
          path: '/',
          headers: new Headers(),
          json: (): Promise<Record<string, unknown>> => Promise.resolve({}),
          text: (): Promise<string> => Promise.resolve(''),
          bytes: (): Promise<Uint8Array> => Promise.resolve(new Uint8Array()),
        },
        response: {
          status(_c: number) {
            return this;
          },
          header(_n: string, _v: string) {
            return this;
          },
          appendHeader(name: string, value: string) {
            if (name.toLowerCase() !== 'set-cookie') {
              const existing = capturedNonCookieHeaders.get(name) ?? [];
              existing.push(value);
              capturedNonCookieHeaders.set(name, existing);
            }
            return this;
          },
          send() {
            return { __handlerResult: true } as never;
          },
          stream() {
            return { __handlerResult: true } as never;
          },
          json() {
            return { __handlerResult: true } as never;
          },
          text() {
            return { __handlerResult: true } as never;
          },
          redirect() {
            return { __handlerResult: true } as never;
          },
          snapshot() {
            return { streaming: false, body: null };
          },
        } as never,
        services: {} as never,
        params: {},
        query: {},
        state: new Map(),
        startTime: 0,
        signal: controller.signal,
      } as never,
      capturedNonCookieHeaders,
    };
  }

  it('multiple non-cookie header values are preserved via appendHeader (A7)', async () => {
    const { ctx, capturedNonCookieHeaders } = buildCtxWithHeadersCapture();

    // React Router returns two distinct X-Custom values.
    // Headers.entries() combines them as "val1, val2" for the same key.
    const resp = new Response('ok');
    // When there are multiple values for the same key, entries() yields one entry
    // with comma-separated values (except Set-Cookie which uses getSetCookie()).
    resp.headers.append('X-Custom', 'val1');
    resp.headers.append('X-Custom', 'val2');

    const handler: SsrRequestHandler = () => Promise.resolve(resp);

    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    // appendHeader ensures all values arrive; the capture shows the combined value.
    const values = capturedNonCookieHeaders.get('x-custom');
    expect(values).toBeDefined();
    expect(values!.length).toBeGreaterThanOrEqual(1);
    // With appendHeader, the first call captures 'val1'; subsequent entries get 'val2'.
    // Headers.entries() returns one entry with "val1, val2" since they share a key.
    expect(values!.some((v) => v.includes('val1') || v === 'val1')).toBe(true);
  });
});

/**
 * Stream cancel hand-off (M143l §3.15): the bridge hands the handler's response
 * stream to the kernel unchanged, so cancelling it settles as that stream's own
 * cancel does, and loaders receive `ctx.signal`, so aborting the request aborts
 * them. This checks only the bridge: the handler here returns a plain stream
 * with no `cancel` callback, so no React renderer runs and React's own cancel
 * behaviour is not exercised.
 */
describe('request-bridge stream cancel (M143l §3.15)', () => {
  it('hands the handler stream to the kernel, whose cancel settles, and passes ctx.signal to the loader', async () => {
    const controller = new AbortController();
    let capturedStream: ReadableStream<Uint8Array> | undefined;
    const handlerResult = { __handlerResult: true } as HandlerResult;

    const ctx = {
      id: 'r1',
      request: {
        method: 'GET' as const,
        url: 'http://localhost/',
        path: '/',
        headers: new Headers(),
        json: (): Promise<Record<string, unknown>> => Promise.resolve({}),
        text: (): Promise<string> => Promise.resolve(''),
        bytes: (): Promise<Uint8Array> => Promise.resolve(new Uint8Array()),
      },
      response: {
        status(_c: number) {
          return this;
        },
        header(_n: string, _v: string) {
          return this;
        },
        appendHeader(_n: string, _v: string) {
          return this;
        },
        send(_b?: Uint8Array | undefined) {
          return handlerResult;
        },
        stream(s: ReadableStream) {
          capturedStream = s;
          return handlerResult;
        },
        json(_b: unknown) {
          return handlerResult;
        },
        text(_b: string) {
          return handlerResult;
        },
        redirect(_u: string) {
          return handlerResult;
        },
        snapshot() {
          return { streaming: false, body: null };
        },
      } as never,
      services: {} as never,
      params: {},
      query: {},
      state: new Map(),
      startTime: 0,
      signal: controller.signal,
    } as never;

    let loaderSignal: AbortSignal | undefined;
    const handler: SsrRequestHandler = (_req) => {
      loaderSignal = _req.signal as AbortSignal | undefined;
      // A stream that never ends on its own and has no `cancel` callback: its
      // cancel settles through the default algorithm.
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull: () => {
              // never enqueues and never closes
            },
          }),
        ),
      );
    };

    await bridgeRequestToRR(ctx, handler, createFakeLoadContextFactory());

    expect(capturedStream).toBeDefined();

    // The handed-off stream's cancel settles (here through the default
    // algorithm, since the handler's stream defines no cancel).
    await capturedStream!.cancel();

    // The loader's signal is ctx.signal through the bridge (request-bridge.ts:53):
    // aborting the request aborts the loader.
    controller.abort();
    expect(loaderSignal).toBeDefined();
    expect(loaderSignal!.aborted).toBe(true);
  });
});
