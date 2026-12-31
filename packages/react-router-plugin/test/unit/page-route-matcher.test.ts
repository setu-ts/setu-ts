import { describe, expect, it, vi } from 'vitest';
import type { IRequestContext } from '@setu-ts/common';
import {
  createPageRouteSelector,
  listsSeveralMediaTypes,
} from '../../src/policies/page-route-matcher.ts';
import type { PageRouteSource } from '../../src/interfaces/index.ts';

function request(path: string): IRequestContext {
  return { request: { method: 'GET', url: `http://local${path}` } } as IRequestContext;
}
function selector(
  build: () => unknown,
  matchRoutes: PageRouteSource['matchRoutes'],
  ids: readonly string[] = ['page'],
): ReturnType<typeof createPageRouteSelector> {
  return createPageRouteSelector(
    { build, matchRoutes },
    new Map<string, 'all'>(ids.map((id) => [id, 'all'])),
    build(),
  );
}

describe('page route selector matching', () => {
  // Keep the reduced layout tree (four routes) below half the full tree.
  const unguardedRoutes = Object.fromEntries(
    Array.from(
      { length: 4 },
      (_, index) =>
        [`pad${index}`, { id: `pad${index}`, parentId: 'root', path: `pad-${index}` }] as const,
    ),
  );
  const routes = {
    root: { id: 'root', path: '' },
    layout: { id: 'layout', parentId: 'root', path: 'app', caseSensitive: true },
    index: { id: 'index', parentId: 'layout', index: true, path: 'settings', caseSensitive: true },
    page: { id: 'page', parentId: 'layout', path: ':id' },
    sibling: { id: 'sibling', parentId: 'root', path: 'elsewhere' },
    ...unguardedRoutes,
    absent: undefined,
  };
  const splatRoutes = {
    root: { id: 'root', path: '' },
    page: { id: 'page', parentId: 'root', path: '*' },
    sibling: { id: 'sibling', parentId: 'root', path: 'elsewhere' },
    ...unguardedRoutes,
  };
  it('groups both trees, preserves case sensitivity and index paths, and caches per build', async () => {
    const matcher = vi.fn<PageRouteSource['matchRoutes']>(() => [
      { route: { id: 'root' } },
      { route: { id: 'layout' } },
      { route: { id: 'page' } },
    ]);
    let build = { routes, basename: '/shop/' };
    const select = selector(() => build, matcher, ['root', 'layout', 'page']);
    expect(await select(request('/shop/app/one'))).toEqual(['root', 'layout', 'page']);
    expect(matcher).toHaveBeenCalledTimes(2);
    const reduced = matcher.mock.calls[0]![0];
    const full = matcher.mock.calls[1]![0];
    const expected = [
      {
        id: 'root',
        path: '',
        children: [
          {
            id: 'layout',
            path: 'app',
            caseSensitive: true,
            children: [
              { id: 'index', path: 'settings', index: true },
              { id: 'page', path: ':id', children: [] },
            ],
          },
        ],
      },
    ];
    expect(reduced).toEqual(expected);
    expect(full).toEqual([
      {
        ...expected[0],
        children: [
          ...expected[0]!.children,
          { id: 'sibling', path: 'elsewhere', children: [] },
          ...Object.values(unguardedRoutes).map(({ id, path }) => ({ id, path, children: [] })),
        ],
      },
    ]);
    expect(await select(request('/shop/app/two'))).toEqual(['root', 'layout', 'page']);
    expect(matcher).toHaveBeenCalledTimes(4);
    expect(matcher.mock.calls[2]![0]).toBe(reduced);
    expect(matcher.mock.calls[3]![0]).toBe(full);
    build = { ...build };
    expect(await select(request('/shop/app/three'))).toEqual(['root', 'layout', 'page']);
    expect(matcher).toHaveBeenCalledTimes(6);
    expect(matcher.mock.calls[4]![0]).not.toBe(reduced);
    expect(matcher.mock.calls[5]![0]).not.toBe(full);
    expect(matcher).toHaveBeenLastCalledWith(expect.any(Array), '/shop/app/three', '/shop/');
  });

  it.each([
    ['/login.data', '/login'],
    ['/login/_.data', '/login/'],
    ['/_.data', '/'],
    ['/login.data.data', '/login.data'],
    ['/login%2Edata', '/login%2Edata'],
    ['/login/', '/login/'],
  ])('normalizes %s to %s before both matches', async (input, output) => {
    const matcher = vi.fn<PageRouteSource['matchRoutes']>(() => [
      { route: { id: 'root' } },
      { route: { id: 'page' } },
    ]);
    const select = selector(() => ({ routes: splatRoutes }), matcher);
    expect(await select(request(input))).toEqual(['page']);
    expect(matcher).toHaveBeenCalledTimes(2);
    expect(matcher).toHaveBeenNthCalledWith(1, expect.any(Array), output, undefined);
    expect(matcher).toHaveBeenNthCalledWith(2, expect.any(Array), output, undefined);
  });

  it('returns no selection when the matcher finds no route', async () => {
    const matcher = vi.fn<PageRouteSource['matchRoutes']>(() => null);
    const select = selector(() => ({ routes }), matcher);
    expect(await select(request('/missing'))).toEqual([]);
    expect(matcher).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, 42])('rejects a matched route with non-string id %j', async (id) => {
    const matches = [{ route: id === undefined ? {} : { id } }] as unknown as NonNullable<
      ReturnType<PageRouteSource['matchRoutes']>
    >;
    const select = selector(
      () => ({ routes }),
      () => matches,
    );
    await expect(select(request('/app/one'))).rejects.toThrow(
      'page route match must have a string route id',
    );
  });

  it.each([undefined, null, 42])(
    'rejects a full match with non-string id %j after a valid prefilter',
    async (id) => {
      const matches = [{ route: id === undefined ? {} : { id } }] as unknown as NonNullable<
        ReturnType<PageRouteSource['matchRoutes']>
      >;
      const matcher = vi
        .fn<PageRouteSource['matchRoutes']>()
        .mockReturnValueOnce([
          { route: { id: 'root' } },
          { route: { id: 'layout' } },
          { route: { id: 'page' } },
        ])
        .mockReturnValue(matches);
      const select = selector(() => ({ routes }), matcher);
      await expect(select(request('/app/one'))).rejects.toThrow(
        'page route match must have a string route id',
      );
      expect(matcher).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['/', undefined, '/__manifest'],
    ['/shop/', undefined, '/shop/__manifest'],
    ['/shop', '/custom', '/shop/custom'],
    ['/', '', '/__manifest'],
  ])(
    'skips the lazy manifest with basename %s and path %s',
    async (basename, manifestPath, pathname) => {
      const matcher = vi.fn<PageRouteSource['matchRoutes']>(() => null);
      const discovery = { mode: 'lazy', ...(manifestPath === undefined ? {} : { manifestPath }) };
      let build = { routes, basename, routeDiscovery: discovery };
      const select = selector(() => build, matcher);
      expect(await select(request(pathname))).toEqual([]);
      expect(matcher).not.toHaveBeenCalled();
      build = { ...build, routeDiscovery: { ...discovery, mode: 'initial' } };
      expect(await select(request(pathname))).toEqual([]);
      expect(matcher).toHaveBeenCalledOnce();
    },
  );

  it('defaults the lazy manifest basename and preserves pathless non-index nodes', async () => {
    const matcher = vi.fn<PageRouteSource['matchRoutes']>(() => null);
    let build: unknown = { routes, routeDiscovery: { mode: 'lazy' } };
    const select = selector(() => build, matcher);
    expect(await select(request('/__manifest'))).toEqual([]);
    expect(matcher).not.toHaveBeenCalled();
    build = { routes: { root: { id: 'root' }, page: { id: 'page', parentId: 'root' } } };
    expect(await select(request('/'))).toEqual([]);
    expect(matcher).toHaveBeenCalledWith(
      [{ id: 'root', children: [{ id: 'page', children: [] }] }],
      '/',
      undefined,
    );
  });

  it('preserves an as-is manifest without a basename and joins it when a basename exists', async () => {
    const matcher = vi.fn<PageRouteSource['matchRoutes']>(() => [
      { route: { id: 'root' } },
      { route: { id: 'page' } },
    ]);
    const initial = {
      routes: splatRoutes,
      routeDiscovery: { mode: 'lazy', manifestPath: 'manifest' },
    };
    let build: unknown = initial;
    const select = selector(() => build, matcher);
    expect(await select(request('/manifest'))).toEqual(['page']);
    expect(matcher).toHaveBeenCalledTimes(2);
    build = { ...initial, routeDiscovery: { mode: 'lazy', manifestPath: '/manifest' } };
    expect(await select(request('/manifest'))).toEqual([]);
    expect(matcher).toHaveBeenCalledTimes(2);
    build = { ...initial, basename: '/' };
    expect(await select(request('/manifest'))).toEqual([]);
    expect(matcher).toHaveBeenCalledTimes(2);
  });

  it.each([null, {}, { routes: null }, { routes: { bad: null } }, { routes: { bad: { id: 1 } } }])(
    'rejects an invalid initial build boundary %j',
    (build) => {
      expect(() =>
        selector(
          () => build,
          () => null,
        ),
      ).toThrow('page policies require');
    },
  );

  it('keys the match cache by method class and path only, so one request intent never decides another', async () => {
    // Pathname-based (not tree-shaped): the prefilter ranks the reduced tree and
    // the full ranking the nested full tree, so a shape-agnostic matcher keeps
    // both calls answering identically.
    const matcher = vi.fn<PageRouteSource['matchRoutes']>((_tree, pathname) => {
      if (pathname === '/a') return [{ route: { id: 'a' } }];
      if (pathname === '/b') return [{ route: { id: 'b' } }];
      return null;
    });
    const build = {
      routes: {
        root: { id: 'root', path: '' },
        a: { id: 'a', parentId: 'root', path: 'a' },
        b: { id: 'b', parentId: 'root', path: 'b' },
      },
    };
    const select = createPageRouteSelector(
      { build: () => build, matchRoutes: matcher },
      new Map<string, 'action'>([
        ['a', 'action'],
        ['b', 'action'],
      ]),
      build,
      new Map<string, readonly string[]>([
        ['a', ['invite']],
        ['b', ['rename']],
      ]),
    );
    const ctx = (intent: string | undefined): IRequestContext => {
      const headers = new Headers();
      headers.set('content-type', 'application/x-www-form-urlencoded');
      const request: Record<string, unknown> = {
        method: 'POST',
        url: 'http://local/a',
        headers,
      };
      // A form body is read with the runtime's own parser over `bytes()` (D18).
      request.bytes = () =>
        Promise.resolve(new TextEncoder().encode(intent === undefined ? '' : `intent=${intent}`));
      return { request } as unknown as IRequestContext;
    };
    expect(await select(ctx('invite'))).toEqual(['a']);
    expect(matcher).toHaveBeenCalledTimes(1);
    // A second request with a different intent on the same path hits the cached
    // match (keyed by method class + path only) but its own intent decides:
    // 'a' only accepts 'invite', so 'rename' skips it. The matcher is still
    // called once, proving the match is shared and the intent is not cached.
    expect(await select(ctx('rename'))).toEqual([]);
    expect(matcher).toHaveBeenCalledTimes(1);
  });
});

describe('listsSeveralMediaTypes (D25)', () => {
  const cases: readonly (readonly [string, boolean])[] = [
    ['application/x-www-form-urlencoded', false],
    ['multipart/form-data; boundary=X', false],
    ['multipart/form-data; boundary="a,b"', false],
    ['multipart/form-data; boundary="a\\",b"', false],
    ['application/json;a=b, application/x-www-form-urlencoded', true],
    ['application/x-www-form-urlencoded;a=b, multipart/form-data; boundary=X', true],
    ['multipart/form-data; boundary="a,b", application/json', true],
    ['text/plain; x="unterminated, still quoted', false],
  ];
  for (const [value, expected] of cases) {
    it(`${JSON.stringify(value)} → ${expected}`, () => {
      expect(listsSeveralMediaTypes(value)).toBe(expected);
    });
  }
});

/** Counts the bare pairs after the first, the way the form rewrite counts them. */
function barePairsAfterFirst(bytes: Uint8Array): number {
  let bare = 0;
  let first = true;
  let hasEquals = false;
  let start = 0;
  for (let index = 0; index <= bytes.length; index++) {
    const byte = index === bytes.length ? 38 : bytes[index];
    if (byte === 61) {
      hasEquals = true;
    } else if (byte === 38) {
      if (!first && index > start && !hasEquals) bare++;
      first = false;
      start = index + 1;
      hasEquals = false;
    }
  }
  return bare;
}

describe('page route selector intent read over a padded form', () => {
  it('reads the same intent from a form with 1001 bare pairs, handing the runtime rewritten bytes', async () => {
    const barePad = (count: number): string =>
      Array.from({ length: count }, (_, index) => `b${index}`).join('&');
    const padded = new TextEncoder().encode(`intent=save&${barePad(1001)}`);
    const plain = new TextEncoder().encode('intent=save');
    const build = {
      routes: {
        root: { id: 'root', path: '' },
        a: { id: 'a', parentId: 'root', path: 'a' },
      },
    };
    const matcher = vi.fn<PageRouteSource['matchRoutes']>(() => [{ route: { id: 'a' } }]);
    const select = createPageRouteSelector(
      { build: () => build, matchRoutes: matcher },
      new Map<string, 'action'>([['a', 'action']]),
      build,
      new Map<string, readonly string[]>([['a', ['save']]]),
    );
    const request = (bytes: Uint8Array): IRequestContext => {
      const headers = new Headers();
      headers.set('content-type', 'application/x-www-form-urlencoded');
      return {
        request: {
          method: 'POST',
          url: 'http://local/a',
          headers,
          bytes: (): Promise<Uint8Array> => Promise.resolve(bytes),
        },
      } as unknown as IRequestContext;
    };
    // The bytes each runtime form parse receives, captured before formData
    // consumes them. The original method is captured first: after the spy is
    // in place, the prototype property IS the spy.
    const parsed: Uint8Array[] = [];
    const realFormData = Response.prototype.formData;
    const spy = vi.spyOn(Response.prototype, 'formData').mockImplementation(async function (
      this: Response,
    ): Promise<FormData> {
      parsed.push(new Uint8Array(await this.clone().arrayBuffer()));
      return realFormData.call(this);
    });
    try {
      expect(await select(request(padded))).toEqual(['a']);
      // Without the padding, the same policy is selected.
      expect(await select(request(plain))).toEqual(['a']);
    } finally {
      spy.mockRestore();
    }
    // The rewrite was used: neither parse saw a bare pair after the first.
    expect(parsed).toHaveLength(2);
    for (const bytes of parsed) {
      expect(barePairsAfterFirst(bytes)).toBe(0);
    }
  });
});
