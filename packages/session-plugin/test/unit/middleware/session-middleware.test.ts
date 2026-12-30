/**
 * Unit tests for the session middleware's load/commit bracketing.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { ISession, ITenant } from '@setu-ts/common';
import { SESSION_TENANT_BINDING_STATE_KEY } from '@setu-ts/common';

import { deriveKeyRing } from '../../../src/codec/crypto.ts';
import { sessionMiddleware } from '../../../src/middleware/session-middleware.ts';
import { resolveSessionConfig } from '../../../src/options.ts';
import type { SessionPluginOptions } from '../../../src/options.ts';
import { SESSION_STATE_KEY, SessionService } from '../../../src/services/session-service.ts';
import { readTenantBinding } from '../../../src/services/session-tenant-binding.ts';
import { makeClock, makeContext } from '../../fixtures/context.ts';
import { spareBitVariants } from '../../fixtures/base64url-variants.ts';

const SECRET = 'm'.repeat(32);

async function makeMiddleware(options: SessionPluginOptions = {}) {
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
  );
  return { middleware: sessionMiddleware(service), service, clock };
}

describe('sessionMiddleware', () => {
  it('parks the session in ctx.state before the handler runs', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx } = makeContext();
    let seen: unknown;

    await middleware(ctx, () => {
      seen = ctx.state.get(SESSION_STATE_KEY);
      return Promise.resolve();
    });

    expect(seen).toBeDefined();
    expect((seen as ISession).isNew).toBe(true);
  });

  it('commits after the handler, so a handler mutation is persisted', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx, response } = makeContext();

    await middleware(ctx, () => {
      (ctx.state.get(SESSION_STATE_KEY) as ISession).set('a', 1);
      return Promise.resolve();
    });

    expect(response.setCookies().length).toBe(1);
  });

  it('emits no cookie when the handler only reads', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx, response } = makeContext();

    await middleware(ctx, () => {
      (ctx.state.get(SESSION_STATE_KEY) as ISession).get('a');
      return Promise.resolve();
    });

    expect(response.setCookies().length).toBe(0);
  });

  it('appends the cookie even after the handler ended the response', async () => {
    // The property the whole design rests on: the kernel's response builder
    // appends headers without consulting whether a terminal method ran.
    const { middleware } = await makeMiddleware();
    const { ctx, response } = makeContext();

    await middleware(ctx, () => {
      (ctx.state.get(SESSION_STATE_KEY) as ISession).set('a', 1);
      ctx.response.json({ done: true });
      return Promise.resolve();
    });

    expect(response.ended).toBe(true);
    expect(response.setCookies().length).toBe(1);
  });

  it('preserves a cookie another producer already set', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx, response } = makeContext();

    await middleware(ctx, () => {
      ctx.response.appendHeader('set-cookie', 'other=value; Path=/');
      (ctx.state.get(SESSION_STATE_KEY) as ISession).set('a', 1);
      return Promise.resolve();
    });

    const cookies = response.setCookies();
    expect(cookies.length).toBe(2);
    expect(cookies.some((c) => c.startsWith('other=value'))).toBe(true);
    expect(cookies.some((c) => c.startsWith('setu_session='))).toBe(true);
  });

  it('does not commit when the handler throws', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx, response } = makeContext();

    await expect(
      middleware(ctx, () => {
        (ctx.state.get(SESSION_STATE_KEY) as ISession).set('a', 1);
        return Promise.reject(new Error('handler blew up'));
      }),
    ).rejects.toThrow('handler blew up');

    // A failed request must not persist a half-applied mutation.
    expect(response.setCookies().length).toBe(0);
  });

  it('restores a session from the cookie it previously emitted', async () => {
    const { middleware } = await makeMiddleware();

    const write = makeContext();
    await middleware(write.ctx, () => {
      (write.ctx.state.get(SESSION_STATE_KEY) as ISession).set('count', 7);
      return Promise.resolve();
    });
    const header = write.response.setCookies()[0].split(';')[0];

    const read = makeContext({ headers: { cookie: header } });
    let restored: ISession | undefined;
    await middleware(read.ctx, () => {
      restored = read.ctx.state.get(SESSION_STATE_KEY) as ISession;
      return Promise.resolve();
    });

    expect(restored?.get<number>('count')).toBe(7);
    expect(restored?.isNew).toBe(false);
  });

  it('commits every response when rolling is on', async () => {
    const { middleware } = await makeMiddleware({ rolling: true });

    const write = makeContext();
    await middleware(write.ctx, () => {
      (write.ctx.state.get(SESSION_STATE_KEY) as ISession).set('a', 1);
      return Promise.resolve();
    });
    const header = write.response.setCookies()[0].split(';')[0];

    const read = makeContext({ headers: { cookie: header } });
    await middleware(read.ctx, () => Promise.resolve());

    expect(read.response.setCookies().length).toBe(1);
  });

  it('treats a tampered cookie as a fresh session without throwing', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx } = makeContext({ headers: { cookie: 'setu_session=v1.bogus.AQID.AQID' } });

    let session: ISession | undefined;
    await middleware(ctx, () => {
      session = ctx.state.get(SESSION_STATE_KEY) as ISession;
      return Promise.resolve();
    });

    expect(session?.isNew).toBe(true);
  });

  it('treats a cookie whose MAC segment is a spare-bit variant as a fresh session', async () => {
    // 'sign' mode: the MAC segment is a 32-byte HMAC, so it always carries
    // 2 spare bits and always has variants — deterministic, unlike the
    // encrypted mode's ciphertext‖tag length.
    const { middleware } = await makeMiddleware({ mode: 'sign' });

    const write = makeContext();
    await middleware(write.ctx, () => {
      (write.ctx.state.get(SESSION_STATE_KEY) as ISession).set('count', 7);
      return Promise.resolve();
    });
    const header = write.response.setCookies()[0].split(';')[0];
    const eq = header.indexOf('=');
    const name = header.slice(0, eq);
    const parts = header.slice(eq + 1).split('.');
    const variants = spareBitVariants(parts[3]);
    expect(variants.length).toBe(3);

    for (const variant of variants) {
      const read = makeContext({
        headers: { cookie: `${name}=${parts[0]}.${parts[1]}.${parts[2]}.${variant}` },
      });
      let session: ISession | undefined;
      await middleware(read.ctx, () => {
        session = read.ctx.state.get(SESSION_STATE_KEY) as ISession;
        return Promise.resolve();
      });
      // The variant decodes to the same MAC bytes, so without the
      // canonicality check in fromBase64Url the session restores with its
      // value; with it, the cookie is no session at all.
      expect(session?.isNew, variant).toBe(true);
      expect(session?.get('count'), variant).toBeUndefined();
    }

    // The canonical cookie still restores its value.
    const canonical = makeContext({ headers: { cookie: header } });
    let count: unknown;
    await middleware(canonical.ctx, () => {
      count = (canonical.ctx.state.get(SESSION_STATE_KEY) as ISession).get('count');
      return Promise.resolve();
    });
    expect(count).toBe(7);
  });

  it('publishes binding ON for the tenant-side compare only when tenantBinding is enabled', async () => {
    const service = (await makeMiddleware()).service;
    for (const [tenantBinding, expected] of [
      [true, true],
      [false, undefined],
    ] as const) {
      const { ctx } = makeContext();
      let seen: unknown = 'unset';
      await sessionMiddleware(service, tenantBinding)(ctx, () => {
        seen = ctx.state.get(SESSION_TENANT_BINDING_STATE_KEY);
        return Promise.resolve();
      });
      expect(seen).toBe(expected);
    }
  });

  describe('tenant binding — the seal runs only for an unbound session (M101c, V8-7)', () => {
    function withTenant(ctx: ReturnType<typeof makeContext>['ctx'], id: string): void {
      ctx.request.tenant = { id } satisfies ITenant;
    }

    it('seals a tenant resolved for an unbound session at commit', async () => {
      const { middleware } = await makeMiddleware();
      const { ctx, response } = makeContext();
      withTenant(ctx, 'acme');

      await middleware(ctx, () => {
        (ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
        return Promise.resolve();
      });

      // The seal marks the session dirty together with the application write,
      // so a cookie is emitted and the binding round-trips.
      expect(response.setCookies().length).toBe(1);
      expect(readTenantBinding(ctx.state.get(SESSION_STATE_KEY) as ISession)).toBe('acme');
    });

    it('does NOT rebind a session already bound to a different tenant', async () => {
      const { middleware } = await makeMiddleware();

      // 1. Mint a session carrying application data and bound to `acme`.
      const first = makeContext();
      withTenant(first.ctx, 'acme');
      await middleware(first.ctx, () => {
        (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
        return Promise.resolve();
      });
      const cookie = first.response.setCookies()[0].split(';')[0];

      // 2. Replay under `acme` (the load compare passes), but a downstream
      //    writer stamps the request's tenant to `globex` before commit. The
      //    session is already bound, so the seal must NOT re-seal it to
      //    `globex` — a bound session is never rebound.
      const replay = makeContext({ headers: { cookie } });
      withTenant(replay.ctx, 'acme');
      await middleware(replay.ctx, () => {
        replay.ctx.request.tenant = { id: 'globex' } satisfies ITenant;
        return Promise.resolve();
      });
      const session = replay.ctx.state.get(SESSION_STATE_KEY) as ISession;
      expect(readTenantBinding(session)).toBe('acme'); // still `acme`, not re-sealed

      // 3. Proof the refusal path stays closed: a follow-up under `acme` still
      //    passes (the binding is intact). If the seal had re-bound to
      //    `globex`, this would 403. The replay committed no cookie (the
      //    session was clean and not re-sealed), so the original binding
      //    cookie is still the one in force.
      const followUp = makeContext({ headers: { cookie } });
      withTenant(followUp.ctx, 'acme');
      let handlerRan = false;
      await middleware(followUp.ctx, () => {
        handlerRan = true;
        return Promise.resolve();
      });
      expect(handlerRan).toBe(true);
      expect(followUp.response.statusCode).toBe(200);
    });
  });
});

it('M139a never commits a session on an explicitly exempted request', async () => {
  const { middleware } = await makeMiddleware();
  const { ctx, response } = makeContext();
  await middleware(ctx, async () => {
    ctx.state.set('session-plugin:csrf-exempt', true);
    const { applyCsrfExemption } = await import('../../../src/csrf/exclude.ts');
    const { resolveCsrfConfig } = await import('../../../src/options.ts');
    expect(applyCsrfExemption(ctx, resolveCsrfConfig({}), [])).toBe(true);
    (ctx.state.get(SESSION_STATE_KEY) as ISession).set('planted', 'value');
  });
  expect(response.headers.has('set-cookie')).toBe(false);
});

it('M139a commits no session for an exempted request even without form CSRF', async () => {
  // No form-CSRF middleware runs here, so nothing sets the internal no-commit key:
  // the in-process marker alone must keep the session from being committed.
  const { middleware } = await makeMiddleware();
  const { ctx, response } = makeContext();
  await middleware(ctx, () => {
    ctx.state.set('session-plugin:csrf-exempt', true);
    (ctx.state.get(SESSION_STATE_KEY) as ISession).set('planted', 'value');
    return Promise.resolve();
  });
  expect(response.headers.has('set-cookie')).toBe(false);
});

it('M139a still commits a session when the marker is anything but boolean true', async () => {
  const { middleware } = await makeMiddleware();
  const { ctx, response } = makeContext();
  await middleware(ctx, () => {
    ctx.state.set('session-plugin:csrf-exempt', 'true');
    (ctx.state.get(SESSION_STATE_KEY) as ISession).set('kept', 'value');
    return Promise.resolve();
  });
  expect(response.headers.has('set-cookie')).toBe(true);
});

describe('sessionMiddleware cache marking', () => {
  async function signedInCookie(
    middleware: Awaited<ReturnType<typeof makeMiddleware>>['middleware'],
  ): Promise<string> {
    const { ctx, response } = makeContext();
    await middleware(ctx, () => {
      (ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });
    return response.setCookies()[0]!.split(';')[0]!;
  }

  it('S1 is visible to a middleware inside it, before the handler', async () => {
    const { middleware } = await makeMiddleware();
    const cookie = await signedInCookie(middleware);
    const { ctx } = makeContext({ headers: { cookie } });
    let seen: string | null = 'unset';
    await middleware(ctx, () => {
      seen = ctx.response.snapshot().headers.get('cache-control');
      return Promise.resolve();
    });
    expect(seen).toBe('private, no-store');
  });

  it('the first application read adds Vary: Cookie at once, before an inner cache captures', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx } = makeContext();
    const seen: Array<string | null> = [];
    await middleware(ctx, () => {
      const session = ctx.state.get(SESSION_STATE_KEY) as ISession;
      session.get('__csrf');
      seen.push(ctx.response.snapshot().headers.get('vary'));
      session.get('userId');
      seen.push(ctx.response.snapshot().headers.get('vary'));
      return Promise.resolve();
    });
    expect(seen).toEqual([null, 'Cookie']);
  });

  it('the first application write is visible to an inner middleware at once', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx } = makeContext();
    const seen: Array<string | null> = [];
    await middleware(ctx, () => {
      const session = ctx.state.get(SESSION_STATE_KEY) as ISession;
      session.set('__csrf', 'reserved');
      seen.push(ctx.response.snapshot().headers.get('cache-control'));
      session.set('cart', 1);
      seen.push(ctx.response.snapshot().headers.get('cache-control'));
      return Promise.resolve();
    });
    expect(seen).toEqual([null, 'private, no-store']);
  });

  it('marks a signed-in response on the exempt and no-commit paths', async () => {
    const { middleware } = await makeMiddleware({ rolling: true });
    const cookie = await signedInCookie(middleware);
    for (const key of ['session-plugin:csrf-exempt', 'session-plugin:no-commit']) {
      const { ctx, response } = makeContext({ headers: { cookie } });
      await middleware(ctx, () => {
        ctx.state.set(key, true);
        (ctx.state.get(SESSION_STATE_KEY) as ISession).get('userId');
        return Promise.resolve();
      });
      expect(response.setCookies()).toEqual([]);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('vary')).toBe('Cookie');
    }
  });

  it('keeps the marking when the handler throws', async () => {
    const { middleware } = await makeMiddleware();
    const cookie = await signedInCookie(middleware);
    const { ctx, response } = makeContext({ headers: { cookie } });
    await expect(
      middleware(ctx, () => Promise.reject(new Error('handler failed'))),
    ).rejects.toThrow('handler failed');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('passes the commit policy: a public response gets no refresh cookie', async () => {
    const { middleware } = await makeMiddleware({ rolling: true });
    const cookie = await signedInCookie(middleware);
    const { ctx, response } = makeContext({ headers: { cookie } });
    await middleware(ctx, () => {
      ctx.response.header('cache-control', 'public, max-age=60');
      return Promise.resolve();
    });
    expect(response.setCookies()).toEqual([]);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
  });

  it('answers the tenant-mismatch 403 private, no-store', async () => {
    const { middleware } = await makeMiddleware();
    const first = makeContext();
    first.ctx.request.tenant = { id: 'acme' } satisfies ITenant;
    await middleware(first.ctx, () => {
      (first.ctx.state.get(SESSION_STATE_KEY) as ISession).set('userId', 'u1');
      return Promise.resolve();
    });
    const cookie = first.response.setCookies()[0]!.split(';')[0]!;
    const replay = makeContext({ headers: { cookie } });
    replay.ctx.request.tenant = { id: 'globex' } satisfies ITenant;
    await middleware(replay.ctx, () => Promise.resolve());
    expect(replay.response.statusCode).toBe(403);
    expect(replay.response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('a public asset on a first tenant visit starts no session', async () => {
    const { middleware } = await makeMiddleware();
    const { ctx, response } = makeContext();
    ctx.request.tenant = { id: 'acme' } satisfies ITenant;
    await middleware(ctx, () => {
      ctx.response.header('cache-control', 'public, max-age=31536000, immutable');
      return Promise.resolve();
    });
    expect(response.setCookies()).toEqual([]);
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(response.headers.get('vary')).toBeNull();
  });
});
