/**
 * Every place an application hands the plugin a user, each tried with every
 * unusable user, a missing one and a usable one, through its real path.
 *
 * @module
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuthStrategy, IPrincipal } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { getSession, SessionPlugin } from '@setu-ts/session-plugin';

import { AuthPlugin, requireAuth } from '../../src/index.ts';
import type { AuthPluginOptions } from '../../src/index.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { RefreshTokenService } from '../../src/services/refresh-token-service.ts';
import { MemoryRefreshTokenStore } from '../../src/stores/refresh-token-store.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createFakeHttp, generateTestKey, signToken } from '../fixtures/issuer-tokens.ts';
import type { TestKey } from '../fixtures/issuer-tokens.ts';
import { UNUSABLE_USERS } from '../fixtures/odd-values.ts';
import {
  buildPasskeyApp,
  CookieJar as PasskeyJar,
  ORIGIN,
  RP_ID,
} from '../fixtures/passkey-app.ts';
import {
  buildSamlApp,
  generateSigningKey,
  MultiCookieJar,
  postAcs,
  signedResponse,
  startLogin,
} from '../fixtures/saml-idp.ts';
import type { TestSigningKey } from '../fixtures/saml-idp.ts';
import { recordingLogger } from '../fixtures/scoped.ts';
import {
  buildSignInApp,
  callback,
  CookieJar,
  followLogin,
  nowSeconds,
  SESSION_SECRET,
} from '../fixtures/sign-in-app.ts';
import { fromBase64Url, VirtualAuthenticator } from '../fixtures/virtual-authenticator.ts';

/** What one entry did with a user. */
interface Outcome {
  /** `accepted`, `nobody` (a clean refusal) or `error` (the named error). */
  readonly result: 'accepted' | 'nobody' | 'error';
  /** The named error's text, thrown or logged. */
  readonly text: string;
}

const GOOD = { id: 'u1', roles: ['user'], permissions: ['read'], scopes: ['read'] };

let samlKey: TestSigningKey;
let issuerKey: TestKey;
const running: IKernelApplication[] = [];

beforeAll(async () => {
  samlKey = await generateSigningKey();
  issuerKey = await generateTestKey('RS256', 'k1');
});

afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

/** Reads a guarded answer: a route that needs a user says how it went. */
function fromStatus(status: number, text = ''): Outcome {
  if (status === 200 || status === 302) return { result: 'accepted', text };
  if (status === 401 || status === 403) return { result: 'nobody', text };
  expect(status).toBe(500);
  return { result: 'error', text };
}

/** Reads a method call: it answers something, `null` for nobody, or throws. */
async function fromCall(call: () => Promise<unknown>): Promise<Outcome> {
  try {
    const answer = await call();
    return { result: answer === null ? 'nobody' : 'accepted', text: '' };
  } catch (error) {
    expect((error as Error).name).toBe('InvalidPrincipalError');
    return { result: 'error', text: (error as Error).message };
  }
}

/** An application whose requests authenticate through `auth`; asks its guarded route. */
async function request(
  auth: Partial<AuthPluginOptions>,
  headers: Record<string, string>,
): Promise<Outcome> {
  const logger = recordingLogger();
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      SessionPlugin({ secret: SESSION_SECRET }),
      AuthPlugin(auth as AuthPluginOptions),
    ],
  });
  app.services.register(CAPABILITIES.LOGGER, logger);
  app.router.get('/me', {
    middleware: [requireAuth()],
    handler: (ctx) => ctx.response.text('ok'),
  });
  app.router.get('/public', (ctx) => ctx.response.json({ user: ctx.request.user?.id ?? null }));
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
  const send = (path: string) =>
    app.fetch(new Request(`http://localhost${path}`, { headers: { ...headers, cookie } }));
  // A public page never depends on who is asking.
  const open = await send('/public');
  expect(open.status).toBe(200);
  const guarded = await send('/me');
  const body = await guarded.text();
  const lines = logger.records.filter(({ message }) => message.includes('cannot be used'));
  if (guarded.status === 500) {
    expect(await open.json()).toEqual({ user: null });
    // The client is told nothing about the user; the log says it once, not per request.
    expect(body).not.toContain('auth-plugin');
    const [first, ...repeats] = lines.map(({ level }) => level);
    expect(first).toBe('warn');
    expect(new Set(repeats)).toEqual(new Set(['debug']));
  } else {
    expect(lines).toEqual([]);
  }
  return fromStatus(guarded.status, lines[0]?.message ?? '');
}

/** The named error an application logged as unhandled. */
function unhandled(logger: ReturnType<typeof recordingLogger>): string {
  return logger.records.map((record) => JSON.stringify(record)).join('\n');
}

/** Each entry: the name its error carries, and how to reach it with a user. */
const ENTRIES: Readonly<Record<string, (user: unknown) => Promise<Outcome>>> = {
  "the 'custom' strategy": (user) =>
    request(
      {
        strategies: [
          {
            name: 'custom',
            authenticate: () => Promise.resolve(user as IPrincipal),
          } satisfies IAuthStrategy,
        ],
      },
      {},
    ),
  'apiKey.validate': (user) =>
    request(
      { apiKey: { validate: () => Promise.resolve(user as IPrincipal) } },
      { 'x-api-key': 'k' },
    ),
  'session.toPrincipal': (user) =>
    request({ session: { toPrincipal: () => user as IPrincipal } }, {}),
  "issuers['idp'].toPrincipal": async (user) => {
    const now = nowSeconds();
    const token = await signToken(issuerKey, {
      iss: 'https://idp.test',
      aud: 'api',
      sub: 'x',
      iat: now,
      exp: now + 300,
    });
    return request(
      {
        http: createFakeHttp({ 'https://idp.test/jwks': { body: { keys: [issuerKey.jwk] } } }).http,
        issuers: [
          {
            name: 'idp',
            issuer: 'https://idp.test',
            audience: 'api',
            keys: { jwksUri: 'https://idp.test/jwks' },
            toPrincipal: () => user as IPrincipal,
          },
        ],
      },
      { authorization: `Bearer ${token}` },
    );
  },
  'local.verify': (user) =>
    fromCall(async () => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({
            jwt: { secret: 's'.repeat(48) },
            local: { verify: () => Promise.resolve(user as IPrincipal) },
          }),
        ],
      });
      await app.start();
      running.push(app);
      return app.services
        .get(CAPABILITIES.AUTH)
        .verifyCredentials({ identifier: 'a', secret: 'b' });
    }),
  'signIn()': async (user) => {
    let outcome: Outcome = { result: 'nobody', text: '' };
    const { app } = await buildSignInApp({
      plugins: [
        {
          name: 'own-login',
          version: '1.0.0',
          register(plugin) {
            plugin.router.post('/own-login', async (ctx) => {
              outcome = await fromCall(() =>
                ctx.services
                  .get(CAPABILITIES.AUTH_SESSION)
                  .signIn(ctx, user as IPrincipal, { methods: ['pwd'] }),
              );
              return ctx.response.text('done');
            });
          },
        },
      ],
    });
    running.push(app);
    const jar = new CookieJar();
    await jar.fetch(app, '/own-login', { method: 'POST' });
    const after = await jar.fetch(app, '/me');
    expect(after.status).toBe(outcome.result === 'accepted' ? 200 : 401);
    return outcome;
  },
  'signIn.refreshPrincipal': async (user) => {
    const logger = recordingLogger();
    const { app } = await buildSignInApp({
      logger,
      // The same person as the session's, who is called alice there.
      signIn: {
        refreshPrincipal: () => (user === GOOD ? { ...GOOD, id: 'alice' } : (user as IPrincipal)),
      },
    });
    running.push(app);
    const jar = new CookieJar();
    await jar.fetch(app, '/password-login', { method: 'POST' });
    const response = await jar.fetch(app, '/me');
    return fromStatus(response.status, unhandled(logger));
  },
  "signIn['idp'].toPrincipal": async (user) => {
    const logger = recordingLogger();
    const harness = await buildSignInApp({
      logger,
      oidc: { toPrincipal: () => user as IPrincipal },
    });
    running.push(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar);
    const response = await callback(harness, jar, { code: 'c', state: params.get('state') ?? '' });
    return fromStatus(response.status, unhandled(logger));
  },
  "signIn['gh'].toPrincipal": async (user) => {
    const logger = recordingLogger();
    const harness = await buildSignInApp({
      logger,
      oauth2: { toPrincipal: () => user as IPrincipal },
    });
    running.push(harness.app);
    const jar = new CookieJar();
    const params = await followLogin(harness, jar, 'gh');
    const response = await callback(
      harness,
      jar,
      { code: 'c', state: params.get('state') ?? '' },
      'gh',
    );
    return fromStatus(response.status, unhandled(logger));
  },
  "signIn['corp'].toPrincipal": async (user) => {
    const logger = recordingLogger();
    const harness = await buildSamlApp(samlKey, {
      provider: { toPrincipal: () => user as IPrincipal },
      plugins: [
        {
          name: 'test-logger',
          version: '1.0.0',
          register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
        },
      ],
    });
    running.push(harness.app);
    const jar = new MultiCookieJar();
    const id = await startLogin(harness, jar);
    const response = await postAcs(harness, jar, signedResponse(samlKey, id));
    return fromStatus(response.status, unhandled(logger));
  },
  'signIn.passkeys.resolvePrincipal': async (user) => {
    const logger = recordingLogger();
    const { app } = await buildPasskeyApp({
      passkeys: { resolvePrincipal: () => Promise.resolve(user as IPrincipal) },
      plugins: [
        {
          name: 'test-logger',
          version: '1.0.0',
          register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
        },
      ],
    });
    running.push(app);
    const jar = new PasskeyJar();
    await jar.postJson(app, '/password-login', {});
    const creation = (await (
      await jar.postJson(app, '/auth/passkeys/register/options', {})
    ).json()) as { challenge: string; user: { id: string } };
    const authenticator = await VirtualAuthenticator.create('ES256');
    const registered = await jar.postJson(
      app,
      '/auth/passkeys/register/verify',
      await authenticator.registrationResult({
        challenge: creation.challenge,
        rpId: RP_ID,
        origin: ORIGIN,
      }),
    );
    expect(registered.status).toBe(200);
    authenticator.userHandle = fromBase64Url(creation.user.id);
    const visitor = new PasskeyJar();
    const { challenge } = (await (
      await visitor.postJson(app, '/auth/passkeys/login/options', {})
    ).json()) as { challenge: string };
    const response = await visitor.postJson(
      app,
      '/auth/passkeys/login/verify',
      await authenticator.assertionResult({ challenge, rpId: RP_ID, origin: ORIGIN }),
    );
    return fromStatus(response.status, unhandled(logger));
  },
  'RefreshTokenService.issue()': (user) =>
    fromCall(() => refreshService(() => null).issue(user as IPrincipal)),
  'RefreshTokenService resolvePrincipal': async (user) => {
    const service = refreshService((stored) => (answering ? (user as IPrincipal) : stored));
    let answering = true;
    const { refreshToken } = await service.issue({ id: 'u1' });
    const outcome = await fromCall(() => service.refresh(refreshToken));
    if (outcome.result === 'error') {
      // The mistake cost nobody their sign-in: the same token still works.
      answering = false;
      expect(await service.refresh(refreshToken)).not.toBeNull();
    }
    return outcome;
  },
};

function refreshService(
  resolvePrincipal: (stored: IPrincipal) => IPrincipal | null,
): RefreshTokenService {
  const runtime = createFakeRuntime();
  return new RefreshTokenService({
    jwt: new JwtService(runtime, { algorithm: 'HS256', secret: 's'.repeat(48) }),
    store: new MemoryRefreshTokenStore(runtime),
    runtime,
    resolvePrincipal,
  });
}

/** Where a missing user is the caller's mistake rather than an answer. */
const NEEDS_A_USER: ReadonlySet<string> = new Set(['signIn()', 'RefreshTokenService.issue()']);

/** One representative of each rule; the full table runs against the check itself. */
const SAMPLE = UNUSABLE_USERS.filter(({ label }) =>
  ['without an id', 'with an empty id', 'with a numeric id', 'with text roles'].includes(label),
);

describe.each(Object.entries(ENTRIES))('%s', (source, enter) => {
  it('accepts a usable user', async () => {
    expect((await enter(GOOD)).result).toBe('accepted');
  });

  it.each(SAMPLE)('refuses a user $label with an error that says why', async ({ user, says }) => {
    const outcome = await enter(user);
    expect(outcome.result).toBe('error');
    expect(outcome.text).toContain(`${source} supplied a user that cannot be used`);
    expect(outcome.text).toContain(says);
  });

  it.each([[null], [undefined]])('reads %s as nobody', async (user) => {
    expect((await enter(user)).result).toBe(NEEDS_A_USER.has(source) ? 'error' : 'nobody');
  });
});

it('the sample covers four rules', () => {
  expect(SAMPLE).toHaveLength(4);
});

it('a user that application middleware wrote without an id counts as nobody', async () => {
  const app = createApplication({
    plugins: [RuntimePlugin(), AuthPlugin({ jwt: { secret: 's'.repeat(48) } })],
  });
  app.middleware.add(
    async (ctx, next) => {
      ctx.request.user = { id: '', roles: ['admin'] };
      await next();
    },
    { priority: 400 },
  );
  app.router.get('/me', {
    middleware: [requireAuth()],
    handler: (ctx) => ctx.response.text('ok'),
  });
  await app.start();
  running.push(app);
  expect((await app.fetch(new Request('http://localhost/me'))).status).toBe(401);
});
