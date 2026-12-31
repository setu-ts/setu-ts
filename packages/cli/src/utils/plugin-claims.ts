/**
 * Names the installed `@setu-ts` packages already claim: health indicators, plugin
 * names and capabilities.
 *
 * `setu generate health-indicator database` wrote a file, the project type-checked,
 * and `app.start()` threw `Duplicate health indicator name: "database"` — because
 * `HealthService.registerIndicator` refuses a name twice and `DatabasePlugin`
 * registers under its own capability token. The table below covers every plugin that
 * registers an indicator; fifteen of them claim exactly the names a developer reaches
 * for first (`database`, `cache`, `storage`, `session`, `events`, `mail`, `audit`, …),
 * so this is the common case rather than an unlucky one (register row A1).
 *
 * The check is a static table rather than a probe of the target project: `generate`
 * must never boot the project (M34b), and a zero-dependency CLI cannot import a
 * plugin to ask it. The table is kept honest by `test/plugin-claims-gate.test.ts` at
 * the repository root, which reads every health-indicator registration site in each
 * plugin's `src` directory and fails when a name is missing here.
 *
 * That gate's own scan is why this comment does not spell the registration call out:
 * `test/health-indicator-audit.test.ts` (M70c) matches the literal call text anywhere
 * under a package's `src`, so writing it here — in prose, in a package that holds no
 * plugin context and can register nothing — made this file read as an unclassified
 * indicator site.
 *
 * The second table answers the same question for `setu generate plugin`: the schematic
 * uses one name for the plugin and for the capability it provides, and the kernel
 * refuses either one twice.
 *
 * @module
 */
import { MESSAGE_HANDLERS_PLUGIN, MESSAGING_BARREL } from '../seams/messaging.ts';
import { GATED_STARTER_ARMS, STARTER_ARMS } from './starter-arms.ts';

/**
 * Bare package name → the health-indicator names that plugin registers.
 *
 * Names a plugin DERIVES from an instance token (`cache.<name>`, `database.<name>`,
 * `messaging`, `queue`) appear here in their DEFAULT spelling only. A named instance
 * cannot collide with a generated indicator anyway, because `deriveNames` produces a
 * kebab-case identifier and a dotted token is not one.
 */
export const PLUGIN_HEALTH_INDICATORS: ReadonlyMap<string, readonly string[]> = new Map([
  ['audit-plugin', ['audit']],
  ['auth-plugin', ['auth']],
  ['cache-plugin', ['cache']],
  ['cloudflare-plugin', ['cloudflare']],
  ['cqrs-plugin', ['cqrs']],
  ['database-plugin', ['database']],
  ['events-plugin', ['events']],
  ['feature-flags-plugin', ['feature-flags']],
  ['graphql-plugin', ['graphql']],
  ['grpc-plugin', ['grpc']],
  ['idempotency-plugin', ['idempotency']],
  ['localization-plugin', ['localization']],
  ['mail-plugin', ['mail']],
  ['messaging-plugin', ['messaging', 'outbox', 'inbox']],
  ['multi-tenancy-plugin', ['multi-tenancy']],
  ['notification-plugin', ['notification']],
  ['queue-plugin', ['queue']],
  ['react-router-plugin', ['react-router']],
  ['realtime-backplane-plugin', ['realtime-backplane']],
  ['scheduler-plugin', ['scheduler']],
  ['secrets-plugin', ['secrets']],
  ['service-discovery-plugin', ['service-discovery']],
  ['session-plugin', ['session']],
  ['sse-plugin', ['sse']],
  ['static-plugin', ['static-files']],
  ['storage-plugin', ['storage']],
  ['vector-store-plugin', ['vector-store']],
  ['view-plugin', ['view']],
  ['websocket-plugin', ['websocket']],
  ['worker-pool-plugin', ['worker-pool']],
]);

/**
 * Reports the installed plugin that already claims a health-indicator name.
 *
 * @param name - The indicator name the developer asked to generate (kebab-case)
 * @param plugins - The `@setu-ts` packages detected in the target project
 * @returns The bare package name of the claiming plugin, or `undefined` when free
 */
export function findPluginIndicatorClaim(
  name: string,
  plugins: ReadonlySet<string>,
): string | undefined {
  for (const [pkg, claimed] of PLUGIN_HEALTH_INDICATORS) {
    if (plugins.has(pkg) && claimed.includes(name)) return pkg;
  }
  return undefined;
}

/**
 * Bare package name → the first path segments a plugin serves at its default
 * options, so a generated page at `/<name>` would never open.
 *
 * A page name is refused only when the owning package is installed or a
 * starter in the project can register it; the table is kept honest by
 * `test/plugin-claims-gate.test.ts`, which reads the default paths from the
 * plugins' sources.
 */
export const PLUGIN_PAGE_SEGMENTS: ReadonlyMap<string, readonly string[]> = new Map([
  ['health-plugin', ['health', 'live', 'ready']],
  ['metrics-plugin', ['metrics']],
  ['openapi-plugin', ['docs', 'openapi.json']],
  ['graphql-plugin', ['graphql']],
  ['mcp-plugin', ['mcp']],
  ['react-router-plugin', ['assets', '__manifest', '__vite', 'api']],
]);

/** Who already serves a first path segment a generated page or route would take. */
interface PageNameClaim {
  /** The claimant, as the refusal names it. */
  readonly claimedBy: string;
  /** The way out other than another name. */
  readonly remedy: string;
}

/**
 * Reports the package that already serves a page's first path segment.
 *
 * A package counts when it is installed or when a starter in the project can
 * register it, as with {@linkcode findPluginNameClaim}: a starter arm set
 * later would take the path from the page.
 *
 * @param name - The page name the developer asked to generate (kebab-case)
 * @param packages - The `@setu-ts` packages detected in the target project
 * @returns The claim, or `undefined` when no plugin serves the segment
 */
export function findPluginPageClaim(
  name: string,
  packages: ReadonlySet<string>,
): PageNameClaim | undefined {
  for (const [pkg, segments] of PLUGIN_PAGE_SEGMENTS) {
    if (!segments.includes(name)) continue;
    if (packages.has(pkg))
      return {
        claimedBy: `the installed plugin @setu-ts/${pkg}`,
        remedy: 'generate the module without --page',
      };
    const starter = STARTER_ARMS.find((entry) => packages.has(entry.pkg) && entry.arms.has(pkg));
    if (starter !== undefined)
      return {
        claimedBy: `@setu-ts/${pkg}, which ${starter.symbol} can register`,
        remedy: 'generate the module without --page',
      };
  }
  return undefined;
}

/**
 * Reports the package that already serves the path a generated kernel route would take.
 *
 * The kernel refuses the second route on one path, so such a project type-checks and
 * then does not start.
 *
 * @param name - The route's first path segment (kebab-case)
 * @param packages - The `@setu-ts` packages detected in the target project
 * @returns The claim, or `undefined` when no plugin serves the segment
 */
export function findPluginRouteClaim(
  name: string,
  packages: ReadonlySet<string>,
): PageNameClaim | undefined {
  // The page router answers what no kernel route does, so it claims nothing here.
  const claim = findPluginPageClaim(
    name,
    new Set([...packages].filter((pkg) => pkg !== 'react-router-plugin')),
  );
  return claim === undefined
    ? undefined
    : {
        claimedBy: claim.claimedBy,
        remedy: 'give the plugin another path and write the route by hand',
      };
}

/** What one package puts into the kernel's plugin-name and capability indexes. */
interface PluginClaims {
  /** Its plugin name and the capabilities it registers. */
  readonly names: readonly string[];
  /** Capabilities, or a second plugin, it adds only when an option asks for them. */
  readonly optional?: readonly string[];
}

/** What every application holds: the kernel's own registrations and RuntimePlugin's. */
export const APPLICATION_CLAIMS: readonly string[] = [
  'runtime',
  'http-adapter',
  'local-diagnostics-listener',
  'route-urls',
  'health-indicator',
  'metric-registration',
  'openapi-schema',
  'decorator-handler',
  'cli-command',
];

/**
 * Bare package name → the plugin names and capabilities it claims, in the default
 * spelling for the ones an instance name changes.
 */
export const PLUGIN_CLAIMS: ReadonlyMap<string, PluginClaims> = new Map([
  ['agent-runs-plugin', { names: ['agent-runs-plugin', 'agent-runs'] }],
  ['audit-plugin', { names: ['audit-plugin', 'audit'] }],
  [
    'auth-plugin',
    {
      names: [
        'auth-plugin',
        'authentication',
        'authorization-diagnostics',
        'authorization-policies',
      ],
      optional: [
        'jwt',
        'authorization',
        'auth-session',
        'auth-events',
        'signed-values',
        'account-flows',
      ],
    },
  ],
  ['cache-plugin', { names: ['cache-plugin', 'cache', 'cache-diagnostics'] }],
  [
    'cloudflare-plugin',
    {
      names: ['cloudflare-plugin', 'cloudflare'],
      optional: ['cache', 'storage', 'queue', 'messaging', 'realtime-backplane'],
    },
  ],
  ['config-plugin', { names: ['config-plugin', 'config', 'config-diagnostics'] }],
  ['cqrs-plugin', { names: ['cqrs-plugin', 'cqrs', 'command-bus', 'query-bus'] }],
  [
    'database-plugin',
    { names: ['database-plugin', 'database', 'data-changes', 'transaction-scope'] },
  ],
  ['decorator-plugin', { names: ['decorator-plugin', 'metadata-store'] }],
  ['di-plugin', { names: ['di-plugin', 'di-container'] }],
  ['diagnostics-plugin', { names: ['diagnostics-plugin'] }],
  ['events-plugin', { names: ['events-plugin', 'events', 'event-diagnostics'] }],
  ['feature-flags-plugin', { names: ['feature-flags-plugin', 'feature-flags'] }],
  ['graphql-plugin', { names: ['graphql-plugin', 'graphql'] }],
  ['grpc-plugin', { names: ['grpc-plugin', 'grpc'] }],
  ['health-plugin', { names: ['health-plugin', 'health', 'health-diagnostics'] }],
  ['http-security-plugin', { names: ['http-security-plugin'] }],
  ['idempotency-plugin', { names: ['idempotency-plugin', 'idempotency'] }],
  ['localization-plugin', { names: ['localization-plugin', 'localization'] }],
  ['logger-plugin', { names: ['logger-plugin', 'logger'] }],
  ['mail-plugin', { names: ['mail-plugin', 'mail', 'mail-events'] }],
  ['mcp-plugin', { names: ['mcp'] }],
  [
    'messaging-plugin',
    {
      names: ['messaging-plugin', 'messaging'],
      optional: ['outbox', 'inbox', 'events-messaging-bridge'],
    },
  ],
  ['metrics-plugin', { names: ['metrics-plugin', 'metrics'] }],
  ['multi-tenancy-plugin', { names: ['multi-tenancy-plugin', 'multi-tenancy'] }],
  [
    'notification-plugin',
    { names: ['notification-plugin', 'notification'], optional: ['notification-inbox'] },
  ],
  ['openapi-plugin', { names: ['openapi-plugin', 'openapi'] }],
  ['queue-plugin', { names: ['queue-plugin', 'queue', 'queue-diagnostics'] }],
  ['react-router-plugin', { names: ['react-router-plugin', 'ssr'] }],
  [
    'realtime-backplane-plugin',
    { names: ['realtime-backplane-plugin', 'realtime-backplane', 'realtime-diagnostics'] },
  ],
  ['resilience-plugin', { names: ['resilience-plugin', 'resilience'] }],
  ['scheduler-plugin', { names: ['scheduler-plugin', 'scheduler', 'scheduler-diagnostics'] }],
  ['secrets-plugin', { names: ['secrets-plugin', 'secrets'], optional: ['field-keyring'] }],
  ['service-discovery-plugin', { names: ['service-discovery-plugin', 'service-discovery'] }],
  ['session-plugin', { names: ['session-plugin', 'session'] }],
  ['sse-plugin', { names: ['sse-plugin', 'sse', 'realtime-diagnostics'] }],
  ['static-plugin', { names: ['static-plugin', 'static-files'] }],
  ['storage-plugin', { names: ['storage-plugin', 'storage', 'storage-diagnostics'] }],
  ['telemetry-plugin', { names: ['telemetry-plugin', 'telemetry', 'trace-diagnostics'] }],
  ['validation-plugin', { names: ['validation-plugin', 'validation', 'response-schema'] }],
  ['vector-store-plugin', { names: ['vector-store-plugin', 'vector-store'] }],
  ['view-plugin', { names: ['view-plugin', 'view'] }],
  ['websocket-plugin', { names: ['websocket-plugin', 'websocket', 'realtime-diagnostics'] }],
  ['worker-pool-plugin', { names: ['worker-pool-plugin', 'worker-pool'] }],
]);

/** Who already holds a name `setu generate plugin` was asked to use. */
interface PluginNameClaim {
  /** The claimant, as the refusal names it. */
  readonly claimedBy: string;
  /** Whether the claim takes effect only once an option or a starter arm is set. */
  readonly optional: boolean;
  /** The way out other than another name. */
  readonly remedy: string;
}

/**
 * Reports what already uses a name as a plugin name or a capability.
 *
 * A claim that depends on an option or a starter arm counts whether or not it is set:
 * setting it later would stop the application, far from the command that caused it.
 *
 * @param name - The plugin name the developer asked to generate (kebab-case)
 * @param packages - The `@setu-ts` packages detected in the target project
 * @returns The claim, or `undefined` when the name is free
 */
export function findPluginNameClaim(
  name: string,
  packages: ReadonlySet<string>,
): PluginNameClaim | undefined {
  if (name === MESSAGE_HANDLERS_PLUGIN)
    return {
      claimedBy: `the plugin ${MESSAGING_BARREL} exports for \`setu g subscription\` and \`setu g responder\``,
      optional: false,
      remedy: 'keep that name for the generated message handlers',
    };
  if (APPLICATION_CLAIMS.includes(name))
    return {
      claimedBy: 'the application itself',
      optional: false,
      remedy: 'keep that name for the framework',
    };
  for (const [pkg, claims] of PLUGIN_CLAIMS) {
    const always = claims.names.includes(name);
    if (!always && claims.optional?.includes(name) !== true) continue;
    if (packages.has(pkg))
      return {
        claimedBy: `the installed plugin @setu-ts/${pkg}`,
        optional: !always,
        remedy: `remove @setu-ts/${pkg} from the project`,
      };
    const starter = STARTER_ARMS.find((entry) => packages.has(entry.pkg) && entry.arms.has(pkg));
    if (starter !== undefined)
      return {
        claimedBy: `@setu-ts/${pkg}, which ${starter.symbol} can register`,
        optional: !always || GATED_STARTER_ARMS.has(pkg),
        remedy: `keep that name for the ${starter.arms.get(pkg)} option`,
      };
  }
  return undefined;
}
