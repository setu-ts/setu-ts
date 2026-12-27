import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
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
import {
  AccountsStore,
  createPasswordVerifier,
  createSessionStampReader,
} from './src/modules/accounts/accounts.service.ts';
import {
  MailEventsLoggingPlugin,
  suppressionInterceptor,
} from './src/mail/suppression.interceptor.ts';
import { AUDIT_INTEGRITY, AUDIT_TABLE } from './src/audit/verify.ts';
import { databaseAuditClient } from './src/audit/client.ts';
import { MODULES, registerModules } from './src/modules/index.ts';

/** Where the sealed credentials file lives, from the app directory. */
const DEFAULT_CREDENTIALS_FILE = 'config/credentials.json';

/** The public origin the mailed links point at, unless `APP_URL` says otherwise. */
const DEFAULT_APP_URL = 'http://localhost:3000';

/** The remember-me lifetime: 30 days, in seconds. */
const REMEMBER_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** Default bound on the password routes: ten requests a minute per client address (IPv6 by /64 network). */
const DEFAULT_RATE_LIMIT = { max: 10, windowMs: 60_000 } as const;

/** Password routes left out of passive authentication so the limiter counts every caller by client address. */
const PASSWORD_ROUTES: readonly RegExp[] = [
  /^\/accounts\/sign-up\/?$/,
  /^\/accounts\/sign-in\/?$/,
  /^\/accounts\/forgot-password\/?$/,
  /^\/token\/?$/,
];

/** Bounds on the password routes, per client address (IPv6 by /64 network). */
export interface AccountsRateLimitOptions {
  /** Requests one client address may make per window (IPv6 by /64 network). Default 10. */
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
 * from the process environment.
 * @param options - Credentials file, mail sink and rate-limit overrides
 * @returns The configured, unstarted application
 */
export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  options: AccountsAppOptions = {},
): IKernelApplication {
  // Runtime services are a stateless facade over the platform globals, so a
  // standalone instance is safe while the application's own runtime does not
  // exist yet: the hasher and the mail link base read it here.
  const runtime = createRuntimeServices();
  const appUrl = (runtime.env['APP_URL'] ?? DEFAULT_APP_URL).replace(/\/$/, '');
  const rateLimit = rateLimitMiddleware({
    windowMs: options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT.windowMs,
    max: options.rateLimit?.max ?? DEFAULT_RATE_LIMIT.max,
    policyName: 'accounts-password',
  });

  // The app's own services, registered before start so the routes and the
  // auth callbacks resolve the same instances.
  const accounts = new AccountsStore();
  const hasher = new PasswordHasher(runtime);
  // One reader for cookie sessions, refresh tokens and account flows: a reset
  // bumps the account's version, which ends them all.
  const sessionStamp = createSessionStampReader(accounts);

  const credentialsFile = {
    path: options.credentialsFile?.path ?? DEFAULT_CREDENTIALS_FILE,
    ...(options.credentialsFile?.keyName === undefined
      ? {}
      : { keyName: options.credentialsFile.keyName }),
  };

  const app = createApplication({
    plugins: [
      RuntimePlugin({ maxBodyBytes: 1_048_576 }),
      // The credentials file is read here, at start, with SETU_CREDENTIALS_KEY:
      // JWT_SECRET, SIGNING_SECRET, SESSION_SECRET and AUDIT_SIGNING_KEY come
      // from it.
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
        middleware: { exclude: PASSWORD_ROUTES },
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
      // per entry that `GET /audit/verify` checks. The key is the named secret
      // AUDIT_SIGNING_KEY, resolved at start: a missing or short one refuses it.
      AuditPlugin({
        storage: 'database',
        options: {
          client: databaseAuditClient(() => app.services.get(CAPABILITIES.DATABASE)),
          table: AUDIT_TABLE,
        },
        record: { authentication: true },
        integrity: AUDIT_INTEGRITY,
      }),
      // Logs the mail lifecycle: sending, sent, cancelled (and failed).
      MailEventsLoggingPlugin(),
      // The decorated controllers: every route this example serves is declared
      // by a decorator on a class the modules list. Last, because the
      // controllers inject the capabilities the plugins above register.
      DecoratorPlugin({ modules: [...MODULES] }),
    ],
  });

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
  // Registers each module's function controllers; this app's routes are all decorated.
  registerModules(app.router, app.services);

  return app;
}
