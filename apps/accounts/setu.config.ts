import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPrincipal } from '@setu-ts/common';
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
  RefreshTokenService,
} from '@setu-ts/auth-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { AuditPlugin } from '@setu-ts/audit-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import {
  ACCOUNTS_DIRECTORY,
  ACCOUNTS_PASSWORD_HASHER,
  REFRESH_TOKENS,
} from './src/modules/accounts/accounts.tokens.ts';
import { AccountsStore } from './src/modules/accounts/accounts.service.ts';
import {
  MailEventsLoggingPlugin,
  suppressionInterceptor,
} from './src/mail/suppression.interceptor.ts';
import { AUDIT_INTEGRITY, AUDIT_TABLE } from './src/audit/verify.ts';
import { databaseAuditClient } from './src/audit/client.ts';
import { registerModules } from './src/modules/index.ts';

/** Where the sealed credentials file lives, from the app directory. */
const DEFAULT_CREDENTIALS_FILE = 'config/credentials.json';

/** The remember-me lifetime: 30 days, in seconds. */
const REMEMBER_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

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
 * @param options - Credentials file and mail sink overrides
 * @returns The configured, unstarted application
 */
export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  options: AccountsAppOptions = {},
): IKernelApplication {
  // The app's own services, registered before start so the routes and the
  // auth callbacks resolve the same instances.
  const accounts = new AccountsStore();
  // Runtime services are a stateless facade over the platform globals, so a
  // standalone instance is safe while the application's own runtime does not
  // exist yet. The hasher signs up and verifies through it.
  const hasher = new PasswordHasher(createRuntimeServices());
  // One reader for cookie sessions and account flows: a reset bumps the
  // account's version, which ends both.
  const sessionStamp = (principal: IPrincipal): string | null => accounts.stamp(principal.id);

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
        // Plain HTTP on localhost, so the cookie cannot be Secure-only.
        cookie: { secure: false },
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
        local: {
          verify: async (identifier: string, secret: string): Promise<IPrincipal | null> => {
            const record = await accounts.findByEmail(identifier);
            if (record === null || record.passwordHash === null) return null;
            const matches = await hasher.verify(record.passwordHash, secret);
            return matches ? { id: record.id, roles: ['user'] } : null;
          },
        },
        signIn: { providers: [], sessionStamp },
        accounts: {
          directory: accounts,
          passwordReset: {
            link: (token: string) =>
              `http://localhost:3000/reset-password?token=${encodeURIComponent(token)}`,
          },
          emailVerification: {
            link: (token: string) =>
              `http://localhost:3000/verify-email?token=${encodeURIComponent(token)}`,
          },
        },
      }),
      DatabasePlugin({ type: 'memory' }),
      // After the auth plugin: recording authentication subscribes to its
      // AUTH_EVENTS source. Rows go to the memory database, with a keyed MAC
      // per entry that `GET /audit/verify` checks.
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
    ],
  });

  app.services.register(ACCOUNTS_DIRECTORY, accounts);
  app.services.register(ACCOUNTS_PASSWORD_HASHER, hasher);
  // Built on first use: the JWT capability it needs is registered by the auth
  // plugin at start, after this composition runs.
  app.services.registerFactory(REFRESH_TOKENS, () => {
    const runtime = app.services.get(CAPABILITIES.RUNTIME);
    return new RefreshTokenService({
      jwt: app.services.get(CAPABILITIES.JWT),
      store: new MemoryRefreshTokenStore(runtime),
      runtime,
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
