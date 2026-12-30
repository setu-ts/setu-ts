import { describe, expect, it } from 'vitest';
import type {
  IRequestContext,
  IRouterApi,
  IRouteUrls,
  JoinPath,
  KnownRouteName,
  MiddlewareFunction,
  PathParams,
  RouteDefinition,
  RouteHandler,
  RouteName,
  RouteParams,
  UrlArguments,
  UrlParams,
} from '../../src/index.ts';

// The type checker reads this file with the rest of the repository: a case that stops holding, or
// a refusal that stops being one, fails `pnpm run check`. Running it proves that the handlers and
// registrars below are ordinary code.

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type AnyParams = Readonly<Record<string, string>>;
const holds = <Case extends true>(_case?: Case): void => {};
const text = (value: string): string => value;
const reply = (ctx: IRequestContext) => ctx.response.json({});

/** Accepts every registration, and runs group callbacks as the kernel does. */
function recordingRouter(): { readonly router: IRouterApi; readonly paths: string[] } {
  const paths: string[] = [];
  const add = (path: string): void => {
    paths.push(path);
  };
  const router: IRouterApi = {
    get: add,
    post: add,
    put: add,
    patch: add,
    delete: add,
    head: add,
    options: add,
    group: (_prefix, configure) => configure(router as Parameters<typeof configure>[0]),
    urlFor: (name: string, ..._rest: unknown[]) => name,
    methodFor: () => 'GET',
    listRoutes: () => [],
    prefixesVersionsInPaths: () => true,
  };
  return { router, paths };
}

describe('path parameters', () => {
  it('come from the pattern', () => {
    holds<Equal<PathParams<'/orders/:id'>, { readonly id: string }>>();
    holds<Equal<PathParams<'/a/:x/b/:y'>, { readonly x: string; readonly y: string }>>();
    holds<Equal<PathParams<'/a/:x?'>, { readonly x?: string }>>();
    holds<Equal<PathParams<string>, AnyParams>>();
    holds<Equal<PathParams<`/${string}/:id`>, AnyParams>>();
    holds<Equal<RouteParams<'/a/:x', '/:y'>, { readonly x: string; readonly y: string }>>();
    holds<Equal<JoinPath<'', '/a'>, '/a'>>();
    holds<Equal<JoinPath<'/a', 'b'>, '/a/b'>>();
    holds<Equal<JoinPath<string, 'b'>, string>>();
    expect.assertions(0);
  });

  it('type a handler from its literal path', () => {
    const { router, paths } = recordingRouter();
    router.get('/orders/:id', (ctx) => ctx.response.json(text(ctx.params.id)));
    router.post('/orders/:id', { handler: (ctx) => ctx.response.json(text(ctx.params.id)) });
    router.get('/orders/:id/', (ctx) => ctx.response.json(text(ctx.params.id)));
    router.get(':id', (ctx) => ctx.response.json(text(ctx.params.id)));
    for (const path of ['/a/:id', '/b/:id'] as const) {
      router.get(path, (ctx) => ctx.response.json(text(ctx.params.id)));
    }
    router.get('/a/:id', ({ params: { id }, response }) => response.json(text(id)));
    // @ts-expect-error -- a parameter the path does not have
    router.get('/orders/:id', (ctx) => ctx.response.json(text(ctx.params.idd)));
    // @ts-expect-error -- the same in a definition
    router.get('/orders/:id', { handler: (ctx) => ctx.response.json(text(ctx.params.idd)) });
    // @ts-expect-error -- an omitted optional parameter is undefined
    router.get('/files/:name?', (ctx) => ctx.response.json(text(ctx.params.name)));
    // @ts-expect-error -- a wildcard's text never reaches ctx.params
    router.get('/files/*', (ctx) => ctx.response.json(text(ctx.params['*'])));
    expect(paths).toHaveLength(11);
  });

  it('carry a group prefix', () => {
    const { router, paths } = recordingRouter();
    router.group('/orders/:id', (orders) => {
      orders.get('/', (ctx) => ctx.response.json(text(ctx.params.id)));
      orders.group('items', (items) => {
        items.get(':item', (ctx) => ctx.response.json(text(ctx.params.id + ctx.params.item)));
      });
      // @ts-expect-error -- neither the group nor the path has it
      orders.get('/x', (ctx) => ctx.response.json(text(ctx.params.order)));
    });
    const anywhere = (group: IRouterApi): void => group.get('/z', reply);
    anywhere(router);
    router.group('/orders/:id', anywhere);
    const inOrder = (group: IRouterApi<'/orders/:id'>): void =>
      group.get('/z', (ctx) => ctx.response.json(text(ctx.params.id)));
    router.group('/orders/:id', inOrder);
    router.group('/v1', (v1) => v1.group('/orders/:id', inOrder));
    // A limit: TypeScript compares method parameters both ways, so the wrong prefix is accepted.
    router.group('/customers', inOrder);
    expect(paths).toHaveLength(8);
  });

  it('stay any string for a computed path', () => {
    const { router, paths } = recordingRouter();
    const base: string = '/:org';
    router.get(`${base}/:id`, (ctx) => ctx.response.json(text(ctx.params['org']!)));
    router.group(base, (group) => {
      group.get('/:id', (ctx) => ctx.response.json(text(ctx.params['org']!)));
    });
    router.group('/x', (group) => {
      group.get(`/${base}/:id`, (ctx) => ctx.response.json(text(ctx.params['org']!)));
    });
    expect(paths).toHaveLength(3);
  });

  it('show what is visible of a path with a type parameter', () => {
    const { router, paths } = recordingRouter();
    function register<Name extends string>(name: Name, whole: Name): void {
      router.get(`/${name}/:id`, (ctx) => ctx.response.json(text(ctx.params.id)));
      // @ts-expect-error -- not in the visible part
      router.get(`/${name}/:id`, (ctx) => ctx.response.json(text(ctx.params['other'])));
      // @ts-expect-error -- nothing of the path is visible
      router.get(whole, (ctx) => ctx.response.json(text(ctx.params['id']!)));
      router.get(whole, (ctx: IRequestContext) => ctx.response.json(text(ctx.params['id']!)));
      router.group('/a/:x', (group) => {
        // @ts-expect-error -- the group's parameter is hidden by the type parameter
        group.get(`/${name}/:id`, (ctx) => ctx.response.json(text(ctx.params.x)));
      });
    }
    register('items', '/:id' as 'items');
    expect(paths).toHaveLength(5);
  });

  it('accept handlers, definitions and middleware typed with the plain context', () => {
    const { router, paths } = recordingRouter();
    const key: string = 'id';
    const plain: RouteHandler = (ctx) => ctx.response.json(ctx.params[key]);
    const definition: RouteDefinition = { handler: plain, version: 'v1', name: 'x' };
    const guard: MiddlewareFunction = (ctx, next) => {
      text(ctx.params['id']!);
      return next();
    };
    router.get('/a/:id', plain);
    router.get('/a/:id?', plain);
    router.get('/a/:id', definition);
    router.get('/a/:id', {
      middleware: [guard],
      handler: (ctx) => ctx.response.json(text(ctx.params.id)),
    });
    router.get('/a/:id', (ctx: IRequestContext) => ctx.response.json(text(ctx.params[key]!)));
    // @ts-expect-error -- a key held in a variable needs the plain context
    router.get('/a/:id', (ctx) => ctx.response.json(text(ctx.params[key]!)));
    const byId: RouteHandler<PathParams<'/a/:id'>> = (ctx) => ctx.response.json(ctx.params.id);
    router.get('/a/:id', byId);
    // @ts-expect-error -- a handler that needs a parameter this path does not have
    router.get('/a/:order', byId);
    expect(paths).toHaveLength(8);
  });
});

describe('urlFor values', () => {
  it('include every wildcard, wherever it stands', () => {
    holds<Equal<UrlParams<'/a/*'>, { readonly '*': string }>>();
    holds<Equal<UrlParams<'/a/*/b'>, { readonly '*': string }>>();
    holds<Equal<UrlParams<'*/a'>, { readonly '*': string }>>();
    holds<Equal<UrlParams<'/a/*/'>, { readonly '*': string }>>();
    holds<Equal<UrlParams<'/files/v*'>, { readonly '*': string }>>();
    holds<Equal<UrlParams<'/:t/*/:id'>, Readonly<Record<'t' | '*' | 'id', string>>>>();
    holds<Equal<UrlParams<'/a'>, Readonly<Record<string, never>>>>();
    holds<Equal<UrlParams<string>, AnyParams>>();
    expect.assertions(0);
  });

  it('accept any name and any values until the names are generated', () => {
    holds<Equal<RouteName, string>>();
    holds<Equal<KnownRouteName<'x'>, 'x'>>();
    holds<Equal<UrlArguments<'x'>, [params?: AnyParams, query?: AnyParams]>>();
    const { router } = recordingRouter();
    expect(router.urlFor('anything')).toBe('anything');
    expect(router.urlFor('anything', { id: '1' }, { page: '2' })).toBe('anything');
    expect(router.urlFor('anything', undefined, { page: '2' })).toBe('anything');
    const forward = <const Name extends string>(
      name: KnownRouteName<Name>,
      ...args: UrlArguments<Name>
    ): string => router.urlFor(name, ...args);
    expect(forward('anything', { id: '1' })).toBe('anything');
  });

  it('are declared in full by an implementation', () => {
    const full: IRouteUrls = {
      urlFor: (name: string, params?: AnyParams, query?: AnyParams) =>
        [name, ...Object.keys(params ?? {}), ...Object.keys(query ?? {})].join(' '),
      methodFor: () => 'GET',
    };
    const two: IRouteUrls = {
      // @ts-expect-error -- an implementation that ignores the query
      urlFor: (name: string, params?: AnyParams) => name + String(params),
      methodFor: () => 'GET',
    };
    expect(full.urlFor('x', { id: '1' }, { page: '2' })).toBe('x id page');
    expect(two.methodFor('x')).toBe('GET');
  });
});
