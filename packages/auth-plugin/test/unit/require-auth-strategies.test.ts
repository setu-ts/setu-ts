/**
 * `requireAuth({ strategies })` (M143l §3.5, rule 2): a route accepts only the
 * named strategies' principals, refuses the rest with `401`
 * `authentication-required`, and records its list under the internal
 * `auth-plugin:route-strategies` key on every refusal.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type {
  HandlerResult,
  IPrincipal,
  IRequestContext,
  IResponse,
  IServiceRegistry,
} from '@setu-ts/common';
import { requireAuth } from '../../src/guards/index.ts';
import { AuthPluginConfigurationError } from '../../src/errors.ts';

/** The internal state key `requireAuth` records its `strategies` list under on a refusal. */
const ROUTE_STRATEGIES_STATE_KEY = 'auth-plugin:route-strategies';

/**
 * A context with a pre-set `ctx.request.user` (the authentication middleware's
 * output) and a recorded authenticating strategy, as `authMiddleware` writes it:
 * the principal together with the name of the strategy that authenticated it.
 */
function createContext(opts: {
  user?: IPrincipal;
  strategy?: string;
  method?: string;
  headers?: Readonly<Record<string, string>>;
  url?: string;
}): { ctx: IRequestContext; status: () => number; redirect: () => string | undefined } {
  let statusCode = 200;
  let redirectTarget: string | undefined;
  const response: IResponse = {
    status: (code: number) => {
      statusCode = code;
      return response;
    },
    setHeaders: () => response,
    header: () => response,
    appendHeader: () => response,
    json: (): HandlerResult => ({ __handlerResult: true }),
    text: (): HandlerResult => ({ __handlerResult: true }),
    html: (): HandlerResult => ({ __handlerResult: true }),
    send: (): HandlerResult => ({ __handlerResult: true }),
    redirect: (url: string): HandlerResult => {
      redirectTarget = url;
      return { __handlerResult: true };
    },
    stream: (): HandlerResult => ({ __handlerResult: true }),
    snapshot: () => ({ streaming: false, status: statusCode, headers: new Headers(), body: null }),
  };
  const services = {
    get: <T>(_token: string): T => {
      throw new Error('no authorization service in these tests');
    },
    has: () => false,
    register: () => {},
  } as unknown as IServiceRegistry;
  const headers = new Headers();
  for (const [name, value] of Object.entries(opts.headers ?? {})) {
    headers.set(name, value);
  }
  const request = {
    method: opts.method ?? 'GET',
    url: opts.url ?? 'http://localhost/secure',
    path: '/secure',
    headers,
    ...(opts.user !== undefined ? { user: opts.user } : {}),
    json: <T>() => Promise.resolve({} as T),
    text: () => Promise.resolve(''),
    bytes: () => Promise.resolve(new Uint8Array()),
  } as never;
  const state = new Map<string, unknown>();
  if (opts.strategy !== undefined && opts.user !== undefined) {
    state.set('auth-plugin:authenticated-strategy', {
      principal: opts.user,
      name: opts.strategy,
    });
  }
  const ctx: IRequestContext = {
    id: 'test',
    request,
    response,
    services,
    params: {},
    query: {},
    state,
    startTime: 0,
    signal: new AbortController().signal,
  };
  return {
    ctx,
    status: () => statusCode,
    redirect: () => redirectTarget,
  };
}

/** Runs the guard; returns whether the handler ran. */
async function run(
  ctx: IRequestContext,
  options: Parameters<typeof requireAuth>[0],
): Promise<boolean> {
  let called = false;
  await requireAuth(options)(ctx, () => {
    called = true;
    return Promise.resolve();
  });
  return called;
}

const USER: IPrincipal = { id: 'u1' };

describe('requireAuth({ strategies }) — construction', () => {
  it('refuses an empty list with AuthPluginConfigurationError', () => {
    expect(() => requireAuth({ strategies: [] })).toThrow(AuthPluginConfigurationError);
  });

  it('accepts a non-empty list without throwing', () => {
    expect(() => requireAuth({ strategies: ['api-key'] })).not.toThrow();
  });
});

describe('requireAuth({ strategies }) — guard decision', () => {
  it('admits a principal whose strategy is listed', async () => {
    expect(
      await run(createContext({ user: USER, strategy: 'api-key' }).ctx, {
        strategies: ['api-key'],
      }),
    ).toBe(true);
  });

  it('admits a principal when the list names several strategies', async () => {
    expect(
      await run(createContext({ user: USER, strategy: 'jwt' }).ctx, {
        strategies: ['api-key', 'jwt'],
      }),
    ).toBe(true);
  });

  it('refuses a principal whose strategy is not listed with 401', async () => {
    const { ctx, status } = createContext({ user: USER, strategy: 'session' });
    expect(await run(ctx, { strategies: ['api-key'] })).toBe(false);
    expect(status()).toBe(401);
  });

  it('records the route list under auth-plugin:route-strategies on a refusal', async () => {
    const { ctx } = createContext({ user: USER, strategy: 'session' });
    await run(ctx, { strategies: ['api-key'] });
    expect(ctx.state.get(ROUTE_STRATEGIES_STATE_KEY)).toEqual(['api-key']);
  });

  it('records the route list on an anonymous refusal too', async () => {
    const { ctx } = createContext({});
    await run(ctx, { strategies: ['api-key'] });
    expect(ctx.state.get(ROUTE_STRATEGIES_STATE_KEY)).toEqual(['api-key']);
  });

  it('records no list on a pass', async () => {
    const { ctx } = createContext({ user: USER, strategy: 'jwt' });
    await run(ctx, { strategies: ['api-key', 'jwt'] });
    expect(ctx.state.has(ROUTE_STRATEGIES_STATE_KEY)).toBe(false);
  });

  it('keeps refusing an anonymous request when the list is set', async () => {
    const { ctx, status } = createContext({});
    expect(await run(ctx, { strategies: ['api-key'] })).toBe(false);
    expect(status()).toBe(401);
  });

  it('refuses a principal with no recorded strategy when a list is set', async () => {
    const { ctx, status } = createContext({ user: USER });
    expect(await run(ctx, { strategies: ['api-key'] })).toBe(false);
    expect(status()).toBe(401);
  });

  it('without the option, any strategy passes (today behaviour)', async () => {
    expect(await run(createContext({ user: USER, strategy: 'anything' }).ctx, undefined)).toBe(
      true,
    );
  });

  it('refuses a principal that application middleware replaced, even when its strategy is listed', async () => {
    // An impersonation middleware (priority > 300) replaces the API-key principal
    // with a user. The recorded strategy still names 'api-key', but the recorded
    // principal is no longer the current one, so the strategy is unknown and the
    // route refuses with 401 (round-1 L5).
    const { ctx, status } = createContext({ user: USER, strategy: 'api-key' });
    const swapped = { id: 'u2' } as IPrincipal;
    (ctx.request as { user: IPrincipal }).user = swapped;
    expect(await run(ctx, { strategies: ['api-key'] })).toBe(false);
    expect(status()).toBe(401);
  });

  it('admits a principal that application middleware replaced when no list is set', async () => {
    // The same swap without `strategies` passes, as today: the recorded
    // strategy is not consulted at all.
    const { ctx } = createContext({ user: USER, strategy: 'api-key' });
    const swapped = { id: 'u2' } as IPrincipal;
    (ctx.request as { user: IPrincipal }).user = swapped;
    expect(await run(ctx, undefined)).toBe(true);
  });
});

describe('requireAuth({ strategies }) — with credentials', () => {
  it('combines the strategy list with a credential restriction', async () => {
    const { ctx, status } = createContext({
      user: USER,
      strategy: 'api-key',
    });
    ctx.state.set('auth-plugin:credential-source', 'cookie');
    expect(await run(ctx, { strategies: ['api-key'], credentials: 'header' })).toBe(false);
    expect(status()).toBe(401);
  });

  it('admits when both the strategy and the credential match', async () => {
    const { ctx } = createContext({ user: USER, strategy: 'api-key' });
    ctx.state.set('auth-plugin:credential-source', 'header');
    expect(await run(ctx, { strategies: ['api-key'], credentials: 'header' })).toBe(true);
  });
});

describe('requireAuth({ strategies }) — signInPage arm', () => {
  const NAVIGATION = { headers: { 'sec-fetch-mode': 'navigate' } } as const;

  it('admits a listed strategy and runs the handler', async () => {
    const { ctx } = createContext({ user: USER, strategy: 'session', ...NAVIGATION });
    expect(await run(ctx, { strategies: ['session'], signInPage: '/login' })).toBe(true);
  });

  it('refuses an unlisted strategy with 401 (a non-navigation) and records the list', async () => {
    const { ctx, status, redirect } = createContext({ user: USER, strategy: 'jwt' });
    expect(await run(ctx, { strategies: ['session'], signInPage: '/login' })).toBe(false);
    expect(status()).toBe(401);
    expect(redirect()).toBeUndefined();
    expect(ctx.state.get(ROUTE_STRATEGIES_STATE_KEY)).toEqual(['session']);
  });

  it('treats an unlisted strategy as unauthenticated on a browser navigation: redirect, like the credentials mismatch', async () => {
    const { ctx, redirect } = createContext({ user: USER, strategy: 'jwt', ...NAVIGATION });
    expect(await run(ctx, { strategies: ['session'], signInPage: '/login' })).toBe(false);
    expect(redirect()).toBe('/login?returnTo=%2Fsecure');
  });

  it('keeps redirecting an anonymous browser navigation when the list is set', async () => {
    const { ctx, redirect } = createContext(NAVIGATION);
    expect(await run(ctx, { strategies: ['session'], signInPage: '/login' })).toBe(false);
    expect(redirect()).toBe('/login?returnTo=%2Fsecure');
  });
});
