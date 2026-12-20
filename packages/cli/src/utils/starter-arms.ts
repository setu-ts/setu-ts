/**
 * The starter factories a configuration may compose through, and the option arm
 * each starter owns for a plugin.
 *
 * Two commands read this. `setu add` explains where a plugin belongs when a
 * starter builds the composition, rather than telling the developer to register
 * a second instance. `setu generate` reads it to know that a generated decorator
 * barrel belongs in a starter's own `decorators` arm, not in an inline
 * `DecoratorPlugin(...)` the config does not have.
 *
 * Detection is by imported package specifier, with comments masked — a
 * commented-out import is not a composition. Any starter import counts, because
 * either form registers plugins the CLI never names, and a second registration
 * is a duplicate plugin name at boot.
 *
 * @module
 */

import { maskComments, packageSpecifierCount } from '../devtool/sources.ts';

/** Starter-owned options, including optional arms that must first be configured. */
const REST_ARMS: ReadonlyMap<string, string> = new Map([
  ['config-plugin', 'config'],
  ['logger-plugin', 'logger'],
  ['validation-plugin', 'validation'],
  ['http-security-plugin', 'httpSecurity'],
  ['health-plugin', 'health'],
  ['metrics-plugin', 'metrics'],
  ['openapi-plugin', 'openapi'],
  ['decorator-plugin', 'decorators'],
  ['database-plugin', 'database'],
  ['auth-plugin', 'auth'],
  ['websocket-plugin', 'realtime.websocket'],
  ['sse-plugin', 'realtime.sse'],
  ['realtime-backplane-plugin', 'realtime.backplane'],
  ['session-plugin', 'session'],
  ['di-plugin', 'di'],
  ['graphql-plugin', 'graphql'],
  ['service-discovery-plugin', 'serviceDiscovery'],
]);
const MICROSERVICE_ARMS: ReadonlyMap<string, string> = new Map([
  ...REST_ARMS,
  ['messaging-plugin', 'messaging'],
  ['queue-plugin', 'queue'],
  ['resilience-plugin', 'resilience'],
  ['telemetry-plugin', 'telemetry'],
]);
const FULL_STACK_ARMS: ReadonlyMap<string, string> = new Map([
  ...MICROSERVICE_ARMS,
  ['cache-plugin', 'cache'],
  ['events-plugin', 'events'],
  ['cqrs-plugin', 'cqrs'],
  ['scheduler-plugin', 'scheduler'],
  ['audit-plugin', 'audit'],
  ['secrets-plugin', 'secrets'],
  ['storage-plugin', 'storage'],
  ['mail-plugin', 'mail'],
  ['feature-flags-plugin', 'featureFlags'],
  ['notification-plugin', 'notifications'],
  ['multi-tenancy-plugin', 'multiTenancy'],
  ['react-router-plugin', 'reactRouter'],
  ['static-plugin', 'static'],
  ['localization-plugin', 'localization'],
]);

/**
 * The arms a starter registers only when they are set, by package, with the
 * plugin factory the arm stands in for. Every other arm is always registered
 * (`ConfigPlugin(options.config)` and the like), so an unset one is not missing.
 * `test/unit/starter-arm-wiring.test.ts` reads the starters' sources and keeps this in
 * step with their `...(options.<arm> ? […] : [])` entries.
 */
export const GATED_STARTER_ARMS: ReadonlyMap<string, string> = new Map([
  ['database-plugin', 'DatabasePlugin'],
  ['auth-plugin', 'AuthPlugin'],
  ['session-plugin', 'SessionPlugin'],
  ['di-plugin', 'DiPlugin'],
  ['graphql-plugin', 'GraphqlPlugin'],
  ['service-discovery-plugin', 'ServiceDiscoveryPlugin'],
  ['realtime-backplane-plugin', 'RealtimeBackplanePlugin'],
  ['websocket-plugin', 'WebSocketPlugin'],
  ['localization-plugin', 'LocalizationPlugin'],
  ['sse-plugin', 'SsePlugin'],
  ['feature-flags-plugin', 'FeatureFlagsPlugin'],
  ['notification-plugin', 'NotificationPlugin'],
  ['multi-tenancy-plugin', 'MultiTenancyPlugin'],
  ['react-router-plugin', 'ReactRouterPlugin'],
  ['static-plugin', 'StaticPlugin'],
]);

/** The plugin factory every starter arm registers, keyed by package. */
export const STARTER_ARM_FACTORIES: ReadonlyMap<string, string> = new Map([
  ['config-plugin', 'ConfigPlugin'],
  ['logger-plugin', 'LoggerPlugin'],
  ['validation-plugin', 'ValidationPlugin'],
  ['http-security-plugin', 'HttpSecurityPlugin'],
  ['health-plugin', 'HealthPlugin'],
  ['metrics-plugin', 'MetricsPlugin'],
  ['openapi-plugin', 'OpenApiPlugin'],
  ['decorator-plugin', 'DecoratorPlugin'],
  ['database-plugin', 'DatabasePlugin'],
  ['auth-plugin', 'AuthPlugin'],
  ['websocket-plugin', 'WebSocketPlugin'],
  ['sse-plugin', 'SsePlugin'],
  ['realtime-backplane-plugin', 'RealtimeBackplanePlugin'],
  ['session-plugin', 'SessionPlugin'],
  ['di-plugin', 'DiPlugin'],
  ['graphql-plugin', 'GraphqlPlugin'],
  ['service-discovery-plugin', 'ServiceDiscoveryPlugin'],
  ['messaging-plugin', 'MessagingPlugin'],
  ['queue-plugin', 'QueuePlugin'],
  ['resilience-plugin', 'ResiliencePlugin'],
  ['telemetry-plugin', 'TelemetryPlugin'],
  ['cache-plugin', 'CachePlugin'],
  ['events-plugin', 'EventsPlugin'],
  ['cqrs-plugin', 'CqrsPlugin'],
  ['scheduler-plugin', 'SchedulerPlugin'],
  ['audit-plugin', 'AuditPlugin'],
  ['secrets-plugin', 'SecretsPlugin'],
  ['storage-plugin', 'StoragePlugin'],
  ['mail-plugin', 'MailPlugin'],
  ['feature-flags-plugin', 'FeatureFlagsPlugin'],
  ['notification-plugin', 'NotificationPlugin'],
  ['multi-tenancy-plugin', 'MultiTenancyPlugin'],
  ['react-router-plugin', 'ReactRouterPlugin'],
  ['localization-plugin', 'LocalizationPlugin'],
  ['static-plugin', 'StaticPlugin'],
]);

/** Plugin-name defaults for factories that support multiple named instances. */
export const NAMED_INSTANCE_DEFAULTS: ReadonlyMap<string, string> = new Map([
  ['cache-plugin', 'default'],
  ['database-plugin', 'default'],
  ['messaging-plugin', ''],
  ['queue-plugin', ''],
]);

/** The starter factories whose import marks a starter-composed configuration. */
export const STARTER_ARMS: readonly {
  readonly symbol: string;
  readonly pkg: string;
  readonly arms: ReadonlyMap<string, string>;
}[] = [
  { symbol: 'createRestApp', pkg: 'rest-starter', arms: REST_ARMS },
  { symbol: 'createMicroserviceApp', pkg: 'microservice-starter', arms: MICROSERVICE_ARMS },
  { symbol: 'createFullStackAppFromConfig', pkg: 'full-stack-starter', arms: FULL_STACK_ARMS },
] as const;

/**
 * The starter a configuration composes through, if it imports one at all.
 *
 * Read with comments masked where the file classifies, else from raw text,
 * which errs toward starter guidance rather than toward a duplicate
 * registration the CLI cannot see.
 *
 * @param source - The configuration source
 * @returns The starter entry, or `undefined` when none is imported
 */
export function composingStarter(source: string): (typeof STARTER_ARMS)[number] | undefined {
  const visible = maskComments(source) ?? source;
  return STARTER_ARMS.find(({ pkg }) => packageSpecifierCount(visible, pkg) > 0);
}
