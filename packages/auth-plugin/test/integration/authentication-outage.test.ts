/**
 * What a client sees while a store or callback that a sign-in check needs is
 * down: `503` where a user is required, never the `401` that signs people out,
 * and an ordinary answer everywhere else.
 *
 * @module
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  AuthenticationEvent,
  IJwtService,
  IPrincipal,
  IRequestContext,
  SessionView,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { getSession, SessionPlugin } from '@setu-ts/session-plugin';

import {
  AuthPlugin,
  definePolicy,
  requireAuth,
  requirePolicy,
  requireRole,
} from '../../src/index.ts';
import type { AuthPluginOptions } from '../../src/index.ts';
import { createFakeHttp, generateTestKey, signToken } from '../fixtures/issuer-tokens.ts';
import type { TestKey } from '../fixtures/issuer-tokens.ts';
import {
  buildPasskeyApp,
  CookieJar as PasskeyJar,
  ORIGIN,
  RP_ID,
} from '../fixtures/passkey-app.ts';
import { recordingLogger } from '../fixtures/scoped.ts';
import type { RecordingLogger } from '../fixtures/scoped.ts';
import {
  buildSignInApp,
  callback,
  CookieJar,
  followLogin,
  json,
  nowSeconds,
  SESSION_SECRET,
} from '../fixtures/sign-in-app.ts';
import type { BuildOptions, SignInHarness } from '../fixtures/sign-in-app.ts';
import { fromBase64Url, VirtualAuthenticator } from '../fixtures/virtual-authenticator.ts';

/** What a failing dependency throws; none of it may reach a client. */
const SECRET = 'SELECT * FROM users WHERE token = canary-77';

let issuerKey: TestKey;
const running: IKernelApplication[] = [];

beforeAll(async () => {
  issuerKey = await generateTestKey('RS256', 'k1');
});

afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

/** A dependency that can be switched off. */
class Dependency {
  down = false;

  read<T>(answer: T): T {
    if (this.down) throw new Error(SECRET);
    return answer;
  }
}

interface Started {
  readonly app: IKernelApplication;
  readonly logger: RecordingLogger;
  /** Sends the credential, plus any extra headers. */
  readonly send: (path: string, extra?: Record<string, string>) => Promise<Response>;
}

/** Builds an application with one route per kind of guard. */
async function start(
  auth: Partial<AuthPluginOptions>,
  credential: (app: IKernelApplication, cookie: string) => Promise<Record<string, string>>,
): Promise<Started> {
  const logger = recordingLogger();
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      SessionPlugin({ secret: SESSION_SECRET }),
      AuthPlugin({
        policies: [DOC_POLICY],
        ...auth,
      } as AuthPluginOptions),
    ],
  });
  app.services.register(CAPABILITIES.LOGGER, logger);
  const handler = (ctx: IRequestContext) =>
    ctx.response.json({ user: ctx.request.user?.id ?? null });
  app.router.get('/public', handler);
  app.router.get('/me', { middleware: [requireAuth()], handler });
  app.router.get('/page', { middleware: [requireAuth({ signInPage: '/login' })], handler });
  app.router.get('/role', { middleware: [requireRole('user')], handler });
  app.router.get('/policy', { middleware: [requirePolicy(DOC_POLICY, 'view')], handler });
  app.router.get('/start', (ctx) => {
    getSession(ctx).set('user', 'u1');
    return ctx.response.text('ok');
  });
  await app.start();
  running.push(app);
  const cookie = (await app.fetch(new Request('http://localhost/start'))).headers
    .getSetCookie()
    .map((header) => header.split(';')[0])
    .join('; ');
  const headers = await credential(app, cookie);
  return {
    app,
    logger,
    send: (path, extra = {}) =>
      app.fetch(new Request(`http://localhost${path}`, { headers: { ...headers, ...extra } })),
  };
}

const DOC_POLICY = definePolicy({ name: 'doc', abilities: { view: () => true } });
const USER: IPrincipal = { id: 'u1', roles: ['user'] };

/** A token the trusted issuer signed. */
async function issuerToken(): Promise<Record<string, string>> {
  const now = nowSeconds();
  const token = await signToken(issuerKey, {
    iss: 'https://idp.test',
    aud: 'api',
    sub: 'u1',
    iat: now,
    exp: now + 300,
  });
  return { authorization: `Bearer ${token}` };
}

/** Options trusting that issuer; either half can be down. */
function issuerOptions(keys: Dependency, mapper: Dependency): Partial<AuthPluginOptions> {
  return {
    http: createFakeHttp({
      'https://idp.test/jwks': () =>
        keys.down ? { status: 500, body: SECRET } : { body: { keys: [issuerKey.jwk] } },
    }).http,
    issuers: [
      {
        name: 'idp',
        issuer: 'https://idp.test',
        audience: 'api',
        keys: { jwksUri: 'https://idp.test/jwks' },
        toPrincipal: () => mapper.read(USER),
      },
    ],
  };
}

/** Each dependency a request check waits for: the log line it gets, and its app. */
const SOURCES: Readonly<
  Record<string, { readonly log: string; readonly start: (d: Dependency) => Promise<Started> }>
> = {
  'the access-token revocation store': {
    log: 'auth-plugin: jwt.accessTokenRevocationStore failed (Error)',
    start: (store) =>
      start(
        {
          jwt: {
            secret: 's'.repeat(48),
            accessTokenRevocationStore: {
              revoke: () => Promise.resolve(),
              isRevoked: () => Promise.resolve().then(() => store.read(false)),
            },
          },
        },
        async (app) => {
          const jwt = app.services.get<IJwtService>(CAPABILITIES.JWT);
          const token = await jwt.sign(
            { sub: 'u1', roles: ['user'], type: 'access', jti: 'j1' },
            { expiresIn: '5m' },
          );
          return { authorization: `Bearer ${token}` };
        },
      ),
  },
  "an issuer's keys": {
    log: "auth-plugin: issuer 'idp' key-set refresh failed (http-status)",
    start: (keys) => start(issuerOptions(keys, new Dependency()), issuerToken),
  },
  "an issuer's toPrincipal": {
    log: "auth-plugin: issuers['idp'].toPrincipal failed (Error)",
    start: (mapper) => start(issuerOptions(new Dependency(), mapper), issuerToken),
  },
  'session.toPrincipal': {
    log: 'auth-plugin: session.toPrincipal failed (Error)',
    start: (users) =>
      start(
        { session: { toPrincipal: (_view: SessionView) => users.read(USER) } },
        (_app, cookie) => Promise.resolve({ cookie }),
      ),
  },
};

describe('a dependency of the request check is down', () => {
  it.each([[undefined], [null], ['text']])(
    'logs a callback that rejects with %j',
    async (cause) => {
      const { send, logger } = await start(
        { session: { toPrincipal: () => Promise.reject(cause) as never } },
        (_app, cookie) => Promise.resolve({ cookie }),
      );
      expect((await send('/me')).status).toBe(503);
      expect(logger.records.filter(({ level }) => level === 'warn')).toHaveLength(1);
    },
  );

  it.each(Object.entries(SOURCES))('%s', async (_name, source) => {
    const dependency = new Dependency();
    dependency.down = true;
    const { send, logger } = await source.start(dependency);

    // A page for everybody does not depend on who is asking.
    const open = await send('/public');
    expect(open.status).toBe(200);
    expect(await open.json()).toEqual({ user: null });

    const html = { accept: 'text/html', 'sec-fetch-mode': 'navigate' };
    for (const [path, extra] of [
      ['/me', {}],
      ['/role', {}],
      ['/policy', {}],
      ['/page', html],
    ] as const) {
      const response = await send(path, extra);
      expect([path, response.status]).toEqual([path, 503]);
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(await response.text()).not.toContain('canary');
    }

    // Logged once, by name, without the text the dependency threw.
    const warned = logger.records.filter(({ level }) => level === 'warn');
    expect(warned.map(({ message }) => message)).toEqual([expect.stringContaining(source.log)]);
    expect(JSON.stringify(logger.records)).not.toContain('canary');
  });

  it.each(Object.entries(SOURCES).filter(([name]) => name !== "an issuer's keys"))(
    'answers again as soon as it is back: %s',
    async (_name, source) => {
      const dependency = new Dependency();
      const { send } = await source.start(dependency);
      expect((await send('/me')).status).toBe(200);
      dependency.down = true;
      expect((await send('/me')).status).toBe(503);
      dependency.down = false;
      expect((await send('/me')).status).toBe(200);
    },
  );

  it('accepts a second valid credential on the same request', async () => {
    const users = new Dependency();
    users.down = true;
    const { send } = await start(
      {
        session: { toPrincipal: () => users.read(USER) },
        apiKey: { validate: (key) => Promise.resolve(key === 'good' ? USER : null) },
      },
      (_app, cookie) => Promise.resolve({ cookie }),
    );
    expect((await send('/me', { 'x-api-key': 'good' })).status).toBe(200);
    // A wrong second credential does not turn the outage into a refusal.
    expect((await send('/me', { 'x-api-key': 'bad' })).status).toBe(503);
  });

  it('keeps 401 for a request that carries no credential', async () => {
    const mapper = new Dependency();
    mapper.down = true;
    const { app } = await SOURCES["an issuer's toPrincipal"].start(mapper);
    expect((await app.fetch(new Request('http://localhost/me'))).status).toBe(401);
  });

  it('keeps 401, and asks no later strategy, when an application strategy throws', async () => {
    let asked = 0;
    const { send, logger } = await start(
      {
        strategies: [
          { name: 'strict', authenticate: () => Promise.reject(new Error(SECRET)) },
          {
            name: 'later',
            authenticate: () => {
              asked += 1;
              return Promise.resolve(USER);
            },
          },
        ],
      },
      () => Promise.resolve({}),
    );
    expect((await send('/me')).status).toBe(401);
    expect(asked).toBe(0);
    const warned = logger.records.filter(({ level }) => level === 'warn');
    expect(warned.map(({ message }) => message)).toEqual([
      expect.stringContaining("the 'strict' strategy failed (Error)"),
    ]);
  });
});

describe('a sign-in session cannot be checked', () => {
  it.each([
    [
      'signIn.refreshPrincipal',
      (d: Dependency) => ({ refreshPrincipal: (p: IPrincipal) => d.read(p) }),
    ],
    ['the session stamp', (d: Dependency) => ({ sessionStamp: () => d.read('v1') })],
  ] as const)('%s: 503 while it is down, the same session afterwards', async (source, signIn) => {
    const users = new Dependency();
    const logger = recordingLogger();
    const { app } = await buildSignInApp({ logger, signIn: signIn(users) });
    running.push(app);
    const jar = new CookieJar();
    await jar.fetch(app, '/password-login', { method: 'POST' });
    const cookie = jar.cookie;
    users.down = true;
    for (let i = 0; i < 3; i++) expect((await jar.fetch(app, '/me')).status).toBe(503);
    expect(
      logger.records.filter(({ level }) => level === 'warn').map(({ message }) => message),
    ).toEqual([expect.stringContaining(`${source} failed (Error)`)]);
    users.down = false;
    expect((await jar.fetch(app, '/me')).status).toBe(200);
    expect(jar.cookie).toBe(cookie);
  });

  it('answers 503 on the passkey routes that need to know the user', async () => {
    const users = new Dependency();
    const { app } = await buildPasskeyApp({
      passkeys: { resolvePrincipal: () => Promise.resolve().then(() => users.read(USER)) },
      signIn: { refreshPrincipal: (stored) => users.read(stored) },
    });
    running.push(app);
    const jar = new PasskeyJar();
    await jar.postJson(app, '/password-login', {});
    const options = await (await jar.postJson(app, '/auth/passkeys/register/options', {})).json();
    const authenticator = await VirtualAuthenticator.create('ES256');
    const registration = await authenticator.registrationResult({
      challenge: options.challenge,
      rpId: options.rp.id,
      origin: ORIGIN,
    });
    expect((await jar.postJson(app, '/auth/passkeys/register/verify', registration)).status).toBe(
      200,
    );
    authenticator.userHandle = fromBase64Url(options.user.id);

    users.down = true;
    const enrol = await jar.postJson(app, '/auth/passkeys/register/options', {});
    expect(enrol.status).toBe(503);
    expect(await enrol.text()).not.toContain('canary');

    // Signing in: the passkey is good, the user cannot be read.
    const events: AuthenticationEvent[] = [];
    app.services
      .get(CAPABILITIES.AUTH_EVENTS)
      .subscribe((event) => Promise.resolve(void events.push(event)));
    const visitor = new PasskeyJar();
    const login = await (await visitor.postJson(app, '/auth/passkeys/login/options', {})).json();
    const assertion = await authenticator.assertionResult({
      challenge: login.challenge,
      rpId: RP_ID,
      origin: ORIGIN,
    });
    const answer = await visitor.postJson(app, '/auth/passkeys/login/verify', assertion);
    expect(answer.status).toBe(503);
    expect(await answer.text()).not.toContain('canary');
    await vi.waitFor(() =>
      expect(events).toEqual([
        expect.objectContaining({
          type: 'sign-in-failed',
          method: 'passkey',
          reason: 'provider-unavailable',
          userId: 'alice',
        }),
      ]),
    );
  });
});

describe('a provider cannot answer a sign-in', () => {
  /** Runs one login whose callback meets the outage `breakIt` causes. */
  async function outage(
    options: BuildOptions,
    provider: 'idp' | 'gh',
    breakIt: (harness: SignInHarness) => void,
  ) {
    const logger = recordingLogger();
    const harness = await buildSignInApp({ ...options, logger });
    running.push(harness.app);
    const jar = new CookieJar();
    const attempt = async () => {
      const params = await followLogin(harness, jar, provider);
      breakIt(harness);
      return callback(harness, jar, { code: 'c', state: params.get('state') ?? '' }, provider);
    };
    return { harness, jar, attempt, logger };
  }

  const throwing = () => {
    throw new Error(SECRET);
  };

  it.each([
    [
      'the token endpoint fails',
      {},
      'idp',
      (h) => (h.state.tokenAnswer = { status: 502, body: 'x' }),
    ],
    ['userinfo fails', {}, 'gh', (h) => (h.state.userinfo = { status: 503, body: 'x' })],
    ['the OIDC mapper throws', { oidc: { toPrincipal: throwing } }, 'idp', () => {}],
    ['the OAuth mapper throws', { oauth2: { toPrincipal: throwing } }, 'gh', () => {}],
    ['the session stamp throws', { signIn: { sessionStamp: throwing } }, 'idp', () => {}],
    [
      'the second-factor rule throws',
      { signIn: { mfa: { required: throwing, challengePath: '/mfa' } } },
      'idp',
      () => {},
    ],
  ] satisfies [string, BuildOptions, 'idp' | 'gh', (harness: SignInHarness) => void][])(
    'answers 503 when %s',
    async (_name, options, provider, breakIt) => {
      const { attempt, logger, jar, harness } = await outage(options, provider, breakIt);
      for (let i = 0; i < 2; i++) {
        const response = await attempt();
        expect(response.status).toBe(503);
        expect((await json(response)).detail).toBe('provider-unavailable');
      }
      expect((await jar.fetch(harness.app, '/me')).status).toBe(401);
      expect(logger.records.filter(({ level }) => level === 'warn')).toHaveLength(1);
      expect(JSON.stringify(logger.records)).not.toContain('canary');
    },
  );

  it('sends the browser to failureRedirect with the code', async () => {
    const { attempt } = await outage(
      { oidc: { failureRedirect: '/login' } },
      'idp',
      (h) => (h.state.tokenAnswer = { status: 500, body: 'x' }),
    );
    const response = await attempt();
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/login?error=provider-unavailable');
  });

  it("keeps 401 for the provider's own refusal, and warns again after a recovery", async () => {
    let status = 400;
    const { attempt, logger } = await outage({}, 'idp', (h) => {
      h.state.tokenAnswer = status === 200 ? null : { status, body: { error: 'invalid_grant' } };
    });
    const refused = await attempt();
    expect(refused.status).toBe(401);
    expect((await json(refused)).detail).toBe('exchange-failed');
    const warnings = () => logger.records.filter(({ level }) => level === 'warn').length;
    expect(warnings()).toBe(0);
    status = 500;
    expect((await attempt()).status).toBe(503);
    expect(warnings()).toBe(1);
    status = 200;
    expect((await attempt()).status).toBe(302);
    status = 500;
    expect((await attempt()).status).toBe(503);
    expect(warnings()).toBe(2);
  });
});
