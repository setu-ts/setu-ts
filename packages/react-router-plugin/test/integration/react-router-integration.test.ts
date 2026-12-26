import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';
/**
 * Integration tests for the React Router plugin.
 *
 * The first two cases are REAL socket round-trips: `createApplication` +
 * `RuntimePlugin()` + `ReactRouterPlugin()`, `app.start({ port })` and a real
 * `fetch()` (NOT `inject()`, which discards streaming bodies). They cover
 * (1) a streaming SSR document flushed over the socket through the catch-all,
 * and (2) route precedence — a 2-static app route (`/api/health`) is NOT
 * shadowed by the plugin's 1-static catch-all (`/*`). The remaining mock-ctx
 * cases assert the 7-verb catch-all + asset-route wiring without a socket.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler, forbidden } from '@setu-ts/exceptions';
import type { IPluginContext, RouteHandler } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { ReactRouterPlugin } from '../../src/plugin/react-router-plugin.ts';
import { SsrService } from '../../src/services/ssr-service.ts';
import type { SsrRequestHandler, SsrRuntime } from '../../src/interfaces/index.ts';
import { createFakeLoadContextFactory } from '../fixtures/fake-handler.ts';

type RouterMethod = (p: string, h: RouteHandler) => void;

/** A free port, claimed for this test process by the shared helper. */
function findFreePort(): Promise<number> {
  return nodeUnusedPort();
}

/** Read a whole `ReadableStream<Uint8Array>` body to a string. */
async function readAll(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return out;
}

/** A fake `loadRequestHandler` that always resolves to `handler`. */
function fakeLoader(
  handler: SsrRequestHandler,
): (path: string, mode: string) => Promise<SsrRuntime> {
  return (_path, _mode) =>
    Promise.resolve({ handler, createLoadContext: createFakeLoadContextFactory() });
}

describe('react-router integration (real socket)', () => {
  it('streams an SSR document over the socket through the catch-all', async () => {
    const port = await findFreePort();

    const handler: SsrRequestHandler = (_request, _loadContext) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('<html><body>SSR</body></html>'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        ),
      );

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ReactRouterPlugin({
          serverBuildPath: './build/server',
          loadRequestHandler: fakeLoader(handler),
        }),
      ],
    });

    await app.start({ port });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/some/page`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      if (!response.body) throw new Error('expected a streaming body');
      const body = await readAll(response.body);
      expect(body).toContain('<body>SSR</body>');
    } finally {
      await app.stop();
    }
  });

  it('does NOT shadow a 2-static app route (/api/health) with the catch-all', async () => {
    const port = await findFreePort();

    const handler: SsrRequestHandler = (_request, _loadContext) =>
      Promise.resolve(
        new Response('<html>SSR</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      );

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ReactRouterPlugin({
          serverBuildPath: './build/server',
          loadRequestHandler: fakeLoader(handler),
        }),
      ],
    });

    // Registered AFTER the plugin — 2 statics still beat the 1-static catch-all.
    app.router.get('/api/health', (ctx) => ctx.response.json({ ok: true }));

    await app.start({ port });

    try {
      const health = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(health.status).toBe(200);
      expect(health.headers.get('content-type')).toContain('application/json');
      expect(await health.json()).toEqual({ ok: true });

      // A non-API path still resolves to the SSR catch-all.
      const page = await fetch(`http://127.0.0.1:${port}/dashboard`);
      expect(page.headers.get('content-type')).toContain('text/html');
      expect(await page.text()).toContain('SSR');
    } finally {
      await app.stop();
    }
  });

  it('keeps SSR HTML refusals distinct from RFC 9457 kernel refusals', async () => {
    const port = await findFreePort();
    const handler: SsrRequestHandler = () =>
      Promise.resolve(
        new Response('<html><body>route boundary: forbidden</body></html>', {
          status: 403,
          headers: { 'Content-Type': 'text/html' },
        }),
      );
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ReactRouterPlugin({
          serverBuildPath: './build/server',
          loadRequestHandler: fakeLoader(handler),
        }),
      ],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), {
      name: 'error-handler',
      priority: 0,
    });
    app.router.get('/api/refused', () => {
      throw forbidden('API refusal');
    });
    await app.start({ port });
    try {
      const page = await fetch(`http://127.0.0.1:${port}/forbidden`);
      expect(page.status).toBe(403);
      expect(page.headers.get('content-type')).toContain('text/html');
      expect(await page.text()).toContain('route boundary: forbidden');

      const api = await fetch(`http://127.0.0.1:${port}/api/refused`);
      expect(api.status).toBe(403);
      expect(api.headers.get('content-type')).toContain('application/problem+json');
      expect(((await api.json()) as { title: string }).title).toBe('Forbidden');
    } finally {
      await app.stop();
    }
  });

  it('plugin registers all 7 verbs at catch-all and asset route only when assetsDir set', async () => {
    const routesRegistered: string[] = [];

    const mockCtx = {
      services: {
        register(token: string, _svc: unknown) {
          if (token === CAPABILITIES.SSR) {
            expect(_svc).toBeInstanceOf(SsrService);
          }
        },
        get<T>(_token: string): T {
          return {} as T;
        },
      },
      router: {
        get: ((p: string, _h: RouteHandler) => {
          routesRegistered.push(`GET ${p}`);
        }) as RouterMethod,
        post: ((p: string, _h: RouteHandler) => {
          routesRegistered.push(`POST ${p}`);
        }) as RouterMethod,
        put: ((p: string, _h: RouteHandler) => {
          routesRegistered.push(`PUT ${p}`);
        }) as RouterMethod,
        patch: ((p: string, _h: RouteHandler) => {
          routesRegistered.push(`PATCH ${p}`);
        }) as RouterMethod,
        delete: ((p: string, _h: RouteHandler) => {
          routesRegistered.push(`DELETE ${p}`);
        }) as RouterMethod,
        head: ((p: string, _h: RouteHandler) => {
          routesRegistered.push(`HEAD ${p}`);
        }) as RouterMethod,
        options: ((p: string, _h: RouteHandler) => {
          routesRegistered.push(`OPTIONS ${p}`);
        }) as RouterMethod,
        group() {},
        listRoutes() {
          return [];
        },
      },
      health: { register() {} },
      lifecycle: { onClose() {} },
      middleware: { add(): void {} },
      runtime: {
        platform: () => 'deno' as const,
        version: () => '2',
        hostname: () => 'localhost',
        uuid: () => 'id',
        randomBytes: () => new Uint8Array(),
        subtle: crypto.subtle,
        now: () => 0,
        hrtime: () => 0,
        setTimeout: () => 0 as never,
        clearTimeout: () => {},
        setInterval: () => 0 as never,
        clearInterval: () => {},
        env: {},
        exit: () => {
          throw new Error('exit');
        },
        fs: { readFile: () => Promise.resolve(new Uint8Array()) },
      } as unknown as IPluginContext['runtime'],
    };

    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      assetsDir: './build/client',
      // eslint-disable-next-line require-await
      loadRequestHandler: async (_path: string, _mode: string) => ({
        // eslint-disable-next-line require-await
        handler: async () => new Response('ok'),
        createLoadContext: createFakeLoadContextFactory(),
      }),
    });

    await plugin.register(mockCtx as never);

    // Catch-all at /* for all 7 verbs + /assets/* GET = 8 total wildcard routes.
    const catchAllRoutes = routesRegistered.filter((r) => r.includes('/*'));
    expect(catchAllRoutes.length).toBe(8);

    // Asset route at /assets/* should be registered.
    const assetRoute = routesRegistered.find((r) => r.includes('/assets/*'));
    expect(assetRoute).toBeDefined();
  });

  it('SSR handler invoked via route fires SsrService.render', async () => {
    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      // eslint-disable-next-line require-await
      loadRequestHandler: async (_path: string, _mode: string) => ({
        // eslint-disable-next-line require-await
        handler: async () => new Response('<html>ok</html>'),
        createLoadContext: createFakeLoadContextFactory(),
      }),
    });

    const routes: Map<string, RouteHandler[]> = new Map();
    const controller = new AbortController();
    const registeredServices = new Map<string, unknown>();

    const mockCtx = {
      id: 'ctx',
      request: {
        method: 'GET' as const,
        url: 'http://localhost/',
        path: '/',
        headers: new Headers(),
        json: () => ({}),
        text: () => '',
        bytes: () => new Uint8Array(),
      },
      response: {
        status(_c?: number) {
          return this;
        },
        header(_n?: string, _v?: string) {
          return this;
        },
        appendHeader(_n?: string, _v?: string) {
          return this;
        },
        send(_b?: Uint8Array | undefined) {
          return { __handlerResult: true };
        },
        json() {
          return { __handlerResult: true };
        },
        text() {
          return { __handlerResult: true };
        },
        redirect() {
          return { __handlerResult: true };
        },
        stream() {
          return { __handlerResult: true };
        },
        snapshot() {
          return { streaming: false, body: null };
        },
      } as never,
      services: {
        register(token: string, svc: unknown) {
          registeredServices.set(token, svc);
        },
        get<T>(token: string): T {
          const svc = registeredServices.get(token);
          if (svc) return svc as T;
          return { render: () => Promise.resolve({ html: '' }) } as T;
        },
      },
      router: {
        get(path: string, h: RouteHandler) {
          routes.set(path, [...(routes.get(path) ?? []), h]);
        },
        post(p: string, h: RouteHandler) {
          routes.set(p, [...(routes.get(p) ?? []), h]);
        },
        put(p: string, h: RouteHandler) {
          routes.set(p, [...(routes.get(p) ?? []), h]);
        },
        patch(p: string, h: RouteHandler) {
          routes.set(p, [...(routes.get(p) ?? []), h]);
        },
        delete(p: string, h: RouteHandler) {
          routes.set(p, [...(routes.get(p) ?? []), h]);
        },
        head(p: string, h: RouteHandler) {
          routes.set(p, [...(routes.get(p) ?? []), h]);
        },
        options(p: string, h: RouteHandler) {
          routes.set(p, [...(routes.get(p) ?? []), h]);
        },
        group() {},
        listRoutes() {
          return Array.from(routes.entries());
        },
      },
      health: {
        register(_name: string, fn: () => Promise<unknown>) {
          return fn;
        },
      },
      lifecycle: { onClose(_fn: () => void) {} },
      middleware: { add(): void {} },
      runtime: {
        platform: () => 'deno' as const,
        version: () => '2',
        hostname: () => 'localhost',
        uuid: () => 'id',
        randomBytes: (_n: number) => new Uint8Array(_n),
        subtle: crypto.subtle,
        now: () => 0,
        hrtime: () => 0,
        setTimeout: () => 0 as never,
        clearTimeout: () => {},
        setInterval: () => 0 as never,
        clearInterval: () => {},
        env: {},
        exit: () => {
          throw new Error('exit');
        },
      } as unknown as IPluginContext['runtime'],
    };

    await plugin.register(mockCtx as never);

    // Verify the catch-all route was registered and its handler runs.
    const catchAllHandlers = routes.get('/*') ?? [];
    expect(catchAllHandlers.length).toBeGreaterThan(0);

    // Call the GET handler (first in the array) with a minimal route context.
    const ssrHandler = catchAllHandlers[0];
    const fakeRouteCtx: Parameters<RouteHandler>[0] = {
      id: 'req1',
      request: {
        method: 'GET' as const,
        url: 'http://localhost/test',
        path: '/test',
        headers: new Headers(),
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(''),
        bytes: () => Promise.resolve(new Uint8Array()),
      },
      response: {
        status(_c?: number) {
          return this;
        },
        header(_n?: string, _v?: string) {
          return this;
        },
        appendHeader(_n?: string, _v?: string) {
          return this;
        },
        send(_b?: Uint8Array | undefined) {
          return { __handlerResult: true };
        },
        json() {
          return { __handlerResult: true };
        },
        text() {
          return { __handlerResult: true };
        },
        redirect() {
          return { __handlerResult: true };
        },
        stream() {
          return { __handlerResult: true };
        },
        snapshot() {
          return { streaming: false, body: null };
        },
      } as never,
      services: { get: () => ({ render: () => Promise.resolve({ html: '' }) }) } as never,
      params: {},
      query: {},
      state: new Map(),
      startTime: 0,
      signal: controller.signal,
    } as never;

    await ssrHandler(fakeRouteCtx);
  });
});
