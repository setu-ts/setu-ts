/**
 * @module
 */
import type { ConfigPluginOptions } from '@setu-ts/config-plugin';
import type { LoggerPluginOptions } from '@setu-ts/logger-plugin';
import type { ValidationPluginOptions } from '@setu-ts/validation-plugin';
import type { HttpSecurityPluginOptions } from '@setu-ts/http-security-plugin';
import type { RuntimeOptions } from '@setu-ts/runtime';
import type { HealthPluginOptions } from '@setu-ts/health-plugin';
import type { MetricsPluginOptions } from '@setu-ts/metrics-plugin';
import type { OpenApiPluginOptions } from '@setu-ts/openapi-plugin';
import type { DecoratorPluginOptions } from '@setu-ts/decorator-plugin';
import type { DatabasePluginOptions } from '@setu-ts/database-plugin';
import type { AuthPluginOptions } from '@setu-ts/auth-plugin';
import type { DiPluginOptions } from '@setu-ts/di-plugin';
import type { WebSocketPluginOptions } from '@setu-ts/websocket-plugin';
import type { SsePluginOptions } from '@setu-ts/sse-plugin';
import type { RealtimeBackplanePluginOptions } from '@setu-ts/realtime-backplane-plugin';
import type { SessionPluginOptions } from '@setu-ts/session-plugin';
import type { GraphqlPluginOptions } from '@setu-ts/graphql-plugin';
import type { ServiceDiscoveryPluginOptions } from '@setu-ts/service-discovery-plugin';

/**
 * The real-time arm: one option grouping the three plugins that together make a
 * connection-oriented application work, each added only when its sub-arm is
 * present.
 *
 * Grouped rather than flattened into three unrelated-looking top-level options
 * so the real-time story stays discoverable as a unit. `realtime: {}` adds
 * nothing and is not an error.
 *
 * @example Rooms fanned out across replicas
 * ```typescript
 * const app = createRestApp({
 *   realtime: {
 *     websocket: { routes: [] },
 *     backplane: { transport: 'redis', url: 'redis://localhost:6379', topic: 'shop.realtime' },
 *   },
 * });
 * ```
 * @see {@linkcode RestStarterOptions.realtime}
 */
export interface RealtimeArm {
  /**
   * Options for `WebSocketPlugin`. Present → the plugin is registered.
   *
   * On Node and Bun a WebSocket upgrade needs a real listening server, so the
   * plugin registers with `available: false` under `app.inject()`; the same
   * application code is correct on Deno and Cloudflare Workers.
   */
  websocket?: WebSocketPluginOptions;
  /** Options for `SsePlugin`. Present → the plugin is registered. */
  sse?: SsePluginOptions;
  /**
   * Options for `RealtimeBackplanePlugin`, which fans WebSocket rooms and SSE
   * channels out across replicas. Present → the plugin is registered at
   * `PLUGIN_PRIORITY.HIGH`, so it precedes both consumers.
   *
   * Absent → the WebSocket and SSE plugins emit their scaling notice, because
   * their broadcast membership stays in-process.
   *
   * `{}` selects the `'memory'` transport, whose discriminant is optional.
   * `{ transport: 'messaging' }` requires a `MessagingPlugin` in the same
   * application — the microservice and full-stack tiers supply one; on the REST
   * tier the backplane's own `register()` throws naming it.
   */
  backplane?: RealtimeBackplanePluginOptions;
}

/**
 * How a caller composes the starter's plugin list.
 * @since 0.14.1
 */
export interface StarterComposition {
  /**
   * Set to `true` when the caller installs `errorHandler({ format: 'rfc9457' })` from
   * `@setu-ts/exceptions`; the OpenAPI document then promises a Problem Details body for
   * thrown errors. Defaults to `false`.
   */
  readonly errorHandlerInstalled?: boolean;
}

/**
 * Options for {@linkcode createRestApp}. Per-plugin optional arms are threaded
 * straight through to each plugin factory. Omitted plugins use their default
 * configuration (no arguments required). A name that is not an option is refused.
 *
 * @see {@linkcode RestStarterOptions}
 */
export interface RestStarterOptions {
  /**
   * Options for `RuntimePlugin`, spread over the starter's default of
   * `{ maxBodyBytes: 1_048_576 }` (1 MiB). The framework's body readers are
   * bounded by default, chunked bodies included: a starter application refuses
   * a larger body with `413`. `ctx.request.raw.body` is not bounded by it. Raise it here for routes that take uploads; the same
   * value becomes the default `httpSecurity.requestSize.maxBodySize`, so the
   * declared-length check refuses early at the same bound. An unbounded read
   * is `{ maxBodyBytes: Number.MAX_SAFE_INTEGER }`.
   *
   * @since 0.13.0
   */
  runtime?: RuntimeOptions;
  /**
   * Options for {@linkcode ConfigPlugin}. Omitted → defaults.
   */
  config?: ConfigPluginOptions;
  /**
   * Options for {@linkcode LoggerPlugin}. Omitted → defaults.
   */
  logger?: LoggerPluginOptions;
  /**
   * Options for {@linkcode ValidationPlugin}. Omitted → defaults.
   */
  validation?: ValidationPluginOptions;
  /**
   * Options for {@linkcode HttpSecurityPlugin}. Omitted → defaults, plus a
   * `requestSize` check at the effective `runtime.maxBodyBytes` (1 MiB by
   * default) when this arm supplies no `requestSize` of its own; an explicit
   * `requestSize`, `{ enabled: false }` included, is kept as given.
   */
  httpSecurity?: HttpSecurityPluginOptions;
  /**
   * Options for {@linkcode HealthPlugin}. Omitted → defaults; `false` → the
   * plugin is not registered, so the application has no health routes.
   */
  health?: HealthPluginOptions | false;
  /**
   * Options for {@linkcode MetricsPlugin}. Omitted → defaults; `false` → the
   * plugin is not registered, so the application has no metrics route.
   */
  metrics?: MetricsPluginOptions | false;
  /**
   * Options for {@linkcode OpenApiPlugin}. When a JWT bearer token is the only
   * sign-in in `auth`, the starter also sets the `bearerAuth` scheme and
   * `deriveSecurity`, unless these options or a named document set a security
   * option. `false` → the plugin is not registered, so the application serves
   * no document and no Swagger UI.
   */
  openapi?: OpenApiPluginOptions | false;
  /**
   * Options for {@linkcode DecoratorPlugin}. Omitted → defaults.
   */
  decorators?: DecoratorPluginOptions;
  /**
   * Optional arm: {@linkcode DatabasePlugin}. Provided only when the caller
   * supplies database credentials; omitted → database not registered.
   */
  database?: DatabasePluginOptions;
  /**
   * Optional arm: {@linkcode AuthPlugin}. Provided only when the caller supplies
   * auth configuration; omitted → auth not registered. Configure at least one
   * passive strategy (`jwt`, `apiKey`, `session`, or `strategies`). The plugin
   * registers its authentication middleware globally unless disabled.
   */
  auth?: AuthPluginOptions;
  /**
   * Optional arm: the real-time plugins, one per sub-arm. Omitted → none of the
   * three is registered.
   *
   * @see {@linkcode RealtimeArm}
   */
  realtime?: RealtimeArm;
  /**
   * Optional arm: `SessionPlugin`. Omitted → the application has no cookie
   * session and no session-backed form CSRF.
   *
   * Gated because a session needs a secret nobody can default: the plugin
   * throws during `register()` without one, so an always-on arm would make
   * every starter application fail to boot until it supplied one. It is also
   * genuinely optional — a token-authenticated API has no use for cookies,
   * which is what `auth` covers.
   *
   * Setting `csrf` additionally registers the synchronizer-token middleware at
   * priority 325, which is the check a progressive-enhancement `<Form>` post
   * can satisfy — unlike the stateless Origin/Referer check that
   * `httpSecurity` performs, which a form structurally cannot. Running both is
   * intended.
   *
   * @example
   * ```typescript
   * const app = createRestApp({
   *   session: { secret: mySecret, csrf: {} },
   * });
   * ```
   */
  session?: SessionPluginOptions;
  /**
   * Optional arm: `DiPlugin`. Omitted → decorated services are constructed
   * directly and registered in the kernel's `ServiceRegistry`, which is the
   * default and needs no container.
   *
   * Supplying this arm **changes how every decorated service in the application
   * is constructed**: `DecoratorPlugin` branches on the presence of a container,
   * so with this arm each `@Injectable` class becomes a container provider that
   * honors its `scope`. That is why it is gated rather than always-on — the
   * default composition stays identical to a starter app without it.
   */
  di?: DiPluginOptions;
  /**
   * Optional arm: `GraphqlPlugin`. Gated because the plugin cannot boot without
   * an application-supplied schema — the rule that made `session` gated.
   *
   * @since 0.3.0
   */
  graphql?: GraphqlPluginOptions;
  /**
   * Optional arm: ServiceDiscoveryPlugin. Provided → service discovery is
   * registered; omitted → no discovery capability is added.
   */
  serviceDiscovery?: ServiceDiscoveryPluginOptions;
}
