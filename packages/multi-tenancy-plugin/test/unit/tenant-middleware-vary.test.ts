/**
 * The tenant middleware names in `Vary` the request headers its resolvers read.
 *
 * A resolved tenant, and a refusal for a missing or unknown one, depend on the
 * headers every consulted resolver read, so a shared cache needs the names to
 * keep the answers to two header values apart.
 */
import { describe, expect, it } from 'vitest';
import type {
  HandlerResult,
  IRequestContext,
  IResponse,
  ITenant,
  ITenantResolver,
  MiddlewareFunction,
  Option,
} from '@setu-ts/common';
import { none, some, TENANT_HEADERS_STATE_KEY } from '@setu-ts/common';
import { tenantMiddleware } from '../../src/middleware/tenant-middleware.ts';
import { HeaderResolver } from '../../src/resolvers/header-resolver.ts';
import { JwtResolver } from '../../src/resolvers/jwt-resolver.ts';
import { TenantCheck } from '../../src/registry/tenant-check.ts';
import { StaticTenantRegistry } from '../../src/registry/static-tenant-registry.ts';
import { MultiTenancyService } from '../../src/services/multi-tenancy-service.ts';

/** A response keeping its headers the way the kernel's does: live, and handed to `snapshot()`. */
function recordingResponse(): {
  response: IResponse;
  vary: () => string | null;
  status: () => number;
  headerWrites: () => number;
} {
  const headers = new Headers();
  let status = 200;
  let writes = 0;
  const response = {
    status: (code: number) => {
      status = code;
      return response;
    },
    header: (name: string, value: string) => {
      writes++;
      headers.set(name, value);
      return response;
    },
    appendHeader: (name: string, value: string) => {
      headers.append(name, value);
      return response;
    },
    send: (): HandlerResult => ({ __handlerResult: true }),
    json: (): HandlerResult => ({ __handlerResult: true }),
    text: (): HandlerResult => ({ __handlerResult: true }),
    html: (): HandlerResult => ({ __handlerResult: true }),
    redirect: (): HandlerResult => ({ __handlerResult: true }),
    stream: (): HandlerResult => ({ __handlerResult: true }),
    snapshot: () => ({ streaming: false, status, headers, body: null }),
  } as unknown as IResponse;
  return {
    response,
    vary: () => headers.get('vary'),
    status: () => status,
    headerWrites: () => writes,
  };
}

/** A request context whose request carries the given headers, with a recording `next`. */
function makeContext(opts: { path?: string; headers?: Record<string, string> } = {}) {
  const recorded = recordingResponse();
  let tenant: ITenant | undefined;
  const request = {
    method: 'GET',
    url: 'https://example.com/',
    path: opts.path ?? '/',
    headers: new Headers(opts.headers),
    json: () => Promise.resolve({}),
    text: () => Promise.resolve(''),
    bytes: () => Promise.resolve(new Uint8Array()),
    get tenant() {
      return tenant;
    },
    set tenant(value: ITenant | undefined) {
      tenant = value;
    },
  };
  const ctx = {
    id: 'req-1',
    request,
    response: recorded.response,
    services: {},
    params: {},
    query: {},
    state: new Map<string, unknown>(),
    startTime: performance.now(),
    signal: new AbortController().signal,
  } as unknown as IRequestContext;
  let nextCalls = 0;
  return {
    ctx,
    next: () => {
      nextCalls++;
      return Promise.resolve();
    },
    nextCalls: () => nextCalls,
    tenant: () => tenant,
    ...recorded,
  };
}

function makeService(): MultiTenancyService {
  return new MultiTenancyService({ store: {} as never });
}

type Answer = 'found' | 'none' | 'throw';

/** A resolver with no `varyHeaders` member that answers one fixed way. */
function plainResolver(answer: Answer, id = 'acme'): ITenantResolver {
  return {
    resolve: () => {
      if (answer === 'throw') return Promise.reject(new Error('resolver is down'));
      return Promise.resolve(answer === 'found' ? some({ id }) : none());
    },
  };
}

/** A resolver declaring `varyHeaders` that answers one fixed way. */
function declaringResolver(
  varyHeaders: readonly string[],
  answer: Answer,
  id = 'acme',
): ITenantResolver {
  return {
    varyHeaders,
    resolve: () => {
      if (answer === 'throw') return Promise.reject(new Error('resolver is down'));
      return Promise.resolve(answer === 'found' ? some({ id }) : none());
    },
  };
}

/** A registry check over the given registry, as the plugin builds it. */
function checkOver(registry: { lookup(id: string): Promise<Option<ITenant>> }): TenantCheck {
  return new TenantCheck({ configured: true, registry });
}

/** An {@linkcode Option} builder without importing the type twice. */
const found = (id: string): Option<ITenant> => some({ id });

describe('tenant middleware — Vary names the headers the consulted resolvers read', () => {
  describe('a header resolver first in the chain', () => {
    it('names its header when it finds the tenant', async () => {
      const made = makeContext({ headers: { 'x-tenant-id': 'acme' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver()],
        options: {},
      })(made.ctx, made.next);
      expect(made.nextCalls()).toBe(1);
      expect(made.tenant()?.id).toBe('acme');
      expect(made.vary()).toBe('x-tenant-id');
    });

    it('names its header when it finds no tenant and the request proceeds', async () => {
      const made = makeContext();
      await tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver()],
        options: { required: false },
      })(made.ctx, made.next);
      expect(made.nextCalls()).toBe(1);
      expect(made.tenant()).toBeUndefined();
      expect(made.vary()).toBe('x-tenant-id');
    });

    it('names its header on the missing-tenant refusal', async () => {
      const made = makeContext();
      await tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver()],
        options: { required: true, rejectionStatus: 422 },
      })(made.ctx, made.next);
      expect(made.nextCalls()).toBe(0);
      expect(made.status()).toBe(422);
      expect(made.vary()).toBe('x-tenant-id');
    });

    it('names the header it was configured with, in that spelling', async () => {
      const made = makeContext({ headers: { 'X-Org': 'globex' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver({ name: 'X-Org' })],
        options: {},
      })(made.ctx, made.next);
      expect(made.tenant()?.id).toBe('globex');
      expect(made.vary()).toBe('X-Org');
    });
  });

  describe('a header resolver second in the chain', () => {
    it('is consulted after a resolver without the member, and its header alone is named', async () => {
      const made = makeContext({ headers: { 'x-tenant-id': 'acme' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [plainResolver('none'), new HeaderResolver()],
        options: {},
      })(made.ctx, made.next);
      expect(made.tenant()?.id).toBe('acme');
      expect(made.vary()).toBe('x-tenant-id');
    });

    it('adds nothing when the first resolver answered and it was not consulted', async () => {
      const made = makeContext({ headers: { 'x-tenant-id': 'acme' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [plainResolver('found', 'first'), new HeaderResolver()],
        options: {},
      })(made.ctx, made.next);
      expect(made.tenant()?.id).toBe('first');
      // Not merely "no Vary": the response's headers were not written at all.
      expect(made.vary()).toBeNull();
      expect(made.headerWrites()).toBe(0);
    });

    it('names every consulted resolver’s header, in chain order', async () => {
      const made = makeContext({ headers: { 'x-second': 'acme' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [
          declaringResolver(['x-first'], 'none'),
          declaringResolver(['x-second'], 'found'),
          declaringResolver(['x-third'], 'found'),
        ],
        options: {},
      })(made.ctx, made.next);
      expect(made.vary()).toBe('x-first, x-second');
    });

    it('names a throwing resolver’s header on the 503 and does not consult later resolvers', async () => {
      const made = makeContext({ headers: { 'x-tenant-id': 'acme' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [declaringResolver(['x-first'], 'throw'), new HeaderResolver()],
        options: {},
      })(made.ctx, made.next);
      expect(made.nextCalls()).toBe(0);
      expect(made.tenant()).toBeUndefined();
      expect(made.status()).toBe(503);
      expect(made.vary()).toBe('x-first');
    });
  });

  describe('the header that held the tenant id and nothing else', () => {
    it.each<[string, readonly ITenantResolver[], Record<string, string>, unknown]>([
      [
        'the tenant header',
        [new HeaderResolver({ name: 'X-Org' })],
        { 'x-org': 'acme' },
        ['x-org'],
      ],
      ['none when it was absent', [new HeaderResolver(), plainResolver('found')], {}, undefined],
      [
        'none for a token that contains it',
        [new JwtResolver({ decode: () => ({ tenant_id: 'acme' }), headerName: 'x-auth' })],
        { 'x-auth': 'Bearer t', accept: 'acme' },
        undefined,
      ],
      [
        'none when the resolver declares two, whatever they hold',
        [declaringResolver(['x-org', 'x-plan'], 'found')],
        { 'x-org': 'acme', 'x-plan': 'acme' },
        undefined,
      ],
      [
        'only the header of the resolver that answered',
        [declaringResolver(['x-plan'], 'none'), new HeaderResolver({ name: 'x-org' })],
        { 'x-plan': 'acme', 'x-org': 'acme' },
        ['x-org'],
      ],
    ])('records %s', async (_, resolvers, headers, expected) => {
      const made = makeContext({ headers });
      await tenantMiddleware({ service: makeService(), resolvers, options: {} })(
        made.ctx,
        made.next,
      );
      expect(made.tenant()?.id).toBe('acme');
      expect(made.ctx.state.get(TENANT_HEADERS_STATE_KEY)).toEqual(expected);
    });
  });

  describe('the refusals the middleware sends itself', () => {
    it('unknown tenant: the header is named and nothing downstream runs', async () => {
      const made = makeContext({ headers: { 'x-tenant-id': 'initech' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver()],
        options: {},
        check: checkOver(new StaticTenantRegistry(['acme'])),
      })(made.ctx, made.next);
      expect(made.nextCalls()).toBe(0);
      expect(made.status()).toBe(404);
      expect(made.vary()).toBe('x-tenant-id');
    });

    it('registry unavailable: the header is named and nothing downstream runs', async () => {
      const made = makeContext({ headers: { 'x-tenant-id': 'acme' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver()],
        options: {},
        check: checkOver({ lookup: () => Promise.reject(new Error('registry is down')) }),
      })(made.ctx, made.next);
      expect(made.nextCalls()).toBe(0);
      expect(made.status()).toBe(503);
      expect(made.vary()).toBe('x-tenant-id');
    });

    it('unknown tenant as the second resolver found it: both consulted headers are named', async () => {
      const made = makeContext({ headers: { 'x-second': 'initech' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [
          declaringResolver(['x-first'], 'none'),
          declaringResolver(['x-second'], 'found', 'initech'),
        ],
        options: {},
        check: checkOver({ lookup: (id) => Promise.resolve(id === 'acme' ? found(id) : none()) }),
      })(made.ctx, made.next);
      expect(made.status()).toBe(404);
      expect(made.vary()).toBe('x-first, x-second');
    });
  });

  describe('what adds nothing', () => {
    it('an excluded path: no resolver runs and the headers are not written', async () => {
      const made = makeContext({ path: '/health', headers: { 'x-tenant-id': 'acme' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver()],
        options: { required: true },
      })(made.ctx, made.next);
      expect(made.nextCalls()).toBe(1);
      expect(made.vary()).toBeNull();
      expect(made.headerWrites()).toBe(0);
    });

    it('a resolver without the member', async () => {
      for (const answer of ['found', 'none'] as const) {
        const made = makeContext();
        await tenantMiddleware({
          service: makeService(),
          resolvers: [plainResolver(answer)],
          options: { required: answer === 'none' },
        })(made.ctx, made.next);
        expect(made.vary(), answer).toBeNull();
        expect(made.headerWrites(), answer).toBe(0);
      }
    });

    it('a JWT resolver reading Authorization', async () => {
      const made = makeContext({ headers: { authorization: 'Bearer t' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [new JwtResolver({ decode: () => ({ tenant_id: 'acme' }) })],
        options: {},
      })(made.ctx, made.next);
      expect(made.tenant()?.id).toBe('acme');
      expect(made.headerWrites()).toBe(0);
    });

    it('a JWT resolver reading another header names it', async () => {
      const made = makeContext({ headers: { 'x-auth': 'Bearer t' } });
      await tenantMiddleware({
        service: makeService(),
        resolvers: [
          new JwtResolver({ decode: () => ({ tenant_id: 'acme' }), headerName: 'x-auth' }),
        ],
        options: {},
      })(made.ctx, made.next);
      expect(made.vary()).toBe('x-auth');
    });
  });

  describe('what another middleware already named', () => {
    /** Runs the tenant middleware on a response that already varies on `Origin`. */
    async function withOrigin(
      made: ReturnType<typeof makeContext>,
      middleware: MiddlewareFunction,
    ) {
      made.ctx.response.header('Vary', 'Origin');
      await middleware(made.ctx, made.next);
      return made.vary();
    }

    it('is kept, and the resolver’s header follows it', async () => {
      const made = makeContext({ headers: { 'x-tenant-id': 'acme' } });
      const middleware = tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver()],
        options: {},
      });
      const vary = await withOrigin(made, middleware);
      expect(vary).toBe('Origin, x-tenant-id');
    });

    it('is kept on the missing-tenant refusal', async () => {
      const made = makeContext();
      const middleware = tenantMiddleware({
        service: makeService(),
        resolvers: [new HeaderResolver()],
        options: { required: true },
      });
      const vary = await withOrigin(made, middleware);
      expect(made.status()).toBe(400);
      expect(vary).toBe('Origin, x-tenant-id');
    });

    it('is kept when no consulted resolver declares a header', async () => {
      const made = makeContext();
      const middleware = tenantMiddleware({
        service: makeService(),
        resolvers: [plainResolver('found')],
        options: {},
      });
      const vary = await withOrigin(made, middleware);
      expect(vary).toBe('Origin');
    });
  });

  it('adds a name once when two consulted resolvers declare the same header', async () => {
    const made = makeContext({ headers: { 'x-tenant-id': 'acme' } });
    made.ctx.response.header('Vary', 'Origin');
    await tenantMiddleware({
      service: makeService(),
      resolvers: [
        declaringResolver(['X-Tenant-ID'], 'none'),
        new HeaderResolver(),
        new HeaderResolver(),
      ],
      options: {},
    })(made.ctx, made.next);
    expect(made.vary()).toBe('Origin, X-Tenant-ID');
  });

  it('reads each resolver’s declared headers once, not on every request', async () => {
    let reads = 0;
    const resolver: ITenantResolver = {
      get varyHeaders(): readonly string[] {
        reads++;
        return ['x-tenant-id'];
      },
      resolve: () => Promise.resolve(found('acme')),
    };
    const middleware = tenantMiddleware({
      service: makeService(),
      resolvers: [resolver],
      options: {},
    });
    for (let i = 0; i < 3; i++) {
      const made = makeContext();
      await middleware(made.ctx, made.next);
      expect(made.vary()).toBe('x-tenant-id');
    }
    expect(reads).toBe(1);
  });
});
