import {
  createApplication,
  type IKernelApplication,
  type KernelDiagnosticsOptions,
} from '@setu-ts/kernel';
import type { GuardedFetch, IPlugin } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ConfigPlugin } from '@setu-ts/config-plugin';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { ColumnPerTenant } from '@setu-ts/multi-tenancy-plugin';
import {
  createDatabaseInboxStore,
  createDatabaseOutboxStore,
  createDatabaseTenantDataStore,
  DatabasePlugin,
} from '@setu-ts/database-plugin';
import type { MemoryAdapter } from '@setu-ts/database-plugin';
import { SecretsPlugin } from '@setu-ts/secrets-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import { WebhooksFetchPlugin } from './src/plugins/webhooks-fetch.plugin.ts';
import { ENDPOINT_FIELD_ENCRYPTION, WEBHOOKS_CONFIG } from './src/modules/config.ts';
import { INGRESS_HANDLERS } from './src/ingress/index.ts';
import { MODULES, registerModules } from './src/modules/index.ts';
import { DeliveriesProcessorIngress } from './src/modules/deliveries/deliveries.processor.ts';

/** The request header that names the tenant. */
export const TENANT_HEADER = 'x-tenant-id';

/** The receiver path: the one route with no tenant and no signature schema. */
export const RECEIVER_PATH = '/receiver';

/** The tenant column every partitioned entity carries. */
const TENANT_COLUMN = 'tenantId';

/**
 * The application's plugins. `createApp` composes them unchanged; the tests
 * hand in their own memory adapter (so the raw rows are readable), guarded
 * fetch (so the network is not the subject), or queue (so a test can run the
 * delivery job synchronously on add) — everything else is exactly what
 * production runs.
 *
 * @param options - An adapter, a guarded fetch, or a queue to compose instead
 * @returns The plugin list for `createApplication({ plugins })`
 */
export function createPlugins(
  options: {
    readonly adapter?: MemoryAdapter;
    readonly fetch?: GuardedFetch;
    readonly queue?: IPlugin;
    readonly idempotency?: IPlugin;
  } = {},
): readonly IPlugin[] {
  return [
    // 1 MiB per request body: webhook payloads are small, and the public
    // /receiver must not buffer an unbounded body before verifying anything.
    RuntimePlugin({ maxBodyBytes: 1_048_576 }),
    // WEBHOOKS_TRUSTED_ORIGINS, WEBHOOKS_DELIVERY_RETENTION_DAYS and
    // WEBHOOKS_RECEIVER_SECRET are validated here, at startup.
    ConfigPlugin({ envFilePath: '.env', envFileOptional: true, sections: [WEBHOOKS_CONFIG] }),
    LoggerPlugin({ requestLogging: true, transport: 'pino' }),
    ValidationPlugin({ errorFormat: 'rfc9457' }),
    // The receiver has no tenant: a webhook POST carries a signature, not
    // an identity. Every other route resolves its tenant from the header.
    MultiTenancyPlugin({
      resolver: 'header',
      header: { name: TENANT_HEADER },
      required: true,
      database: new ColumnPerTenant(TENANT_COLUMN),
      dataStore: createDatabaseTenantDataStore(),
      exclude: [RECEIVER_PATH],
    }),
    // The endpoint secrets (`secret`, `previousSecret`) are held as secrets
    // and become the field-encryption keyring. The key itself is read from
    // the environment (`WEBHOOKS_FIELD_KEY`); `.env.example` carries a
    // development value, real deployments inject their own.
    SecretsPlugin({
      fieldKeys: { current: 'v1', keys: { v1: 'WEBHOOKS_FIELD_KEY' } },
    }),
    // Builds the ONE guarded fetch every delivery POSTs through, from
    // WEBHOOKS_TRUSTED_ORIGINS; refuses to start without the factory.
    WebhooksFetchPlugin({ ...(options.fetch === undefined ? {} : { fetch: options.fetch }) }),
    // In-memory backends, so the example runs anywhere; the module code
    // does not change on a real database. Endpoint secrets are stored as
    // AES-256-GCM ciphertext, keyed through the SecretsPlugin keyring.
    ...(options.adapter === undefined
      ? [DatabasePlugin({ type: 'memory', encryption: ENDPOINT_FIELD_ENCRYPTION })]
      : [
          DatabasePlugin({
            type: 'custom',
            adapter: options.adapter,
            encryption: ENDPOINT_FIELD_ENCRYPTION,
          }),
        ]),
    // The order change travels through the outbox; the fan-out consumes it
    // through the inbox. The routes call `outbox.dispatch()` after each
    // commit, so no relay interval is configured. The fan-out subscription is
    // a decorated ingress (`src/ingress/webhook-fanout.ingress.ts`), not a
    // `subscriptions` entry here.
    MessagingPlugin({
      outbox: { store: createDatabaseOutboxStore() },
      inbox: { store: createDatabaseInboxStore() },
    }),
    // The hourly retention sweep is a decorated ingress
    // (`src/ingress/retention-sweep.ingress.ts`), not a `jobs` entry here.
    SchedulerPlugin(),
    // Tier C for the receiver's receipt: the claim, the receipt and the
    // idempotency record commit in ONE transaction keyed on the verified
    // webhook id, so concurrent copies of one message de-duplicate whatever
    // the store's latency. The purge is scheduled — SchedulerPlugin is above.
    ...(options.idempotency === undefined
      ? [IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore() } })]
      : [options.idempotency]),
    // The delivery queue processor is a decorated ingress
    // (`src/modules/deliveries/deliveries.processor.ts`), listed below only
    // when this real QueuePlugin runs the job; a test's own queue runs it on
    // add, so it needs no processor.
    ...(options.queue === undefined ? [QueuePlugin()] : [options.queue]),
    // The class-based registrations: the four route controllers through their
    // `@Module` declarations, and the non-HTTP ingress (the fan-out
    // subscription, the retention sweep, and — only with the real queue — the
    // delivery processor).
    DecoratorPlugin({
      modules: [...MODULES],
      ingress:
        options.queue === undefined
          ? [...INGRESS_HANDLERS, DeliveriesProcessorIngress]
          : [...INGRESS_HANDLERS],
    }),
  ];
}

/**
 * Builds the application.
 *
 * `setu` imports this factory to discover plugin-contributed CLI commands, so
 * it must NOT start the server — `main.ts` owns that.
 *
 * @param _env - The discovery environment `setu commands` passes positionally
 *   on every target; accepted and unused, because this example reads
 *   configuration from the process environment.
 * @param devtool - The development-only composition, supplied only by a
 *   development entry; `main.ts` never passes it.
 * @returns The configured, unstarted application
 */
export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
): IKernelApplication {
  const app = createApplication({
    plugins: [...createPlugins(), ...(devtool?.plugins ?? [])],
    ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}),
  });

  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });
  registerModules(app.router, app.services);

  return app;
}
