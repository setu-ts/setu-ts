import { describe, expect, it, vi } from 'vitest';
import { matchRoutes } from 'react-router';
import type {
  FormBody,
  FormFile,
  HttpMethod,
  ILogger,
  IRequestContext,
  MiddlewareFunction,
} from '@setu-ts/common';
import type { PagePolicy, PageRouteSource, SsrRuntime } from '../../src/interfaces/index.ts';
import { createPagePolicies } from '../../src/policies/page-policies.ts';
import { createFakeLoadContextFactory } from '../fixtures/fake-handler.ts';

const middleware: MiddlewareFunction = (_ctx, next) => next();
const build = {
  routes: {
    root: { id: 'root', path: '' },
    layout: { id: 'layout', parentId: 'root', path: 'app' },
    page: { id: 'page', parentId: 'layout', path: ':id' },
    sibling: { id: 'sibling', parentId: 'root', path: 'other' },
    // Unguarded pages, as a real app has: they keep the policied subtree under
    // half the build, where the prefilter applies.
    pad0: { id: 'pad0', parentId: 'root', path: 'pad-0' },
    pad1: { id: 'pad1', parentId: 'root', path: 'pad-1' },
    pad2: { id: 'pad2', parentId: 'root', path: 'pad-2' },
    pad3: { id: 'pad3', parentId: 'root', path: 'pad-3' },
    pad4: { id: 'pad4', parentId: 'root', path: 'pad-4' },
    pad5: { id: 'pad5', parentId: 'root', path: 'pad-5' },
  },
};
const runtime: SsrRuntime = {
  handler: () => Promise.resolve(new Response('page')),
  createLoadContext: createFakeLoadContextFactory(),
  pageRoutes: { build: () => build, matchRoutes },
};
function context(method: HttpMethod = 'POST', path = '/app/item'): IRequestContext {
  return { request: { method, url: `http://local${path}` } } as IRequestContext;
}
async function counted(policies: Readonly<Record<string, PagePolicy>>) {
  const matcher = vi.fn(matchRoutes);
  const load = vi.fn(() => build);
  const groups = (await createPagePolicies(policies, {
    ...runtime,
    pageRoutes: { build: load, matchRoutes: matcher },
  }))!;
  load.mockClear();
  matcher.mockClear();
  return { groups, matcher, load };
}

describe('page policies', () => {
  it('accepts the real React Router matcher without a cast', () => {
    const source: PageRouteSource = { build: () => build, matchRoutes };
    expect(source.matchRoutes).toBe(matchRoutes);
  });
  it('omitted or empty policies install nothing and do not require a source', async () => {
    const withoutSource = {
      handler: runtime.handler,
      createLoadContext: runtime.createLoadContext,
    };
    expect(await createPagePolicies(undefined, withoutSource)).toBeUndefined();
    expect(await createPagePolicies({}, withoutSource)).toBeUndefined();
  });
  it('reports unknown ids, empty arrays, non-functions and invalid on values together', async () => {
    const policies = {
      typo: { middleware: [], on: 'loader' },
      other: { middleware: [42] },
      constructor: { middleware: [middleware] },
    } as unknown as Record<string, PagePolicy>;
    let thrown: unknown;
    try {
      await createPagePolicies(policies, runtime);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe('PagePolicyConfigurationError');
    for (const problem of [
      "unknown route id 'typo'",
      "unknown route id 'other'",
      "unknown route id 'constructor'",
      'known ids: root, layout, page, sibling',
      "'typo' has empty middleware",
      "'typo' has invalid on value",
      "'other' has non-function middleware",
    ]) {
      expect((thrown as Error).message).toContain(problem);
    }
  });
  it.each(['loader', '', null, 42, [], {}])('refuses invalid on %j', async (on) => {
    await expect(
      createPagePolicies(
        { page: { middleware: [middleware], on } } as unknown as Record<string, PagePolicy>,
        runtime,
      ),
    ).rejects.toThrow("'page' has invalid on value");
  });
  it.each([true, 'enabled', 1])(
    'aggregates unsupported route-pattern matching %j with policy errors',
    async (flag) => {
      await expect(
        createPagePolicies(
          { typo: { middleware: [] } },
          {
            ...runtime,
            pageRoutes: {
              build: () => ({ ...build, future: { unstable_routePatternMatching: flag } }),
              matchRoutes,
            },
          },
        ),
      ).rejects.toMatchObject({
        name: 'PagePolicyConfigurationError',
        message: expect.stringContaining(
          "future.unstable_routePatternMatching; unknown route id 'typo'",
        ),
      });
    },
  );
  it('rejects a route-pattern matcher introduced by a development build, even on root-only requests', async () => {
    let current: unknown = build;
    const groups = (await createPagePolicies(
      { root: { middleware: [middleware] } },
      {
        ...runtime,
        pageRoutes: { build: () => current, matchRoutes },
      },
    ))!;
    current = { ...build, future: { unstable_routePatternMatching: true } };
    await expect(groups.select(context())).rejects.toThrow('future.unstable_routePatternMatching');
  });
  it('rejects enabling route-pattern matching on an already cached build object', async () => {
    const current = { ...build, future: { unstable_routePatternMatching: false } };
    const groups = (await createPagePolicies(
      { root: { middleware: [middleware] } },
      {
        ...runtime,
        pageRoutes: { build: () => current, matchRoutes },
      },
    ))!;
    expect(await groups.select(context())).toEqual(['root']);
    current.future.unstable_routePatternMatching = true;
    await expect(groups.select(context())).rejects.toThrow('future.unstable_routePatternMatching');
  });
  it('collects missing source and policy errors with development guidance', async () => {
    await expect(
      createPagePolicies(
        { page: { middleware: [], on: 'bad' } } as unknown as Record<string, PagePolicy>,
        {
          handler: runtime.handler,
          createLoadContext: runtime.createLoadContext,
        },
      ),
    ).rejects.toThrow(
      "pageRoutes; see docs/react-router-dev.md; 'page' has empty middleware; 'page' has invalid on value",
    );
  });
  it('limits known ids in a refusal to ten', async () => {
    await expect(
      createPagePolicies(
        { typo: { middleware: [middleware] } },
        {
          ...runtime,
          pageRoutes: {
            matchRoutes,
            build: () => ({
              routes: Object.fromEntries(
                Array.from({ length: 12 }, (_, index) => [`r${index}`, { id: `r${index}` }]),
              ),
            }),
          },
        },
      ),
    ).rejects.toThrow('known ids: r0, r1, r2, r3, r4, r5, r6, r7, r8, r9)');
  });
  it.each(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const)(
    'selects action policies for every mutation and all policies for %s',
    async (method) => {
      const groups = (await createPagePolicies(
        {
          page: { middleware: [middleware], on: 'action' },
          layout: { middleware: [middleware], on: 'all' },
          root: { middleware: [middleware] },
        },
        runtime,
      ))!;
      expect(await groups.select(context(method))).toEqual(
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
          ? ['root', 'layout', 'page']
          : ['root', 'layout'],
      );
    },
  );
  it('the method exit reads neither the URL, build nor matcher', async () => {
    const { groups, matcher, load } = await counted({
      page: { middleware: [middleware], on: 'action' },
    });
    for (const method of ['GET', 'HEAD', 'OPTIONS'] as const) {
      const ctx = {
        request: {
          method,
          get url(): string {
            throw new Error('URL parsed');
          },
        },
      } as IRequestContext;
      expect(await groups.select(ctx)).toEqual([]);
    }
    expect(load).not.toHaveBeenCalled();
    expect(matcher).not.toHaveBeenCalled();
  });
  it('a root-only applicable policy skips matching, including unmatched paths', async () => {
    const { groups, matcher, load } = await counted({
      root: { middleware: [middleware] },
      page: { middleware: [middleware], on: 'action' },
    });
    expect(await groups.select(context('GET', '/unmatched/deep'))).toEqual(['root']);
    expect(load).toHaveBeenCalledOnce();
    expect(matcher).not.toHaveBeenCalled();
  });
  it('a prefilter miss never calls the full matcher', async () => {
    const matcher = vi.fn<PageRouteSource['matchRoutes']>(() => null);
    const groups = (await createPagePolicies(
      { page: { middleware: [middleware] } },
      {
        ...runtime,
        pageRoutes: { build: () => build, matchRoutes: matcher },
      },
    ))!;
    expect(await groups.select(context('POST', '/other'))).toEqual([]);
    expect(matcher).toHaveBeenCalledOnce();
    expect(JSON.stringify(matcher.mock.calls[0]![0])).not.toContain('sibling');
  });
  it('root plus login policies do not rank the whole tree twice on a random POST path', async () => {
    const sourceBuild = {
      routes: {
        root: { id: 'root', path: '' },
        login: { id: 'login', parentId: 'root', path: 'login' },
        sibling: { id: 'sibling', parentId: 'root', path: 'other' },
        // The root/login reduced tree must stay below half to exercise the prefilter.
        pad0: build.routes.pad0,
        pad1: build.routes.pad1,
      },
    };
    const matcher = vi.fn(matchRoutes);
    const groups = (await createPagePolicies(
      {
        root: { middleware: [middleware] },
        login: { middleware: [middleware] },
      },
      { ...runtime, pageRoutes: { build: () => sourceBuild, matchRoutes: matcher } },
    ))!;
    expect(await groups.select(context('POST', '/random/path'))).toEqual(['root']);
    expect(matcher).toHaveBeenCalledOnce();
    expect(JSON.stringify(matcher.mock.calls[0]![0])).not.toContain('sibling');
    expect(await groups.select(context('POST', '/login'))).toEqual(['root', 'login']);
    expect(matcher).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(matcher.mock.calls[2]![0])).toContain('sibling');
  });
  it('a top-level layout covering every route skips the prefilter', async () => {
    const sourceBuild = {
      routes: { root: build.routes.root, layout: build.routes.layout, page: build.routes.page },
    };
    const matcher = vi.fn(matchRoutes);
    const groups = (await createPagePolicies(
      { layout: { middleware: [middleware] } },
      {
        ...runtime,
        pageRoutes: { build: () => sourceBuild, matchRoutes: matcher },
      },
    ))!;
    expect(await groups.select(context())).toEqual(['layout']);
    expect(matcher).toHaveBeenCalledOnce();
    expect(await groups.select(context('POST', '/random/path'))).toEqual([]);
    expect(matcher).toHaveBeenCalledTimes(2);
  });
  it('a layout wrapping at least half the routes skips the prefilter; a smaller one keeps it', async () => {
    const routes = {
      root: { id: 'root', path: '' },
      app: { id: 'app', parentId: 'root' },
      a: { id: 'a', parentId: 'app', path: 'a' },
      b: { id: 'b', parentId: 'app', path: 'b' },
      login: { id: 'login', parentId: 'root', path: 'login' },
      files: { id: 'files', parentId: 'root', path: 'files/*' },
    };
    const matcher = vi.fn(matchRoutes);
    const wide = (await createPagePolicies(
      { app: { middleware: [middleware] } },
      { ...runtime, pageRoutes: { build: () => ({ routes }), matchRoutes: matcher } },
    ))!;
    expect(await wide.select(context('POST', '/files/x'))).toEqual([]);
    expect(matcher).toHaveBeenCalledOnce();
    expect(await wide.select(context('POST', '/a'))).toEqual(['app']);
    expect(matcher).toHaveBeenCalledTimes(2);
    matcher.mockClear();
    const narrow = (await createPagePolicies(
      { login: { middleware: [middleware] } },
      { ...runtime, pageRoutes: { build: () => ({ routes }), matchRoutes: matcher } },
    ))!;
    expect(await narrow.select(context('POST', '/files/x'))).toEqual([]);
    expect(matcher).toHaveBeenCalledOnce();
    expect(await narrow.select(context('POST', '/login'))).toEqual(['login']);
    expect(matcher).toHaveBeenCalledTimes(3);
  });
  it('root plus login policies cost only one full-tree call when they cover the whole tree', async () => {
    const sourceBuild = {
      routes: {
        root: { id: 'root', path: '' },
        login: { id: 'login', parentId: 'root', path: 'login' },
      },
    };
    const matcher = vi.fn(matchRoutes);
    const groups = (await createPagePolicies(
      {
        root: { middleware: [middleware] },
        login: { middleware: [middleware] },
      },
      { ...runtime, pageRoutes: { build: () => sourceBuild, matchRoutes: matcher } },
    ))!;
    expect(await groups.select(context('POST', '/random/path'))).toEqual(['root']);
    expect(matcher).toHaveBeenCalledOnce();
    expect(await groups.select(context('POST', '/login'))).toEqual(['root', 'login']);
    expect(matcher).toHaveBeenCalledTimes(2);
  });
  it('a pathless layout covering all but two of 100 routes matches once per uncached request', async () => {
    const sourceBuild = {
      routes: {
        root: { id: 'root', path: '' },
        app: { id: 'app', parentId: 'root' },
        ...Object.fromEntries(
          Array.from(
            { length: 96 },
            (_, index) =>
              [
                `page${index}`,
                { id: `page${index}`, parentId: 'app', path: `page-${index}/:id` },
              ] as const,
          ),
        ),
        login: { id: 'login', parentId: 'root', path: 'login' },
        files: { id: 'files', parentId: 'root', path: 'files/*' },
      },
    };
    expect(Object.keys(sourceBuild.routes)).toHaveLength(100);
    const matcher = vi.fn(matchRoutes);
    const groups = (await createPagePolicies(
      { app: { middleware: [middleware] } },
      { ...runtime, pageRoutes: { build: () => sourceBuild, matchRoutes: matcher } },
    ))!;
    for (const [path, selected] of [
      ['/page-0/one', ['app']],
      ['/page-0/two', ['app']],
      ['/page-95/three', ['app']],
      ['/login', []],
      ['/files/readme', []],
      ['/unmatched', []],
    ] as const) {
      matcher.mockClear();
      expect(await groups.select(context('GET', path))).toEqual(selected);
      expect(matcher).toHaveBeenCalledOnce();
    }
  });
  it('uses the full ranking after a reduced splat hit and caches an empty answer', async () => {
    const matcher = vi.fn(matchRoutes);
    const sourceBuild = {
      routes: {
        root: { id: 'root', path: '' },
        wildcard: { id: 'wildcard', parentId: 'root', path: 'files/*' },
        static: { id: 'static', parentId: 'root', path: 'files/readme' },
        // Keep the splat prefilter, then prove the full ranking selects the static route.
        pad0: build.routes.pad0,
        pad1: build.routes.pad1,
      },
    };
    const groups = (await createPagePolicies(
      { wildcard: { middleware: [middleware] } },
      {
        ...runtime,
        pageRoutes: { build: () => sourceBuild, matchRoutes: matcher },
      },
    ))!;
    expect(await groups.select(context('GET', '/files/readme'))).toEqual([]);
    expect(matcher).toHaveBeenCalledTimes(2);
    expect(await groups.select(context('HEAD', '/files/readme.data?index'))).toEqual([]);
    expect(matcher).toHaveBeenCalledTimes(2);
  });
  it('retains every descendant when a child policy is declared before its layout', async () => {
    const sourceBuild = {
      routes: { ...build.routes, another: { id: 'another', parentId: 'layout', path: 'fixed' } },
    };
    const groups = (await createPagePolicies(
      { page: { middleware: [middleware] }, layout: { middleware: [middleware] } },
      {
        ...runtime,
        pageRoutes: { build: () => sourceBuild, matchRoutes },
      },
    ))!;
    expect(await groups.select(context('POST', '/app/fixed'))).toEqual(['layout']);
  });
  it('caches normalized paths and separates method classes', async () => {
    const { groups, matcher } = await counted({ page: { middleware: [middleware] } });
    expect(await groups.select(context('GET'))).toEqual(['page']);
    expect(matcher).toHaveBeenCalledTimes(2);
    expect(await groups.select(context('HEAD', '/app/item.data?index'))).toEqual(['page']);
    expect(matcher).toHaveBeenCalledTimes(2);
    expect(await groups.select(context('POST'))).toEqual(['page']);
    expect(matcher).toHaveBeenCalledTimes(4);
    expect(await groups.select(context('PUT'))).toEqual(['page']);
    expect(matcher).toHaveBeenCalledTimes(4);
  });
  it('evicts the least recently used entry at 1,000 and promotes hits', async () => {
    const { groups, matcher } = await counted({ page: { middleware: [middleware] } });
    for (let index = 0; index < 1_000; index++)
      await groups.select(context('POST', `/app/${index}`));
    expect(matcher).toHaveBeenCalledTimes(2_000);
    await groups.select(context('POST', '/app/0'));
    await groups.select(context('POST', '/app/1000'));
    expect(matcher).toHaveBeenCalledTimes(2_002);
    await groups.select(context('POST', '/app/0'));
    expect(matcher).toHaveBeenCalledTimes(2_002);
    await groups.select(context('POST', '/app/1'));
    expect(matcher).toHaveBeenCalledTimes(2_004);
  });
  it('retains only the final 1,000 of 10,000 distinct paths', async () => {
    const { groups, matcher } = await counted({ page: { middleware: [middleware] } });
    for (let index = 0; index < 10_000; index++)
      await groups.select(context('POST', `/app/${index}`));
    expect(matcher).toHaveBeenCalledTimes(20_000);
    for (let index = 9_000; index < 10_000; index++)
      await groups.select(context('POST', `/app/${index}`));
    expect(matcher).toHaveBeenCalledTimes(20_000);
    await groups.select(context('POST', '/app/8999'));
    expect(matcher).toHaveBeenCalledTimes(20_002);
  });
  it.each([512, 513])(
    'only caches a normalized pathname of %i UTF-8 bytes when within the bound',
    async (bytes) => {
      const { groups, matcher } = await counted({ page: { middleware: [middleware] } });
      const path = `/app/${'x'.repeat(bytes - 5)}`;
      expect(new TextEncoder().encode(new URL(`http://local${path}`).pathname).byteLength).toBe(
        bytes,
      );
      await groups.select(context('POST', path));
      await groups.select(context('POST', path));
      expect(matcher).toHaveBeenCalledTimes(bytes === 512 ? 2 : 4);
    },
  );
  it.each(['constructor', '__proto__', 'toString'])(
    'handles route ids and cache paths named %s',
    async (id) => {
      const sourceBuild = {
        routes: { root: { id: 'root', path: '' }, [id]: { id, parentId: 'root', path: id } },
      };
      const groups = (await createPagePolicies(
        { [id]: { middleware: [middleware] } },
        {
          ...runtime,
          pageRoutes: { build: () => sourceBuild, matchRoutes },
        },
      ))!;
      expect(await groups.select(context('POST', `/${id}`))).toEqual([id]);
      expect(await groups.select(context('POST', `/${id}`))).toEqual([id]);
    },
  );
  it('a new build object gets new trees and no cached selections', async () => {
    let current = build;
    const matcher = vi.fn(matchRoutes);
    const groups = (await createPagePolicies(
      { page: { middleware: [middleware] } },
      {
        ...runtime,
        pageRoutes: { build: () => current, matchRoutes: matcher },
      },
    ))!;
    await groups.select(context());
    const first = matcher.mock.calls[0]![0];
    current = { ...build };
    await groups.select(context());
    expect(matcher).toHaveBeenCalledTimes(4);
    expect(matcher.mock.calls[2]![0]).not.toBe(first);
  });
  it('rejects a removed policy route in the next development build, naming its id', async () => {
    let current: unknown = build;
    const groups = (await createPagePolicies(
      { root: { middleware: [middleware] }, page: { middleware: [middleware], on: 'action' } },
      {
        ...runtime,
        pageRoutes: { build: () => current, matchRoutes },
      },
    ))!;
    expect(await groups.select(context())).toEqual(['root', 'page']);
    current = { routes: { root: { id: 'root', path: '' } } };
    await expect(groups.select(context())).rejects.toThrow("page policy route 'page' is missing");
    await expect(groups.select(context('GET'))).rejects.toThrow(
      "page policy route 'page' is missing",
    );
  });
  it('does not invent an ancestor absent from the manifest', async () => {
    const groups = (await createPagePolicies(
      { page: { middleware: [middleware] } },
      {
        ...runtime,
        pageRoutes: {
          build: () => ({ routes: { page: { id: 'page', parentId: 'missing', path: 'app/:id' } } }),
          matchRoutes,
        },
      },
    ))!;
    expect(await groups.select(context())).toEqual([]);
  });
  it('propagates a rejected build at registration', async () => {
    await expect(
      createPagePolicies(
        { root: { middleware: [middleware] } },
        {
          ...runtime,
          pageRoutes: { matchRoutes, build: () => Promise.reject(new Error('build unavailable')) },
        },
      ),
    ).rejects.toThrow('build unavailable');
  });
});

describe('page policy intent', () => {
  const intentBuild = {
    routes: {
      root: { id: 'root', path: '' },
      a: { id: 'a', parentId: 'root', path: 'a' },
      b: { id: 'b', parentId: 'root', path: 'b' },
    },
  };
  const intentMatcher: PageRouteSource['matchRoutes'] = vi.fn((_tree, pathname) => {
    if (pathname === '/a') return [{ route: { id: 'a' } }];
    if (pathname === '/b') return [{ route: { id: 'b' } }];
    return null;
  });
  const intentRuntime: SsrRuntime = {
    handler: runtime.handler,
    createLoadContext: runtime.createLoadContext,
    pageRoutes: { build: () => intentBuild, matchRoutes: intentMatcher },
  };
  function formBody(pairs: [string, string | FormFile][]): FormBody {
    const grouped = new Map<string, (string | FormFile)[]>();
    const flat: [string, string | FormFile][] = [];
    for (const [name, value] of pairs) {
      const existing = grouped.get(name) ?? [];
      existing.push(value);
      grouped.set(name, existing);
      flat.push([name, value]);
    }
    return {
      get: (name) => grouped.get(name)?.[0],
      getAll: (name) => grouped.get(name) ?? [],
      entries: () => flat[Symbol.iterator](),
    };
  }
  function intentCtx(
    method: HttpMethod,
    path: string,
    body: {
      readonly contentType?: string;
      readonly bytes?: Uint8Array;
      readonly formData?: FormBody;
      readonly json?: unknown;
      readonly jsonRejects?: boolean;
    } = {},
  ): IRequestContext {
    const headers = new Headers();
    if (body.contentType !== undefined) headers.set('content-type', body.contentType);
    // A form body is read with the runtime's own parser over `bytes()` (D18),
    // so the fake carries the real bytes of its entries: urlencoded when every
    // value is a string, multipart when one is a file (urlencoded cannot carry
    // a file).
    let bytes = body.bytes;
    if (bytes === undefined && body.formData !== undefined) {
      const entries = [...body.formData.entries()];
      if (entries.every(([, value]) => typeof value === 'string')) {
        bytes = new TextEncoder().encode(
          new URLSearchParams(entries as [string, string][]).toString(),
        );
      } else {
        const boundary = 'policy-test-boundary';
        const parts = entries.map(([name, value]) =>
          typeof value === 'string'
            ? `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
            : `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${value.filename}"\r\nContent-Type: ${value.mimeType}\r\n\r\n\r\n`,
        );
        bytes = new TextEncoder().encode(`${parts.join('')}--${boundary}--\r\n`);
        headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
      }
    }
    const request: Record<string, unknown> = {
      method,
      url: `http://local${path}`,
      headers,
      bytes: vi.fn().mockResolvedValue(bytes ?? new Uint8Array(0)),
    };
    if (body.formData !== undefined) {
      request.formData = vi.fn().mockResolvedValue(body.formData);
    }
    if (body.jsonRejects) {
      request.json = vi.fn().mockRejectedValue(new Error('bad json'));
    } else if (body.json !== undefined) {
      request.json = vi.fn().mockResolvedValue(body.json);
    }
    return { request } as unknown as IRequestContext;
  }
  async function intentGroups(policies: Readonly<Record<string, PagePolicy>>, logger?: ILogger) {
    const load = vi.fn(() => intentBuild);
    return (await createPagePolicies(
      policies,
      { ...runtime, pageRoutes: { build: load, matchRoutes: intentMatcher } },
      logger,
    ))!;
  }
  function warnLogger(): { logger: ILogger; warns: string[] } {
    const warns: string[] = [];
    const logger = {
      level: 'debug',
      fatal: () => undefined,
      error: () => undefined,
      warn: (message: string) => {
        warns.push(message);
      },
      info: () => undefined,
      debug: () => undefined,
      trace: () => undefined,
      child: (_bindings: unknown) => logger,
    } as ILogger;
    return { logger, warns };
  }
  const form = (value: string): { contentType: string; formData: FormBody } => ({
    contentType: 'application/x-www-form-urlencoded',
    formData: formBody([['intent', value]]),
  });
  const json = (value: unknown): { contentType: string; json: unknown } => ({
    contentType: 'application/json',
    json: value,
  });

  it('refuses on all with an intent list', async () => {
    await expect(
      createPagePolicies(
        { a: { middleware: [middleware], on: 'all', intent: 'invite' } },
        intentRuntime,
      ),
    ).rejects.toThrow("'a' has an intent list with on 'all'");
  });
  it('refuses an empty intent list', async () => {
    await expect(
      createPagePolicies({ a: { middleware: [middleware], intent: [] } }, intentRuntime),
    ).rejects.toThrow("'a' has an empty intent list");
  });
  it('runs on a matching intent and skips a different one', async () => {
    const groups = await intentGroups({ a: { middleware: [middleware], intent: 'invite' } });
    expect(await groups.select(intentCtx('POST', '/a', form('invite')))).toEqual(['a']);
    expect(await groups.select(intentCtx('POST', '/a', form('rename')))).toEqual([]);
  });
  it('runs on any listed intent from an array', async () => {
    const groups = await intentGroups({
      a: { middleware: [middleware], intent: ['invite', 'rename'] },
    });
    expect(await groups.select(intentCtx('POST', '/a', form('rename')))).toEqual(['a']);
    expect(await groups.select(intentCtx('POST', '/a', form('delete')))).toEqual([]);
  });
  it('defaults to on action when intent is set and on is unset', async () => {
    const groups = await intentGroups({ a: { middleware: [middleware], intent: 'invite' } });
    expect(await groups.select(intentCtx('GET', '/a', form('invite')))).toEqual([]);
  });
  it('runs fail safe when the body has no intent field, and warns once per route id', async () => {
    const { logger, warns } = warnLogger();
    const groups = await intentGroups(
      { a: { middleware: [middleware], intent: 'invite' } },
      logger,
    );
    expect(
      await groups.select(
        intentCtx('POST', '/a', {
          contentType: 'application/x-www-form-urlencoded',
          formData: formBody([]),
        }),
      ),
    ).toEqual(['a']);
    expect(warns).toEqual(["An action on route 'a' had no intent field; intent policies a ran."]);
  });
  it('runs fail safe on a non-form, non-JSON body without warning', async () => {
    const { logger, warns } = warnLogger();
    const groups = await intentGroups(
      { a: { middleware: [middleware], intent: 'invite' } },
      logger,
    );
    expect(
      await groups.select(
        intentCtx('POST', '/a', {
          contentType: 'text/plain',
          bytes: new TextEncoder().encode('hello'),
        }),
      ),
    ).toEqual(['a']);
    expect(warns).toEqual([]);
  });
  it('runs fail safe on a JSON array body without warning', async () => {
    const { logger, warns } = warnLogger();
    const groups = await intentGroups(
      { a: { middleware: [middleware], intent: 'invite' } },
      logger,
    );
    expect(await groups.select(intentCtx('POST', '/a', json(['invite'])))).toEqual(['a']);
    expect(warns).toEqual([]);
  });
  it('runs fail safe on a malformed JSON body without warning', async () => {
    const { logger, warns } = warnLogger();
    const groups = await intentGroups(
      { a: { middleware: [middleware], intent: 'invite' } },
      logger,
    );
    expect(
      await groups.select(
        intentCtx('POST', '/a', { contentType: 'application/json', jsonRejects: true }),
      ),
    ).toEqual(['a']);
    expect(warns).toEqual([]);
  });
  it('runs fail safe on a form with a non-string or repeated intent without warning', async () => {
    const { logger, warns } = warnLogger();
    const groups = await intentGroups(
      { a: { middleware: [middleware], intent: 'invite' } },
      logger,
    );
    const file: FormFile = { filename: 'x', mimeType: 'text/plain', data: new Uint8Array() };
    expect(
      await groups.select(
        intentCtx('POST', '/a', {
          contentType: 'application/x-www-form-urlencoded',
          formData: formBody([['intent', file]]),
        }),
      ),
    ).toEqual(['a']);
    expect(
      await groups.select(
        intentCtx('POST', '/a', {
          contentType: 'application/x-www-form-urlencoded',
          formData: formBody([
            ['intent', 'invite'],
            ['intent', 'rename'],
          ]),
        }),
      ),
    ).toEqual(['a']);
    expect(warns).toEqual([]);
  });
  it('runs fail safe on a JSON object with a non-string intent without warning', async () => {
    const { logger, warns } = warnLogger();
    const groups = await intentGroups(
      { a: { middleware: [middleware], intent: 'invite' } },
      logger,
    );
    expect(await groups.select(intentCtx('POST', '/a', json({ intent: 42 })))).toEqual(['a']);
    expect(warns).toEqual([]);
  });
  it('warns once per selected route id when the body has no intent field', async () => {
    const { logger, warns } = warnLogger();
    const groups = await intentGroups(
      {
        a: { middleware: [middleware], intent: 'invite' },
        b: { middleware: [middleware], intent: 'rename' },
      },
      logger,
    );
    const ctx = intentCtx('POST', '/a', {
      contentType: 'application/x-www-form-urlencoded',
      formData: formBody([]),
    });
    expect(await groups.select(ctx)).toEqual(['a']);
    expect(warns).toEqual(["An action on route 'a' had no intent field; intent policies a ran."]);
  });
  it('warns once per route id across two requests, not once per request', async () => {
    const { logger, warns } = warnLogger();
    const groups = await intentGroups(
      { a: { middleware: [middleware], intent: 'invite' } },
      logger,
    );
    const empty = () => ({
      contentType: 'application/x-www-form-urlencoded',
      formData: formBody([]),
    });
    expect(await groups.select(intentCtx('POST', '/a', empty()))).toEqual(['a']);
    expect(await groups.select(intentCtx('POST', '/a', empty()))).toEqual(['a']);
    expect(warns).toEqual(["An action on route 'a' had no intent field; intent policies a ran."]);
  });
  it('refuses an intent that is not a string or an array of non-empty strings', async () => {
    // A non-string non-array, an empty string, null, and an array carrying a
    // non-string or an empty string are all refused.
    const bad: unknown[] = [42, '', null, [42], ['invite', '']];
    for (const intent of bad) {
      await expect(
        createPagePolicies(
          { a: { middleware: [middleware], intent: intent as unknown as string } },
          intentRuntime,
        ),
      ).rejects.toThrow('not a string or an array of non-empty strings');
    }
    // A plain non-empty string and an array of non-empty strings are accepted.
    await expect(
      createPagePolicies({ a: { middleware: [middleware], intent: 'invite' } }, intentRuntime),
    ).resolves.toBeDefined();
    await expect(
      createPagePolicies(
        { a: { middleware: [middleware], intent: ['invite', 'rename'] } },
        intentRuntime,
      ),
    ).resolves.toBeDefined();
  });
  it('reads no body for a route with no intent policy', async () => {
    const groups = await intentGroups({
      a: { middleware: [middleware], intent: 'invite' },
      b: { middleware: [middleware] },
    });
    const ctx = intentCtx('POST', '/b', {
      contentType: 'application/x-www-form-urlencoded',
      formData: formBody([['intent', 'invite']]),
    });
    expect(await groups.select(ctx)).toEqual(['b']);
    expect((ctx.request as { bytes?: () => Promise<Uint8Array> }).bytes).not.toHaveBeenCalled();
    expect((ctx.request as { formData?: () => Promise<FormBody> }).formData).not.toHaveBeenCalled();
  });
  it('falls back to parseFormBody when formData is absent', async () => {
    const groups = await intentGroups({ a: { middleware: [middleware], intent: 'invite' } });
    const ctx = intentCtx('POST', '/a', {
      contentType: 'application/x-www-form-urlencoded',
      bytes: new TextEncoder().encode('intent=invite'),
    });
    expect(await groups.select(ctx)).toEqual(['a']);
    expect((ctx.request as { bytes?: () => Promise<Uint8Array> }).bytes).toHaveBeenCalled();
  });
});
