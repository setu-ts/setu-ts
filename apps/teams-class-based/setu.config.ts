/**
 * The composition root of the team management example, in the class-based
 * style: the SAME composition as `apps/teams/setu.config.ts` plus
 * `DiPlugin()` and `DecoratorPlugin({ modules })`, so every route is a
 * `@Controller` method and every rule lives in an `@Injectable` service.
 *
 * `setu` imports this factory to discover plugin-contributed CLI commands, so
 * it must NOT start the server — `main.ts` owns that.
 *
 * The framework is composed unchanged: every team-management rule (the
 * escalation check, the owner rules, the single-use invitation tokens) is
 * APPLICATION code under `src/modules/` that the developer owns and changes.
 *
 * @module
 */
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { DiPlugin } from '@setu-ts/di-plugin';
import {
  createApplication,
  type IKernelApplication,
  type KernelDiagnosticsOptions,
} from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ConfigPlugin } from '@setu-ts/config-plugin';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createDatabaseGrantSource, createDatabaseRoleSource } from '@setu-ts/database-plugin';
import { AuthPlugin } from '@setu-ts/auth-plugin';
import { MailPlugin } from '@setu-ts/mail-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import type { MailInterceptor } from '@setu-ts/common';
import { TEAMS_CONFIG } from './src/modules/config.ts';
import { teamsAuditPlugin } from './src/audit/recording.ts';
import { CATALOGUE_ROLES } from './src/modules/catalogue.ts';
import { ROLE_GRANTS_ENTITY, TENANT_ROLES_ENTITY } from './src/modules/entities.ts';
import { MODULES, registerModules } from './src/modules/index.ts';
import { AccessModule } from './src/shared/access/access.module.ts';

/** The request header that names the workspace (the tenant). */
export const TENANT_HEADER = 'x-tenant-id';

/** The one route without tenant resolution: it names the new tenant in its body. */
export const BOOTSTRAP_PATH = '/workspaces';

/** Options `createApp` takes on top of the composition. */
export interface CreateAppOptions {
  /**
   * Mail interceptors the application supplies, run before every send. Tests
   * pass one to capture the invitation link without touching a mailbox.
   */
  readonly interceptors?: readonly MailInterceptor[];
}

/**
 * Builds the application.
 *
 * @param _env - The discovery environment `setu commands` passes positionally
 *   on every target; accepted and unused, because this example reads
 *   configuration from the process environment.
 * @param devtool - The development-only composition, supplied only by a
 *   development entry; `main.ts` never passes it.
 * @param options - App-supplied composition options (mail interceptors)
 * @returns The configured, unstarted application
 */
export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
  options: CreateAppOptions = {},
): IKernelApplication {
  const app = createApplication({
    plugins: [
      // 1 MiB per request body: the example's bodies are small JSON objects.
      RuntimePlugin({ maxBodyBytes: 1_048_576 }),
      // TEAMS_INVITE_TTL and TEAMS_PUBLIC_URL are validated here, at startup.
      // JWT_SECRET and SIGNING_SECRET are AuthPlugin's own: it reads them
      // from configuration, then the environment, and refuses to start when
      // either is shorter than 32 bytes or when the two are the same.
      ConfigPlugin({ envFilePath: '.env', envFileOptional: true, sections: [TEAMS_CONFIG] }),
      LoggerPlugin({ requestLogging: true, transport: 'pino' }),
      ValidationPlugin({ errorFormat: 'rfc9457' }),
      // Workspace = the request tenant. `POST /workspaces` is excluded: the
      // bootstrap path names the new tenant in its body.
      MultiTenancyPlugin({
        resolver: 'header',
        header: { name: TENANT_HEADER },
        required: true,
        exclude: [BOOTSTRAP_PATH],
      }),
      // In-memory backends, so the example runs anywhere; the module code
      // does not change on a real database. The grants and custom roles the
      // scoped RBAC sources read live in the SAME database the app writes.
      DatabasePlugin({ type: 'memory' }),
      AuthPlugin({
        jwt: {},
        signedValues: {},
        rbac: { roles: CATALOGUE_ROLES },
        scopedRbac: {
          sources: [
            {
              kind: 'custom',
              source: createDatabaseGrantSource({ entity: ROLE_GRANTS_ENTITY }),
            },
          ],
          customRoles: createDatabaseRoleSource({ entity: TENANT_ROLES_ENTITY }),
          // `timing` stays at its 'request' default: grants are resolved once
          // per request, so a revoked grant stops working on the NEXT request.
        },
      }),
      // The 'log' provider prints each message; the example needs nothing
      // more. Tests hand in an interceptor here to capture the invitation
      // link the service mails.
      MailPlugin({
        provider: 'log',
        defaults: { from: 'invitations@teams.example' },
        ...(options.interceptors === undefined ? {} : { interceptors: options.interceptors }),
      }),
      // Audit rows live in the same database, so a change and its entry
      // commit or roll back together: every write to a grant, a custom-role
      // row or an invitation is recorded attributed to its actor, with
      // the row's before state, and HMAC-stamped with TEAMS_AUDIT_KEY.
      // TEAMS_AUDIT_KEY is read from the environment here, and the audit
      // plugin validates it at FACTORY time — inside createApp(), before any
      // plugin registers: an unset or short key stops createApp() with the
      // plugin's RangeError ('AuditPlugin integrity key … is shorter than 32
      // bytes'), not a config error. The TEAMS_CONFIG section entry keeps the
      // key documented and validated for config readers at start(). Entries
      // (`main.ts`, `scripts/token.ts`) load `.env` into the environment
      // before composing; tests set it directly.
      teamsAuditPlugin(
        () => app.services.get<IDatabaseService>(CAPABILITIES.DATABASE),
        process.env['TEAMS_AUDIT_KEY'] ?? '',
      ),
      // The DI container the decorated controllers and services construct
      // through; it falls back to the service registry, so a class can
      // inject a framework capability such as CAPABILITIES.DATABASE.
      DiPlugin(),
      // Reads the decorator metadata of every module below and registers
      // their controllers and providers with the kernel. AccessModule (the
      // shared access services) lives under src/shared/, outside the CLI-owned
      // module list, so it is passed here, first.
      DecoratorPlugin({ modules: [AccessModule, ...MODULES] }),
      ...(devtool?.plugins ?? []),
    ],
    ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}),
  });

  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });

  // Registers each module's function controllers; this app's routes are all decorated.
  registerModules(app.router, app.services);

  return app;
}
