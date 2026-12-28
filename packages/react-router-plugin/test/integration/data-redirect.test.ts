/**
 * Redirects answered to React Router's page-data requests, and responses without
 * a body, through a real kernel application on a real port.
 *
 * @module
 */
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { pageDataRequestOf } from '@setu-ts/common';
import type { MiddlewareFunction, PageDataRequest } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ReactRouterPlugin } from '../../src/index.ts';
import type { SsrRuntime } from '../../src/index.ts';
import { createFakeLoadContextFactory } from '../fixtures/fake-handler.ts';

const apps: IKernelApplication[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const redirectTo =
  (target: string, status?: number): MiddlewareFunction =>
  (ctx) => {
    ctx.response.appendHeader('Set-Cookie', 'seen=1').appendHeader('Vary', 'Accept');
    ctx.response.redirect(target, status);
    return Promise.resolve();
  };

interface Setup {
  readonly basename?: string;
  readonly policy?: MiddlewareFunction;
  readonly page?: () => Response;
  readonly configure?: (app: IKernelApplication) => void;
}

async function start(setup: Setup): Promise<IKernelApplication> {
  const runtime: SsrRuntime = {
    handler: () => Promise.resolve(setup.page?.() ?? new Response('page')),
    createLoadContext: createFakeLoadContextFactory(),
    pageRoutes: {
      build: () => ({ routes: { page: { id: 'page', path: 'reports' } } }),
      matchRoutes: () => [{ route: { id: 'page' } }],
    },
  };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ReactRouterPlugin({
        serverBuild: {},
        ...(setup.basename === undefined ? {} : { basename: setup.basename }),
        ...(setup.policy === undefined
          ? {}
          : { pagePolicies: { page: { middleware: [setup.policy] } } }),
        loadRequestHandler: () => Promise.resolve(runtime),
      }),
    ],
  });
  setup.configure?.(app);
  await app.start();
  apps.push(app);
  return app;
}

const call = (app: IKernelApplication, path: string, method = 'GET') =>
  app.fetch(new Request(`http://localhost${path}`, { method }));

describe('a redirect answered to a page-data request', () => {
  it.each([undefined, 301, 303, 307, 308])(
    'becomes one the client follows, status %s',
    async (status) => {
      const app = await start({ policy: redirectTo('/login?returnTo=%2Freports', status) });
      for (const method of ['GET', 'POST']) {
        const response = await call(app, '/reports.data?_routes=page', method);
        expect(response.status).toBe(204);
        expect(response.headers.get('x-remix-redirect')).toBe('/login?returnTo=%2Freports');
        expect(response.headers.get('x-remix-status')).toBe(String(status ?? 302));
        expect(response.headers.get('x-remix-reload-document')).toBe('true');
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        // What the policy and the session wrote stays.
        expect(response.headers.getSetCookie()).toEqual(['seen=1']);
        expect(response.headers.get('vary')).toBe('Accept');
        expect(await response.text()).toBe('');
      }
    },
  );

  it('stays a redirect for a page load', async () => {
    const app = await start({ policy: redirectTo('/login') });
    const response = await call(app, '/reports');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/login');
    expect(response.headers.get('x-remix-redirect')).toBeNull();
  });

  it('is rewritten for a global middleware that answers before routing', async () => {
    const app = await start({
      configure: (kernel) =>
        kernel.middleware.add(redirectTo('/closed'), { priority: 500, name: 'closed' }),
    });
    expect((await call(app, '/reports.data')).headers.get('x-remix-redirect')).toBe('/closed');
  });

  it('leaves the answers of another route and other statuses alone', async () => {
    const app = await start({
      policy: (ctx) => {
        ctx.response.status(401).header('Location', '/login').text('no');
        return Promise.resolve();
      },
      configure: (kernel) =>
        kernel.router.get('/export.data', {
          middleware: [redirectTo('/files/export')],
          handler: (ctx) => ctx.response.text('unreached'),
        }),
    });
    expect((await call(app, '/export.data')).status).toBe(302);
    expect((await call(app, '/reports.data')).status).toBe(401);
  });

  it('leaves an address another route claims alone in global middleware', async () => {
    const claimed: readonly (readonly [string, string])[] = [
      ['/export.data', '/export.data'],
      ['/files/:name', '/files/a.data'],
      ['/a/:b/c.data', '/a/x/c.data'],
      ['/tenants/:id?', '/tenants/a.data'],
      ['/api/*', '/api/x/y.data'],
      ['/raw/pre*', '/raw/prefix.data'],
      ['/x/*/z.data', '/x/y/z.data'],
      ['bare.data', '/bare.data'],
      ['/slash/:name/', '/slash/a.data'],
      ['/star/*/:rest?', '/star/a.data'],
    ];
    // Near misses of the same patterns, which the pages answer.
    const pages = [
      '/files.data',
      '/files/a/b.data',
      '/a/x/d.data',
      '/tenants/a/b.data',
      '/raw/x.data',
      '/x/z.data',
      '/reports.data',
    ];
    const app = await start({
      configure: (kernel) => {
        for (const [pattern] of claimed) {
          kernel.router.post(pattern, (ctx) => ctx.response.text('app'));
        }
        kernel.middleware.add(redirectTo('/closed'), { priority: 500, name: 'closed' });
      },
    });
    for (const [pattern, path] of claimed) {
      expect((await call(app, path, 'POST')).status, pattern).toBe(302);
      // The route answers POST only; a GET of that address is a page's.
      expect((await call(app, path)).status, pattern).toBe(204);
    }
    for (const path of pages) expect((await call(app, path, 'POST')).status, path).toBe(204);
  });

  it('agrees with the router about which route answers', async () => {
    const seen: string[] = [];
    const app = await start({
      policy: (ctx, next) => {
        seen.push(`page ${pageDataRequestOf(ctx) !== undefined}`);
        return next();
      },
      configure: (kernel) => {
        for (const pattern of ['/a/:b?', '/c/*', '/d/pre*', '/e/*/f.data']) {
          kernel.router.get(pattern, (ctx) => {
            seen.push(`${pattern} ${pageDataRequestOf(ctx) !== undefined}`);
            return ctx.response.text('app');
          });
        }
      },
    });
    for (const path of [
      '/a',
      '/a/x',
      '/a/x/y',
      '/c',
      '/c/x',
      '/c/x/y',
      '/d/x',
      '/d/prex',
      '/d/pre/x',
    ])
      await (await call(app, `${path}.data`)).text();
    for (const path of ['/e/x/f.data', '/e/x/y/f.data', '/e/f.data'])
      await (await call(app, path)).text();
    // A page sees its data request, and an application route never does.
    expect(seen.length).toBe(12);
    for (const entry of seen) expect(entry).toMatch(/^page true$|^\/.* false$/);
    expect(new Set(seen).size).toBe(5);
  });

  it('agrees with the router about every route beside pages under a basename', async () => {
    const seen: string[] = [];
    const app = await start({
      basename: '/app',
      policy: (ctx, next) => {
        seen.push(`page ${pageDataRequestOf(ctx) !== undefined}`);
        return next();
      },
      configure: (kernel) => {
        for (const pattern of ['/*', '/:tenant/:page', '/app/api/*', 'app/x.data', '/app/f/:n/']) {
          kernel.router.get(pattern, (ctx) => {
            seen.push(`${pattern} ${pageDataRequestOf(ctx) !== undefined}`);
            return ctx.response.text('app');
          });
        }
      },
    });
    for (const [path, answered] of [
      ['/app/reports.data', 'page true'],
      ['/app/a/b.data', 'page true'],
      ['/app/_.data', 'page true'],
      ['/app/x.data', 'app/x.data false'],
      ['/app/f/a.data', '/app/f/:n/ false'],
      ['/app/api/a.data', '/app/api/* false'],
      ['/other/a.data', '/:tenant/:page false'],
      ['/a.data', '/* false'],
    ] as const) {
      await (await call(app, path)).text();
      expect(seen.pop(), path).toBe(answered);
    }
  });

  /** basename, `Location`, the page it answers, and the address the client is given. */
  const TARGETS: readonly (readonly [string, string, string, string])[] = [
    ['/', '/login?returnTo=%2Fa#top', '/reports', '/login?returnTo=%2Fa#top'],
    ['/', 'login', '/reports/open', '/reports/login'],
    ['/', '?page=2', '/reports', '/reports?page=2'],
    ['/', '/x/..//evil.test', '/reports', '/%2e//evil.test'],
    ['/app', '/app/login?returnTo=%2Fapp', '/app/reports', '/login?returnTo=%2Fapp'],
    ['/app/', '/app', '/app/reports', '/'],
    ['/app', '/login', '/app/reports', '/%2e%2e/login'],
    ['/a/b', '/login?x=1', '/a/b/reports', '/%2e%2e/%2e%2e/login?x=1'],
    ['/app', '/application', '/app/reports', '/%2e%2e/application'],
    ['/app', '/app//evil.test', '/app/reports', '/%2e//evil.test'],
    ['/app', '/x/..//evil.test', '/app/reports', '/%2e%2e//evil.test'],
    ['/app', '/\\idp.test/x?y', '/app/reports', '//idp.test/x?y'],
    ['/app', '/\\localhost/x', '/app/reports', '//localhost/x'],
    ['/app', '//idp.test/x', '/app/reports', '//idp.test/x'],
    ['/app', 'https://idp.test/x?y', '/app/reports', 'https://idp.test/x?y'],
  ];
  it.each(TARGETS)('under %s, Location %s of %s becomes %s', async (basename, to, page, sent) => {
    const app = await start({ basename, policy: redirectTo(to) });
    const response = await app.fetch(new Request(`http://shop.test${page}.data`));
    expect(response.headers.get('x-remix-redirect')).toBe(sent);
    // The client puts the basename before an address without a host and joins repeated slashes;
    // the browser then loads what a plain redirect names, but for those slashes.
    const named = sent.startsWith('//') || !sent.startsWith('/');
    const read = named ? sent : (basename + sent).replace(/\/{2,}/g, '/');
    const loaded = (address: string) => {
      const url = new URL(address, `http://shop.test${page}`);
      return url.origin + url.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '') + url.search;
    };
    expect(loaded(read)).toBe(loaded(to));
  });

  /** A raw `Location`, which `redirect()` would have encoded, and the address the client is given. */
  const RAW: readonly (readonly [string, string])[] = [
    ['java\tscript:evil.test/x', 'javascript:evil.test/x'],
    ['ht\ttps://idp.test/x', 'https://idp.test/x'],
    ['\x01https://idp.test/x', 'https://idp.test/x'],
    ['\x01http://idp.test/x', 'http://idp.test/x'],
    ['\x01 \t//idp.test/x', '//idp.test/x'],
    // An https site keeps this address, which names no host there; the client refuses it.
    ['\x01https:evil.test', 'https:evil.test'],
    ['/\\', '/\\'],
    ['/\\[x', '/\\[x'],
  ];
  it.each(RAW)('a raw Location %j becomes %j', async (to, sent) => {
    const app = await start({
      policy: (ctx) => {
        ctx.response.status(302).header('location', to).send();
        return Promise.resolve();
      },
    });
    const response = await app.fetch(new Request('http://shop.test/reports.data'));
    expect(response.status).toBe(204);
    expect(response.headers.get('x-remix-redirect')).toBe(sent);
  });

  it('leaves an address outside the basename alone', async () => {
    const app = await start({
      basename: '/app/',
      configure: (kernel) =>
        kernel.middleware.add(redirectTo('/closed'), { priority: 500, name: 'closed' }),
    });
    for (const [path, status] of [
      ['/app/reports.data', 204],
      ['/app/_.data', 204],
      ['/app.data', 204],
      ['/application.data', 302],
      ['/other/reports.data', 302],
    ] as const)
      expect((await call(app, path)).status, path).toBe(status);
  });

  /** Request address, and the page a guard sees; `undefined` when it is no data request. */
  const PAGES: readonly (readonly [string, string | undefined])[] = [
    ['/reports', undefined],
    ['/reports?file=a.data', undefined],
    ['/reports.data', '/reports'],
    ['/_.data', '/'],
    ['/reports/_.data', '/reports/'],
    ['/a%20b.data?q=x%2Fy&_routes=page%2Croot&z', '/a%20b?q=x%2Fy&z'],
    ['/reports.data?_routes=page', '/reports'],
    ['/reports.data?%5Froutes=page', '/reports'],
    ['/reports.data.data', '/reports.data'],
    ['//evil.test/reports.data', undefined],
    ['//evil.test/_.data', undefined],
  ];
  it.each(PAGES)('a policy of %s sees the page %s', async (path, page) => {
    let seen: PageDataRequest | undefined;
    const app = await start({
      policy: (ctx, next) => {
        seen = pageDataRequestOf(ctx);
        return next();
      },
    });
    await (await call(app, path)).text();
    expect(seen?.path).toBe(page);
  });
});

describe('a page response without a body', () => {
  /** Starts the app on a free port, as `inject` and `fetch` skip the HTTP server. */
  async function listen(page: () => Response): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const address = probe.address();
    if (address === null || typeof address === 'string') throw new Error('No TCP port');
    await new Promise((resolve) => probe.close(resolve));
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ReactRouterPlugin({
          serverBuild: {},
          loadRequestHandler: () =>
            Promise.resolve({
              handler: () => Promise.resolve(page()),
              createLoadContext: createFakeLoadContextFactory(),
            }),
        }),
      ],
    });
    await app.start({ port: address.port, hostname: '127.0.0.1' });
    apps.push(app);
    return address.port;
  }

  function wire(
    port: number,
    method: string,
  ): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ port, host: '127.0.0.1', path: '/x', method }, (response) => {
        let body = '';
        response.on('data', (chunk: Buffer) => (body += chunk.toString()));
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, body }),
        );
      });
      request.on('error', reject);
      request.end();
    });
  }

  it('states no content type it was not given', async () => {
    const port = await listen(() => new Response(null, { status: 200 }));
    const response = await wire(port, 'GET');
    expect(response).toMatchObject({ status: 200, body: '' });
    expect(response.headers['content-type']).toBeUndefined();
  });

  it('states no length on HEAD that GET would contradict', async () => {
    const port = await listen(
      () => new Response(null, { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    const response = await wire(port, 'HEAD');
    expect(response).toMatchObject({ status: 200, body: '' });
    expect(response.headers['content-type']).toBe('text/html');
    expect(response.headers['content-length']).toBeUndefined();
  });

  it('keeps a length React Router stated on HEAD', async () => {
    const port = await listen(() => new Response(null, { headers: { 'content-length': '42' } }));
    expect((await wire(port, 'HEAD')).headers['content-length']).toBe('42');
  });

  it.each([204, 304])('answers HEAD with status %s', async (status) => {
    const port = await listen(() => new Response(null, { status }));
    expect(await wire(port, 'HEAD')).toMatchObject({ status, body: '' });
  });
});
