import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPrincipal } from '@setu-ts/common';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { MailPlugin } from '@setu-ts/mail-plugin';
import type { OutgoingMail } from '@setu-ts/mail-plugin';
import { SecretsPlugin } from '@setu-ts/secrets-plugin';
import {
  AuthPlugin,
  MemoryRefreshTokenStore,
  PasswordHasher,
  rateLimitMiddleware,
  RefreshTokenService,
} from '@setu-ts/auth-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { AuditPlugin } from '@setu-ts/audit-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import {
  ACCOUNTS_DIRECTORY,
  ACCOUNTS_PASSWORD_HASHER,
  ACCOUNTS_RATE_LIMIT,
  REFRESH_TOKENS,
} from './src/modules/accounts/accounts.tokens.ts';
import { AccountsStore, createPasswordVerifier } from './src/modules/accounts/accounts.service.ts';
import {
  MailEventsLoggingPlugin,
  suppressionInterceptor,
} from './src/mail/suppression.interceptor.ts';
import { AUDIT_INTEGRITY_KEYS, AUDIT_KEY_ID, AUDIT_TABLE } from './src/audit/verify.ts';
import { databaseAuditClient } from './src/audit/client.ts';
import { registerModules } from './src/modules/index.ts';

/** Where the sealed credentials file lives, from the app directory. */
const DEFAULT_CREDENTIALS_FILE = 'config/credentials.json';

/** The public origin the mailed links point at, unless `APP_URL` says otherwise. */
const DEFAULT_APP_URL = 'http://localhost:3000';

/** The remember-me lifetime: 30 days, in seconds. */
const REMEMBER_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** The shortest audit integrity key `AuditPlugin` accepts, in UTF-8 bytes. */
const MIN_AUDIT_KEY_BYTES = 32;

/** Default bound on the password routes: ten requests a minute per caller. */
const DEFAULT_RATE_LIMIT = Object.freeze({ max: 10, windowMs: 60_000 });

/**
 * The audit key from the option or the environment, or `undefined` when it is
 * absent or too short for `AuditPlugin`.
 *
 * @param option - The key an embedding caller passed
 * @param env - `AUDIT_INTEGRITY_KEY` from the runtime environment
 * @returns The usable key, or `undefined`
 */
function auditKeyOf(option: string | undefined, env: string | undefined): string | undefined {
  const key = option ?? env;
  return key !== undefined && new TextEncoder().encode(key).byteLength >= MIN_AUDIT_KEY_BYTES
    ? key
    : undefined;
}

/**
 * The refusal for a missing or too-short audit key.
 *
 * @returns The error, thrown when the application starts
 */
function auditKeyError(): Error {
  return new Error(
    'AUDIT_INTEGRITY_KEY is missing or shorter than 32 bytes, so the audit trail ' +
      'cannot be signed. Run `npm run setup` to write one to .env, or set it in the environment.',
  );
}

/**
 * Refuses to start without a usable audit key.
 *
 * `AuditPlugin` takes its keys as a synchronous record when it is built, so a
 * missing key cannot be supplied later. It is checked in `onInit`, not when
 * the factory is called: `setu` composes this application to discover plugin
 * commands, with no configuration loaded, and a factory that throws there
 * disables every plugin command. `main.ts` still reports the refusal at start.
 *
 * @param option - The audit key an embedding caller passed, if any
 * @returns The guard plugin
 */
function AuditKeyGuardPlugin(option: string | undefined): IPlugin {
  return {
    name: 'audit-key-guard',
    version: '0.1.0',
    register(ctx) {
      ctx.lifecycle.onInit(() => {
        if (auditKeyOf(option, ctx.runtime.env['AUDIT_INTEGRITY_KEY']) === undefined) {
          throw auditKeyError();
        }
      });
    },
  };
}

/** Per-caller bounds on the password routes. */
export interface AccountsRateLimitOptions {
  /** Requests one caller may make per window. Default 10. */
  readonly max?: number;
  /** The window, in milliseconds. Default 60,000. */
  readonly windowMs?: number;
}

/** What an embedding caller may change, chiefly for the smoke check. */
export interface AccountsAppOptions {
  /**
   * The sealed credentials file and the environment variable holding its
   * key. Defaults to `config/credentials.json` and `SETU_CREDENTIALS_KEY`.
   */
  readonly credentialsFile?: {
    readonly path?: string;
    readonly keyName?: string;
  };
  /**
   * The audit integrity key. Omitted, it is read from `AUDIT_INTEGRITY_KEY`
   * in the environment, as `main.ts` does explicitly.
   */
  readonly auditIntegrityKey?: string;
  /** Receives every mail the log provider sends, for an in-process read-back. */
  readonly mailSink?: (message: OutgoingMail) => void;
  /**
   * Bounds the password routes' rate limiter. Defaults to ten requests a
   * minute; the smoke raises it so its own traffic stays under the limit.
   */
  readonly rateLimit?: AccountsRateLimitOptions;
}

/**
 * Builds the application.
 *
 * `setu` imports this factory to discover plugin-contributed CLI commands, so
 * it must NOT start the server — `main.ts` owns that.
 *
 * @param _env - The discovery environment `setu commands` passes positionally on
 * every target; accepted and unused, because a Node project reads configuration
 * from the process environment (`.env` is loaded below).
 * @param options - Credentials file, mail sink and rate-limit overrides
 * @returns The configured, unstarted application
 */
export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  options: AccountsAppOptions = {},
): IKernelApplication {
  // The CLI composes this app without loading .env; read it before anything
  // reads the environment.
  // Runtime services are a stateless facade over the platform globals, so a
  // standalone instance is safe while the application's own runtime does not
  // exist yet: the hasher and the mail link base read it here.
  const runtime = createRuntimeServices();
  const appUrl = (runtime.env['APP_URL'] ?? DEFAULT_APP_URL).replace(/\/$/, '');
  // The audit key is read from the environment here (or passed by an embedding
  // caller), because AuditPlugin takes its keys as a record when it is built.
  // A missing one is refused at start, not here: see AuditKeyGuardPlugin.
  const auditKey = auditKeyOf(options.auditIntegrityKey, runtime.env['AUDIT_INTEGRITY_KEY']);
  const auditIntegrityKeys: Record<string, string> =
    auditKey === undefined ? {} : { [AUDIT_KEY_ID]: auditKey };
  const rateLimit = rateLimitMiddleware({
    windowMs: options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT.windowMs,
    max: options.rateLimit?.max ?? DEFAULT_RATE_LIMIT.max,
    policyName: 'accounts-password',
  });

  // The app's own services, registered before start so the routes and the
  // auth callbacks resolve the same instances.
  const accounts = new AccountsStore();
  const hasher = new PasswordHasher(runtime);
  // One reader for cookie sessions and account flows: a reset bumps the
  // account's version, which ends both.
  const sessionStamp = (principal: IPrincipal): string | null => accounts.stamp(principal.id);

  const credentialsFile = {
    path: options.credentialsFile?.path ?? DEFAULT_CREDENTIALS_FILE,
    ...(options.credentialsFile?.keyName === undefined
      ? {}
      : { keyName: options.credentialsFile.keyName }),
  };

  // AuditPlugin validates this synchronously, so a missing or short key
  // refuses above, before an application exists.
  const app = createApplication({
    plugins: [
      RuntimePlugin({ maxBodyBytes: 1_048_576 }),
      // The credentials file is read here, at start, with SETU_CREDENTIALS_KEY:
      // JWT_SECRET, SIGNING_SECRET and SESSION_SECRET come from it.
      SecretsPlugin({
        provider: 'credentials-file',
        options: { credentialsFile },
      }),
      LoggerPlugin(),
      ValidationPlugin({ errorFormat: 'rfc9457' }),
      SessionPlugin({
        store: 'memory',
        maxAge: 7_200,
        rememberMaxAge: REMEMBER_MAX_AGE_SECONDS,
        // 'auto' follows the request protocol: Secure behind HTTPS, omitted on
        // plain-HTTP localhost.
        cookie: { secure: 'auto' },
      }),
      // The zero-dependency backend: it records mail instead of sending it.
      MailPlugin({
        provider: 'log',
        defaults: { from: 'no-reply@accounts.example' },
        ...(options.mailSink === undefined ? {} : { options: { sink: options.mailSink } }),
        interceptors: [suppressionInterceptor],
      }),
      AuthPlugin({
        // Secrets are resolved from the credentials file, not passed here.
        jwt: {},
        signedValues: {},
        local: { verify: createPasswordVerifier(hasher, accounts) },
        signIn: { providers: [], sessionStamp },
        accounts: {
          directory: accounts,
          passwordReset: {
            link: (token: string) => `${appUrl}/reset-password?token=${encodeURIComponent(token)}`,
          },
          emailVerification: {
            link: (token: string) => `${appUrl}/verify-email?token=${encodeURIComponent(token)}`,
          },
        },
      }),
      DatabasePlugin({ type: 'memory' }),
      // After the auth plugin: recording authentication subscribes to its
      // AUTH_EVENTS source. Rows go to the memory database, with a keyed MAC
      // per entry that `GET /audit/verify` checks. Without a usable key the
      // plugin is left out and the guard refuses at start instead.
      ...(auditKey === undefined
        ? [AuditKeyGuardPlugin(options.auditIntegrityKey)]
        : [
            AuditPlugin({
              storage: 'database',
              options: {
                client: databaseAuditClient(() => app.services.get(CAPABILITIES.DATABASE)),
                table: AUDIT_TABLE,
              },
              record: { authentication: true },
              integrity: { keys: auditIntegrityKeys, current: AUDIT_KEY_ID },
            }),
          ]),
      // Logs the mail lifecycle: sending, sent, cancelled (and failed).
      MailEventsLoggingPlugin(),
    ],
  });

  // The same record the plugin signs under, for GET /audit/verify.
  app.services.register(AUDIT_INTEGRITY_KEYS, auditIntegrityKeys);
  // The limiter the password routes share; registered before the routes are.
  app.services.register(ACCOUNTS_RATE_LIMIT, rateLimit);

  app.services.register(ACCOUNTS_DIRECTORY, accounts);
  app.services.register(ACCOUNTS_PASSWORD_HASHER, hasher);
  // Built on first use: the JWT capability it needs is registered by the auth
  // plugin at start, after this composition runs.
  app.services.registerFactory(REFRESH_TOKENS, () => {
    const requestRuntime = app.services.get(CAPABILITIES.RUNTIME);
    return new RefreshTokenService({
      jwt: app.services.get(CAPABILITIES.JWT),
      store: new MemoryRefreshTokenStore(requestRuntime),
      runtime: requestRuntime,
      // Re-reads the user at every refresh, so a deleted account refuses one.
      resolvePrincipal: (stored) => {
        const user = accounts.findUserById(stored.id);
        return Promise.resolve(user === undefined ? null : { id: user.id, roles: ['user'] });
      },
      // The same stamp the cookie sessions and account flows check: a reset
      // revokes the refresh family too.
      sessionStamp,
    });
  });

  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });
  registerModules(app.router, app.services);

  return app;
}
