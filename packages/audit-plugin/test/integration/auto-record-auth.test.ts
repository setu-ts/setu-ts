/**
 * Automatic recording of authentication events through a REAL kernel
 * app: `RuntimePlugin`, `SessionPlugin`, `AuthPlugin({ signIn })` and
 * `AuditPlugin({ storage: 'database', options: { client }, record: {
 * authentication: true } })`, where the client writes rows into an in-memory
 * array and a sibling `DatabaseAuditStorage` reads them back through
 * `query()`. The auth and session plugins are the REAL packages: the test
 * proves the two plugins meet through `CAPABILITIES.AUTH_EVENTS` the way an
 * application composes them, not through a stand-in.
 *
 * A password sign-in, an OAuth callback refusal, a refused password and a
 * sign-out each leave one audit row carrying the action, result, user id and
 * method metadata the event carries; the failure rows carry no user id and
 * never the submitted state, code, identifier or secret (O8); keyed integrity
 * signs the recorded entries so the read-back trail verifies; a configured
 * recording without an auth plugin refuses to start with
 * `AuditRecordingUnavailableError`; a rejecting audit sink leaves the sign-in
 * unchanged and warns once, message only — and a throwing warn reporter does
 * not abort the listener either; redaction applies to the recorded metadata
 * exactly as for `log()`; and a present-but-not-`true` `record.authentication`
 * refuses with a `TypeError` when the factory is called.
 *
 * The integrity test drives only the AWAITED emission paths (sign-in, callback
 * refusal): the sign-out emission is detached by contract (`signOut` is
 * synchronous), so a signed sign-out row could land after the response — the
 * signing itself is per-`log()` and one signed entry proves it.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { AuthPlugin } from '@setu-ts/auth-plugin';
import type { OAuth2Provider } from '@setu-ts/auth-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  ILogger,
  IPlugin,
  IPrincipal,
  LogMetadata,
  LogLevel,
  RedactionPolicy,
} from '@setu-ts/common';
import {
  AuditPlugin,
  AuditRecordingUnavailableError,
  DatabaseAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';
import type { AuditIntegrityOptions, IAuditDbClient } from '../../src/index.ts';
import {
  AUTHENTICATION_RECORD_WARNING,
  authenticationAction,
} from '../../src/recording/auto-record.ts';

/** Session secret (≥32 characters), as the session plugin requires. */
const SESSION_SECRET = 'audit-auth-session-secret-at-least-32-characters';
/** An integrity key (≥32 bytes). */
const INTEGRITY_SECRET = 'recording-secret-that-is-at-least-32-bytes';
const KEYS: AuditIntegrityOptions['keys'] = { k1: INTEGRITY_SECRET };
/** Base URL for `app.fetch` requests (no socket). */
const BASE = 'http://localhost';

/** One line the recording logger received. */
interface LogRecord {
  readonly level: LogLevel;
  readonly message: string;
}

/** A minimal `ILogger` recording every line, for the warn assertions. */
function recordingLogger(records: LogRecord[]): ILogger {
  const at =
    (level: LogLevel) =>
    (message: string, _metadata?: LogMetadata): void => {
      records.push({ level, message });
    };
  const logger: ILogger = {
    level: 'trace',
    fatal: at('fatal'),
    error: at('error'),
    warn: at('warn'),
    info: at('info'),
    debug: at('debug'),
    trace: at('trace'),
    child: () => logger,
  };
  return logger;
}

/** A logger whose `warn` throws: the listener must survive it. */
function warnThrowingLogger(records: LogRecord[]): ILogger {
  return {
    ...recordingLogger(records),
    warn: () => {
      throw new Error('logger down');
    },
  };
}

interface Harness {
  readonly app: IKernelApplication;
  /** Every row the plugin wrote, in insertion order. */
  readonly rows: Record<string, unknown>[];
  /** A sibling storage over the SAME client: the read-back path under test. */
  readonly audit: DatabaseAuditStorage;
  /** Every line the recording logger received. */
  readonly records: LogRecord[];
}

interface HarnessOptions {
  /** Every audit-row write rejects: the sink is down. */
  readonly insertFails?: boolean;
  /** Extra plugins registered before AuthPlugin. */
  readonly plugins?: readonly IPlugin[];
  /**
   * Extra plugins registered after AuditPlugin: their `onShutdown` hooks run
   * BEFORE AuthPlugin's (shutdown hooks run newest-first).
   */
  readonly pluginsAfter?: readonly IPlugin[];
  /** Every audit-row write waits for this gate: a slow audit sink. */
  readonly insertGate?: Promise<void>;
  /** The password-login handler waits for this gate BEFORE signing in. */
  readonly loginGate?: Promise<void>;
  readonly warnThrows?: boolean;
  readonly redaction?: RedactionPolicy;
  readonly integrity?: AuditIntegrityOptions;
  /**
   * The application's local verify callback: a refused password
   * when it returns `null`, which `verifyCredentials` reports itself.
   */
  readonly localVerify?: (identifier: string, secret: string) => Promise<IPrincipal | null>;
}

/**
 * Starts the real app and hands back its rows, a sibling audit storage whose
 * `query()` reads them, and the recording logger's lines.
 */
async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const rows: Record<string, unknown>[] = [];
  // The client stores the flat rows `toAuditRow` produced and filters the
  // sibling storage's equality criteria exactly as a real database would.
  const client: IAuditDbClient = {
    insert: (_table, row) => {
      if (options.insertFails === true) {
        return Promise.reject(new Error('audit sink is down'));
      }
      const write = async (): Promise<void> => {
        if (options.insertGate !== undefined) {
          await options.insertGate;
          // A slow sink: the write lands one macrotask after the gate, so a
          // stop that does not WAIT for the row resolves before it lands.
          await new Promise((resolve) => {
            globalThis.setTimeout(resolve, 10);
          });
        }
        rows.push(row);
      };
      return write();
    },
    select: (_table, criteria) =>
      criteria === undefined
        ? Promise.resolve([...rows])
        : Promise.resolve(
            rows.filter((row) =>
              Object.entries(criteria).every(([key, value]) => row[key] === value),
            ),
          ),
  };
  const records: LogRecord[] = [];
  const logger =
    options.warnThrows === true ? warnThrowingLogger(records) : recordingLogger(records);
  // The one OAuth 2.0 provider: its callback route gives the refusal the test
  // drives, and the refusal is decided before any HTTP call, so no HTTP seam
  // is needed.
  const provider: OAuth2Provider = {
    kind: 'oauth2',
    name: 'gh',
    clientId: 'setu-app',
    authorizationEndpoint: 'https://gh.test/login/oauth/authorize',
    tokenEndpoint: 'https://gh.test/login/oauth/access_token',
    userinfoEndpoint: 'https://gh.test/user',
    redirectUri: `${BASE}/auth/gh/callback`,
    toPrincipal: (claims) => ({ id: `gh:${String(claims.id)}`, roles: ['user'] }),
  };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      SessionPlugin({ secret: SESSION_SECRET }),
      ...(options.plugins ?? []),
      AuthPlugin({
        signIn: { providers: [provider] },
        ...(options.localVerify === undefined ? {} : { local: { verify: options.localVerify } }),
      }),
      AuditPlugin({
        storage: 'database',
        options: { client },
        ...(options.redaction === undefined ? {} : { redaction: options.redaction }),
        ...(options.integrity === undefined ? {} : { integrity: options.integrity }),
        record: { authentication: true },
      }),
      ...(options.pluginsAfter ?? []),
    ],
  });
  app.services.register(CAPABILITIES.LOGGER, logger);
  // A password login through the one contract every sign-in method writes.
  app.router.post('/password-login', async (ctx) => {
    if (options.loginGate !== undefined) await options.loginGate;
    const auth = ctx.services.get(CAPABILITIES.AUTH_SESSION);
    await auth.signIn(ctx, { id: 'alice', roles: ['user'] }, { methods: ['pwd'] });
    return ctx.response.json({ ok: true });
  });
  // A tenant-resolved login: the request carries a resolved
  // tenant, which the event — and its audit row — keep in their metadata.
  app.router.post('/tenant-login', async (ctx) => {
    (ctx.request as { tenant?: { id: string } }).tenant = { id: 'acme' };
    const auth = ctx.services.get(CAPABILITIES.AUTH_SESSION);
    await auth.signIn(ctx, { id: 'alice', roles: ['user'] }, { methods: ['pwd'] });
    return ctx.response.json({ ok: true });
  });
  // The login handler's refusal path: verifyCredentials reports a
  // refused password itself, so the test drives the refusal through the real
  // service. The marked identifier and secret assert O8 on the row.
  app.router.post('/password-refused', async (ctx) => {
    const auth = ctx.services.get(CAPABILITIES.AUTH);
    const principal = await auth.verifyCredentials(
      { identifier: 'SECRET-ID-alice', secret: 'SECRET-PW-hunter2' },
      ctx.request,
    );
    return ctx.response.json({ ok: principal !== null });
  });
  await app.start();
  return { app, rows, audit: new DatabaseAuditStorage({ client }), records };
}

/** A single-cookie jar tracking the session cookie across `app.fetch` calls. */
class CookieJar {
  cookie: string | undefined;

  /** Records the response's `Set-Cookie`, clearing on an expiring one. */
  update(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';')[0];
      this.cookie = /max-age=0/i.test(header) || pair.endsWith('=') ? undefined : pair;
    }
  }

  /** Sends a request with the jar's cookie and records the answer. */
  async fetch(app: IKernelApplication, path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookie !== undefined) {
      headers.set('cookie', this.cookie);
    }
    const response = await app.fetch(
      new Request(`${BASE}${path}`, { ...init, headers, redirect: 'manual' }),
    );
    this.update(response);
    return response;
  }
}

describe('AuditPlugin record.authentication — real kernel app', () => {
  it('records a password sign-in, an OAuth refusal and a sign-out as audit rows', async () => {
    const harness = await startHarness();
    try {
      const jar = new CookieJar();
      const login = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
      expect(login.status).toBe(200);
      // An OAuth callback that does not belong to an attempt this server
      // started: refused with a fixed code, and recorded as a failure. The
      // submitted state and code are marked so O8 — no submission ever
      // reaches an event or its audit row — is asserted on the read-back.
      const refusal = await jar.fetch(
        harness.app,
        '/auth/gh/callback?state=SECRET-STATE&code=SECRET-CODE',
      );
      expect(refusal.status).toBe(401);
      const logout = await jar.fetch(harness.app, '/auth/logout', { method: 'POST' });
      expect(logout.status).toBe(302);

      // The sign-out emission is detached, so the last row can land after
      // the logout response: wait for all three.
      let entries = await harness.audit.query({ resource: 'session' });
      await vi.waitFor(async () => {
        entries = await harness.audit.query({ resource: 'session' });
        expect(entries).toHaveLength(3);
      });
      expect(entries.map((entry) => entry.action)).toEqual([
        'sign-in',
        'sign-in-failed',
        'sign-out',
      ]);
      expect(entries.map((entry) => entry.result)).toEqual(['success', 'failure', 'success']);
      // When it happened, beside the entry's own time of recording.
      const occurred = entries.map((entry) => Number(entry.metadata?.['occurredAt']));
      expect([...occurred].sort((a, b) => a - b)).toEqual(occurred);
      for (const [i, entry] of entries.entries()) {
        expect(occurred[i]).toBeGreaterThan(0);
        expect(occurred[i]).toBeLessThanOrEqual(new Date(entry.timestamp).getTime());
      }
      expect(entries[0]).toMatchObject({
        action: 'sign-in',
        resource: 'session',
        result: 'success',
        userId: 'alice',
        metadata: { method: 'password' },
      });
      expect(entries[1]).toMatchObject({
        action: 'sign-in-failed',
        resource: 'session',
        result: 'failure',
        metadata: { method: 'oauth', reason: 'state-invalid' },
      });
      // The server knew no identity independently of the submission, so the
      // failure row carries no user id — and never the submitted values.
      expect(entries[1]?.userId).toBeUndefined();
      const failure = JSON.stringify(entries[1]);
      expect(failure).not.toContain('SECRET-STATE');
      expect(failure).not.toContain('SECRET-CODE');
      expect(entries[2]).toMatchObject({
        action: 'sign-out',
        resource: 'session',
        result: 'success',
        userId: 'alice',
        metadata: { method: 'password' },
      });
    } finally {
      await harness.app.stop();
    }
  });

  it('a tenant-resolved sign-in row carries metadata.tenantId, and a row without one has none', async () => {
    const harness = await startHarness();
    try {
      const jar = new CookieJar();
      const tenantLogin = await jar.fetch(harness.app, '/tenant-login', { method: 'POST' });
      expect(tenantLogin.status).toBe(200);
      const plainLogin = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
      expect(plainLogin.status).toBe(200);

      let entries = await harness.audit.query({ resource: 'session' });
      await vi.waitFor(async () => {
        entries = await harness.audit.query({ resource: 'session' });
        expect(entries).toHaveLength(2);
      });
      // The resolved tenant rides the event — server-side knowledge — and
      // the audit row keeps it in its metadata.
      expect(entries[0]).toMatchObject({
        action: 'sign-in',
        userId: 'alice',
        metadata: { method: 'password', tenantId: 'acme' },
      });
      // A sign-in with no resolved tenant carries no tenantId key at all.
      expect(entries[1]).toMatchObject({
        action: 'sign-in',
        userId: 'alice',
        metadata: { method: 'password' },
      });
      expect(entries[1]?.metadata).not.toHaveProperty('tenantId');
    } finally {
      await harness.app.stop();
    }
  });

  it('a stop drains a slow audit write: the row is written before stop() resolves', async () => {
    const gate = Promise.withResolvers<void>();
    const harness = await startHarness({ insertGate: gate.promise });
    let stopped = false;
    try {
      const jar = new CookieJar();
      const login = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
      // The response answered while the row is still being written: the
      // delivery is detached from the sign-in.
      expect(login.status).toBe(200);
      await new Promise((resolve) => {
        globalThis.setTimeout(resolve, 10);
      });
      expect(harness.rows).toHaveLength(0);
      // The stop must wait for the in-flight delivery: no plugin's onClose
      // runs until the audit row landed.
      const stopping = harness.app.stop().then((): void => {
        stopped = true;
      });
      await new Promise((resolve) => {
        globalThis.setTimeout(resolve, 10);
      });
      expect(stopped).toBe(false);
      expect(harness.rows).toHaveLength(0);
      gate.resolve();
      await stopping;
      expect(stopped).toBe(true);
      expect(harness.rows).toHaveLength(1);
    } finally {
      if (!stopped) {
        gate.resolve();
        await harness.app.stop();
      }
    }
  });

  it('a stop waits, after the request drain, for an event a request emitted while stop was draining (onShutdown drain)', async () => {
    const insertGate = Promise.withResolvers<void>();
    const loginGate = Promise.withResolvers<void>();
    let rowsAtClose: number | undefined;
    // Registered BEFORE AuthPlugin: its onStopping hook runs after auth's
    // onStopping drain (newest-first), so that drain finds nothing pending,
    // and only then does the parked request sign in. Its onClose hook runs
    // before AuthPlugin's and AuditPlugin's (close hooks run in registration
    // order), so it counts the rows before the auth or audit close steps run.
    const releaseLogin: IPlugin = {
      name: 'test-login-release',
      version: '0.0.0',
      provides: [],
      register(ctx) {
        ctx.lifecycle.onStopping(() => loginGate.resolve());
        ctx.lifecycle.onClose(() => {
          rowsAtClose = harness.rows.length;
        });
      },
    };
    // Registered AFTER AuthPlugin: its onShutdown hook runs BEFORE auth's
    // onShutdown drain. It opens the insert gate, so the row lands in time
    // only if that later drain waits for it.
    const shutdownProbe: IPlugin = {
      name: 'test-shutdown-probe',
      version: '0.0.0',
      provides: [],
      register(ctx) {
        ctx.lifecycle.onShutdown(() => insertGate.resolve());
      },
    };
    const harness = await startHarness({
      insertGate: insertGate.promise,
      loginGate: loginGate.promise,
      plugins: [releaseLogin],
      pluginsAfter: [shutdownProbe],
    });
    try {
      const jar = new CookieJar();
      // The request parks BEFORE its sign-in: nothing has been emitted yet.
      const inFlight = jar.fetch(harness.app, '/password-login', { method: 'POST' });
      // stop(): the onStopping drain finds nothing, the login is released,
      // the request signs in and its row parks on the held insert gate while
      // the kernel drains requests. The gate opens only in onShutdown.
      await harness.app.stop();
      expect((await inFlight).status).toBe(200);
      // The onShutdown drain waited for the row before any onClose ran.
      expect(rowsAtClose).toBe(1);
      expect(harness.rows).toHaveLength(1);
    } finally {
      insertGate.resolve();
      loginGate.resolve();
    }
  });

  it('signs the recorded entries so the read-back trail verifies', async () => {
    const harness = await startHarness({ integrity: { keys: KEYS, current: 'k1' } });
    try {
      const jar = new CookieJar();
      await jar.fetch(harness.app, '/password-login', { method: 'POST' });
      await jar.fetch(harness.app, '/auth/gh/callback?state=SECRET-STATE');
      let entries = await harness.audit.query({ resource: 'session' });
      await vi.waitFor(async () => {
        entries = await harness.audit.query({ resource: 'session' });
        expect(entries).toHaveLength(2);
      });
      expect(entries.every((entry) => entry.integrity?.keyId === 'k1')).toBe(true);
      // Redaction and integrity apply exactly as for log(): the read-back
      // trail verifies after the row round trip.
      expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
    } finally {
      await harness.app.stop();
    }
  });

  it('refuses to start without an auth plugin registering CAPABILITIES.AUTH_EVENTS', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        AuditPlugin({
          storage: 'database',
          options: {
            client: {
              insert: () => Promise.resolve(),
              select: () => Promise.resolve([]),
            },
          },
          record: { authentication: true },
        }),
      ],
    });
    // ONE start attempt: a start that failed after registration is refused by
    // name on a second call, so the error is captured from the first.
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AuditRecordingUnavailableError);
    expect((error as Error).message).toBe(
      'audit record.authentication needs an auth plugin registering CAPABILITIES.AUTH_EVENTS',
    );
  });

  it('leaves the sign-in unchanged and warns once when the audit sink rejects', async () => {
    const harness = await startHarness({ insertFails: true });
    try {
      const jar = new CookieJar();
      const response = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
      // The sign-in is the application's, not the trail's: it completes.
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(harness.rows).toHaveLength(0);
      const warns = harness.records.filter((record) => record.level === 'warn');
      expect(warns).toHaveLength(1);
      expect(warns[0]?.message).toBe(AUTHENTICATION_RECORD_WARNING);
      // Message only: no user id (the entry may carry one), no storage
      // error text (the sink's own message may quote anything it touched).
      const serialized = JSON.stringify(harness.records);
      expect(serialized).not.toContain('alice');
      expect(serialized).not.toContain('audit sink is down');
    } finally {
      await harness.app.stop();
    }
  });

  it('survives a warn reporter that throws: the listener still resolves', async () => {
    const harness = await startHarness({ insertFails: true, warnThrows: true });
    try {
      const jar = new CookieJar();
      const response = await jar.fetch(harness.app, '/password-login', { method: 'POST' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(harness.rows).toHaveLength(0);
    } finally {
      await harness.app.stop();
    }
  });

  it('applies redaction to the recorded metadata', async () => {
    const harness = await startHarness({ redaction: { fields: { method: 'secret' } } });
    try {
      const jar = new CookieJar();
      await jar.fetch(harness.app, '/password-login', { method: 'POST' });
      let entries = await harness.audit.query({ resource: 'session' });
      await vi.waitFor(async () => {
        entries = await harness.audit.query({ resource: 'session' });
        expect(entries).toHaveLength(1);
      });
      // The method is redacted exactly as a listed field is for log(); the
      // user id is not a listed field and survives.
      expect(entries[0]?.metadata).toMatchObject({ method: '[Redacted]' });
      expect(entries[0]?.userId).toBe('alice');
    } finally {
      await harness.app.stop();
    }
  });

  it('records a refused password as a failure row carrying the reason and never the submission', async () => {
    // The most common failed sign-in an audit trail records: the app's
    // verify callback refuses, and verifyCredentials reports the refusal
    // itself — the plugin wiring (the source as the service's sink) is what
    // this proves end to end.
    const harness = await startHarness({ localVerify: () => Promise.resolve(null) });
    try {
      const response = await harness.app.fetch(
        new Request(`${BASE}/password-refused`, { method: 'POST' }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: false });

      let entries = await harness.audit.query({ resource: 'session' });
      await vi.waitFor(async () => {
        entries = await harness.audit.query({ resource: 'session' });
        expect(entries).toHaveLength(1);
      });
      expect(entries[0]).toMatchObject({
        action: 'sign-in-failed',
        resource: 'session',
        result: 'failure',
        metadata: { method: 'password', reason: 'invalid-credentials' },
      });
      // The server knew no identity independently of the submission: no user
      // id, and neither the marked identifier nor the secret appears anywhere
      // in the row (O8).
      expect(entries[0]?.userId).toBeUndefined();
      const row = JSON.stringify(entries[0]);
      expect(row).not.toContain('SECRET-ID-alice');
      expect(row).not.toContain('SECRET-PW-hunter2');
    } finally {
      await harness.app.stop();
    }
  });
});

describe('AuditPlugin record.authentication — factory-time validation', () => {
  it('declares the AUTH_EVENTS edge only with record.authentication', () => {
    expect(AuditPlugin().optionalDependencies).toEqual(['logger']);
    expect(
      AuditPlugin({ record: { dataChanges: { entities: ['orders'] } } }).optionalDependencies,
    ).toEqual(['logger', CAPABILITIES.DATA_CHANGES]);
    expect(AuditPlugin({ record: { authentication: true } }).optionalDependencies).toEqual([
      'logger',
      CAPABILITIES.AUTH_EVENTS,
    ]);
  });

  it('refuses a present-but-not-true record.authentication with TypeError', () => {
    // The declared type is `true`, so any other present value is a
    // JavaScript caller's mistake, refused when the factory is called.
    // @ts-expect-error — a JavaScript caller can pass any value.
    expect(() => AuditPlugin({ record: { authentication: 'yes' } })).toThrow(TypeError);
    // @ts-expect-error — a JavaScript caller can pass any value.
    expect(() => AuditPlugin({ record: { authentication: 1 } })).toThrow(TypeError);
    // `true` constructs.
    expect(AuditPlugin({ record: { authentication: true } }).name).toBe('audit-plugin');
  });

  it('maps an event type to the audit action vocabulary', () => {
    expect(authenticationAction('signed-in')).toBe('sign-in');
    expect(authenticationAction('sign-in-failed')).toBe('sign-in-failed');
    expect(authenticationAction('signed-out')).toBe('sign-out');
    // The exhaustiveness guard: a type outside the closed union is refused,
    // never mapped to a wrong action.
    // @ts-expect-error — the union is closed; a JavaScript caller can pass one.
    expect(() => authenticationAction('revoked')).toThrow(/Unknown authentication event type/);
  });
});
