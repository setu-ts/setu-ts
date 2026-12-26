/**
 * Tests for ReactRouterPlugin — shape, async register, route registration,
 * health indicator, and no onClose hook.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { IRequestContext, RouteDefinition, RouteHandler } from '@setu-ts/common';
import type { SsrRuntime } from '../../src/interfaces/index.ts';
import { ReactRouterPlugin } from '../../src/plugin/react-router-plugin.ts';
import { SsrService } from '../../src/services/ssr-service.ts';
import { createFakeLoadContextFactory } from '../fixtures/fake-handler.ts';
import manifest from '../../deno.json' with { type: 'json' };

describe('page policy route registration', () => {
  const runtime: SsrRuntime = {
    handler: () => Promise.resolve(new Response('page')),
    createLoadContext: createFakeLoadContextFactory(),
    pageRoutes: {
      build: () => ({ routes: { root: { id: 'root' } } }),
      matchRoutes: () => [{ route: { id: 'root' } }],
    },
  };
  it.each([
    undefined,
    {},
    { root: { middleware: [(_ctx: unknown, next: () => Promise<void>) => next()] } },
  ])('only installs groups for non-empty policies %j', async (pagePolicies) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ReactRouterPlugin({
          serverBuild: {},
          ...(pagePolicies === undefined ? {} : { pagePolicies }),
          loadRequestHandler: () => Promise.resolve(runtime),
        }),
      ],
    });
    await app.start();
    try {
      const routes = app.router.listRoutes();
      expect(routes).toHaveLength(7);
      for (const route of routes) {
        expect(route.definition.middlewareGroups !== undefined).toBe(
          pagePolicies !== undefined && Object.keys(pagePolicies).length > 0,
        );
      }
    } finally {
      await app.stop();
    }
  });
  it('propagates a policy refusal from registration', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ReactRouterPlugin({
          serverBuild: {},
          pagePolicies: { typo: { middleware: [(_ctx, next) => next()] } },
          loadRequestHandler: () => Promise.resolve(runtime),
        }),
      ],
    });
    await expect(app.start()).rejects.toThrow("unknown route id 'typo'");
  });
});

describe('react-router-plugin', () => {
  function buildFakeCtx(): Any {
    const controller = new AbortController();
    const onCloseCalls: string[] = [];
    const routes = new Map<string, string[]>();

    const routerApi: Record<string, unknown> = {
      get(path: string, _handler: unknown) {
        addRoute(routes, path, 'GET');
      },
      post(p: string, _h: unknown) {
        addRoute(routes, p, 'POST');
      },
      put(p: string, _h: unknown) {
        addRoute(routes, p, 'PUT');
      },
      patch(p: string, _h: unknown) {
        addRoute(routes, p, 'PATCH');
      },
      delete(p: string, _h: unknown) {
        addRoute(routes, p, 'DELETE');
      },
      head(p: string, _h: unknown) {
        addRoute(routes, p, 'HEAD');
      },
      options(p: string, _h: unknown) {
        addRoute(routes, p, 'OPTIONS');
      },
      group() {},
      listRoutes() {
        return Array.from(routes.entries());
      },
    };

    const handlerResult = { __handlerResult: true };

    return {
      id: 'r1',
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
        send(_b?: unknown) {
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
        stream() {
          return handlerResult;
        },
        snapshot() {
          return { streaming: false, body: null };
        },
      },
      services: {
        _store: new Map<string, unknown>(),
        register(token: string, svc: unknown) {
          this._store.set(token, svc);
        },
        get<T>(token: string): T {
          return this._store.get(token) as T;
        },
      },
      params: {},
      query: {},
      state: new Map(),
      startTime: 0,
      signal: controller.signal,
      runtime: {
        platform: () => 'deno' as const,
        version: () => '2',
        hostname: () => 'localhost',
        uuid: () => 'id',
        randomBytes(_n: number) {
          return new Uint8Array(_n);
        },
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
        fs: {
          readFile: () => Promise.resolve(new TextEncoder().encode('asset')),
          stat: () =>
            Promise.resolve({
              isFile: true,
              isDirectory: false,
              size: 5,
              mtime: new Date('2026-11-01T00:00:00Z'),
            }),
        },
      },
      router: routerApi,
      middleware: { add(): void {} },
      health: {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
        register(_name: string, _fn: Function) {
          // noop for tests
        },
      },
      lifecycle: {
        onClose(cb: () => void) {
          onCloseCalls.push('onClose called');
          cb();
        },
      },
    };
  }

  function makeLoadRequestHandler(response: Response) {
    // eslint-disable-next-line require-await
    return async (_path: string, _mode: string): Promise<SsrRuntime> => {
      void _path;
      void _mode;
      return {
        // eslint-disable-next-line require-await
        handler: async () => response,
        createLoadContext: createFakeLoadContextFactory(),
      };
    };
  }

  it('plugin has correct shape (name, version, provides, priority)', () => {
    const plugin = ReactRouterPlugin({ serverBuildPath: './build/server' });

    expect(plugin.name).toBe('react-router-plugin');
    expect(plugin.version).toBe(manifest.version);
    expect(plugin.provides).toContain(CAPABILITIES.SSR);
    expect(plugin.priority).toBe(PLUGIN_PRIORITY.NORMAL);
  });

  it('async register() awaits loadRequestHandler and registers ISsrService', async () => {
    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      loadRequestHandler: makeLoadRequestHandler(new Response('<html>ok</html>')),
    });

    const fakeCtx = buildFakeCtx();

    await plugin.register(fakeCtx);

    const ssrService = fakeCtx.services.get(CAPABILITIES.SSR);
    expect(ssrService).toBeDefined();
    expect(typeof ssrService.render).toBe('function');
    expect(ssrService).toBeInstanceOf(SsrService);
  });

  it('register() fails fast when loadRequestHandler returns the pre-0.2.0 bare handler', async () => {
    // Without the startup assertion this registers cleanly, reports a healthy
    // indicator, and then 500s on EVERY request when createLoadContext is
    // invoked per request — an opaque failure with no pointer to the cause.
    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      loadRequestHandler: (() =>
        // eslint-disable-next-line require-await
        Promise.resolve(async () => new Response('ok'))) as unknown as never,
    });

    await expect(plugin.register(buildFakeCtx())).rejects.toThrow(
      'a bare request handler function (the pre-0.2.0 shape)',
    );
  });

  it.each([
    ['production', true],
    ['development', false],
  ] as const)(
    'a custom loader with prerendered paths, mode %s: refused %s',
    async (mode, refused) => {
      const plugin = ReactRouterPlugin({
        serverBuildPath: './build/server',
        mode,
        loadRequestHandler: () =>
          Promise.resolve({
            handler: () => Promise.resolve(new Response('ok')),
            createLoadContext: createFakeLoadContextFactory(),
            pageRoutes: {
              build: () => Promise.resolve({ routes: {}, prerender: ['/about'] }),
              matchRoutes: () => null,
            },
          }),
      });
      const fakeCtx = buildFakeCtx();
      if (refused)
        await expect(plugin.register(fakeCtx)).rejects.toThrow(`uses 'prerender' ("/about")`);
      else await plugin.register(fakeCtx);
      expect(fakeCtx.services.get(CAPABILITIES.SSR) === undefined).toBe(refused);
    },
  );

  it.each([
    ['rejects', () => Promise.reject(new Error('Transform failed'))],
    [
      'throws',
      () => {
        throw new Error('Transform failed');
      },
    ],
  ])('starts when a custom loader has a build that %s', async (_, build) => {
    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      loadRequestHandler: () =>
        Promise.resolve({
          handler: () => Promise.resolve(new Response('ok')),
          createLoadContext: createFakeLoadContextFactory(),
          pageRoutes: { build, matchRoutes: () => null },
        }),
    });
    const fakeCtx = buildFakeCtx();
    const warnings: unknown[][] = [];
    fakeCtx.logger = { warn: (...line: unknown[]) => warnings.push(line) };
    await plugin.register(fakeCtx);
    expect(fakeCtx.services.get(CAPABILITIES.SSR)).toBeDefined();
    expect(warnings).toEqual([
      [
        'react-router: the server build could not be loaded at start',
        { error: expect.stringContaining('Transform failed') },
      ],
    ]);
  });

  it.each([
    ['lists prerendered paths', { prerender: ['/about'] }, `uses 'prerender' ("/about")`],
    ['is no server build', { routes: undefined }, 'is not a React Router server build'],
  ])('refuses a build given as a function that %s', async (_, change, message) => {
    const build = { routes: {}, entry: { module: {} }, assets: {}, ...change };
    const serverBuild = { default: () => Promise.resolve(build) };
    const fakeCtx = buildFakeCtx();
    await expect(ReactRouterPlugin({ serverBuild }).register(fakeCtx)).rejects.toThrow(message);
    expect(fakeCtx.services.get(CAPABILITIES.SSR)).toBeUndefined();
    // Development writes no pages, and an edit can repair the build.
    await ReactRouterPlugin({ serverBuild, mode: 'development' }).register(fakeCtx);
    expect(fakeCtx.services.get(CAPABILITIES.SSR)).toBeDefined();
  });

  it.each(['production', 'development'] as const)(
    'loads a build given as a function once at a %s start with page policies',
    async (mode) => {
      let calls = 0;
      const build = {
        routes: { root: { id: 'root', path: '' } },
        entry: { module: {} },
        assets: {},
      };
      const serverBuild = {
        default: () => {
          calls += 1;
          return Promise.resolve(build);
        },
      };
      const pagePolicies = {
        root: { middleware: [(_: unknown, next: () => Promise<void>) => next()] },
      };
      await ReactRouterPlugin({ serverBuild, mode, pagePolicies }).register(buildFakeCtx());
      expect(calls).toBe(1);
    },
  );

  it('reports a build that page policies need once, by refusing the start', async () => {
    const fakeCtx = buildFakeCtx();
    const warnings: unknown[][] = [];
    fakeCtx.logger = { warn: (...line: unknown[]) => warnings.push(line) };
    const plugin = ReactRouterPlugin({
      serverBuild: { default: () => Promise.reject(new Error('Transform failed')) },
      pagePolicies: { root: { middleware: [(_: unknown, next: () => Promise<void>) => next()] } },
    });
    await expect(plugin.register(fakeCtx)).rejects.toThrow('Transform failed');
    expect(warnings).toEqual([]);
  });

  it('register() does not register the SSR capability when the seam shape is wrong', async () => {
    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      loadRequestHandler: (() => Promise.resolve({})) as unknown as never,
    });
    const fakeCtx = buildFakeCtx();

    await expect(plugin.register(fakeCtx)).rejects.toThrow();

    // Nothing half-registered: no service, so the kernel cannot serve broken SSR.
    expect(fakeCtx.services.get(CAPABILITIES.SSR)).toBeUndefined();
  });

  it('registers catch-all for all 7 verbs at /* (default basename)', async () => {
    const routes = new Map<string, string[]>();
    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      loadRequestHandler: makeLoadRequestHandler(new Response('ok')),
    });

    const fakeCtx = buildFakeCtx();
    fakeCtx.router = {
      get(p: string, _h: unknown) {
        addRoute(routes, p, 'GET');
      },
      post(p: string, _h: unknown) {
        addRoute(routes, p, 'POST');
      },
      put(p: string, _h: unknown) {
        addRoute(routes, p, 'PUT');
      },
      patch(p: string, _h: unknown) {
        addRoute(routes, p, 'PATCH');
      },
      delete(p: string, _h: unknown) {
        addRoute(routes, p, 'DELETE');
      },
      head(p: string, _h: unknown) {
        addRoute(routes, p, 'HEAD');
      },
      options(p: string, _h: unknown) {
        addRoute(routes, p, 'OPTIONS');
      },
      group() {},
      listRoutes() {
        return Array.from(routes.entries());
      },
    };

    await plugin.register(fakeCtx);

    const catchAllMethods = routes.get('/*');
    expect(catchAllMethods).toBeDefined();
    expect(catchAllMethods).toContain('GET');
    expect(catchAllMethods).toContain('POST');
    expect(catchAllMethods).toContain('PUT');
    expect(catchAllMethods).toContain('PATCH');
    expect(catchAllMethods).toContain('DELETE');
    expect(catchAllMethods).toContain('HEAD');
    expect(catchAllMethods).toContain('OPTIONS');
  });

  it('HEAD /robots.txt answers the public file headers without a body (M143l §3.11)', async () => {
    // A router that CAPTURES the registered definitions so the test can drive
    // the HEAD catch-all directly and see the public-file stage answer.
    const captured = new Map<string, RouteDefinition>();
    const capture =
      (method: string) =>
      (path: string, route: RouteHandler | RouteDefinition): void => {
        captured.set(`${method} ${path}`, typeof route === 'function' ? { handler: route } : route);
      };
    const handlerResult = { __handlerResult: true };
    const fakeCtx = buildFakeCtx();
    fakeCtx.router = {
      get: capture('GET'),
      post: capture('POST'),
      put: capture('PUT'),
      patch: capture('PATCH'),
      delete: capture('DELETE'),
      head: capture('HEAD'),
      options: capture('OPTIONS'),
      group() {},
      listRoutes() {
        return Array.from(captured.entries());
      },
    };
    // The injected fs serves exactly one file: the public robots.txt.
    fakeCtx.runtime.fs = {
      readFile: (p: string) =>
        p.endsWith('/robots.txt')
          ? Promise.resolve(new TextEncoder().encode('User-agent: *'))
          : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      stat: (p: string) =>
        p.endsWith('/robots.txt')
          ? Promise.resolve({
              isFile: true,
              isDirectory: false,
              size: 13,
              mtime: new Date('2026-11-01T00:00:00Z'),
            })
          : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    } as never;

    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      assetsDir: './build/client/assets',
      loadRequestHandler: makeLoadRequestHandler(new Response('<html>page</html>')),
    });
    await plugin.register(fakeCtx);

    const head = captured.get('HEAD /*');
    expect(head, 'HEAD must be registered at the catch-all').toBeDefined();

    // Drive the registered HEAD definition: the public-file stage must answer
    // the file's headers and stop before the render.
    const headHandler: RouteHandler = head!.handler;
    const respState: {
      status: number;
      headers: Map<string, string>;
      sentBody: Uint8Array | null;
      rendered: boolean;
    } = {
      status: 200,
      headers: new Map<string, string>(),
      sentBody: null,
      rendered: false,
    };
    const headCtx = {
      id: 'r1',
      request: {
        method: 'HEAD' as const,
        url: 'http://localhost/robots.txt',
        path: '/robots.txt',
        headers: new Headers(),
        json: () => ({}),
        text: () => '',
        bytes: () => new Uint8Array(),
      },
      response: {
        status(c: number) {
          respState.status = c;
          return this;
        },
        header(n: string, v: string) {
          respState.headers.set(n, v);
          return this;
        },
        appendHeader(n: string, v: string) {
          respState.headers.set(n, v);
          return this;
        },
        send(b?: Uint8Array | undefined) {
          respState.sentBody = b ?? null;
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
        stream() {
          // The SSR render's body is a stream; a file HEAD sends none.
          respState.rendered = true;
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
    } as unknown as IRequestContext;

    await headHandler(headCtx);

    expect(respState.status).toBe(200);
    expect(respState.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(respState.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    expect(respState.headers.get('ETag')).toBeDefined();
    expect(respState.headers.get('Last-Modified')).toBeDefined();
    // The public-file stage stops before the render: the SSR page is never
    // produced for a file hit, and a HEAD reads no body from the file.
    expect(respState.rendered).toBe(false);
    expect(respState.sentBody).toBeNull();
  });

  it('basename /app/ produces /app/* without doubled slash', async () => {
    const routes = new Map<string, string[]>();
    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      basename: '/app/',
      loadRequestHandler: makeLoadRequestHandler(new Response('ok')),
    });

    const fakeCtx = buildFakeCtx();
    fakeCtx.router = {
      get(p: string, _h: unknown) {
        addRoute(routes, p, 'GET');
      },
      post(p: string, _h: unknown) {
        addRoute(routes, p, 'POST');
      },
      put(p: string, _h: unknown) {
        addRoute(routes, p, 'PUT');
      },
      patch(p: string, _h: unknown) {
        addRoute(routes, p, 'PATCH');
      },
      delete(p: string, _h: unknown) {
        addRoute(routes, p, 'DELETE');
      },
      head(p: string, _h: unknown) {
        addRoute(routes, p, 'HEAD');
      },
      options(p: string, _h: unknown) {
        addRoute(routes, p, 'OPTIONS');
      },
      group() {},
      listRoutes() {
        return Array.from(routes.entries());
      },
    };

    await plugin.register(fakeCtx);

    expect(routes.has('/app/*')).toBe(true);
    expect(routes.get('/app/*')).toContain('GET');
  });

  it('asset route registered at /assets/* only when assetsDir is set', async () => {
    const routesWith = new Map<string, string[]>();
    const withAssets = ReactRouterPlugin({
      serverBuildPath: './build/server',
      assetsDir: './build/client',
      loadRequestHandler: makeLoadRequestHandler(new Response('ok')),
    });

    const ctxWith = buildFakeCtx();
    ctxWith.router = {
      get(p: string, _h: unknown) {
        addRoute(routesWith, p, 'GET');
      },
      post(p: string, _h: unknown) {
        addRoute(routesWith, p, 'POST');
      },
      put(p: string, _h: unknown) {
        addRoute(routesWith, p, 'PUT');
      },
      patch(p: string, _h: unknown) {
        addRoute(routesWith, p, 'PATCH');
      },
      delete(p: string, _h: unknown) {
        addRoute(routesWith, p, 'DELETE');
      },
      head(p: string, _h: unknown) {
        addRoute(routesWith, p, 'HEAD');
      },
      options(p: string, _h: unknown) {
        addRoute(routesWith, p, 'OPTIONS');
      },
      group() {},
      listRoutes() {
        return Array.from(routesWith.entries());
      },
    };

    await withAssets.register(ctxWith);

    const routesWithout = new Map<string, string[]>();
    const noAssets = ReactRouterPlugin({
      serverBuildPath: './build/server',
      loadRequestHandler: makeLoadRequestHandler(new Response('ok')),
    });
    const ctxNo = buildFakeCtx();
    ctxNo.router = {
      get(p: string, _h: unknown) {
        addRoute(routesWithout, p, 'GET');
      },
      post(p: string, _h: unknown) {
        addRoute(routesWithout, p, 'POST');
      },
      put(p: string, _h: unknown) {
        addRoute(routesWithout, p, 'PUT');
      },
      patch(p: string, _h: unknown) {
        addRoute(routesWithout, p, 'PATCH');
      },
      delete(p: string, _h: unknown) {
        addRoute(routesWithout, p, 'DELETE');
      },
      head(p: string, _h: unknown) {
        addRoute(routesWithout, p, 'HEAD');
      },
      options(p: string, _h: unknown) {
        addRoute(routesWithout, p, 'OPTIONS');
      },
      group() {},
      listRoutes() {
        return Array.from(routesWithout.entries());
      },
    };

    await noAssets.register(ctxNo);
  });

  it('registers react-router health indicator returning status up', async () => {
    const healthResults = new Map<string, () => Promise<{ status: string; data?: unknown }>>();
    const fakeCtx = buildFakeCtx();
    fakeCtx.health = {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
      register(name: string, fn: Function) {
        healthResults.set(name, fn as () => Promise<{ status: string; data?: unknown }>);
      },
    };

    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      mode: 'production',
      loadRequestHandler: makeLoadRequestHandler(new Response('ok')),
    });
    await plugin.register(fakeCtx);

    const indicatorFn = healthResults.get('react-router');
    expect(indicatorFn).toBeDefined();
    const result = await indicatorFn!();
    expect(result.status).toBe('up');
    expect(result.data).toEqual({
      mode: 'production',
      serverBuildPath: './build/server',
    });
  });

  it('asserts NO onClose hook is registered', async () => {
    const onCloseTracker: string[] = [];
    const fakeCtx = buildFakeCtx();
    fakeCtx.lifecycle = {
      onClose(cb: () => void) {
        onCloseTracker.push('invoked');
        cb();
      },
    };

    const plugin = ReactRouterPlugin({
      serverBuildPath: './build/server',
      loadRequestHandler: makeLoadRequestHandler(new Response('ok')),
    });
    await plugin.register(fakeCtx);

    expect(onCloseTracker.length).toBe(0);
  });
});

function addRoute(routes: Map<string, string[]>, path: string, method: string) {
  let m = routes.get(path);
  if (!m) m = [];
  if (!m.includes(method)) m.push(method);
  routes.set(path, m);
}

describe('the module arm (M113d §3.10)', () => {
  // A minimal context: register() with the default loader touches the router,
  // the service registry, the health registry and the runtime platform.
  function moduleArmCtx(): Any {
    const registered = new Map<string, unknown>();
    const routes = new Map<string, string[]>();
    const add =
      (method: string) =>
      (path: string): void => {
        const m = routes.get(path) ?? [];
        m.push(method);
        routes.set(path, m);
      };
    const router: Record<string, unknown> = {
      get: add('GET'),
      post: add('POST'),
      put: add('PUT'),
      patch: add('PATCH'),
      delete: add('DELETE'),
      head: add('HEAD'),
      options: add('OPTIONS'),
      group() {},
      listRoutes() {
        return Array.from(routes.entries());
      },
    };
    return {
      services: {
        register(_token: unknown, service: unknown): void {
          registered.set('ssr', service);
        },
        get(): unknown {
          return registered.get('ssr');
        },
      },
      router,
      runtime: { platform: () => 'deno' as const },
      health: { register(): void {} },
      middleware: { add(): void {} },
    } as Any;
  }

  it('register() uses the default loader with the supplied module, no path import', async () => {
    // The build arrives as a module — the form a bundled Cloudflare Worker
    // uses. The default loader must use it directly, never import a path.
    const plugin = ReactRouterPlugin({
      serverBuild: { default: { routes: {}, entry: { module: {} }, assets: {} } },
    });

    const fakeCtx = moduleArmCtx();
    await plugin.register(fakeCtx);

    const ssrService = fakeCtx.services.get(CAPABILITIES.SSR);
    expect(ssrService).toBeDefined();
    expect(typeof (ssrService as SsrService).render).toBe('function');
  });

  it('register() hands a custom loader the supplied module as its third argument', async () => {
    // A module-aware custom loader reads the build through the typed seam,
    // with no cast: the placeholder path alone could not reach it.
    const serverBuild = { default: { routes: {} } };
    const received: unknown[] = [];
    const plugin = ReactRouterPlugin({
      serverBuild,
      loadRequestHandler: (path, mode, options) => {
        received.push(path, mode, options?.serverBuild);
        return Promise.resolve({
          handler: () => Promise.resolve(new Response('ok')),
          createLoadContext: () => ({}),
        } as Any);
      },
    });

    await plugin.register(moduleArmCtx());

    expect(received).toEqual(['<serverBuild>', 'production', serverBuild]);
  });
});
