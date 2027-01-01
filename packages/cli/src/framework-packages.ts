/**
 * The framework's own package names, in one leaf module with no imports.
 *
 * `devtool/sources.ts` recognizes specifiers with it, and the npm and Bun
 * dependency-age cooldowns exempt the framework with it — two consumers that
 * must not reach for `sources.ts`, which imports half the CLI, so importing the
 * constant from there risks an import cycle. Living alone here keeps every
 * importer a leaf.
 *
 * @module
 */

/**
 * Every package the framework publishes. A `@setu-ts/` name outside this list is
 * an import-map alias that can point anywhere (audit round 6), so it is no more
 * recognizable than any other bare specifier. A drift test pins it to the
 * workspace members.
 */
export const FRAMEWORK_PACKAGES: ReadonlySet<string> = new Set([
  'audit-plugin',
  'auth-plugin',
  'cache-plugin',
  'cli',
  'cloudflare-plugin',
  'common',
  'config-plugin',
  'create',
  'cqrs-plugin',
  'database-plugin',
  'decorator-plugin',
  'di-plugin',
  'diagnostics-plugin',
  'events-plugin',
  'exceptions',
  'feature-flags-plugin',
  'full-stack-starter',
  'graphql-plugin',
  'grpc-plugin',
  'health-plugin',
  'http-security-plugin',
  'idempotency-plugin',
  'kernel',
  'localization-plugin',
  'logger-plugin',
  'mail-plugin',
  'mcp-plugin',
  'messaging-plugin',
  'metrics-plugin',
  'microservice-starter',
  'multi-tenancy-plugin',
  'notification-plugin',
  'openapi-plugin',
  'queue-plugin',
  'react-router-plugin',
  'realtime-backplane-plugin',
  'resilience-plugin',
  'rest-starter',
  'runtime',
  'scheduler-plugin',
  'sdk',
  'secrets-plugin',
  'service-discovery-plugin',
  'session-plugin',
  'sse-plugin',
  'static-plugin',
  'storage-plugin',
  'telemetry-plugin',
  'testing',
  'validation-plugin',
  'vector-store-plugin',
  'agent-runs-plugin',
  'view-plugin',
  'websocket-plugin',
  'worker-pool-plugin',
]);

/**
 * Every name a built-in plugin registers under, in both spellings a developer
 * types: the package name (`http-security-plugin`) and the short form
 * (`http-security`). `setu g plugin` refuses both, so a generated plugin
 * cannot shadow a built-in one.
 */
export const BUILTIN_PLUGIN_NAMES: ReadonlySet<string> = new Set(
  [...FRAMEWORK_PACKAGES]
    .filter((pkg) => pkg.endsWith('-plugin'))
    .flatMap((pkg) => [pkg, pkg.slice(0, -'-plugin'.length)]),
);
