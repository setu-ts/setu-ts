/**
 * Integration — an outage of an application-owned store, directory or
 * callback answers as a backend outage instead of a refusal, at every call
 * site the plugin makes, without the driver's error text reaching a client.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BackendOutcomeUnknownError,
  CAPABILITIES,
  httpStatusHintOf,
  withHttpStatusHint,
} from '@setu-ts/common';
import type {
  AuthenticationEvent,
  IAccountFlows,
  IAuthEventSource,
  IAuthService,
  ILogger,
  IPlugin,
  IPrincipal,
  IRuntimeServices,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication, InjectRequest, InjectResponse } from '@setu-ts/kernel';
import { errorHandler } from '@setu-ts/exceptions';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';

import {
  AuthPlugin,
  createQuota,
  MemoryAccessTokenRevocationStore,
  MemoryPasskeyStore,
  MemoryRefreshTokenStore,
  rateLimitMiddleware,
  RefreshTokenService,
} from '../../src/index.ts';
import type {
  AccountDirectory,
  AccountRecord,
  AccountScope,
  IAccessTokenRevocationStore,
  IPasskeyStore,
  IQuota,
  IQuotaStore,
  IRefreshTokenRotation,
  PasskeySaveOptions,
  PasskeySaveResult,
  QuotaReservation,
  RateLimitResult,
  RateLimitStore,
  RefreshTokenRecord,
  RefreshTokenStore,
  StoredPasskey,
} from '../../src/index.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { buildAccountApp, linkOf, SESSION_SECRET, tokenOf } from '../fixtures/account-app.ts';
import type { AccountApp, RecordingMailer } from '../fixtures/account-app.ts';
import { MemoryDirectory } from '../fixtures/account-app.ts';
import { buildPasskeyApp, CookieJar, ORIGIN } from '../fixtures/passkey-app.ts';
import type { PasskeyHarness } from '../fixtures/passkey-app.ts';
import { fromBase64Url, VirtualAuthenticator } from '../fixtures/virtual-authenticator.ts';
import type { AuthenticatorResponseJson } from '../fixtures/virtual-authenticator.ts';
import { createCeremoniesHarness } from '../fixtures/passkey-ceremonies.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createContext } from '../fixtures/rate-limit-context.ts';

/** The connection-refused shape a Redis driver throws. */
function connectionRefused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' });
}

/** The lost-connection shape a driver throws when an answer never comes back. */
function connectionReset(): Error {
  return Object.assign(new Error('read ECONNRESET 127.0.0.1:6379'), { code: 'ECONNRESET' });
}

/** An error carrying its own 409 answer, its cause a refused connection. */
function conflictingError(): Error {
  return withHttpStatusHint(Object.assign(new Error('outer'), { cause: connectionRefused() }), {
    status: 409,
    title: 'Conflict',
    detail: 'conflict',
  });
}

/** Asserts a refused outage: 503, with no driver text in the body. */
async function expectRefused503(response: InjectResponse | Response): Promise<void> {
  const status = 'statusCode' in response ? response.statusCode : response.status;
  const body = 'statusCode' in response ? response.body : await response.text();
  expect(status).toBe(503);
  expect(body).not.toContain('ECONNREFUSED');
  expect(body).not.toContain('6379');
}

/** Asserts a lost connection: 504, with no driver text in the body. */
async function expectLost504(response: InjectResponse | Response): Promise<void> {
  const status = 'statusCode' in response ? response.statusCode : response.status;
  const body = 'statusCode' in response ? response.body : await response.text();
  expect(status).toBe(504);
  expect(body).not.toContain('ECONNRESET');
  expect(body).not.toContain('6379');
}

/** The principal tokens are issued for. */
const USER: IPrincipal = { id: 'u1', roles: ['user'] };

/** Installs `errorHandler` before the middleware pipeline compiles. */
const errorHandlerPlugin: IPlugin = {
  name: 'test-error-handler',
  version: '1.0.0',
  register(ctx) {
    ctx.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
  },
};

/** Apps still running for the current test, stopped after it. */
const running: IKernelApplication[] = [];

/** Records a built harness so its app is stopped after the test. */
function track<T extends { readonly app: IKernelApplication }>(built: T): T {
  running.push(built.app);
  return built;
}

afterEach(async () => {
  for (const app of running.splice(0)) {
    await app.stop();
  }
});

/**
 * Base for test doubles over a real store: every call is counted, and one
 * named call can be made to fail with a chosen shape.
 */
abstract class OutageBase {
  readonly calls = new Map<string, number>();
  /** The method whose one call fails; `undefined` fails nothing. */
  #failOn: string | undefined;
  /** The 1-based call of `#failOn` that fails. */
  #failOnCall = 1;
  #failure: () => Error = connectionRefused;

  /** Arms the fault on the `failOnCall`-th call of `method`. */
  arm(method: string, failOnCall = 1, failure: () => Error = connectionRefused): void {
    this.#failOn = method;
    this.#failOnCall = failOnCall;
    this.#failure = failure;
  }

  /** Disarms the fault. */
  disarm(): void {
    this.#failOn = undefined;
  }

  /** The calls recorded for `method`, the failing one included. */
  callsOf(method: string): number {
    return this.calls.get(method) ?? 0;
  }

  /** Replaces the failure shape without arming, for an apply-then-fail call. */
  setFailure(failure: () => Error): void {
    this.#failure = failure;
  }

  /** The armed failure, for a call site that fails after applying. */
  protected failNow(): Error {
    return this.#failure();
  }

  /** Runs one guarded call. */
  protected async run<T>(method: string, call: () => Promise<T>): Promise<T> {
    const count = this.callsOf(method) + 1;
    this.calls.set(method, count);
    if (this.#failOn === method && count === this.#failOnCall) throw this.#failure();
    return await call();
  }
}

/** A real refresh-token store whose named method can fail on one call. */
class OutageRefreshStore extends OutageBase implements RefreshTokenStore {
  readonly base: MemoryRefreshTokenStore;
  /** When set, `rotate` applies to the base store first and fails afterwards. */
  rotateAppliesThenFails = false;

  constructor(runtime: IRuntimeServices) {
    super();
    this.base = new MemoryRefreshTokenStore(runtime);
  }

  save(record: RefreshTokenRecord): Promise<void> {
    return this.run('save', () => this.base.save(record));
  }

  get(jti: string): Promise<RefreshTokenRecord | null> {
    return this.run('get', () => this.base.get(jti));
  }

  revoke(jti: string): Promise<void> {
    return this.run('revoke', () => this.base.revoke(jti));
  }

  rotate(jti: string, successor: RefreshTokenRecord): Promise<IRefreshTokenRotation> {
    return this.run('rotate', async () => {
      if (this.rotateAppliesThenFails) {
        await this.base.rotate(jti, successor);
        throw this.failNow();
      }
      return await this.base.rotate(jti, successor);
    });
  }

  revokeFamily(jti: string): Promise<readonly RefreshTokenRecord[]> {
    return this.run('revokeFamily', () => this.base.revokeFamily(jti));
  }
}

/** A real revocation store whose named method can fail on one call. */
class OutageRevocationStore extends OutageBase implements IAccessTokenRevocationStore {
  readonly base: MemoryAccessTokenRevocationStore;

  constructor(runtime: IRuntimeServices) {
    super();
    this.base = new MemoryAccessTokenRevocationStore(runtime);
  }

  revoke(jti: string, expiresAt: number): Promise<void> {
    return this.run('revoke', () => this.base.revoke(jti, expiresAt));
  }

  isRevoked(jti: string): Promise<boolean> {
    return this.run('isRevoked', () => this.base.isRevoked(jti));
  }
}

/** A real passkey store whose named method can fail on one call. */
class OutagePasskeyStore extends OutageBase implements IPasskeyStore {
  readonly base = new MemoryPasskeyStore();

  listByPrincipal(principalId: string): Promise<readonly StoredPasskey[]> {
    return this.run('listByPrincipal', () => this.base.listByPrincipal(principalId));
  }

  findById(id: string): Promise<StoredPasskey | null> {
    return this.run('findById', () => this.base.findById(id));
  }

  save(credential: StoredPasskey, options: PasskeySaveOptions): Promise<PasskeySaveResult> {
    return this.run('save', () => this.base.save(credential, options));
  }

  updateCounter(id: string, observed: number): Promise<boolean> {
    return this.run('updateCounter', () => this.base.updateCounter(id, observed));
  }

  delete(id: string): Promise<void> {
    return this.run('delete', () => this.base.delete(id));
  }

  claimChallenge(challenge: string, now: number, expiresAt: number): Promise<boolean> {
    return this.run('claimChallenge', () => this.base.claimChallenge(challenge, now, expiresAt));
  }
}

/** A real directory whose named method can fail on one call. */
class OutageDirectory extends OutageBase implements AccountDirectory {
  readonly base: MemoryDirectory;

  constructor(base: MemoryDirectory) {
    super();
    this.base = base;
  }

  findByEmail(email: string, _scope: AccountScope): Promise<AccountRecord | null> {
    return this.run('findByEmail', () => this.base.findByEmail(email));
  }

  findById(id: string, _scope: AccountScope): Promise<AccountRecord | null> {
    return this.run('findById', () => this.base.findById(id));
  }

  setPasswordHash(
    id: string,
    hash: string,
    condition: { readonly expectedHash: string | null; readonly expectedEmail: string },
    _scope: AccountScope,
  ): Promise<boolean> {
    return this.run('setPasswordHash', () => this.base.setPasswordHash(id, hash, condition));
  }

  markEmailVerified(id: string, email: string, _scope: AccountScope): Promise<boolean> {
    return this.run('markEmailVerified', () => this.base.markEmailVerified(id, email));
  }
}

/** A quota store that records the settlement ids it receives and can fail one call. */
class OutageQuotaStore extends OutageBase implements IQuotaStore {
  readonly adjustmentIds: string[] = [];

  async read(_key: string, _windowId: string): Promise<number> {
    await this.run('read', () => Promise.resolve(0));
    return 0;
  }

  async reserve(
    _key: string,
    _windowId: string,
    _amount: number,
    _limit: number | undefined,
    _expireAt: number,
  ): Promise<{ admitted: boolean; used: number }> {
    return await this.run('reserve', () => Promise.resolve({ admitted: true, used: 1 }));
  }

  async adjust(
    _key: string,
    _windowId: string,
    _delta: number,
    _expireAt: number,
    adjustmentId: string,
  ): Promise<void> {
    // The id is received even when the answer is lost, as a store receives it.
    this.adjustmentIds.push(adjustmentId);
    await this.run('adjust', () => Promise.resolve());
  }
}

/** A rate-limit store whose increment can fail on one call. */
class OutageRateLimitStore extends OutageBase implements RateLimitStore {
  increment(_key: string, windowMs: number): Promise<RateLimitResult> {
    return this.run('increment', () =>
      Promise.resolve({ count: 1, resetTime: 1_800_000_000_000 + windowMs }),
    );
  }

  reset(_key: string): Promise<void> {
    return Promise.resolve();
  }
}

/** Counts calls of one application callback and fails exactly one of them. */
class Faults {
  #count = 0;
  /** The 1-based call to fail; `undefined` fails nothing. */
  #failOnCall: number | undefined;
  #failure: () => Error = connectionRefused;

  /** Calls recorded so far, the failing one included. */
  get calls(): number {
    return this.#count;
  }

  /** Arms the fault on the `failOnCall`-th call from now on. */
  arm(failOnCall = 1, failure: () => Error = connectionRefused): void {
    this.#count = 0;
    this.#failOnCall = failOnCall;
    this.#failure = failure;
  }

  /** Disarms the fault. */
  disarm(): void {
    this.#failOnCall = undefined;
  }

  /** Runs the callback once, throwing when it is the armed one. */
  async run<T>(call: () => Promise<T>): Promise<T> {
    this.#count += 1;
    if (this.#count === this.#failOnCall) throw this.#failure();
    return await call();
  }
}

/** A logger that records fixed lines, for the detached delivery failure. */
function recordingLogger(): ILogger & { readonly lines: string[] } {
  const lines: string[] = [];
  const log = (message: string, meta?: unknown): void => {
    lines.push(`${message} ${meta === undefined ? '' : JSON.stringify(meta)}`);
  };
  return {
    lines,
    fatal: log,
    error: log,
    warn: log,
    info: log,
    debug: log,
    trace: log,
    child() {
      return this;
    },
  } as unknown as ILogger & { readonly lines: string[] };
}

/** The refresh request the tests inject. */
function refreshRequest(refreshToken: string): InjectRequest {
  return { method: 'POST', url: '/refresh', body: { refreshToken } };
}

/** The logout request the tests inject. */
function revokeRequest(refreshToken: string): InjectRequest {
  return { method: 'POST', url: '/revoke', body: { refreshToken } };
}

/** One account, as the fixture builds it. */
function aliceDirectory(): MemoryDirectory {
  return new MemoryDirectory([
    {
      id: 'alice',
      email: 'alice@example.com',
      emailVerified: false,
      passwordHash: 'pbkdf2$old',
      sessionVersion: 1,
    },
  ]);
}

// --- The refresh-token service -------------------------------------------------

interface RefreshHarness {
  readonly app: IKernelApplication;
  readonly jwt: JwtService;
  readonly store: OutageRefreshStore;
  readonly revocation: OutageRevocationStore;
  readonly resolve: Faults;
  readonly stamp: Faults;
  readonly service: RefreshTokenService;
}

/** Builds the refresh-token application: three routes over one service. */
async function buildRefreshApp(): Promise<RefreshHarness> {
  const runtime = createRuntimeServices();
  const store = new OutageRefreshStore(runtime);
  const revocation = new OutageRevocationStore(runtime);
  const resolve = new Faults();
  const stamp = new Faults();
  const jwt = new JwtService(runtime, {
    algorithm: 'HS256',
    secret: 'refresh-outage-jwt-secret-at-least-32-chars',
  });
  const service = new RefreshTokenService({
    jwt,
    store,
    runtime,
    accessTokenRevocationStore: revocation,
    resolvePrincipal: (stored) => resolve.run(() => Promise.resolve(stored)),
    sessionStamp: () => stamp.run(() => Promise.resolve('v1')),
  });
  const app = createApplication({ plugins: [RuntimePlugin()] });
  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
  app.router.post('/issue', async (ctx) => ctx.response.json(await service.issue(USER)));
  app.router.post('/refresh', async (ctx) => {
    const body = await ctx.request.json<{ refreshToken?: string }>();
    return ctx.response.json(await service.refresh(body?.refreshToken ?? ''));
  });
  app.router.post('/revoke', async (ctx) => {
    const body = await ctx.request.json<{ refreshToken?: string }>();
    return ctx.response.json({ revoked: await service.revoke(body?.refreshToken ?? '') });
  });
  await app.start();
  return track({ app, jwt, store, revocation, resolve, stamp, service });
}

/** One row per call site of the refresh-token service and its collaborators. */
const REFRESH_CASES: ReadonlyArray<readonly [string, (h: RefreshHarness) => Promise<void>]> = [
  [
    'answers 503 when store.save in issue() fails',
    async (h) => {
      h.store.arm('save', 1);
      await expectRefused503(await h.app.inject({ method: 'POST', url: '/issue' }));
      expect(h.store.callsOf('save')).toBe(1);
    },
  ],
  [
    'answers 503 when store.get in refresh() fails',
    async (h) => {
      const token = (await h.service.issue(USER)).refreshToken;
      h.store.arm('get', 1);
      await expectRefused503(await h.app.inject(refreshRequest(token)));
      expect(h.store.callsOf('get')).toBe(1);
    },
  ],
  [
    'answers 503 when store.get in revoke() fails',
    async (h) => {
      const token = (await h.service.issue(USER)).refreshToken;
      h.store.arm('get', 1);
      await expectRefused503(await h.app.inject(revokeRequest(token)));
      expect(h.store.callsOf('get')).toBe(1);
    },
  ],
  [
    'answers 503 when store.rotate in refresh() fails',
    async (h) => {
      const token = (await h.service.issue(USER)).refreshToken;
      h.store.arm('rotate', 1);
      await expectRefused503(await h.app.inject(refreshRequest(token)));
      expect(h.store.callsOf('rotate')).toBe(1);
    },
  ],
  [
    'answers 503 when store.revokeFamily in revoke() fails',
    async (h) => {
      const token = (await h.service.issue(USER)).refreshToken;
      h.store.arm('revokeFamily', 1);
      await expectRefused503(await h.app.inject(revokeRequest(token)));
      expect(h.store.callsOf('revokeFamily')).toBe(1);
    },
  ],
  [
    'answers 503 when accessTokenRevocationStore.revoke in revoke() fails',
    async (h) => {
      const token = (await h.service.issue(USER)).refreshToken;
      h.revocation.arm('revoke', 1);
      await expectRefused503(await h.app.inject(revokeRequest(token)));
      expect(h.revocation.callsOf('revoke')).toBe(1);
    },
  ],
  [
    'answers 503 when the resolvePrincipal callback in refresh() fails',
    async (h) => {
      const token = (await h.service.issue(USER)).refreshToken;
      h.resolve.arm(1);
      await expectRefused503(await h.app.inject(refreshRequest(token)));
      expect(h.resolve.calls).toBe(1);
    },
  ],
  [
    'answers 503 when the sessionStamp reader in issue() fails',
    async (h) => {
      h.stamp.arm(1);
      await expectRefused503(await h.app.inject({ method: 'POST', url: '/issue' }));
      expect(h.stamp.calls).toBe(1);
    },
  ],
  [
    'answers 504 when store.get in refresh() loses the connection',
    async (h) => {
      const token = (await h.service.issue(USER)).refreshToken;
      h.store.arm('get', 1, connectionReset);
      await expectLost504(await h.app.inject(refreshRequest(token)));
      expect(h.store.callsOf('get')).toBe(1);
    },
  ],
  [
    'answers 504 when accessTokenRevocationStore.revoke in revoke() loses the connection',
    async (h) => {
      const token = (await h.service.issue(USER)).refreshToken;
      h.revocation.arm('revoke', 1, connectionReset);
      await expectLost504(await h.app.inject(revokeRequest(token)));
      expect(h.revocation.callsOf('revoke')).toBe(1);
    },
  ],
];

describe('an application-owned store outage', () => {
  describe('of the refresh-token service', () => {
    it.each(REFRESH_CASES)('case %#: %s', async (_name, exercise) => {
      const h = await buildRefreshApp();
      await exercise(h);
    });

    // The failure is known to have happened after the store applied the
    // rotation, so the presented token is spent: every later refresh() with it
    // answers null, exactly as a direct read of the rotated record says.
    it('case: a rotate whose answer was lost leaves the token spent, and the repeat says so', async () => {
      const h = await buildRefreshApp();
      const token = (await h.service.issue(USER)).refreshToken;
      h.store.rotateAppliesThenFails = true;
      h.store.setFailure(connectionReset);
      const lost = await h.app.inject(refreshRequest(token));
      await expectLost504(lost);

      // The store applied the rotation before the answer was lost.
      const payload = await h.jwt.verify<{ jti: string }>(token);
      const applied = await h.store.base.get(payload.jti);
      expect(applied?.revoked).toBe(true);

      // Repeating the refresh with the same token: the token is spent.
      h.store.rotateAppliesThenFails = false;
      const again = await h.app.inject(refreshRequest(token));
      expect(again.statusCode).toBe(200);
      expect(await again.json()).toBeNull();
    });

    describe('after the failure, the presented token still refreshes', () => {
      const RECOVERY_CASES: ReadonlyArray<
        readonly [string, (h: RefreshHarness) => void, (h: RefreshHarness) => number]
      > = [
        ['store.get', (h) => h.store.arm('get', 1), (h) => h.store.callsOf('get')],
        ['store.rotate', (h) => h.store.arm('rotate', 1), (h) => h.store.callsOf('rotate')],
        [
          'revocation.revoke',
          (h) => h.revocation.arm('revoke', 1),
          (h) => h.revocation.callsOf('revoke'),
        ],
        ['resolvePrincipal', (h) => h.resolve.arm(1), (h) => h.resolve.calls],
        ['sessionStamp', (h) => h.stamp.arm(1), (h) => h.stamp.calls],
      ];

      it.each(RECOVERY_CASES)(
        'case %#: once %s works again, with the failing call made exactly once',
        async (_name, arm, failingCalls) => {
          const h = await buildRefreshApp();
          const token = (await h.service.issue(USER)).refreshToken;
          arm(h);
          await expectRefused503(await h.app.inject(refreshRequest(token)));
          expect(failingCalls(h)).toBe(1);

          const again = await h.app.inject(refreshRequest(token));
          expect(again.statusCode).toBe(200);
          expect(await again.json()).toMatchObject({
            accessToken: expect.any(String),
            refreshToken: expect.any(String),
          });
        },
      );

      it('case: a second revoke() returns true after revokeFamily failed once', async () => {
        const h = await buildRefreshApp();
        const token = (await h.service.issue(USER)).refreshToken;
        h.store.arm('revokeFamily', 1);
        await expectRefused503(await h.app.inject(revokeRequest(token)));
        expect(h.store.callsOf('revokeFamily')).toBe(1);

        h.store.disarm();
        const second = await h.app.inject(revokeRequest(token));
        expect(second.statusCode).toBe(200);
        expect(await second.json()).toMatchObject({ revoked: true });
      });
    });
  });

  describe('the passkey store', () => {
    const REGISTER_OPTIONS = '/auth/passkeys/register/options';
    const REGISTER_VERIFY = '/auth/passkeys/register/verify';
    const LOGIN_OPTIONS = '/auth/passkeys/login/options';
    const LOGIN_VERIFY = '/auth/passkeys/login/verify';

    type PasskeyOutage = PasskeyHarness & { readonly store: OutagePasskeyStore };

    /** Builds the passkey application over the outage store, with `errorHandler`. */
    async function buildPasskeyOutage(
      options: {
        readonly mfaRequired?: () => boolean;
        readonly userName?: () => Promise<string>;
      } = {},
    ): Promise<PasskeyOutage> {
      const store = new OutagePasskeyStore();
      const harness = await buildPasskeyApp({
        passkeys: {
          store,
          ...(options.userName === undefined ? {} : { userName: options.userName }),
        },
        ...(options.mfaRequired === undefined ? {} : { mfaRequired: options.mfaRequired }),
        plugins: [errorHandlerPlugin],
      });
      return track({ ...harness, store });
    }

    /** Requests registration options and builds the authenticator's response. */
    async function registrationBody(
      outage: PasskeyOutage,
      jar: CookieJar,
    ): Promise<AuthenticatorResponseJson> {
      const options = await (await jar.postJson(outage.app, REGISTER_OPTIONS, {})).json();
      const authenticator = await VirtualAuthenticator.create('ES256');
      return await authenticator.registrationResult({
        challenge: options.challenge,
        rpId: options.rp.id,
        origin: ORIGIN,
      });
    }

    /** Registers a passkey and returns the authenticator holding it. */
    async function registerPasskey(
      outage: PasskeyOutage,
      jar: CookieJar,
    ): Promise<VirtualAuthenticator> {
      const options = await (await jar.postJson(outage.app, REGISTER_OPTIONS, {})).json();
      const authenticator = await VirtualAuthenticator.create('ES256');
      const body = await authenticator.registrationResult({
        challenge: options.challenge,
        rpId: options.rp.id,
        origin: ORIGIN,
      });
      const response = await jar.postJson(outage.app, REGISTER_VERIFY, body);
      expect(response.status).toBe(200);
      authenticator.userHandle = fromBase64Url(options.user.id);
      return authenticator;
    }

    /** Signs the registered credential out, then builds a fresh assertion. */
    async function assertionOf(
      outage: PasskeyOutage,
      jar: CookieJar,
      authenticator: VirtualAuthenticator,
    ): Promise<AuthenticatorResponseJson> {
      await jar.postJson(outage.app, '/auth/logout', {});
      const options = await (await jar.postJson(outage.app, LOGIN_OPTIONS, {})).json();
      return await authenticator.assertionResult({
        challenge: options.challenge,
        rpId: options.rpId,
        origin: ORIGIN,
      });
    }

    /** One row per call site of the passkey ceremonies. */
    const PASSKEY_CASES: ReadonlyArray<readonly [string, () => Promise<void>]> = [
      [
        'answers 503 when store.listByPrincipal in register/options fails',
        async () => {
          const outage = await buildPasskeyOutage();
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          outage.store.arm('listByPrincipal', 1);
          await expectRefused503(await jar.postJson(outage.app, REGISTER_OPTIONS, {}));
          expect(outage.store.callsOf('listByPrincipal')).toBe(1);
        },
      ],
      [
        'answers 503 when the userName callback in register/options fails, then works again',
        async () => {
          const userName = new Faults();
          userName.arm(1);
          const outage = await buildPasskeyOutage({
            userName: () => userName.run(() => Promise.resolve('alice@example.com')),
          });
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          await expectRefused503(await jar.postJson(outage.app, REGISTER_OPTIONS, {}));
          expect(userName.calls).toBe(1);
          const again = await jar.postJson(outage.app, REGISTER_OPTIONS, {});
          expect(again.status).toBe(200);
          expect((await again.json()).user.name).toBe('alice@example.com');
        },
      ],
      [
        'answers 503 when store.claimChallenge in register/verify fails',
        async () => {
          const outage = await buildPasskeyOutage();
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          const body = await registrationBody(outage, jar);
          outage.store.arm('claimChallenge', 1);
          await expectRefused503(await jar.postJson(outage.app, REGISTER_VERIFY, body));
          expect(outage.store.callsOf('claimChallenge')).toBe(1);
        },
      ],
      [
        'answers 503 when store.listByPrincipal in register/verify fails',
        async () => {
          const outage = await buildPasskeyOutage();
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          const body = await registrationBody(outage, jar);
          outage.store.arm('listByPrincipal', 2);
          await expectRefused503(await jar.postJson(outage.app, REGISTER_VERIFY, body));
          expect(outage.store.callsOf('listByPrincipal')).toBe(2);
        },
      ],
      [
        'answers 503 when store.findById in register/verify fails',
        async () => {
          const outage = await buildPasskeyOutage();
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          const body = await registrationBody(outage, jar);
          outage.store.arm('findById', 1);
          await expectRefused503(await jar.postJson(outage.app, REGISTER_VERIFY, body));
          expect(outage.store.callsOf('findById')).toBe(1);
        },
      ],
      [
        'answers 503 when store.save in register/verify fails',
        async () => {
          const outage = await buildPasskeyOutage();
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          const body = await registrationBody(outage, jar);
          outage.store.arm('save', 1);
          await expectRefused503(await jar.postJson(outage.app, REGISTER_VERIFY, body));
          expect(outage.store.callsOf('save')).toBe(1);
        },
      ],
      [
        'answers 503 when store.listByPrincipal in login/options fails',
        async () => {
          // The pending sign-in is what makes login/options list credentials.
          const outage = await buildPasskeyOutage({ mfaRequired: () => true });
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          outage.store.arm('listByPrincipal', 1);
          await expectRefused503(await jar.postJson(outage.app, LOGIN_OPTIONS, {}));
          expect(outage.store.callsOf('listByPrincipal')).toBe(1);
        },
      ],
      [
        'answers 503 when store.findById in login/verify fails',
        async () => {
          const outage = await buildPasskeyOutage();
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          const authenticator = await registerPasskey(outage, jar);
          const body = await assertionOf(outage, jar, authenticator);
          outage.store.arm('findById', 2);
          await expectRefused503(await jar.postJson(outage.app, LOGIN_VERIFY, body));
          expect(outage.store.callsOf('findById')).toBe(2);
        },
      ],
      [
        'answers 503 when store.updateCounter in login/verify fails',
        async () => {
          const outage = await buildPasskeyOutage();
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          const authenticator = await registerPasskey(outage, jar);
          const body = await assertionOf(outage, jar, authenticator);
          outage.store.arm('updateCounter', 1);
          await expectRefused503(await jar.postJson(outage.app, LOGIN_VERIFY, body));
          expect(outage.store.callsOf('updateCounter')).toBe(1);
        },
      ],
      [
        'answers 504 when the store loses the connection in register/options',
        async () => {
          const outage = await buildPasskeyOutage();
          const jar = new CookieJar();
          await jar.postJson(outage.app, '/password-login', {});
          outage.store.arm('listByPrincipal', 1, connectionReset);
          await expectLost504(await jar.postJson(outage.app, REGISTER_OPTIONS, {}));
          expect(outage.store.callsOf('listByPrincipal')).toBe(1);
        },
      ],
    ];

    it.each(PASSKEY_CASES)('case %#: %s', async (_name, exercise) => {
      await exercise();
    });
  });

  describe('the account directory', () => {
    interface AccountOutage {
      readonly app: IKernelApplication;
      readonly directory: OutageDirectory;
      readonly stamp: Faults;
      readonly flows: IAccountFlows;
      readonly mailer: RecordingMailer;
      readonly logger: ReturnType<typeof recordingLogger>;
    }

    /** Builds the account application over the outage directory. */
    async function buildAccountOutage(): Promise<AccountOutage> {
      const directory = new OutageDirectory(aliceDirectory());
      const stamp = new Faults();
      const logger = recordingLogger();
      const account: AccountApp = await buildAccountApp({
        accounts: { directory },
        auth: {
          signIn: { providers: [], sessionStamp: () => stamp.run(() => Promise.resolve('v1')) },
        },
        logger,
        plugins: [errorHandlerPlugin],
      });
      const flows = account.app.services.get<IAccountFlows>(CAPABILITIES.ACCOUNT_FLOWS);
      account.app.router.post('/request-reset', async (ctx) => {
        await flows.requestPasswordReset('alice@example.com');
        return ctx.response.json({ ok: true });
      });
      account.app.router.post('/send-verification', async (ctx) => {
        return ctx.response.json(await flows.sendEmailVerification('alice'));
      });
      account.app.router.post('/verify-email', async (ctx) => {
        const body = await ctx.request.json<{ token?: string }>();
        return ctx.response.json(await flows.verifyEmail(body?.token ?? ''));
      });
      account.app.router.post('/reset-password', async (ctx) => {
        const body = await ctx.request.json<{ token?: string }>();
        return ctx.response.json(
          await flows.resetPassword(body?.token ?? '', 'a brand new password'),
        );
      });
      return track({
        app: account.app,
        directory,
        stamp,
        flows,
        mailer: account.mailer,
        logger,
      });
    }

    /** Mails a password-reset token through the detached delivery. */
    async function resetTokenOf(outage: AccountOutage): Promise<string> {
      await outage.flows.requestPasswordReset('alice@example.com');
      await vi.waitFor(() => expect(outage.mailer.sent).toHaveLength(1));
      return tokenOf(linkOf(outage.mailer.sent[0]!));
    }

    /** Mails an email-verification token. */
    async function verificationTokenOf(outage: AccountOutage): Promise<string> {
      await outage.flows.sendEmailVerification('alice');
      await vi.waitFor(() => expect(outage.mailer.sent).toHaveLength(1));
      return tokenOf(linkOf(outage.mailer.sent[0]!));
    }

    /** One row per call site of the account flows. */
    const DIRECTORY_CASES: ReadonlyArray<
      readonly [string, (outage: AccountOutage) => Promise<void>]
    > = [
      [
        'answers 503 when directory.findById in sendEmailVerification() fails',
        async (outage) => {
          outage.directory.arm('findById', 1);
          await expectRefused503(
            await outage.app.inject({ method: 'POST', url: '/send-verification' }),
          );
          expect(outage.directory.callsOf('findById')).toBe(1);
        },
      ],
      [
        'answers 503 when the token lookup findById of verifyEmail() fails',
        async (outage) => {
          const token = await verificationTokenOf(outage);
          // Call 1 mailed the token.
          outage.directory.arm('findById', 2);
          await expectRefused503(
            await outage.app.inject({ method: 'POST', url: '/verify-email', body: { token } }),
          );
          expect(outage.directory.callsOf('findById')).toBe(2);
        },
      ],
      [
        'answers 503 when the re-read findById of resetPassword() fails',
        async (outage) => {
          const token = await resetTokenOf(outage);
          outage.directory.arm('findById', 2);
          await expectRefused503(
            await outage.app.inject({ method: 'POST', url: '/reset-password', body: { token } }),
          );
          expect(outage.directory.callsOf('findById')).toBe(2);
          // The new password was already saved, so the token is spent.
          expect(outage.directory.base.users[0]!.passwordHash).not.toBe('pbkdf2$old');
          await expect(outage.flows.resetPassword(token, 'another password')).resolves.toEqual({
            status: 'invalid',
          });
        },
      ],
      [
        'answers 503 when directory.setPasswordHash in resetPassword() fails',
        async (outage) => {
          const token = await resetTokenOf(outage);
          outage.directory.arm('setPasswordHash', 1);
          await expectRefused503(
            await outage.app.inject({ method: 'POST', url: '/reset-password', body: { token } }),
          );
          expect(outage.directory.callsOf('setPasswordHash')).toBe(1);
        },
      ],
      [
        'answers 503 when directory.markEmailVerified in verifyEmail() fails',
        async (outage) => {
          const token = await verificationTokenOf(outage);
          outage.directory.arm('markEmailVerified', 1);
          await expectRefused503(
            await outage.app.inject({ method: 'POST', url: '/verify-email', body: { token } }),
          );
          expect(outage.directory.callsOf('markEmailVerified')).toBe(1);
        },
      ],
      [
        'answers 503 when the session stamp reader in resetPassword() fails',
        async (outage) => {
          const token = await resetTokenOf(outage);
          outage.stamp.arm(1);
          await expectRefused503(
            await outage.app.inject({ method: 'POST', url: '/reset-password', body: { token } }),
          );
          expect(outage.stamp.calls).toBe(1);
        },
      ],
      [
        'answers 504 when the directory loses the connection in sendEmailVerification()',
        async (outage) => {
          outage.directory.arm('findById', 1, connectionReset);
          await expectLost504(
            await outage.app.inject({ method: 'POST', url: '/send-verification' }),
          );
          expect(outage.directory.callsOf('findById')).toBe(1);
        },
      ],
    ];

    it.each(DIRECTORY_CASES)('case %#: %s', async (_name, exercise) => {
      const outage = await buildAccountOutage();
      await exercise(outage);
    });

    // requestPasswordReset answers at once for a known, an unknown and a
    // failing lookup: the failing lookup's outage is carried by the logged
    // delivery failure of the detached job, not by the response.
    it('case: a failing findByEmail answers like a known address, and the delivery failure is logged', async () => {
      const outage = await buildAccountOutage();
      await expect(outage.flows.requestPasswordReset('alice@example.com')).resolves.toBeUndefined();
      await vi.waitFor(() => expect(outage.mailer.sent).toHaveLength(1));

      // Call 1 delivered the first mail.
      outage.directory.arm('findByEmail', 2);
      const answer = await outage.app.inject({ method: 'POST', url: '/request-reset' });
      expect(answer.statusCode).toBe(200);
      expect(answer.body).not.toContain('ECONNREFUSED');
      expect(answer.body).not.toContain('6379');

      await vi.waitFor(() =>
        expect(
          outage.logger.lines.some((line) => line.includes('password reset delivery failed')),
        ).toBe(true),
      );
      expect(outage.directory.callsOf('findByEmail')).toBe(2);
      const failures = outage.logger.lines.filter((line) =>
        line.includes('password reset delivery failed'),
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('"stage":"lookup"');
      expect(failures[0]).not.toContain('ECONNREFUSED');
      expect(failures[0]).not.toContain('6379');
    });
  });

  describe('the quota store', () => {
    interface QuotaHarness {
      readonly app: IKernelApplication;
      readonly store: OutageQuotaStore;
      readonly quota: IQuota;
      readonly limitFaults: Faults;
    }

    /** Builds the quota application: usage, reserve, a limit callback, settle. */
    async function buildQuotaApp(): Promise<QuotaHarness> {
      const runtime = createRuntimeServices();
      const store = new OutageQuotaStore();
      const limitFaults = new Faults();
      const quota = createQuota({ name: 'outage', store, limit: 10, window: 'utc-day', runtime });
      const limited = createQuota({
        name: 'outage-limits',
        store,
        limit: () => limitFaults.run(() => Promise.resolve<number | undefined>(5)),
        window: 'utc-day',
        runtime,
      });
      const app = createApplication({ plugins: [RuntimePlugin()] });
      app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
      app.router.post('/usage', async (ctx) => ctx.response.json(await quota.usage('k')));
      app.router.post('/reserve', async (ctx) => ctx.response.json(await quota.reserve('k', 1)));
      app.router.post('/limit-reserve', async (ctx) =>
        ctx.response.json(await limited.reserve('k', 1)),
      );
      app.router.post('/reserve-and-settle', async (ctx) => {
        const reservation = await quota.reserve('k', 1);
        await quota.settle(reservation, 0);
        return ctx.response.json({ settled: true });
      });
      await app.start();
      return track({ app, store, quota, limitFaults });
    }

    /** One row per call site of the quota. */
    const QUOTA_CASES: ReadonlyArray<readonly [string, (h: QuotaHarness) => Promise<void>]> = [
      [
        'answers 503 when store.read in usage() fails',
        async (h) => {
          h.store.arm('read', 1);
          await expectRefused503(await h.app.inject({ method: 'POST', url: '/usage' }));
          expect(h.store.callsOf('read')).toBe(1);
        },
      ],
      [
        'answers 503 when store.reserve in reserve() fails',
        async (h) => {
          h.store.arm('reserve', 1);
          await expectRefused503(await h.app.inject({ method: 'POST', url: '/reserve' }));
          expect(h.store.callsOf('reserve')).toBe(1);
        },
      ],
      [
        'answers 503 when store.adjust in settle() fails',
        async (h) => {
          h.store.arm('adjust', 1);
          await expectRefused503(
            await h.app.inject({ method: 'POST', url: '/reserve-and-settle' }),
          );
          expect(h.store.callsOf('adjust')).toBe(1);
        },
      ],
      [
        'answers 503 when the limit callback in reserve() fails',
        async (h) => {
          h.limitFaults.arm(1);
          await expectRefused503(await h.app.inject({ method: 'POST', url: '/limit-reserve' }));
          expect(h.limitFaults.calls).toBe(1);
        },
      ],
      [
        'answers 504 when store.read in usage() loses the connection',
        async (h) => {
          h.store.arm('read', 1, connectionReset);
          await expectLost504(await h.app.inject({ method: 'POST', url: '/usage' }));
          expect(h.store.callsOf('read')).toBe(1);
        },
      ],
    ];

    it.each(QUOTA_CASES)('case %#: %s', async (_name, exercise) => {
      const h = await buildQuotaApp();
      await exercise(h);
    });

    it('case: a settlement whose answer was lost retries with the same adjustment id', async () => {
      const h = await buildQuotaApp();
      const reservation: QuotaReservation = await h.quota.reserve('k', 1);
      h.store.arm('adjust', 1, connectionReset);
      const refused = await h.quota.settle(reservation, 0).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(refused).toBeInstanceOf(BackendOutcomeUnknownError);
      expect(httpStatusHintOf(refused)?.status).toBe(504);

      // A failed attempt is forgotten, so it can be repeated with the same id.
      h.store.disarm();
      await expect(h.quota.settle(reservation, 0)).resolves.toBeUndefined();
      expect(h.store.adjustmentIds).toHaveLength(2);
      expect(h.store.adjustmentIds[0]).toBe(h.store.adjustmentIds[1]);
    });
  });

  describe('the rate-limit store', () => {
    /** Builds an application whose one route is limited by the outage store. */
    async function buildRateLimitApp(keyGenerator?: () => Promise<string>): Promise<{
      readonly app: IKernelApplication;
      readonly store: OutageRateLimitStore;
    }> {
      const store = new OutageRateLimitStore();
      const app = createApplication({ plugins: [RuntimePlugin()] });
      app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
      app.router.post('/limited', {
        middleware: [
          rateLimitMiddleware({
            windowMs: 60_000,
            max: 5,
            store,
            ...(keyGenerator === undefined ? {} : { keyGenerator }),
          }),
        ],
        handler: (ctx) => ctx.response.json({ ok: true }),
      });
      await app.start();
      return track({ app, store });
    }

    it('case: answers 503 when store.increment fails', async () => {
      const { app, store } = await buildRateLimitApp();
      store.arm('increment', 1);
      await expectRefused503(await app.inject({ method: 'POST', url: '/limited' }));
      expect(store.callsOf('increment')).toBe(1);
    });

    it('case: answers 503 when keyGenerator fails, before anything is counted', async () => {
      const key = new Faults();
      key.arm(1);
      const { app, store } = await buildRateLimitApp(() => key.run(() => Promise.resolve('k')));
      await expectRefused503(await app.inject({ method: 'POST', url: '/limited' }));
      expect(key.calls).toBe(1);
      expect(store.callsOf('increment')).toBe(0);
      expect((await app.inject({ method: 'POST', url: '/limited' })).statusCode).toBe(200);
      expect(store.callsOf('increment')).toBe(1);
    });

    it('case: answers 504 when store.increment loses the connection', async () => {
      const { app, store } = await buildRateLimitApp();
      store.arm('increment', 1, connectionReset);
      await expectLost504(await app.inject({ method: 'POST', url: '/limited' }));
      expect(store.callsOf('increment')).toBe(1);
    });
  });

  describe('the local.verify callback', () => {
    /** Builds an application whose login route runs a failing `local.verify`. */
    async function buildLoginApp(fault: () => Error): Promise<{
      readonly app: IKernelApplication;
      readonly verify: Faults;
      readonly events: AuthenticationEvent[];
      readonly auth: IAuthService;
    }> {
      const verify = new Faults();
      verify.arm(1, fault);
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          SessionPlugin({ secret: SESSION_SECRET, store: 'memory' }),
          AuthPlugin({
            jwt: { secret: 'local-verify-jwt-secret-at-least-32-chars' },
            // `signIn` is what registers the event source this case listens to.
            signIn: { providers: [] },
            local: { verify: () => verify.run(() => Promise.resolve(null)) },
          }),
        ],
      });
      app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
      app.router.post('/login', async (ctx) => {
        const auth = ctx.services.get<IAuthService>(CAPABILITIES.AUTH);
        const user = await auth.verifyCredentials({ identifier: 'a', secret: 'b' }, ctx.request);
        return ctx.response.json({ signedIn: user !== null });
      });
      await app.start();
      const events: AuthenticationEvent[] = [];
      app.services.get<IAuthEventSource>(CAPABILITIES.AUTH_EVENTS).subscribe((event) => {
        events.push(event);
        return Promise.resolve();
      });
      track({ app });
      return { app, verify, events, auth: app.services.get<IAuthService>(CAPABILITIES.AUTH) };
    }

    it('case: answers 503 and reports no failed sign-in, then reports the refusal once it answers', async () => {
      const h = await buildLoginApp(connectionRefused);
      await expectRefused503(await h.app.inject({ method: 'POST', url: '/login' }));
      expect(h.verify.calls).toBe(1);

      // The positive control: the same listener hears the refusal that follows.
      const refused = await h.app.inject({ method: 'POST', url: '/login' });
      expect(refused.json()).toEqual({ signedIn: false });
      await vi.waitFor(() => expect(h.events).toHaveLength(1));
      expect(h.events[0]).toMatchObject({ type: 'sign-in-failed', reason: 'invalid-credentials' });
    });

    it('case: answers 504 when it loses the connection', async () => {
      const h = await buildLoginApp(connectionReset);
      await expectLost504(await h.app.inject({ method: 'POST', url: '/login' }));
      expect(h.verify.calls).toBe(1);
    });

    it.each([
      ['an error with its own 409 status', conflictingError()],
      ['an unrecognised error', new Error('constraint broken')],
    ])('case %#: keeps %s', async (_name, fault) => {
      const h = await buildLoginApp(() => fault);
      await expect(h.auth.verifyCredentials({ identifier: 'a', secret: 'b' })).rejects.toBe(fault);
    });
  });

  describe('pass-through to the caller, unchanged', () => {
    // Called directly on each service: an error that carries its own answer,
    // and one that is not recognised, reach the caller as the same reference.
    const SHAPES: ReadonlyArray<readonly [string, () => Error]> = [
      ['an error with its own 409 status', () => conflictingError()],
      ['an unrecognised error', () => new Error('constraint broken')],
    ];

    it.each(SHAPES)('case %#: the refresh-token store keeps %s', async (_name, makeFault) => {
      const h = await buildRefreshApp();
      const token = (await h.service.issue(USER)).refreshToken;
      const fault = makeFault();
      h.store.arm('get', 1, () => fault);
      await expect(h.service.refresh(token)).rejects.toBe(fault);
    });

    it.each(SHAPES)(
      'case %#: the access-token revocation store keeps %s',
      async (_name, makeFault) => {
        const h = await buildRefreshApp();
        const token = (await h.service.issue(USER)).refreshToken;
        const fault = makeFault();
        h.revocation.arm('revoke', 1, () => fault);
        await expect(h.service.revoke(token)).rejects.toBe(fault);
      },
    );

    it.each(SHAPES)('case %#: the passkey store keeps %s', async (_name, makeFault) => {
      const fault = makeFault();
      const store = new OutagePasskeyStore();
      store.arm('listByPrincipal', 1, () => fault);
      const harness = createCeremoniesHarness({ passkeys: { store } });
      await expect(harness.ceremonies.registrationOptions(harness.ctx)).rejects.toBe(fault);
    });

    it.each(SHAPES)('case %#: the account directory keeps %s', async (_name, makeFault) => {
      const fault = makeFault();
      const directory = new OutageDirectory(aliceDirectory());
      directory.arm('findById', 1, () => fault);
      const account: AccountApp = await buildAccountApp({ accounts: { directory } });
      track(account);
      const flows = account.app.services.get<IAccountFlows>(CAPABILITIES.ACCOUNT_FLOWS);
      await expect(flows.sendEmailVerification('alice')).rejects.toBe(fault);
    });

    it.each(SHAPES)('case %#: the quota store keeps %s', async (_name, makeFault) => {
      const fault = makeFault();
      const store = new OutageQuotaStore();
      store.arm('reserve', 1, () => fault);
      const quota = createQuota({
        name: 'outage',
        store,
        limit: 10,
        window: 'utc-day',
        runtime: createRuntimeServices(),
      });
      await expect(quota.reserve('k', 1)).rejects.toBe(fault);
    });

    it.each(SHAPES)('case %#: the rate-limit store keeps %s', async (_name, makeFault) => {
      const fault = makeFault();
      const store = new OutageRateLimitStore();
      store.arm('increment', 1, () => fault);
      const limiter = rateLimitMiddleware({ windowMs: 60_000, max: 5, store });
      const { ctx } = createContext(createFakeRuntime());
      await expect(limiter(ctx, async (): Promise<void> => {})).rejects.toBe(fault);
    });
  });
});
