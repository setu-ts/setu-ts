/**
 * Unit tests for tenant binding — seal on commit, compare on load.
 *
 * Drives `sessionMiddleware` with a resolved tenant and verifies the reserved
 * `__setu_tenant` key is sealed on commit for a session holding application
 * data, a matching tenant passes, a mismatched tenant short-circuits with `403`
 * before the handler runs, and `tenantBinding: false` restores the previous
 * (inert) behaviour.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { ISession, ISessionStore, ITenant, SessionData } from '@setu-ts/common';
import { SESSION_TENANT_BINDING_KEY as COMMON_TENANT_BINDING_KEY } from '@setu-ts/common';

import { deriveKeyRing } from '../../src/codec/crypto.ts';
import { CSRF_SESSION_KEY } from '../../src/csrf/token.ts';
import { sessionMiddleware } from '../../src/middleware/session-middleware.ts';
import { resolveSessionConfig } from '../../src/options.ts';
import type { SessionPluginOptions } from '../../src/options.ts';
import {
  readTenantBinding,
  TENANT_BINDING_KEY,
} from '../../src/services/session-tenant-binding.ts';
import { SESSION_STATE_KEY, SessionService } from '../../src/services/session-service.ts';
import { makeClock, makeContext } from '../fixtures/context.ts';

const SECRET = 'm'.repeat(32);

interface BuiltMiddleware {
  middleware: ReturnType<typeof sessionMiddleware>;
  cookie: (headers: Headers) => string | null;
}

async function makeMiddleware(
  options: SessionPluginOptions = {},
  store?: ISessionStore,
): Promise<BuiltMiddleware> {
  const clock = makeClock();
  const service = new SessionService(
    resolveSessionConfig(options),
    await deriveKeyRing(crypto.subtle, [SECRET], options.mode ?? 'encrypt'),
    {
      subtle: crypto.subtle,
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      now: clock.now,
      uuid: clock.uuid,
    },
    store,
  );
  const middleware = sessionMiddleware(service, options.tenantBinding ?? true);
  return {
    middleware,
    cookie: (headers) => headers.getSetCookie()[0] ?? null,
  };
}

/** Sets the resolved tenant on a context's request (the tenancy middleware's job). */
function withTenant(ctx: ReturnType<typeof makeContext>['ctx'], id: string): void {
  ctx.request.tenant = { id } satisfies ITenant;
}

/** A minimal map-backed session store for the store-strategy cases. */
function memoryStore(): ISessionStore {
  const rows = new Map<string, SessionData>();
  return {
    read: (id) => Promise.resolve(rows.get(id) ?? null),
    write: (id, data) => {
      rows.set(id, { ...data });
      return Promise.resolve();
    },
    destroy: (id) => Promise.resolve(rows.delete(id)),
  };
}

/** The two session strategies, iterated as data for the tenant-binding cases. */
const STRATEGIES = [
  ['cookie', () => undefined],
  ['store', () => memoryStore()],
] as const;

/** Splits a response cookie header into the name=value pair a browser sends back. */
function cookiePair(header: string | undefined): string {
  expect(header).toBeDefined();
  return header!.split(';')[0]!;
}

describe('session tenant binding (X4-3)', () => {
  it("re-exports common's tenant-binding key byte-identically (M101c, V8-7)", () => {
    // The reserved key two packages must agree on byte-for-byte lives in
    // `common`; the session plugin re-exports it rather than redeclaring it.
    expect(TENANT_BINDING_KEY).toBe(COMMON_TENANT_BINDING_KEY);
    expect(TENANT_BINDING_KEY).toBe('__setu_tenant');
  });

  it('seals the tenant id into the session on commit', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx, response } = makeContext();
    withTenant(ctx, 'acme');

    await middleware(ctx, () => {
      (ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });

    // The seal marks the session dirty together with the application write.
    const cookie = response.setCookies()[0];
    expect(cookie).toBeDefined();

    // Replay the cookie under the same tenant — the binding must round-trip.
    const replay = makeContext({ headers: { cookie } });
    withTenant(replay.ctx, 'acme');
    let seen: ISession | undefined;
    await middleware(replay.ctx, () => {
      seen = replay.ctx.state.get(SESSION_STATE_KEY) as ISession | undefined;
      return Promise.resolve();
    });
    expect(readTenantBinding(seen!)).toBe('acme');
  });

  it('does not seal when no tenant is resolved', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx, response } = makeContext();
    // No tenant set.

    await middleware(ctx, () => Promise.resolve());

    // A read-only, tenant-less request emits no cookie at all (nothing dirty).
    expect(response.setCookies().length).toBe(0);

    // And a fresh session carries no binding.
    const session = ctx.state.get(SESSION_STATE_KEY) as ISession;
    expect(readTenantBinding(session)).toBeUndefined();
    expect(session.has(TENANT_BINDING_KEY)).toBe(false);
  });

  it('passes when the session tenant matches the request tenant', async () => {
    const { middleware } = await makeMiddleware();

    const first = makeContext();
    withTenant(first.ctx, 'acme');
    await middleware(first.ctx, () => {
      (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });
    const cookie = first.response.setCookies()[0];

    const replay = makeContext({ headers: { cookie } });
    withTenant(replay.ctx, 'acme');
    let handlerRan = false;
    await middleware(replay.ctx, () => {
      handlerRan = true;
      return Promise.resolve();
    });

    expect(handlerRan).toBe(true);
    expect(replay.response.statusCode).toBe(200);
  });

  it('short-circuits with 403 and never runs the handler on a mismatch', async () => {
    const { middleware } = await makeMiddleware();

    const first = makeContext();
    withTenant(first.ctx, 'acme');
    await middleware(first.ctx, () => {
      (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });
    const cookie = first.response.setCookies()[0];

    // Replay the acme cookie under globex.
    const replay = makeContext({ headers: { cookie } });
    withTenant(replay.ctx, 'globex');
    let handlerRan = false;
    await middleware(replay.ctx, () => {
      handlerRan = true;
      return Promise.resolve();
    });

    expect(handlerRan).toBe(false);
    expect(replay.response.statusCode).toBe(403);
    const body = replay.response.body as Record<string, unknown>;
    expect(body.error).toBe('Tenant Mismatch');
  });

  it('does not compare when the request has no tenant (session bound, request unbound)', async () => {
    const { middleware } = await makeMiddleware();

    const first = makeContext();
    withTenant(first.ctx, 'acme');
    await middleware(first.ctx, () => {
      (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });
    const cookie = first.response.setCookies()[0];

    // Replay under NO tenant — nothing is compared, the handler runs.
    const replay = makeContext({ headers: { cookie } });
    let handlerRan = false;
    await middleware(replay.ctx, () => {
      handlerRan = true;
      return Promise.resolve();
    });
    expect(handlerRan).toBe(true);
  });

  it('is inert end to end when tenantBinding is false', async () => {
    const { middleware } = await makeMiddleware({ tenantBinding: false });

    const first = makeContext();
    withTenant(first.ctx, 'acme');
    await middleware(first.ctx, () => {
      (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });
    const cookie = first.response.setCookies()[0];

    // Application data was stored but no seal happened, so replaying under a
    // different tenant is not a mismatch — the handler runs.
    const replay = makeContext({ headers: { cookie } });
    withTenant(replay.ctx, 'globex');
    let handlerRan = false;
    await middleware(replay.ctx, () => {
      handlerRan = true;
      return Promise.resolve();
    });
    expect(handlerRan).toBe(true);
    expect(replay.response.statusCode).toBe(200);
  });

  it('re-binds after clear() on the next commit', async () => {
    const { middleware } = await makeMiddleware();

    const first = makeContext();
    withTenant(first.ctx, 'acme');
    await middleware(first.ctx, () => {
      (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });
    const cookie = first.response.setCookies()[0];

    // Replay and clear the session — the reserved key is dropped.
    const replay = makeContext({ headers: { cookie } });
    withTenant(replay.ctx, 'acme');
    await middleware(replay.ctx, () => {
      const session = replay.ctx.state.get(SESSION_STATE_KEY) as ISession;
      session.clear();
      session.set('userId', 'u1');
      return Promise.resolve();
    });
    const recookie = replay.response.setCookies()[0];
    expect(recookie).toBeDefined();

    // With application data, the cleared session is bound to the current tenant
    // on commit, so a following request under acme still matches.
    const after = makeContext({ headers: { cookie: recookie } });
    withTenant(after.ctx, 'acme');
    let seen: ISession | undefined;
    await middleware(after.ctx, () => {
      seen = after.ctx.state.get(SESSION_STATE_KEY) as ISession | undefined;
      return Promise.resolve();
    });
    expect(readTenantBinding(seen!)).toBe('acme');
  });

  it('keeps the binding after regenerate()', async () => {
    const { middleware } = await makeMiddleware();

    const first = makeContext();
    withTenant(first.ctx, 'acme');
    await middleware(first.ctx, () => {
      (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });
    const cookie = first.response.setCookies()[0];

    // Replay under the same tenant and regenerate — the binding is part of the
    // session data, so it survives the id rotation.
    const replay = makeContext({ headers: { cookie } });
    withTenant(replay.ctx, 'acme');
    await middleware(replay.ctx, () => {
      (replay.ctx.state.get(SESSION_STATE_KEY) as ISession).regenerate();
      return Promise.resolve();
    });
    const recookie = replay.response.setCookies()[0];
    expect(recookie).toBeDefined();

    const after = makeContext({ headers: { cookie: recookie } });
    withTenant(after.ctx, 'acme');
    let seen: ISession | undefined;
    await middleware(after.ctx, () => {
      seen = after.ctx.state.get(SESSION_STATE_KEY) as ISession | undefined;
      return Promise.resolve();
    });
    expect(readTenantBinding(seen!)).toBe('acme');
  });
});

describe('tenant binding — only sessions holding application data are tied', () => {
  it.each(STRATEGIES)(
    '%s: an empty read-only request emits no cookie, keeps Cache-Control, and carries no binding',
    async (_name, makeStore) => {
      const { middleware } = await makeMiddleware({}, makeStore());
      const { ctx, response } = makeContext();
      withTenant(ctx, 'acme');

      await middleware(ctx, () => {
        ctx.response.header('cache-control', 'public, max-age=60');
        return Promise.resolve();
      });

      expect(response.setCookies()).toEqual([]);
      expect(response.headers.get('cache-control')).toBe('public, max-age=60');
      expect(readTenantBinding(ctx.state.get(SESSION_STATE_KEY) as ISession)).toBeUndefined();
    },
  );

  it.each(STRATEGIES)(
    '%s: a form token alone is not tied, and the token remains usable at another tenant',
    async (_name, makeStore) => {
      const { middleware } = await makeMiddleware({}, makeStore());
      const first = makeContext();
      withTenant(first.ctx, 'acme');
      await middleware(first.ctx, () => {
        (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set(CSRF_SESSION_KEY, 'form-token');
        return Promise.resolve();
      });
      const cookie = cookiePair(first.response.setCookies()[0]);
      expect(readTenantBinding(first.ctx.state.get(SESSION_STATE_KEY) as ISession)).toBeUndefined();

      const replay = makeContext({ headers: { cookie } });
      withTenant(replay.ctx, 'globex');
      let token: unknown;
      let handlerRan = false;
      await middleware(replay.ctx, () => {
        handlerRan = true;
        token = (replay.ctx.state.get(SESSION_STATE_KEY) as ISession).get(CSRF_SESSION_KEY);
        return Promise.resolve();
      });

      expect(replay.response.statusCode).toBe(200);
      expect(handlerRan).toBe(true);
      expect(token).toBe('form-token');
    },
  );

  it.each(STRATEGIES)(
    '%s: application data seals the session and is refused at another tenant',
    async (_name, makeStore) => {
      const { middleware } = await makeMiddleware({}, makeStore());
      const first = makeContext();
      withTenant(first.ctx, 'acme');
      await middleware(first.ctx, () => {
        (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
        return Promise.resolve();
      });
      const cookie = cookiePair(first.response.setCookies()[0]);

      const replay = makeContext({ headers: { cookie } });
      withTenant(replay.ctx, 'globex');
      let handlerRan = false;
      await middleware(replay.ctx, () => {
        handlerRan = true;
        return Promise.resolve();
      });

      expect(handlerRan).toBe(false);
      expect(replay.response.statusCode).toBe(403);
    },
  );

  it.each(STRATEGIES)(
    '%s: form token at A then application data at B ties the session to B',
    async (_name, makeStore) => {
      const { middleware } = await makeMiddleware({}, makeStore());
      const first = makeContext();
      withTenant(first.ctx, 'acme');
      await middleware(first.ctx, () => {
        (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set(CSRF_SESSION_KEY, 'form-token');
        return Promise.resolve();
      });
      const tokenCookie = cookiePair(first.response.setCookies()[0]);

      const second = makeContext({ headers: { cookie: tokenCookie } });
      withTenant(second.ctx, 'globex');
      await middleware(second.ctx, () => {
        (second.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
        return Promise.resolve();
      });
      const boundCookie = cookiePair(second.response.setCookies()[0]);
      expect(readTenantBinding(second.ctx.state.get(SESSION_STATE_KEY) as ISession)).toBe('globex');

      const atA = makeContext({ headers: { cookie: boundCookie } });
      withTenant(atA.ctx, 'acme');
      let handlerRan = false;
      await middleware(atA.ctx, () => {
        handlerRan = true;
        return Promise.resolve();
      });
      expect(handlerRan).toBe(false);
      expect(atA.response.statusCode).toBe(403);
    },
  );

  it.each(STRATEGIES)(
    '%s: deleting the last application key leaves the bound session refused at another tenant',
    async (_name, makeStore) => {
      const { middleware } = await makeMiddleware({}, makeStore());
      const first = makeContext();
      withTenant(first.ctx, 'acme');
      await middleware(first.ctx, () => {
        (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
        return Promise.resolve();
      });
      const cookie = cookiePair(first.response.setCookies()[0]);

      const deleting = makeContext({ headers: { cookie } });
      withTenant(deleting.ctx, 'acme');
      await middleware(deleting.ctx, () => {
        (deleting.ctx.state.get(SESSION_STATE_KEY) as ISession).delete('userId');
        return Promise.resolve();
      });
      const session = deleting.ctx.state.get(SESSION_STATE_KEY) as ISession;
      expect(session.toJSON()).toEqual({ [TENANT_BINDING_KEY]: 'acme' });
      expect(readTenantBinding(session)).toBe('acme');
      const recookie = cookiePair(deleting.response.setCookies()[0]);

      const replay = makeContext({ headers: { cookie: recookie } });
      withTenant(replay.ctx, 'globex');
      let handlerRan = false;
      await middleware(replay.ctx, () => {
        handlerRan = true;
        return Promise.resolve();
      });
      expect(handlerRan).toBe(false);
      expect(replay.response.statusCode).toBe(403);
    },
  );

  it.each(STRATEGIES)(
    '%s: clear() then a form token is usable at another tenant',
    async (_name, makeStore) => {
      const { middleware } = await makeMiddleware({}, makeStore());
      const first = makeContext();
      withTenant(first.ctx, 'acme');
      await middleware(first.ctx, () => {
        (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
        return Promise.resolve();
      });
      const cookie = cookiePair(first.response.setCookies()[0]);

      const cleared = makeContext({ headers: { cookie } });
      withTenant(cleared.ctx, 'acme');
      await middleware(cleared.ctx, () => {
        const session = cleared.ctx.state.get(SESSION_STATE_KEY) as ISession;
        session.clear();
        session.set(CSRF_SESSION_KEY, 'fresh-token');
        return Promise.resolve();
      });
      const clearedSession = cleared.ctx.state.get(SESSION_STATE_KEY) as ISession;
      expect(readTenantBinding(clearedSession)).toBeUndefined();
      const recookie = cookiePair(cleared.response.setCookies()[0]);

      const replay = makeContext({ headers: { cookie: recookie } });
      withTenant(replay.ctx, 'globex');
      let token: unknown;
      let handlerRan = false;
      await middleware(replay.ctx, () => {
        handlerRan = true;
        token = (replay.ctx.state.get(SESSION_STATE_KEY) as ISession).get(CSRF_SESSION_KEY);
        return Promise.resolve();
      });
      expect(replay.response.statusCode).toBe(200);
      expect(handlerRan).toBe(true);
      expect(token).toBe('fresh-token');
    },
  );

  it.each(STRATEGIES)(
    '%s: destroy() then a new visit at another tenant succeeds',
    async (_name, makeStore) => {
      const { middleware } = await makeMiddleware({}, makeStore());
      const first = makeContext();
      withTenant(first.ctx, 'acme');
      await middleware(first.ctx, () => {
        (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
        return Promise.resolve();
      });
      const cookie = cookiePair(first.response.setCookies()[0]);

      const ending = makeContext({ headers: { cookie } });
      withTenant(ending.ctx, 'acme');
      await middleware(ending.ctx, () => {
        (ending.ctx.state.get(SESSION_STATE_KEY) as ISession).destroy();
        return Promise.resolve();
      });
      expect(ending.response.statusCode).toBe(200);
      const expired = ending.response.setCookies()[0];
      expect(cookiePair(expired)).toBe(`${cookie.split('=')[0]}=`);
      expect(expired).toContain('Max-Age=0');

      const newVisit = makeContext();
      withTenant(newVisit.ctx, 'globex');
      let handlerRan = false;
      await middleware(newVisit.ctx, () => {
        handlerRan = true;
        return Promise.resolve();
      });
      expect(newVisit.response.statusCode).toBe(200);
      expect(handlerRan).toBe(true);
    },
  );
});
