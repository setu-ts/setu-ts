/**
 * @module
 */
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { optionChecks } from '@setu-ts/common';
import type { IPlugin, RuntimePlatform } from '@setu-ts/common';
import { detectRuntime, RuntimePlugin } from '@setu-ts/runtime';
import type { RuntimeOptions } from '@setu-ts/runtime';
import type { HttpSecurityPluginOptions } from '@setu-ts/http-security-plugin';
import { ConfigPlugin } from '@setu-ts/config-plugin';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { rfc9457Formatter, ValidationPlugin } from '@setu-ts/validation-plugin';
import type { ValidationPluginOptions } from '@setu-ts/validation-plugin';
import { HttpSecurityPlugin } from '@setu-ts/http-security-plugin';
import { HealthPlugin } from '@setu-ts/health-plugin';
import { MetricsPlugin } from '@setu-ts/metrics-plugin';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';
import type { OpenApiPluginOptions } from '@setu-ts/openapi-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { AuthPlugin } from '@setu-ts/auth-plugin';
import { DiPlugin } from '@setu-ts/di-plugin';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { SsePlugin } from '@setu-ts/sse-plugin';
import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { GraphqlPlugin } from '@setu-ts/graphql-plugin';
import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import type { RealtimeArm, RestStarterOptions, StarterComposition } from './options.ts';

const checks = optionChecks('rest-starter');

/** Every option name; the type keeps the list complete. */
const OPTION_NAMES: Readonly<Record<keyof RestStarterOptions, true>> = {
  runtime: true,
  config: true,
  logger: true,
  validation: true,
  httpSecurity: true,
  health: true,
  metrics: true,
  openapi: true,
  decorators: true,
  database: true,
  auth: true,
  realtime: true,
  session: true,
  di: true,
  graphql: true,
  serviceDiscovery: true,
};
const REALTIME_NAMES: Readonly<Record<keyof RealtimeArm, true>> = {
  websocket: true,
  sse: true,
  backplane: true,
};

/** Refuses a name that would otherwise leave a part out, or on its defaults, in silence. */
function refuseUnknownNames(options: object, known: object, of: string, prefix = ''): void {
  for (const name of Object.keys(options)) {
    if (!Object.hasOwn(known, name)) {
      throw new TypeError(
        `rest-starter: '${prefix}${name}' is not an option of the starter. ` +
          `Check the spelling; ${of} are ${Object.keys(known).join(', ')}.`,
      );
    }
  }
}

/**
 * Builds the canonical REST plugin set. The list is exported so the microservice
 * starter can compose from it without duplication.
 *
 * @param options - Optional per-plugin configuration arms. Omitted plugins use defaults.
 * @param composition - How the caller composes the list (see {@linkcode StarterComposition}).
 * @returns Array of {@linkcode IPlugin} instances in registration order.
 * @throws {TypeError} If `options` is not an object or holds an unknown name.
 */
export function buildRestPlugins(
  options: RestStarterOptions = {},
  composition: StarterComposition = {},
): IPlugin[] {
  return composeRestPlugins(
    options,
    platformFor(options),
    composition.errorHandlerInstalled ?? false,
  );
}

/**
 * The platform the starter's plugins run on: an explicit `runtime.platform`
 * wins, so the starter's own platform choices agree with it.
 *
 * @param options - The starter options.
 * @returns The platform to compose for.
 */
function platformFor(options: RestStarterOptions): RuntimePlatform {
  return options.runtime?.platform ?? detectRuntime();
}

/** Whether the options hold a security setting; a JavaScript caller's `null` holds none. */
function declaresSecurity(options: object | null | undefined): boolean {
  return (
    options != null &&
    ['securitySchemes', 'security', 'deriveSecurity'].some((key) => Object.hasOwn(options, key))
  );
}

/**
 * The options that document a JWT bearer token, when it is the only way to sign a
 * request in and neither the application nor a named document sets a security option.
 */
function bearerDocumentation(
  auth: RestStarterOptions['auth'],
  openapi: OpenApiPluginOptions | undefined,
): OpenApiPluginOptions {
  if (
    !auth ||
    (!auth.jwt && !auth.issuers?.length) ||
    auth.session !== undefined ||
    auth.signIn !== undefined ||
    auth.apiKey !== undefined ||
    Boolean(auth.strategies?.length) ||
    (auth.jwt?.header ?? 'authorization').toLowerCase() !== 'authorization' ||
    (auth.jwt?.scheme ?? 'bearer').toLowerCase() !== 'bearer' ||
    declaresSecurity(openapi) ||
    Object.values(openapi?.documents ?? {}).some(declaresSecurity)
  )
    return {};

  return {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    deriveSecurity: { scheme: 'bearerAuth' },
  };
}

/**
 * Chooses the OpenAPI options for a platform. Swagger UI self-hosts by default,
 * which reads `swagger-ui-dist` through `runtime.fs`; Workers has no `fs`, so a
 * caller who did not choose an asset mode gets the pinned CDN assets there.
 * `swagger: false` and an explicit `assets` value are kept; `true` and `{}`
 * name no asset mode, so they get the CDN too.
 *
 * `errorSchema: 'rfc9457'` is the default only when `problemDetails` says
 * every generated error answers in that format: every starter factory installs
 * the RFC 9457 `errorHandler` and the validation format is RFC 9457 too.
 * Otherwise the document names no body the application might not send; a
 * caller's own `errorSchema` still wins (M137b §3.8). A custom composition
 * that installs the handler adds `{ errorHandlerInstalled: true }` to
 * `buildRestPlugins`.
 *
 * A JWT bearer token as the only sign-in, on the default header, adds the
 * `bearerAuth` scheme and `deriveSecurity`, unless the caller or a named
 * document sets a security option.
 *
 * @internal
 * @param openapi - The caller's OpenAPI options, if any.
 * @param platform - The platform the application runs on.
 * @param problemDetails - Whether thrown errors and validation failures both
 *   answer in RFC 9457 format.
 * @param auth - The caller's authentication options, if any.
 * @returns The options to construct {@linkcode OpenApiPlugin} with.
 */
export function openApiOptionsFor(
  openapi: OpenApiPluginOptions | undefined,
  platform: RuntimePlatform,
  problemDetails: boolean,
  auth?: RestStarterOptions['auth'],
): OpenApiPluginOptions {
  const defaults: OpenApiPluginOptions = {
    ...(problemDetails ? { errorSchema: 'rfc9457' } : {}),
    ...bearerDocumentation(auth, openapi),
  };
  const swagger = openapi?.swagger;
  if (
    platform !== 'cloudflare-workers' ||
    swagger === false ||
    (typeof swagger === 'object' && swagger.assets !== undefined)
  )
    return { ...defaults, ...openapi };
  return {
    ...defaults,
    ...openapi,
    swagger: { ...(typeof swagger === 'object' ? swagger : {}), assets: 'cdn' },
  };
}

/**
 * Whether the starter's validation failures answer in RFC 9457 format: the
 * starter's own default, the `'rfc9457'` alias, its deprecated `'rfc7807'`
 * alias, or the {@linkcode rfc9457Formatter} reference itself.
 *
 * @internal
 * @param format - The caller's `validation.errorFormat`, if any.
 * @returns `true` when validation answers with Problem Details.
 */
export function validationAnswersProblemDetails(
  format: ValidationPluginOptions['errorFormat'],
): boolean {
  return (
    format === undefined ||
    format === 'rfc9457' ||
    format === 'rfc7807' ||
    format === rfc9457Formatter
  );
}

/**
 * The request-body bound every starter applies unless the application chooses
 * another: 1 MiB, the same as `requestSizeMiddleware`'s default.
 * @internal
 */
export const DEFAULT_STARTER_MAX_BODY_BYTES = 1_048_576;

/**
 * The options the starter constructs `RuntimePlugin` with: the default body
 * bound, overridden by the caller's `runtime` arm.
 * @internal
 * @param options - The starter options
 * @returns The runtime options, always carrying `maxBodyBytes`
 */
export function starterRuntimeOptions(
  options: RestStarterOptions,
): RuntimeOptions & { readonly maxBodyBytes: number } {
  const maxBodyBytes = options.runtime?.maxBodyBytes ?? DEFAULT_STARTER_MAX_BODY_BYTES;
  return { ...options.runtime, maxBodyBytes };
}

/**
 * The options the starter constructs `HttpSecurityPlugin` with: the caller's,
 * plus a declared-length check at the runtime body bound when the caller
 * supplied no `requestSize`. The runtime bound covers chunked bodies; this
 * check refuses a declared oversize body before anything is read.
 * @internal
 * @param options - The starter options
 * @returns The HTTP security options
 */
export function starterHttpSecurityOptions(options: RestStarterOptions): HttpSecurityPluginOptions {
  const security = options.httpSecurity;
  const requestSize = security?.requestSize;
  // An explicit bound or an explicit opt-out is kept as given. A `requestSize`
  // that names neither (`{}`, `{ enabled: true }`) takes the runtime bound
  // rather than the middleware's own 1 MiB, which would refuse what a raised
  // `runtime.maxBodyBytes` admits.
  if (
    security !== undefined &&
    (requestSize?.maxBodySize !== undefined || requestSize?.enabled === false)
  ) {
    return security;
  }
  return {
    ...security,
    requestSize: { ...requestSize, maxBodySize: starterRuntimeOptions(options).maxBodyBytes },
  };
}

/**
 * Builds the REST plugin set for an already-detected platform. Internal:
 * taking the platform as a parameter is what lets a test reach the Workers
 * branch, since `detectRuntime()` never answers Workers under the suite.
 *
 * @internal
 * @param options - Optional per-plugin configuration arms.
 * @param platform - The platform the application runs on.
 * @param errorHandlerInstalled - Whether the caller installs the RFC 9457
 *   `errorHandler`; every starter factory does (`createRestApp`, `createMicroserviceApp`,
 *   `createFullStackApp`), and only then may the OpenAPI document promise a
 *   Problem Details body for thrown errors.
 * @returns Array of {@linkcode IPlugin} instances in registration order.
 */
export function composeRestPlugins(
  options: RestStarterOptions,
  platform: RuntimePlatform,
  errorHandlerInstalled = false,
): IPlugin[] {
  checks.object('options', options);
  refuseUnknownNames(options, OPTION_NAMES, 'besides those of your own starter, the options');
  refuseUnknownNames(options.realtime ?? {}, REALTIME_NAMES, 'the realtime options', 'realtime.');
  // Resolved once, so the validator and the document read the same format. An
  // explicit `errorFormat: undefined` from a JavaScript caller falls back to the
  // starter's default rather than overwriting it.
  const errorFormat = options.validation?.errorFormat ?? 'rfc9457';
  const plugins: IPlugin[] = [
    // Runtime must be first — the kernel requires it at start()
    RuntimePlugin(starterRuntimeOptions(options)),

    // Core infrastructure (always-on)
    ConfigPlugin(options.config),
    LoggerPlugin(options.logger),
    // `errorFormat: 'rfc9457'` makes a validation failure answer in the same
    // Problem Details shape the `errorHandler` below emits for thrown errors
    // (C3). A caller's other validation options are kept, and its own
    // `errorFormat`, when it names one, still wins.
    ValidationPlugin({ ...options.validation, errorFormat }),
    HttpSecurityPlugin(starterHttpSecurityOptions(options)),
    ...(options.health === false ? [] : [HealthPlugin(options.health)]),
    ...(options.metrics === false ? [] : [MetricsPlugin(options.metrics)]),
    ...(options.openapi === false
      ? []
      : [
          OpenApiPlugin(
            openApiOptionsFor(
              options.openapi,
              platform,
              errorHandlerInstalled && validationAnswersProblemDetails(errorFormat),
              options.auth,
            ),
          ),
        ]),
    DecoratorPlugin(options.decorators),

    // Gated arms — only added when explicitly provided.
    //
    // Array position does not establish registration order: the kernel's plugin
    // resolver sorts by `priority` ascending and only then by registration
    // order. So DiPlugin (NORMAL, 500) registers before DecoratorPlugin (LOW,
    // 900) and the backplane (HIGH, 100) before its two consumers, wherever
    // they sit in this list.
    ...(options.database ? [DatabasePlugin(options.database)] : []),
    ...(options.auth ? [AuthPlugin(options.auth)] : []),
    ...(options.session ? [SessionPlugin(options.session)] : []),
    // DiPlugin's own `autoRegister: true` default is what lets an @Injectable
    // class @Inject(CAPABILITIES.X); the options pass through unchanged.
    ...(options.di ? [DiPlugin(options.di)] : []),
    ...(options.graphql ? [GraphqlPlugin(options.graphql)] : []),
    ...(options.serviceDiscovery ? [ServiceDiscoveryPlugin(options.serviceDiscovery)] : []),
    ...(options.realtime?.backplane ? [RealtimeBackplanePlugin(options.realtime.backplane)] : []),
    ...(options.realtime?.websocket ? [WebSocketPlugin(options.realtime.websocket)] : []),
    ...(options.realtime?.sse ? [SsePlugin(options.realtime.sse)] : []),
  ];

  return plugins;
}

/**
 * Creates a fully wired REST application. The factory registers the curated
 * REST plugin set, adds the error-handler middleware at priority 0 (outermost
 * per the exceptions contract), and returns the un-started application.
 *
 * The caller adds routes and then calls `await app.start({ port })`.
 *
 * @param options - Optional per-plugin configuration.
 * @returns An {@linkcode IKernelApplication} ready for route registration.
 * @throws {TypeError} If `options` is not an object or holds an unknown name.
 * @example
 * ```typescript
 * import { createRestApp } from '@setu-ts/rest-starter';
 *
 * const app = createRestApp();
 * app.router.get('/hello', (ctx) => ctx.response.text('Hello world'));
 * await app.start({ port: 3000 });
 * ```
 */
export function createRestApp(options?: RestStarterOptions): IKernelApplication {
  const opts = options ?? {};
  const plugins = composeRestPlugins(opts, platformFor(opts), true);
  const app = createApplication({ plugins });

  // Add error handler as outermost middleware (priority 0) — required by
  // exceptions middleware contract to catch errors from all downstream middleware.
  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });

  return app;
}
