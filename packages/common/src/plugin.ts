/**
 * The plugin contract — the framework's central extension mechanism.
 * Everything is a plugin; the kernel only orchestrates registration.
 *
 * `IPlugin` and `IPluginContext` are defined here in `common` (never in the
 * kernel) so any package can implement or consume them without depending on
 * kernel internals.
 *
 * @module
 */
import type { CapabilityToken } from './tokens.ts';
import type { IServiceRegistry } from './registry.ts';
import type { HttpMethod } from './types.ts';
import type { IRequestContext, MiddlewareFunction, RouteDefinition, RouteHandler } from './http.ts';
import type { IRuntimeServices } from './runtime.ts';
import type { IDiagnosticsSource } from './services/diagnostics.ts';
import type { Constructor, IContainer } from './container.ts';
import type { ILogger } from './services/logger.ts';
import type { IConfig } from './services/config.ts';
import type { HealthIndicatorFn, HealthIndicatorOptions } from './services/health.ts';
import type { MetricConfig } from './services/metrics.ts';
import type { JoinPath, KnownRouteName, RouteParams, UrlArguments } from './route-types.ts';

/**
 * Options accepted when adding middleware to the pipeline.
 *
 * @since 0.1.0
 */
export interface MiddlewareOptions {
  /**
   * Execution priority — lower numbers run earlier. See ARCHITECTURE.md §10
   * for the conventional priority bands of first-party middleware.
   */
  readonly priority?: number;
  /** Diagnostic name shown in pipeline introspection. */
  readonly name?: string;
}

/**
 * Middleware pipeline registration surface exposed to plugins.
 *
 * @since 0.1.0
 */
export interface IMiddlewareApi {
  /**
   * Adds middleware to the global pipeline.
   *
   * @param middleware - The middleware function
   * @param options - Priority and diagnostics
   */
  add(middleware: MiddlewareFunction, options?: MiddlewareOptions): void;
}

/**
 * Where a request carries its API version when the path does not: a header, or
 * a parameter of an `Accept` media type.
 *
 * @since 0.15.0
 */
export type RouteVersionSelector =
  | {
      /** The version is the value of a request header. */
      readonly in: 'header';
      /** The header name. */
      readonly name: string;
    }
  | {
      /** The version is a parameter of an `Accept` media type. */
      readonly in: 'media-type';
      /** The parameter name. */
      readonly parameter: string;
    };

/**
 * Route information returned by {@linkcode IRouterApi.listRoutes}.
 *
 * @since 0.1.0
 */
export interface RouteInfo {
  /** HTTP method of the route. */
  readonly method: HttpMethod;
  /** Route path pattern (router-style with `:param` segments). */
  readonly path: string;
  /**
   * Name of the plugin that registered this route.
   *
   * Absent when application code registered the route directly rather than
   * through a plugin's `register()` method.
   */
  readonly owner?: string;
  /** The route definition including handler, middleware, and schema. */
  readonly definition: RouteDefinition;
  /**
   * Where the application reads the API version of a request, the same for
   * every route. Absent when the version is part of the path.
   * @since 0.15.0
   */
  readonly versionSelector?: RouteVersionSelector;
}

/**
 * Router registration surface exposed to plugins and applications.
 *
 * Every verb method accepts either a bare handler or a full
 * {@linkcode RouteDefinition} with middleware and schemas.
 *
 * @since 0.1.0
 */
export interface IRouterApi<Prefix extends string = ''> {
  /**
   * Registers a GET route.
   *
   * @param path - Route path; `:name` segments become path parameters
   * @param route - Handler or full route definition
   * @throws When this method and path are already registered — a duplicate
   * would otherwise replace the earlier route and silently shadow it
   */
  get<const Path extends string>(
    path: Path,
    route: RouteHandler<RouteParams<Prefix, Path>> | RouteDefinition<RouteParams<Prefix, Path>>,
  ): void;
  /**
   * Registers a POST route.
   *
   * @param path - Route path
   * @param route - Handler or full route definition
   * @throws When this method and path are already registered — a duplicate
   * would otherwise replace the earlier route and silently shadow it
   */
  post<const Path extends string>(
    path: Path,
    route: RouteHandler<RouteParams<Prefix, Path>> | RouteDefinition<RouteParams<Prefix, Path>>,
  ): void;
  /**
   * Registers a PUT route.
   *
   * @param path - Route path
   * @param route - Handler or full route definition
   * @throws When this method and path are already registered — a duplicate
   * would otherwise replace the earlier route and silently shadow it
   */
  put<const Path extends string>(
    path: Path,
    route: RouteHandler<RouteParams<Prefix, Path>> | RouteDefinition<RouteParams<Prefix, Path>>,
  ): void;
  /**
   * Registers a PATCH route.
   *
   * @param path - Route path
   * @param route - Handler or full route definition
   * @throws When this method and path are already registered — a duplicate
   * would otherwise replace the earlier route and silently shadow it
   */
  patch<const Path extends string>(
    path: Path,
    route: RouteHandler<RouteParams<Prefix, Path>> | RouteDefinition<RouteParams<Prefix, Path>>,
  ): void;
  /**
   * Registers a DELETE route.
   *
   * @param path - Route path
   * @param route - Handler or full route definition
   * @throws When this method and path are already registered — a duplicate
   * would otherwise replace the earlier route and silently shadow it
   */
  delete<const Path extends string>(
    path: Path,
    route: RouteHandler<RouteParams<Prefix, Path>> | RouteDefinition<RouteParams<Prefix, Path>>,
  ): void;
  /**
   * Registers a HEAD route.
   *
   * @param path - Route path
   * @param route - Handler or full route definition
   * @throws When this method and path are already registered — a duplicate
   * would otherwise replace the earlier route and silently shadow it
   */
  head<const Path extends string>(
    path: Path,
    route: RouteHandler<RouteParams<Prefix, Path>> | RouteDefinition<RouteParams<Prefix, Path>>,
  ): void;
  /**
   * Registers an OPTIONS route.
   *
   * @param path - Route path
   * @param route - Handler or full route definition
   * @throws When this method and path are already registered — a duplicate
   * would otherwise replace the earlier route and silently shadow it
   */
  options<const Path extends string>(
    path: Path,
    route: RouteHandler<RouteParams<Prefix, Path>> | RouteDefinition<RouteParams<Prefix, Path>>,
  ): void;
  /**
   * Registers routes under the given path prefix.
   *
   * @param prefix - Route path prefix
   * @param configure - Callback that registers routes on the group router
   * @throws {TypeError} When called with a third argument; set `middleware`
   * on each route to share it.
   */
  group<const Path extends string>(
    prefix: Path,
    configure: (router: IRouterApi<JoinPath<Prefix, Path>>) => void,
  ): void;
  /**
   * Builds the path for a named route, percent-encoding every parameter value.
   *
   * The route must have been registered with a `name`; a missing name or an
   * absent required parameter, extra parameter, empty value or dot segment throws a `TypeError`.
   * The path must select the named route under its method and effective version.
   * Header and media-type strategies use the configured default for a neutral route.
   *
   * @param name - The route's registered name
   * @param args - The parameter values, including `'*'` for a wildcard route, then optional
   * query-string entries, encoded and appended
   * @returns The origin-relative path
   * @throws {TypeError} When the name is unknown or a required parameter is missing, an extra parameter is present, a value is empty or a dot segment, or the generated path does not select the named route
   * @since 0.14.0
   */
  urlFor<const Name extends string>(
    name: KnownRouteName<Name>,
    ...args: UrlArguments<Name>
  ): string;
  /**
   * Returns all registered routes for introspection.
   *
   * Used by the OpenAPI plugin to generate documentation from route definitions.
   *
   * @returns Immutable array of route information in registration order
   * @since 0.1.0
   */
  listRoutes(): readonly RouteInfo[];
  /**
   * Returns the HTTP method the named route is registered with.
   *
   * @param name - The route's registered name
   * @returns The route's HTTP method
   * @throws {TypeError} When no route is registered with the name
   * @since 0.14.0
   */
  methodFor<const Name extends string>(name: KnownRouteName<Name>): HttpMethod;
  /**
   * Reports whether the router puts a route's `version` in its registered
   * path — `true` for the kernel's `'uri'` strategy, `false` for `'header'`
   * and `'media-type'`. A register-time label naming a route (decorator
   * refusals) reads it so the label names the served path under every
   * strategy.
   *
   * @returns `true` when a declared version becomes part of the path
   * @since 0.14.0
   */
  prefixesVersionsInPaths(): boolean;
}

/**
 * URL generation over the application's registered named routes.
 *
 * Registered under {@linkcode CAPABILITIES.ROUTE_URLS} once the application
 * starts, so a plugin can build a link to another plugin's route without
 * importing it.
 *
 * @since 0.14.0
 */
export interface IRouteUrls {
  /**
   * Builds the path for a named route, percent-encoding every parameter value.
   *
   * @param name - The route's registered name
   * @param args - The parameter values, including `'*'` for a wildcard route, then optional
   * query-string entries, encoded and appended
   * @returns The origin-relative path
   * @throws {TypeError} When the name is unknown or a required parameter is missing, an extra parameter is present, a value is empty or a dot segment, or the generated path does not select the named route
   */
  urlFor<const Name extends string>(
    name: KnownRouteName<Name>,
    ...args: UrlArguments<Name>
  ): string;
  /**
   * Returns the HTTP method the named route is registered with.
   *
   * `signRoute` reads it to bind a signed link to the route's own method
   * rather than defaulting a POST route's link to `GET`.
   *
   * @param name - The route's registered name
   * @returns The route's HTTP method
   * @throws {TypeError} When no route is registered with the name
   * @since 0.14.0
   */
  methodFor<const Name extends string>(name: KnownRouteName<Name>): HttpMethod;
}

/**
 * Specification of one environment variable for
 * {@linkcode IEnvironmentApi.validate}.
 *
 * @since 0.1.0
 */
export interface EnvVarSpec {
  /** Whether the variable must be present. */
  readonly required?: boolean;
  /** Expected primitive type (defaults to `'string'`). */
  readonly type?: 'string' | 'number' | 'boolean';
  /**
   * Default for an absent variable. All plugins' specs for a variable are merged
   * first: two different defaults for one absent variable fail the start, naming
   * both plugins. The chosen default is checked against every declaring spec's
   * `type`, and only when environment validation finds no violation is it
   * written as a string to `runtime.env` (once all plugins have registered,
   * before `onInit` hooks). Code reading `runtime.env` from `onInit` on sees it;
   * `ctx.config.get()` does not, because `ConfigPlugin` reads the environment
   * when it registers.
   */
  readonly default?: string | number | boolean;
}

/**
 * Environment validation surface: plugins declare the environment variables
 * they need, and the kernel validates them at startup, failing fast on
 * violations.
 *
 * @since 0.1.0
 */
export interface IEnvironmentApi {
  /**
   * Declares and validates environment variables.
   *
   * Call this from {@linkcode IPlugin.register}. The kernel validates every
   * declared spec once, after all plugins have registered and before the `init`
   * hooks run, so a spec declared later (e.g. from an `onInit` hook) is never
   * checked.
   *
   * @param spec - Variable specifications keyed by variable name
   * @throws {Error} At startup when a required variable is missing or mistyped,
   *   when two specs give different defaults for one absent variable, or when the
   *   runtime environment refuses a default write
   */
  validate(spec: Readonly<Record<string, EnvVarSpec>>): void;
}

/**
 * Health check registration surface.
 *
 * @since 0.1.0
 */
export interface IHealthApi {
  /**
   * Registers a health indicator.
   *
   * @param name - Indicator name, unique per application
   * @param indicator - Function producing the health check result
   * @param options - Readiness membership; absent means included
   */
  register(name: string, indicator: HealthIndicatorFn, options?: HealthIndicatorOptions): void;
}

/**
 * Metric registration surface.
 *
 * @since 0.1.0
 */
export interface IMetricsApi {
  /**
   * Registers a metric.
   *
   * @param name - Metric name (Prometheus naming conventions)
   * @param config - Metric type, help text, labels
   */
  register(name: string, config: MetricConfig): void;
}

/**
 * OpenAPI contribution surface. Schema values are `unknown` here; the
 * OpenAPI plugin narrows them (Zod schemas by default).
 *
 * @since 0.1.0
 */
export interface IOpenApiApi {
  /**
   * Contributes a named schema to the generated OpenAPI document.
   *
   * @param name - Component schema name
   * @param schema - The schema (Zod schema by default)
   */
  addSchema(name: string, schema: unknown): void;
}

/**
 * Handler invoked when a custom decorator is applied; receives the metadata
 * the decorator captured.
 *
 * @since 0.1.0
 */
export type DecoratorHandler = (
  metadata: Readonly<Record<string, unknown>>,
  target: object,
  propertyKey?: string,
) => void;

/**
 * Custom decorator registration surface (active only when the
 * DecoratorPlugin is registered; inert otherwise).
 *
 * @since 0.1.0
 */
export interface IDecoratorApi {
  /**
   * Registers a handler for a custom decorator.
   *
   * @param name - Decorator name
   * @param handler - Invoked with the decorator's captured metadata
   */
  register(name: string, handler: DecoratorHandler): void;
}

/**
 * A CLI command implementation.
 *
 * @param args - Positional arguments after the command name
 * @returns Optionally async completion
 * @since 0.1.0
 */
export type CliCommandHandler = (args: readonly string[]) => void | Promise<void>;

/**
 * CLI command registration surface: a plugin publishes commands here, and the
 * kernel registers each under {@linkcode CAPABILITIES.CLI_COMMAND} as a
 * multi-provider token that any consumer can read with `getAll`.
 *
 * `@setu-ts/cli` reads these: `setu commands` lists them and
 * `setu <name>` runs one. Doing so requires importing and booting the
 * application, so the CLI loads it through the project's `setu.config.ts`
 * (`createApp()`) and starts it with no port — which registers plugins without
 * binding a socket. Two plugins registering the same name is refused rather
 * than resolved by load order.
 *
 * @example
 * ```typescript
 * register(ctx: IPluginContext): void {
 *   ctx.cli.register('db:migrate', async (args) => {
 *     await migrate(args[0] ?? 'latest');
 *   });
 * }
 * ```
 * @since 0.1.0
 */
export interface ICliApi {
  /**
   * Registers a CLI command.
   *
   * @param name - Command name (convention: `plugin:command`)
   * @param handler - Command implementation
   */
  register(name: string, handler: CliCommandHandler): void;
}

/**
 * Lifecycle hook registration surface. `onStopping`, `onShutdown` and `onClose`
 * hooks run in reverse registration order (last registered first). Every other
 * phase runs in registration order. After a failed or cancelled start, the
 * stopping, shutdown and close hooks registered so far run in that order. In the
 * stopping, shutdown and close phases every hook runs even when an earlier one rejects; the failures are
 * reported when `stop()` settles, one failure as itself and several as an
 * `AggregateError`.
 *
 * @since 0.1.0
 */
export interface ILifecycleApi {
  /**
   * Runs during the owning plugin's registration.
   *
   * @param fn - Hook body
   */
  onRegister(fn: () => void | Promise<void>): void;
  /**
   * Runs after all plugins have registered.
   *
   * @param fn - Hook body
   */
  onInit(fn: () => void | Promise<void>): void;
  /**
   * Runs immediately before the server starts listening.
   *
   * @param fn - Hook body
   */
  onBootstrap(fn: () => void | Promise<void>): void;
  /**
   * Runs at the start of every request.
   *
   * @param fn - Hook body receiving the request context
   */
  onRequest(fn: (ctx: IRequestContext) => void | Promise<void>): void;
  /**
   * Runs after every response is produced.
   *
   * @param fn - Hook body receiving the request context
   */
  onResponse(fn: (ctx: IRequestContext) => void | Promise<void>): void;
  /**
   * Runs when an error escapes middleware or a handler.
   *
   * @param fn - Hook body receiving the error and request context
   */
  onError(fn: (error: Error, ctx: IRequestContext) => void | Promise<void>): void;
  /**
   * Runs at the very start of `stop()`, **before** the application begins
   * refusing new requests.
   *
   * This is the only hook that runs while the application is still serving
   * normally, which is what makes it the right home for "tell the outside
   * world to stop sending me traffic" work — deregistering from a service
   * registry, for instance. Deregistering in {@linkcode onShutdown} instead
   * means the server has already stopped accepting connections by the time the registry hears about
   * it, so callers keep being routed to a dead port for up to one health-check
   * interval on every rolling deploy.
   *
   * Hooks run LIFO; a hook registered while this phase runs is not run in it.
   * Each hook has the deadline set by `StartOptions.hookTimeoutMs`. A rejecting
   * or timed-out hook surfaces from `stop()` after the remaining hooks and
   * shutdown steps finish. One failure is thrown as itself and several as an
   * `AggregateError`.
   *
   * Also runs after a failed or cancelled start. Register a hook inside
   * {@linkcode onBootstrap} when it only makes sense once the start got that far.
   *
   * @param fn - Hook body
   * @since 0.2.0
   */
  onStopping(fn: () => void | Promise<void>): void;
  /**
   * Runs when shutdown begins — flush buffers and finish work here. Also runs
   * after a failed or cancelled start.
   *
   * By this point the application is already refusing new requests and the
   * server has stopped accepting connections with its close in progress; use
   * {@linkcode onStopping} for work that must happen while traffic is still
   * being served. Hooks run in reverse registration order (LIFO); a hook
   * registered while this phase runs is not run in it. A rejecting
   * hook does not stop the later ones: every hook runs, and the failures are
   * reported when `stop()` settles, one failure as itself and several as an
   * `AggregateError`.
   *
   * @param fn - Hook body
   */
  onShutdown(fn: () => void | Promise<void>): void;
  /**
   * Runs after shutdown or during cleanup of a failed or cancelled start. Hooks
   * run in reverse registration order (LIFO). A hook registered while this
   * phase runs does not join it. A rejecting hook does
   * not stop the later ones: every hook runs, and the failures are reported
   * when `stop()` settles, one failure as itself and several as an
   * `AggregateError`.
   *
   * @param fn - Hook body
   */
  onClose(fn: () => void | Promise<void>): void;
}

/**
 * Metadata captured by decorators, read by the DecoratorPlugin. Stored in
 * plain maps — no reflection (ARCHITECTURE.md §12). The concrete metadata
 * value shapes are owned by the decorator plugin.
 *
 * @since 0.1.0
 */
export interface IMetadataStore {
  /** Controller metadata keyed by class. */
  readonly controllers: Map<Constructor, Readonly<Record<string, unknown>>>;
  /** Service metadata keyed by class. */
  readonly services: Map<Constructor, Readonly<Record<string, unknown>>>;
  /** Route metadata lists keyed by controller class. */
  readonly routes: Map<Constructor, ReadonlyArray<Readonly<Record<string, unknown>>>>;
}

/**
 * Options for starting the application server.
 *
 * @since 0.1.0
 */
export interface StartOptions {
  /** TCP port to listen on. */
  readonly port?: number;
  /** Bind address (defaults to all interfaces). */
  readonly hostname?: string;
  /**
   * The longest `stop()` waits for in-flight requests to finish before it
   * closes the server, in milliseconds. An answer still being sent gets the
   * time that is left. A whole number from 0 to
   * 2 147 483 647; `0` does not wait. `start()` refuses any other value with a
   * `TypeError` before a plugin registers. Defaults to 10 000.
   *
   * Keep it below the time your orchestrator allows between `SIGTERM` and
   * `SIGKILL`, less any pre-stop delay and the time your shutdown hooks need.
   * The value that fits the generated deployment manifests, and why, sits
   * beside this default in PUBLIC_API.md ("The shutdown waits, in one
   * place").
   *
   * @since 0.14.0
   */
  readonly drainTimeoutMs?: number;
  /**
   * Time allowed for each stopping, shutdown or close hook, in milliseconds.
   * A whole number from 0 to 2 147 483 647. Defaults to 30 000. Use 0 to
   * wait without a limit. A hook that runs out of time is logged with its plugin
   * and phase, the next hooks still run, and `stop()` rejects.
   *
   * @since 0.15.0
   */
  readonly hookTimeoutMs?: number;
}

/** Options for in-process dispatch through the application's request pipeline.
 * @since 0.12.0
 */
export interface DispatchOptions {
  /** Caller-reported peer for in-process code; this is not a verified socket address. */
  readonly ip?: string;
  /** Required registered route pattern; a different match answers 404 before route middleware. */
  readonly route?: string;
}

/**
 * The application: registers plugins, owns the router and middleware
 * pipeline, and manages the server lifecycle.
 *
 * @since 0.1.0
 */
export interface IApplication {
  /** The application router. */
  readonly router: IRouterApi;
  /** The global middleware pipeline. */
  readonly middleware: IMiddlewareApi;
  /** The application-scoped service registry. */
  readonly services: IServiceRegistry;
  /**
   * Registers a plugin. Plugins register when the application starts, in
   * dependency order.
   *
   * @param plugin - The plugin to register
   * @returns This application, for chaining
   */
  register(plugin: IPlugin): IApplication;
  /**
   * Resolves plugins, builds the pipeline and router, and starts the server.
   *
   * @param options - Port and hostname
   * @throws {Error} If plugin dependencies are unsatisfied or cyclic, or if
   * no plugin provides the `runtime` capability
   */
  start(options?: StartOptions): Promise<void>;
  /**
   * Stops the server and runs shutdown hooks.
   */
  stop(): Promise<void>;
  /**
   * Delegates a web-standard `Request` to the registered `IHttpAdapter.fetch`.
   * This works regardless of whether `start()` was called (Cloudflare Workers
   * path: `setHandler` runs at `start()` time, `fetch` works without `listen`).
   *
   * @param request - A web-standard `Request`
   * @returns A web-standard `Response`
   */
  fetch(request: Request): Promise<Response>;
  /**
   * Runs a web request through the full pipeline without an HTTP adapter.
   * A fresh request context is created; identity comes from normal authentication.
   * Streaming responses retain deferred cleanup until completion or cancellation.
   * Grants nothing a local HTTP request could not do; the optional IP is caller-reported.
   * @param request - Request whose signal and body are preserved
   * @param options - Optional reported peer and required registered route pattern
   * @returns The pipeline's web response
   * @since 0.12.0
   */
  dispatch?(request: Request, options?: DispatchOptions): Promise<Response>;
  /**
   * Read-only kernel diagnostics reader, present ONLY when the application was
   * created with diagnostics explicitly enabled; the property is absent (and
   * this member reads as `undefined`) otherwise. Absence creates no collector,
   * metadata mirror, ring buffer, or timer anywhere in the kernel.
   *
   * This member is the consumer's whole access path: it is a pull-only reader
   * (`snapshot()` / `read()`), never a registry token, never a writer, and
   * never a service to resolve. Reading it can neither execute application
   * code nor mutate application state, and the data it returns is a bounded,
   * frozen projection — see `IDiagnosticsSource` for the exact contract.
   *
   * Optional by contract so a third-party `IApplication` implementation
   * written before diagnostics existed remains valid without adopting it.
   * (`| undefined` is explicit for `exactOptionalPropertyTypes`: an
   * implementation may satisfy this with a getter that answers `undefined`,
   * which is exactly what the disabled kernel does.)
   *
   * @since 0.8.0
   */
  readonly diagnostics?: IDiagnosticsSource | undefined;
}

/**
 * The registration context handed to {@linkcode IPlugin.register} — every
 * extension point a plugin can touch.
 *
 * @since 0.1.0
 */
export interface IPluginContext {
  /** Service registration and resolution. */
  readonly services: IServiceRegistry;
  /** Middleware pipeline. */
  readonly middleware: IMiddlewareApi;
  /** Route registration. */
  readonly router: IRouterApi;
  /** Environment variable validation. */
  readonly environment: IEnvironmentApi;
  /** Health check registration. */
  readonly health: IHealthApi;
  /** Metric registration. */
  readonly metrics: IMetricsApi;
  /** OpenAPI contributions. */
  readonly openapi: IOpenApiApi;
  /** Custom decorator registration. */
  readonly decorators: IDecoratorApi;
  /** CLI command registration. */
  readonly cli: ICliApi;
  /** Lifecycle hooks. */
  readonly lifecycle: ILifecycleApi;
  /**
   * Runtime services. Non-optional by contract: a runtime provider is
   * mandatory and the kernel registers it first, so every other plugin can
   * rely on it during registration (see ARCHITECTURE.md §7).
   */
  readonly runtime: IRuntimeServices;
  /** Configuration access (from the ConfigPlugin, when registered). */
  readonly config?: IConfig;
  /**
   * Logger (from the LoggerPlugin, when registered).
   *
   * The kernel hands out a guard around the registered logger: a log method or
   * `child()` that throws or rejects does not reach the plugin. It has only
   * {@linkcode ILogger}'s own members; read the registered object itself from
   * the service registry under `CAPABILITIES.LOGGER`.
   */
  readonly logger?: ILogger;
  /** Decorator metadata store (from the DecoratorPlugin, when registered). */
  readonly metadata?: IMetadataStore;
  /** DI container (from the DiPlugin, when registered). */
  readonly container?: IContainer;
  /** The owning application. */
  readonly app: IApplication;
  /**
   * Aborts when `stop()` is called before `start()` has finished. A plugin
   * that waits during startup (connecting to a backend in `register()` or an
   * `onInit` hook) can pass it to that wait so the start ends promptly.
   *
   * The kernel always sets it. It is optional only so a context built by a
   * test helper need not supply one.
   *
   * @since 0.14.0
   */
  readonly signal?: AbortSignal;
}

/**
 * The plugin contract. Every framework capability implements this interface
 * (AI_GUIDELINES §3.2).
 *
 * @example
 * ```typescript
 * export function MyPlugin(options: MyPluginOptions): IPlugin {
 *   return {
 *     name: 'my-plugin',
 *     version: '1.0.0',
 *     dependencies: [CAPABILITIES.LOGGER],
 *     provides: ['my-capability'],
 *     register(ctx) {
 *       ctx.services.register('my-capability', new MyService(options));
 *     },
 *   };
 * }
 * ```
 * @since 0.1.0
 */
export interface IPlugin {
  /** Unique plugin name, lowercase kebab-case. */
  readonly name: string;
  /** Plugin semver, matching its `deno.json` version. */
  readonly version: string;
  /** Capability tokens that must be provided before this plugin registers. */
  readonly dependencies?: readonly CapabilityToken[];
  /** Capability tokens used when present, tolerated when absent. */
  readonly optionalDependencies?: readonly CapabilityToken[];
  /** Capability tokens this plugin registers. */
  readonly provides?: readonly CapabilityToken[];
  /**
   * Capability tokens this plugin resolves lazily at runtime via
   * `ctx.services.get`. Unlike {@linkcode IPlugin.dependencies}, these are not
   * required before this plugin registers and impose no ordering; but if no
   * registered plugin provides one, the kernel emits a soft `warn`-level
   * startup diagnostic (through the logger capability when one is registered),
   * because the deferred lookups would otherwise fail only later, at request
   * time.
   */
  readonly consumes?: readonly CapabilityToken[];
  /** Registration priority within the same dependency level; lower first. */
  readonly priority?: number;
  /**
   * Registers the plugin's services, middleware, routes, and hooks.
   *
   * @param ctx - The plugin context
   */
  register(ctx: IPluginContext): void | Promise<void>;
}
