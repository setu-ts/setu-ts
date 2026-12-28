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
import { HttpSecurityPlugin } from '@setu-ts/http-security-plugin';
import { HealthPlugin } from '@setu-ts/health-plugin';
import { MetricsPlugin } from '@setu-ts/metrics-plugin';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { StoragePlugin } from '@setu-ts/storage-plugin';
import { AuditPlugin } from '@setu-ts/audit-plugin';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import { databaseAuditClient } from './src/audit-db-client.ts';
import { GENERATED_PLUGINS } from './src/plugins/index.ts';
import { MODULES, registerModules } from './src/modules/index.ts';
import { RETENTION_CONFIG } from './src/modules/verifications/verifications.retention.ts';
import { VerificationsRetentionJob } from './src/modules/verifications/verifications.job.ts';

/**
 * Builds the application.
 *
 * `setu` imports this factory to discover plugin-contributed CLI commands, so
 * it must NOT start the server — `main.ts` owns that.
 *
 * @param _env - The discovery environment `setu commands` passes positionally on
 * every target; accepted and unused, because a socket project reads configuration
 * from the process environment.
 * @param devtool - The development-only composition, supplied only by a
 * development entry; `main.ts` never passes it.
 * @returns The configured, unstarted application
 */
export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin({ maxBodyBytes: 1_048_576 }),
      // RETENTION_DAYS, RETENTION_BATCH_SIZE and RETENTION_MAX_PER_RUN are
      // validated here, at startup.
      ConfigPlugin({ envFilePath: '.env', envFileOptional: true, sections: [RETENTION_CONFIG] }),
      LoggerPlugin({
        requestLogging: true,
        excludePaths: ['/live', '/ready', '/health', '/metrics'],
        transport: 'pino',
      }),
      ValidationPlugin({ errorFormat: 'rfc9457' }),
      HttpSecurityPlugin({ requestSize: { maxBodySize: 1_048_576 } }),
      HealthPlugin(),
      MetricsPlugin(),
      OpenApiPlugin({ errorSchema: 'rfc9457' }),
      // In-memory backends, so the example runs anywhere. The memory database
      // runs serializable transactions one at a time, in this process only;
      // on a real database the same code is protected by the database's own
      // serializable isolation. Swap in a real database and object store (the
      // README's "On a real database" says what the database needs; any
      // StoragePlugin provider serves, since the example uses only IStorage);
      // the module code does not change.
      DatabasePlugin({ type: 'memory' }),
      StoragePlugin(),
      // Audit rows live in the same database, so a hold change and its entry
      // commit or roll back together.
      AuditPlugin({
        storage: 'database',
        options: {
          client: databaseAuditClient(() =>
            app.services.get<IDatabaseService>(CAPABILITIES.DATABASE),
          ),
          table: 'audit_logs',
        },
      }),
      // One replica runs this as written. With several, give the scheduler a
      // shared lock so only one of them purges each night:
      //   SchedulerPlugin({ distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'data-retention:', url } })
      SchedulerPlugin(),
      // The generated plugins: the serializable check in src/plugins/ refuses to start unless the
      // database runs serializable transactions, which every hold change and
      // purge claim use (see the README).
      ...GENERATED_PLUGINS,
      DecoratorPlugin({ modules: [...MODULES], ingress: [VerificationsRetentionJob] }),
      ...(devtool?.plugins ?? []),
    ],
    ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}),
  });

  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });
  registerModules(app.router, app.services);

  return app;
}
