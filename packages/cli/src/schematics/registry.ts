/**
 * The schematic contract and the built-in schematic registry.
 *
 * This module is the single source `setu generate` and the help text read —
 * schematic names, their factories, and their plugin gates are declared here
 * and nowhere else.
 *
 * @module
 */

import type { TargetRuntime } from '../constants.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import type { DerivedNames } from '../utils/names.ts';
import type { Field } from '../utils/fields.ts';
import { generatorMode } from '../utils/generator-mode.ts';

import { generatePlugin } from './plugin.ts';
import { generateController } from './controller.ts';
import { generateService } from './service.ts';
import { generateRoute } from './route.ts';
import { generateMiddleware } from './middleware.ts';
import { generateGuard } from './guard.ts';
import { generatePolicy } from './policy.ts';
import { generateHealthIndicator } from './health-indicator.ts';
import { generateMetric } from './metric.ts';
import { generateCommandHandler } from './command-handler.ts';
import { generateQueryHandler } from './query-handler.ts';
import { generateEventHandler } from './event-handler.ts';
import { generateJob } from './job.ts';
import { generateSubscription } from './subscription.ts';
import { generateResponder } from './responder.ts';
import { generateMigration } from './migration.ts';
import { generateModule } from './module.ts';
import { generateWsRoute } from './ws-route.ts';
import { generateSse } from './sse.ts';
import { generateSchema } from './schema.ts';

export type { GeneratedFile } from '../utils/file-writer.ts';
export type { DerivedNames } from '../utils/names.ts';

/**
 * Options handed to every schematic.
 */
export interface SchematicOptions {
  /** Admitted feature module receiving a service, controller, route or schema. */
  readonly targetModule?: string;
  /** Admitted registrars inside the selected functional module. */
  readonly moduleArtifacts?: Readonly<Record<string, readonly string[]>>;
  /** The project's runtime target, so a schematic can shape platform-specific output. */
  readonly runtime: TargetRuntime;
  /** The `@setu-ts` packages detected in the target project. */
  readonly plugins: ReadonlySet<string>;
  /**
   * Wall-clock milliseconds, injected so timestamped output (the migration
   * schematic) is deterministic under test.
   */
  readonly now: () => number;
  /**
   * The domain modules already present under `src/modules/`, sorted.
   *
   * Gathered by the command layer (`utils/module-scanner.ts`) so the `module`
   * schematic can render an aggregate barrel listing every module while staying
   * a pure function — the same route {@linkcode SchematicOptions.plugins} takes
   * for the detected plugin set.
   *
   * Read by the `module` schematic only, exactly as `now` is read only by
   * `migration` and `plugins` only by the gated schematics.
   *
   * OPTIONAL purely for backward compatibility: `setu generate` always supplies
   * it, but this interface is published, and a custom schematic's own test
   * constructs one — making it required would break that test's compile with no
   * deprecation path available (§9.2 assumes a replacement API, and there is
   * none for an added field). Treat an absent value as "no modules yet".
   *
   * @since 0.1.0
   */
  readonly modules?: readonly string[];
  /**
   * `setu g module --page`: also write the module's list, record and edit
   * pages. Read only by the module schematic in a full-stack project; refused elsewhere.
   */
  readonly page?: boolean;
  /** With `--page`, also generate the module's API controller. */
  readonly api?: boolean;
  /**
   * Pre-module-declaration directories that retain the old controller/service
   * barrel exports until their application converts to `MODULES`.
   *
   * Optional for the same public-interface compatibility reason as `modules`.
   * A missing value means there are no legacy directories to preserve.
   */
  readonly legacyModules?: readonly string[];
  /**
   * The generated artifacts already present in the project, keyed by the schematic
   * name that emits them (`{ 'health-indicator': ['external-api'] }`).
   *
   * Gathered by the command layer (`utils/artifact-scanner.ts`) so a wired schematic
   * can render a barrel listing every artifact of its family while staying a pure
   * function — the same route {@linkcode SchematicOptions.modules} takes for domain
   * modules.
   *
   * Kept separate from `modules` rather than folded into it because the two admission
   * rules genuinely differ: a module is a DIRECTORY that must hold both a controller
   * and a service, while these families are FILES identified by a suffix.
   *
   * OPTIONAL for the same reason `modules` is: this interface is published, a custom
   * schematic's own test constructs one, and there is no deprecation path for making
   * an added field required. Treat an absent value as "no artifacts yet".
   *
   * @since 0.1.0
   */
  readonly artifacts?: Readonly<Record<string, readonly string[]>>;
  /**
   * The migrations already present, oldest first.
   *
   * Optional on the M58 `modules` precedent — a required field would break a
   * custom schematic's own test with no deprecation path.
   */
  readonly migrations?: readonly string[];
  /**
   * The `--fields name:type[,name:type…]` list, parsed and validated by the
   * command layer. Read only by `module`, `job` and `event-handler`; absent when
   * the flag is absent, so every other schematic's output is unchanged.
   *
   * Optional on the same public-interface precedent as `modules`: a custom
   * schematic's own test constructs a `SchematicOptions` with no deprecation path
   * for a newly required field.
   */
  readonly fields?: readonly Field[];
  /**
   * The service's name, which a generated subscription or responder puts in its
   * queue name: the workspace member's, else the package's without its scope, else
   * the project folder's. Read by those two schematics only, and optional on the
   * same public-interface precedent as `modules`.
   *
   * @since 0.15.0
   */
  readonly service?: string;
}

/**
 * The contract every schematic satisfies — a pure function from a name to the
 * files to create. Schematics perform no I/O; the command layer writes.
 *
 * @param names - The naming forms derived from the user's input
 * @param options - Runtime target, detected plugins, and the clock
 * @returns The files to create
 */
export type Schematic = (
  names: DerivedNames,
  options: SchematicOptions,
) => readonly GeneratedFile[];

/**
 * A registry entry: the schematic plus the plugin it requires, if any.
 */
export interface SchematicMetadata {
  /** The schematic's implementation. */
  readonly factory: Schematic;
  /** The `@setu-ts` package that must be installed, when gated. */
  readonly requiresPlugin?: string;
  /** Conditional gate, evaluated against the project's installed packages. */
  readonly requiresPluginWhen?: (installed: ReadonlySet<string>) => string | undefined;
  /**
   * Whether the project has to have messaging. Not a package gate: a starter and a
   * `CloudflarePlugin` call serve it too, so the command reads the configuration.
   */
  readonly requiresMessaging?: true;
}

/**
 * The built-in schematics, keyed by the name `setu generate` accepts.
 *
 * A `Map` rather than an object literal so that a lookup of an inherited
 * property name (`constructor`, `__proto__`, `toString`) misses cleanly
 * instead of returning something from `Object.prototype`.
 */
const REGISTRY: ReadonlyMap<string, SchematicMetadata> = new Map<string, SchematicMetadata>([
  ['plugin', { factory: generatePlugin }],
  // Mode-aware: the functional default emits routes and functions, while the
  // class-based composition emits the decorated controller/service aggregate.
  ['module', { factory: generateModule }],
  // UNGATED since M70h, and mode-aware like `service`. It used to require
  // `decorator-plugin` and redirect to `g route` in a second directory; with
  // both kinds sharing `src/controllers/` there is nowhere to redirect TO, and
  // the functional shape resolves its own imports in a bare project.
  ['controller', { factory: generateController }],
  ['service', { factory: generateService }],
  ['route', { factory: generateRoute }],
  ['schema', { factory: generateSchema, requiresPlugin: 'validation-plugin' }],
  ['middleware', { factory: generateMiddleware }],
  ['guard', { factory: generateGuard, requiresPlugin: 'auth-plugin' }],
  // Ungated: a per-route or per-page middleware (`pagePolicies`), never global.
  ['policy', { factory: generatePolicy }],
  ['health-indicator', { factory: generateHealthIndicator, requiresPlugin: 'health-plugin' }],
  ['metric', { factory: generateMetric, requiresPlugin: 'metrics-plugin' }],
  ['command-handler', { factory: generateCommandHandler, requiresPlugin: 'cqrs-plugin' }],
  ['query-handler', { factory: generateQueryHandler, requiresPlugin: 'cqrs-plugin' }],
  ['event-handler', { factory: generateEventHandler, requiresPlugin: 'events-plugin' }],
  [
    'job',
    {
      factory: generateJob,
      requiresPluginWhen: (installed) =>
        generatorMode(installed) === 'class-based' && !installed.has('queue-plugin')
          ? 'queue-plugin'
          : undefined,
    },
  ],
  ['subscription', { factory: generateSubscription, requiresMessaging: true }],
  ['responder', { factory: generateResponder, requiresMessaging: true }],
  [
    'migration',
    {
      factory: generateMigration,
      // The generated runner imports CAPABILITIES from @setu-ts/common, which a
      // project must declare itself: a transitive copy is not importable under
      // pnpm or a Deno import map (PR #475 review).
      requiresPluginWhen: (installed) =>
        !installed.has('database-plugin')
          ? 'database-plugin'
          : !installed.has('common')
            ? 'common'
            : undefined,
    },
  ],
  ['ws-route', { factory: generateWsRoute, requiresPlugin: 'websocket-plugin' }],
  ['sse', { factory: generateSse, requiresPlugin: 'sse-plugin' }],
]);

/** The name of the pseudo-schematic that loads a user-authored module. */
export const CUSTOM_SCHEMATIC = 'custom';

/**
 * Looks up a built-in schematic.
 *
 * @param name - The schematic name (e.g. `controller`)
 * @returns Its metadata, or undefined when no such schematic exists
 */
export function getSchematic(name: string): SchematicMetadata | undefined {
  return REGISTRY.get(name);
}

/**
 * Lists the built-in schematics in registration order.
 *
 * Consumed by the help text so the documented list can never drift from the
 * registry, and by `generate --help` to show only the available ones.
 *
 * @returns Each schematic's name and the plugin it requires, if any
 */
export function listSchematics(): readonly {
  readonly name: string;
  readonly requiresPlugin?: string;
  readonly requiresPluginWhen?: (installed: ReadonlySet<string>) => string | undefined;
  readonly requiresMessaging?: true;
}[] {
  return [...REGISTRY].map(([name, { factory: _factory, ...gates }]) => ({ name, ...gates }));
}
