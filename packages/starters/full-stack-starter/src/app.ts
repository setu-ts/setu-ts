/**
 * @module
 */
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { optionChecks } from '@setu-ts/common';
import type { IPlugin, RuntimePlatform } from '@setu-ts/common';
import { errorHandler } from '@setu-ts/exceptions';
import { detectRuntime } from '@setu-ts/runtime';
// Import microservice-starter via bare specifier to enable cross-tier composition
import { buildMicroservicePlugins } from '@setu-ts/microservice-starter';
import type { StarterComposition } from '@setu-ts/microservice-starter';
import type { FullStackStarterOptions } from './options.ts';
import { CachePlugin } from '@setu-ts/cache-plugin';
import { EventsPlugin } from '@setu-ts/events-plugin';
import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { AuditPlugin } from '@setu-ts/audit-plugin';
import { SecretsPlugin } from '@setu-ts/secrets-plugin';
import { StoragePlugin } from '@setu-ts/storage-plugin';
import { MailPlugin } from '@setu-ts/mail-plugin';
import { FeatureFlagsPlugin } from '@setu-ts/feature-flags-plugin';
import { NotificationPlugin } from '@setu-ts/notification-plugin';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { ReactRouterPlugin } from '@setu-ts/react-router-plugin';
import { StaticPlugin } from '@setu-ts/static-plugin';
import { LocalizationPlugin } from '@setu-ts/localization-plugin';
import { RequestLocalizerPlugin } from './request-localizer-plugin.ts';

const checks = optionChecks('full-stack-starter');

/**
 * OpenApiPlugin's own default `excludeOwners`. Restated here because the
 * starter must ADD to the defaults, and supplying any list replaces them; the
 * integration test proves the composed list still keeps health and metrics
 * routes out of the document.
 */
const OPENAPI_DEFAULT_EXCLUDED_OWNERS: readonly string[] = ['health-plugin', 'metrics-plugin'];

/** Route owners a full-stack document never lists: page catch-all and assets. */
const FULL_STACK_EXCLUDED_OWNERS: readonly string[] = ['react-router-plugin'];

/** Exact paths a full-stack document never lists: the generated `dev.ts` Vite proxy. */
const FULL_STACK_EXCLUDED_PATHS: readonly string[] = ['/__vite/*'];

/**
 * Adds the full-stack OpenAPI exclusions (M130 §3.9) to the application's own:
 * the React Router plugin's page and asset routes, and the dev-only Vite proxy.
 * Application lists are merged, never replaced; an application that omits
 * `excludeOwners` keeps OpenApiPlugin's defaults.
 *
 * @internal
 * @param openapi - The application's OpenAPI options, if any.
 * @returns The options handed to the REST tier's OpenApiPlugin, or `false` as given.
 */
export function fullStackOpenApiOptions(
  openapi: FullStackStarterOptions['openapi'],
): NonNullable<FullStackStarterOptions['openapi']> {
  if (openapi === false) return false;
  const owners = new Set([
    ...(openapi?.excludeOwners ?? OPENAPI_DEFAULT_EXCLUDED_OWNERS),
    ...FULL_STACK_EXCLUDED_OWNERS,
  ]);
  const paths = new Set([...(openapi?.exclude ?? []), ...FULL_STACK_EXCLUDED_PATHS]);
  return { ...openapi, excludeOwners: [...owners], exclude: [...paths] };
}

/**
 * Keeps same-origin form submissions usable when React Router is enabled.
 * Explicit policies and disabled headers retain their application-owned values.
 * @param options - Full-stack options shared by both composition entry points
 * @returns HTTP security options with a same-origin default when needed
 * @internal
 */
export function fullStackHttpSecurityOptions(
  options: FullStackStarterOptions,
): FullStackStarterOptions['httpSecurity'] {
  const security = options.httpSecurity;
  if (
    options.reactRouter === undefined ||
    security?.headers?.enabled === false ||
    security?.headers?.referrerPolicy !== undefined
  )
    return security;
  return { ...security, headers: { ...security?.headers, referrerPolicy: 'same-origin' } };
}

/**
 * Builds the canonical full-stack plugin set. Composes from {@linkcode buildMicroservicePlugins}
 * and appends the full-stack plugins (cache, events, cqrs, scheduler, audit, secrets, storage, mail).
 * On Cloudflare Workers the scheduler is left out unless `options.scheduler` is given (see
 * {@linkcode composeFullStackPlugins}). The list is exported for advanced custom composition.
 *
 * @param options - Optional per-plugin configuration arms.
 * @param composition - How the caller composes the list (see {@linkcode StarterComposition}).
 * @returns Array of {@linkcode IPlugin} instances in registration order.
 */
export function buildFullStackPlugins(
  options: FullStackStarterOptions = {},
  composition: StarterComposition = {},
): IPlugin[] {
  // An explicit `runtime.platform` wins, as it does for RuntimePlugin itself.
  const checked = checks.object('options', options) ?? {};
  return composeFullStackPlugins(
    checked,
    checked.runtime?.platform ?? detectRuntime(),
    composition,
  );
}

/**
 * Builds the full-stack plugin set for an already-detected platform. Internal:
 * the starter's `RuntimePlugin()` detects the platform the same way, so the two
 * agree; taking it as a parameter is what lets a test reach the Workers branch.
 *
 * On Cloudflare Workers the scheduler is left out unless `options.scheduler` is
 * given: `SchedulerPlugin` refuses that platform at `register()`, because its
 * timers do not survive isolate eviction. Workers schedules through Cron
 * Triggers (`cloudflare-plugin`'s `WorkersCron`). An explicit `scheduler` arm is
 * still registered there, so the plugin's own error names that remedy.
 *
 * @param options - Optional per-plugin configuration arms.
 * @param platform - The platform the application runs on.
 * @param composition - How the caller composes the list (see {@linkcode StarterComposition}).
 * @returns Array of {@linkcode IPlugin} instances in registration order.
 */
export function composeFullStackPlugins(
  options: FullStackStarterOptions,
  platform: RuntimePlatform,
  composition: StarterComposition = {},
): IPlugin[] {
  const httpSecurity = fullStackHttpSecurityOptions(options);
  // The lower tiers refuse a name they do not know, so they get only their own.
  const {
    cache,
    events,
    cqrs,
    scheduler: schedulerOptions,
    audit,
    secrets,
    storage,
    mail,
    featureFlags,
    notifications,
    multiTenancy,
    reactRouter,
    static: staticFiles,
    localization,
    ...rest
  } = options;
  const scheduler =
    platform === 'cloudflare-workers' && schedulerOptions === undefined
      ? []
      : [SchedulerPlugin(schedulerOptions)];
  // Start with the microservice base set
  const plugins: IPlugin[] = [
    ...buildMicroservicePlugins(
      {
        ...rest,
        ...(httpSecurity === undefined ? {} : { httpSecurity }),
        openapi: fullStackOpenApiOptions(options.openapi),
      },
      composition,
    ),
    // Full-stack always-on additions (all have sensible defaults)
    CachePlugin(cache),
    EventsPlugin(events),
    CqrsPlugin(cqrs),
    ...scheduler,
    AuditPlugin(audit),
    SecretsPlugin(secrets),
    StoragePlugin(storage),
    MailPlugin(mail),
    // Gated arms — only registered when explicitly provided
    ...(featureFlags ? [FeatureFlagsPlugin(featureFlags)] : []),
    ...(notifications ? [NotificationPlugin(notifications)] : []),
    ...(multiTenancy ? [MultiTenancyPlugin(multiTenancy)] : []),
    ...(reactRouter ? [ReactRouterPlugin(reactRouter)] : []),
    ...(staticFiles ? [StaticPlugin(staticFiles)] : []),
    ...(localization ? [LocalizationPlugin(localization), RequestLocalizerPlugin()] : []),
  ];

  return plugins;
}

/**
 * Creates a fully wired full-stack application. The factory registers the curated
 * full-stack plugin set (microservice + cache, events, cqrs, scheduler, audit,
 * secrets, storage, mail), adds the error-handler middleware at priority 0 (outermost
 * per exceptions contract), and returns the un-started application.
 *
 * The caller adds routes and then calls `await app.start({ port })`. Gated arms
 * (featureFlags, notifications, multiTenancy, reactRouter) are only registered when
 * explicitly provided in options.
 *
 * @param options - Optional per-plugin configuration.
 * @returns An {@linkcode IKernelApplication} ready for route registration.
 * @example
 * ```typescript
 * import { createFullStackApp } from '@setu-ts/full-stack-starter';
 *
 * const app = createFullStackApp();
 * app.router.get('/hello', (ctx) => ctx.response.text('Hello world'));
 * await app.start({ port: 3000 });
 * ```
 */
export function createFullStackApp(options?: FullStackStarterOptions): IKernelApplication {
  const plugins = buildFullStackPlugins(options, { errorHandlerInstalled: true });
  const app = createApplication({ plugins });

  // Add error handler as outermost middleware (priority 0) — required by
  // exceptions middleware contract to catch errors from all downstream middleware.
  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });

  return app;
}
