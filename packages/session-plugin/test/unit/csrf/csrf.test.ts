/**
 * Unit tests for CSRF token minting, verification, and the middleware.
 *
 * Covers the one-implementation property directly: the standalone
 * `verifyCsrfToken` and the middleware must accept and reject exactly the same
 * requests, since a React Router action validating inline would otherwise drift
 * from what middleware enforces.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, CSRF_TOKEN_ACCESS_STATE_KEY } from '@setu-ts/common';
import type { ICsrfTokenAccess, IRequestContext } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { GrpcPlugin } from '@setu-ts/grpc-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';

import { deriveKeyRing } from '../../../src/codec/crypto.ts';
import {
  CSRF_CONFIG_STATE_KEY,
  CSRF_SESSION_KEY,
  csrfTokenField,
  getCsrfToken,
  readCsrfToken,
} from '../../../src/csrf/token.ts';
import { verifyCsrfToken } from '../../../src/csrf/verify.ts';
import { csrfFormMiddleware } from '../../../src/middleware/csrf-form-middleware.ts';
import { CsrfTokenMismatchError, SessionMiddlewareMissingError } from '../../../src/errors.ts';
import { resolveCsrfConfig, resolveSessionConfig } from '../../../src/options.ts';
import { SessionPlugin } from '../../../src/plugin/session-plugin.ts';
import { SESSION_STATE_KEY, SessionService } from '../../../src/services/session-service.ts';
import { Session } from '../../../src/services/session.ts';
import type { MakeContextOptions } from '../../fixtures/context.ts';
import { fakeRandomBytes, makeClock, makeContext } from '../../fixtures/context.ts';
import { createFakeRuntime } from '../../fixtures/runtime.ts';

const SECRET = 'c'.repeat(32);
const FORM = 'application/x-www-form-urlencoded';

/** Builds a context with the session middleware's effect already applied. */
async function withSession(options: MakeContextOptions = {}) {
  const clock = makeClock();
  const service = new SessionService(
    resolveSessionConfig(),
    await deriveKeyRing(crypto.subtle, [SECRET], 'encrypt'),
    {
      subtle: crypto.subtle,
      randomBytes: fakeRandomBytes,
      now: clock.now,
      uuid: clock.uuid,
    },
  );

  const harness = makeContext(options);
  harness.registry.register(CAPABILITIES.SESSION, service);
  // A faithful IRuntimeServices, not a partial cast: a permissive double would
  // keep passing if this path ever reached a member it did not implement.
  harness.registry.register(CAPABILITIES.RUNTIME, createFakeRuntime().runtime);

  const session = await service.load(harness.ctx);
  harness.ctx.state.set(SESSION_STATE_KEY, session);

  return { ...harness, session, service };
}

describe('getCsrfToken', () => {
  it('mints a token, stores it in the session, and dirties it', async () => {
    const { ctx, session } = await withSession();
    expect(session.isDirty).toBe(false);

    const token = getCsrfToken(ctx);

    expect(token.length).toBeGreaterThan(20);
    expect(session.get<string>(CSRF_SESSION_KEY)).toBe(token);
    // Dirty, so the token is committed with the response carrying the form.
    expect(session.isDirty).toBe(true);
  });

  it('is stable across calls within one session', async () => {
    const { ctx } = await withSession();
    expect(getCsrfToken(ctx)).toBe(getCsrfToken(ctx));
  });

  it('emits base64url only, so it is safe in a form value and a cookie', async () => {
    const { ctx } = await withSession();
    expect(getCsrfToken(ctx)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('throws when the session middleware did not run', async () => {
    const { ctx } = await withSession();
    ctx.state.delete(SESSION_STATE_KEY);
    expect(() => getCsrfToken(ctx)).toThrow(SessionMiddlewareMissingError);
  });
});

describe('csrfTokenField', () => {
  it('renders the minted token in the default hidden form field', async () => {
    const { ctx } = await withSession();

    const field = csrfTokenField(ctx);
    const token = getCsrfToken(ctx);

    expect(field).toBe(`<input type="hidden" name="_csrf" value="${token}">`);
  });

  it('uses a configured field name', async () => {
    const { ctx } = await withSession();
    const token = getCsrfToken(ctx);

    expect(csrfTokenField(ctx, { fieldName: 'authenticity_token' })).toBe(
      `<input type="hidden" name="authenticity_token" value="${token}">`,
    );
  });

  it('escapes delimiter characters in a configured field name', async () => {
    const { ctx } = await withSession();
    const token = getCsrfToken(ctx);

    expect(csrfTokenField(ctx, { fieldName: `x&<>"'` })).toBe(
      `<input type="hidden" name="x&amp;&lt;&gt;&quot;&#39;" value="${token}">`,
    );
  });

  it('escapes a pre-existing token before placing it in the value attribute', async () => {
    const { ctx, session } = await withSession();
    session.set(CSRF_SESSION_KEY, 'token-with-"-delimiter');

    expect(csrfTokenField(ctx)).toBe(
      '<input type="hidden" name="_csrf" value="token-with-&quot;-delimiter">',
    );
  });
});

describe('readCsrfToken', () => {
  it('returns undefined before a token is minted', async () => {
    const { session } = await withSession();
    expect(readCsrfToken(session)).toBe(undefined);
  });

  it('returns the minted token without minting one itself', async () => {
    const { ctx, session } = await withSession();
    const token = getCsrfToken(ctx);
    expect(readCsrfToken(session)).toBe(token);
  });

  it('ignores a non-string or empty stored value', async () => {
    const { session } = await withSession();
    session.set(CSRF_SESSION_KEY, '');
    expect(readCsrfToken(session)).toBe(undefined);

    session.set(CSRF_SESSION_KEY, 42);
    expect(readCsrfToken(session)).toBe(undefined);
  });
});

describe('verifyCsrfToken', () => {
  /** A POST context carrying a form body, with a token already in session. */
  async function postWith(body: string, headers: Record<string, string> = {}) {
    const harness = await withSession({
      method: 'POST',
      body,
      headers: { 'content-type': FORM, ...headers },
    });
    const token = getCsrfToken(harness.ctx);
    return { ...harness, token };
  }

  it('accepts a matching form token', async () => {
    const { ctx, token } = await postWith('_csrf=PLACEHOLDER');
    const fresh = await withSession({
      method: 'POST',
      body: `_csrf=${encodeURIComponent(token)}`,
      headers: { 'content-type': FORM },
    });
    fresh.session.set(CSRF_SESSION_KEY, token);

    await verifyCsrfToken(fresh.ctx);
    expect(ctx).toBeDefined();
  });

  it('rejects when the session holds no token', async () => {
    const { ctx } = await withSession({
      method: 'POST',
      body: '_csrf=anything',
      headers: { 'content-type': FORM },
    });

    await expect(verifyCsrfToken(ctx)).rejects.toThrow(CsrfTokenMismatchError);
    await expect(verifyCsrfToken(ctx)).rejects.toThrow('no CSRF token');
  });

  it('rejects when the request carries no token', async () => {
    const { ctx } = await postWith('name=value');
    await expect(verifyCsrfToken(ctx)).rejects.toThrow('request carried no CSRF token');
  });

  it('rejects an empty submitted token', async () => {
    const { ctx } = await postWith('_csrf=');
    await expect(verifyCsrfToken(ctx)).rejects.toThrow('request carried no CSRF token');
  });

  it('rejects a wrong token', async () => {
    const { ctx } = await postWith('_csrf=definitely-not-the-token');
    await expect(verifyCsrfToken(ctx)).rejects.toThrow('did not match');
  });

  it('rejects a token that is a prefix of the real one', async () => {
    const harness = await withSession({ method: 'POST', headers: { 'content-type': FORM } });
    const token = getCsrfToken(harness.ctx);

    const attempt = await withSession({
      method: 'POST',
      body: `_csrf=${encodeURIComponent(token.slice(0, -1))}`,
      headers: { 'content-type': FORM },
    });
    attempt.session.set(CSRF_SESSION_KEY, token);

    await expect(verifyCsrfToken(attempt.ctx)).rejects.toThrow('did not match');
  });

  it('ignores a non-form body unless a header is configured', async () => {
    const harness = await withSession({
      method: 'POST',
      body: JSON.stringify({ _csrf: 'x' }),
      headers: { 'content-type': 'application/json' },
    });
    getCsrfToken(harness.ctx);

    await expect(verifyCsrfToken(harness.ctx)).rejects.toThrow('request carried no CSRF token');
  });

  it('reads a custom field name', async () => {
    const harness = await withSession({ method: 'POST', headers: { 'content-type': FORM } });
    const token = getCsrfToken(harness.ctx);

    const attempt = await withSession({
      method: 'POST',
      body: `authenticity_token=${encodeURIComponent(token)}`,
      headers: { 'content-type': FORM },
    });
    attempt.session.set(CSRF_SESSION_KEY, token);

    await verifyCsrfToken(attempt.ctx, { fieldName: 'authenticity_token' });
  });

  it('reads the token from a configured header, including for multipart bodies', async () => {
    const harness = await withSession({ method: 'POST' });
    const token = getCsrfToken(harness.ctx);

    const attempt = await withSession({
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x', 'x-csrf-token': token },
    });
    attempt.session.set(CSRF_SESSION_KEY, token);

    await verifyCsrfToken(attempt.ctx, { headerName: 'x-csrf-token' });
  });

  it('falls back to the form field when the configured header is absent', async () => {
    const harness = await withSession({ method: 'POST', headers: { 'content-type': FORM } });
    const token = getCsrfToken(harness.ctx);

    const attempt = await withSession({
      method: 'POST',
      body: `_csrf=${encodeURIComponent(token)}`,
      headers: { 'content-type': FORM },
    });
    attempt.session.set(CSRF_SESSION_KEY, token);

    await verifyCsrfToken(attempt.ctx, { headerName: 'x-csrf-token' });
  });

  it('does not consume the body, so the handler can still read it', async () => {
    const harness = await withSession({ method: 'POST', headers: { 'content-type': FORM } });
    const token = getCsrfToken(harness.ctx);

    const attempt = await withSession({
      method: 'POST',
      body: `_csrf=${encodeURIComponent(token)}&name=alice`,
      headers: { 'content-type': FORM },
    });
    attempt.session.set(CSRF_SESSION_KEY, token);

    await verifyCsrfToken(attempt.ctx);
    // Replayable body: this is what lets verification run before the handler.
    expect(await attempt.ctx.request.text()).toContain('name=alice');
  });
});

describe('csrfFormMiddleware', () => {
  /** Runs the middleware and reports whether the handler was reached. */
  async function run(ctx: IRequestContext, options: Parameters<typeof csrfFormMiddleware>[0] = {}) {
    let handlerRan = false;
    const result = await csrfFormMiddleware(options)(ctx, () => {
      handlerRan = true;
      return Promise.resolve();
    });
    return { handlerRan, result };
  }

  it('lets safe methods through without touching the session', async () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const { ctx } = makeContext({ method });
      const { handlerRan } = await run(ctx);
      expect(handlerRan).toBe(true);
    }
  });

  it('treats the method case-insensitively', async () => {
    const { ctx } = makeContext({ method: 'get' });
    expect((await run(ctx)).handlerRan).toBe(true);
  });

  it('honours a custom ignore list', async () => {
    const harness = await withSession({ method: 'POST' });
    const { handlerRan } = await run(harness.ctx, { ignoreMethods: ['POST'] });
    expect(handlerRan).toBe(true);
  });

  it('exempts only configured paths, including a mounted gRPC prefix', async () => {
    const rpc = await withSession({
      method: 'POST',
      url: 'http://localhost/grpc/example.Echo/Call',
    });
    expect((await run(rpc.ctx, { exclude: [/^\/grpc(?:\/|$)/] })).handlerRan).toBe(true);

    const form = await withSession({ method: 'POST', url: 'http://localhost/orders' });
    expect((await run(form.ctx, { exclude: ['/not-orders', /^\/grpc(?:\/|$)/] })).handlerRan).toBe(
      false,
    );
    expect(form.response.statusCode).toBe(403);

    const exact = await withSession({ method: 'POST', url: 'http://localhost/rpc-health' });
    expect((await run(exact.ctx, { exclude: ['/rpc-health'] })).handlerRan).toBe(true);
  });

  it("accepts a frozen exclusion and leaves the application's own expression alone", async () => {
    const request = { method: 'POST', url: 'http://localhost/grpc/example.Echo/Call' };
    const frozen = Object.freeze(/^\/grpc(?:\/|$)/);
    const shared = /^\/grpc(?:\/|$)/g;
    shared.lastIndex = 3;
    for (const exclude of [[frozen], [shared]]) {
      expect((await run((await withSession(request)).ctx, { exclude })).handlerRan).toBe(true);
      await expect(
        verifyCsrfToken((await withSession(request)).ctx, { exclude }),
      ).resolves.toBeUndefined();
    }
    expect(shared.lastIndex).toBe(3);
  });

  it('makes the inline verifier honor the same exclusion', async () => {
    const rpc = await withSession({
      method: 'POST',
      url: 'http://localhost/grpc/example.Echo/Call',
    });
    await expect(
      verifyCsrfToken(rpc.ctx, { exclude: [/^\/grpc(?:\/|$)/] }),
    ).resolves.toBeUndefined();
  });

  it('lets mounted gRPC through the real pipeline while retaining CSRF on form posts', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        SessionPlugin({ secret: SECRET, csrf: { exclude: [/^\/grpc(?:\/|$)/] } }),
        GrpcPlugin({ basePath: '/grpc' }),
      ],
    });
    app.router.post('/orders', (ctx) => ctx.response.json({ created: true }));
    await app.start();

    try {
      const rpc = await app.fetch(
        new Request('http://localhost/grpc/grpc.health.v1.Health/Check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ service: '' }),
        }),
      );
      expect(rpc.status).toBe(200);

      const form = await app.fetch(new Request('http://localhost/orders', { method: 'POST' }));
      expect(form.status).toBe(403);
    } finally {
      await app.stop();
    }
  });

  it('short-circuits with 403 and never reaches the handler on a wrong token', async () => {
    const harness = await withSession({
      method: 'POST',
      body: '_csrf=wrong',
      headers: { 'content-type': FORM },
    });
    getCsrfToken(harness.ctx);

    const { handlerRan } = await run(harness.ctx);

    expect(handlerRan).toBe(false);
    expect(harness.response.statusCode).toBe(403);
  });

  it('short-circuits when no token was submitted', async () => {
    const harness = await withSession({
      method: 'POST',
      body: 'name=x',
      headers: { 'content-type': FORM },
    });
    getCsrfToken(harness.ctx);

    expect((await run(harness.ctx)).handlerRan).toBe(false);
    expect(harness.response.statusCode).toBe(403);
  });

  it('does not disclose the reason for failure', async () => {
    const harness = await withSession({
      method: 'POST',
      body: '_csrf=wrong',
      headers: { 'content-type': FORM },
    });
    getCsrfToken(harness.ctx);
    await run(harness.ctx);

    // M70f (X4-8): the rejection converges on the responder's `detail` key.
    expect(harness.response.body).toEqual({
      error: 'Forbidden',
      detail: 'CSRF token validation failed',
    });
  });

  it('calls the handler when the token matches', async () => {
    const harness = await withSession({ method: 'POST', headers: { 'content-type': FORM } });
    const token = getCsrfToken(harness.ctx);

    const attempt = await withSession({
      method: 'POST',
      body: `_csrf=${encodeURIComponent(token)}`,
      headers: { 'content-type': FORM },
    });
    attempt.session.set(CSRF_SESSION_KEY, token);

    const { handlerRan } = await run(attempt.ctx);
    expect(handlerRan).toBe(true);
  });

  it('propagates a non-CSRF error rather than converting it to 403', async () => {
    // No session middleware ran, so the accessor throws — a wiring bug, which
    // must surface rather than masquerade as a rejected token.
    const { ctx } = makeContext({ method: 'POST', headers: { 'content-type': FORM } });
    await expect(run(ctx)).rejects.toThrow();
  });

  it('accepts and rejects exactly what the standalone verifier does', async () => {
    const harness = await withSession({ method: 'POST', headers: { 'content-type': FORM } });
    const token = getCsrfToken(harness.ctx);

    for (const [body, shouldPass] of [
      [`_csrf=${encodeURIComponent(token)}`, true],
      ['_csrf=wrong', false],
      ['', false],
    ] as const) {
      const viaMiddleware = await withSession({
        method: 'POST',
        body,
        headers: { 'content-type': FORM },
      });
      viaMiddleware.session.set(CSRF_SESSION_KEY, token);
      const { handlerRan } = await run(viaMiddleware.ctx);

      const viaFunction = await withSession({
        method: 'POST',
        body,
        headers: { 'content-type': FORM },
      });
      viaFunction.session.set(CSRF_SESSION_KEY, token);
      const functionPassed = await verifyCsrfToken(viaFunction.ctx).then(
        () => true,
        () => false,
      );

      expect(handlerRan).toBe(shouldPass);
      expect(functionPassed).toBe(shouldPass);
    }
  });
});

describe('csrfTokenField — the published plugin config (M95c §3.1/§3.3)', () => {
  it('renders the published fieldName bare, and an explicit argument still wins', async () => {
    const { ctx } = await withSession();
    // Published exactly as `csrfFormMiddleware` publishes it: the resolved
    // config, under the state key, before the middleware's short-circuits.
    ctx.state.set(CSRF_CONFIG_STATE_KEY, resolveCsrfConfig({ fieldName: 'xsrf' }));
    const token = getCsrfToken(ctx);

    // No argument → the plugin's configured name, not the shared default.
    expect(csrfTokenField(ctx)).toBe(`<input type="hidden" name="xsrf" value="${token}">`);
    // An explicit argument is an OVERRIDE, not the only source.
    expect(csrfTokenField(ctx, { fieldName: 'authenticity_token' })).toBe(
      `<input type="hidden" name="authenticity_token" value="${token}">`,
    );
  });

  it('ignores a foreign value under the key and falls back to the shared default', async () => {
    const { ctx } = await withSession();
    // Not the middleware's shape: the guard narrows on `fieldName`, so an
    // unrelated object under the key degrades to the default rather than
    // rendering `undefined`.
    ctx.state.set(CSRF_CONFIG_STATE_KEY, { nope: true });
    const token = getCsrfToken(ctx);

    expect(csrfTokenField(ctx)).toBe(`<input type="hidden" name="_csrf" value="${token}">`);
  });
});

describe('the published token accessor', () => {
  async function accessorFor(
    isNew: boolean,
    options: Parameters<typeof csrfFormMiddleware>[0] = {},
  ) {
    const harness = await withSession();
    let session = harness.ctx.state.get(SESSION_STATE_KEY) as Session;
    if (!isNew) {
      session = new Session(
        { id: 'sid', data: { userId: 'u1' }, exp: 4_102_444_800_000, seen: 0 },
        false,
        () => 'x',
      );
      harness.ctx.state.set(SESSION_STATE_KEY, session);
    }
    await csrfFormMiddleware(options)(harness.ctx, () => Promise.resolve());
    const access = harness.ctx.state.get(CSRF_TOKEN_ACCESS_STATE_KEY) as ICsrfTokenAccess;
    return { access, session, harness };
  }

  it('is published, frozen, and carries the configured header name', async () => {
    const { access } = await accessorFor(false, { headerName: 'x-form-token' });
    expect(Object.isFrozen(access)).toBe(true);
    expect(access.headerName).toBe('x-form-token');
  });

  it('carries the default and a configured form field name', async () => {
    expect((await accessorFor(false)).access.fieldName).toBe('_csrf');
    expect((await accessorFor(false, { fieldName: 'form_token' })).access.fieldName).toBe(
      'form_token',
    );
  });

  it('mints and returns the token of a restored session', async () => {
    const { access, session } = await accessorFor(false);
    const token = access.tokenForExistingSession();
    expect(typeof token === 'string' && token.length > 0).toBe(true);
    expect(token).toBe(readCsrfToken(session));
    expect(access.tokenForExistingSession()).toBe(token);
  });

  it('returns undefined and mints nothing for a new session', async () => {
    const { access, session } = await accessorFor(true);
    expect(access.tokenForExistingSession()).toBeUndefined();
    expect(readCsrfToken(session)).toBeUndefined();
    expect(session.isDirty).toBe(false);
  });

  it('getCsrfToken marks the response private and records the read', async () => {
    const { session, harness } = await accessorFor(false);
    getCsrfToken(harness.ctx);
    expect(harness.response.headers.get('cache-control')).toBe('private, no-store');
    expect(harness.response.headers.get('vary')).toBe('Cookie');
    expect(session.csrfTokenRead).toBe(true);
  });
});
