/**
 * The seam registry — which generated families reach a registration site.
 *
 * This is the single source three layers read: `commands/generate.ts` scans the
 * declared directories, each schematic renders its own barrel from its spec, and
 * `templates/seam.ts` derives the scaffold-time files, config imports and wiring from
 * the same list. A family cannot therefore acquire a barrel no config imports, or an
 * import no barrel exports.
 *
 * Three schematics are deliberately ABSENT, and their absence is the milestone's
 * finding rather than an omission:
 *
 * - **`policy`** — a per-route or per-page middleware (`pagePolicies`, a route's
 *   `middleware` list). Like a guard, it has no global position: a barrel would
 *   add it to every request, which is what `setu generate middleware` is for.
 * - **`guard`** — a guard's positions are per route (`RouteDefinition.middleware`,
 *   `@UseGuards`), and `auth-plugin` publishes no guard list. The only barrel-shaped
 *   alternative is the global pipeline, and the emitted guard answers `401` when
 *   `ctx.request.user` is absent — registering it globally would 401 `/health`,
 *   `/metrics` and `/`, turning a generated file into an outage.
 * - **`migration`** — nothing in the framework reads migration files. No plugin
 *   anywhere in this repository calls `ctx.cli.register`, so `setu db:migrate` does
 *   not exist; there is no site to wire into.
 *
 *   That stays exactly true after D5, and the distinction is worth stating
 *   because the schematic now emits a barrel and a runner of its own. Those are
 *   **project-local**: `src/migrations/run.ts` is the generated project's file,
 *   run directly (`deno run --allow-net --allow-env --allow-read --allow-sys src/migrations/run.ts`), and no `setu.config.ts`
 *   imports it and no plugin option consumes it. It is deliberately NOT wired to
 *   a `db:migrate` task: a task every scaffold advertises would fail with a
 *   module-not-found in the great majority of projects, which never generate a
 *   migration at all. A framework seam is a registration site the
 *   framework reads; this is a script the developer runs. Making `migration` a
 *   `SeamSpec` would put a barrel into `setu.config.ts` that nothing reads.
 *
 * Functional jobs with QueuePlugin use its processors option. Each processor polls
 * only its own job name, the same trade the decorated ingress processor makes.
 * Without QueuePlugin a job stays a standalone function, with no jobs seam to scan.
 *
 * Subscriptions and responders exist only where the project has messaging, which the
 * installed packages alone do not say: a starter registers it, and on Workers
 * `CloudflarePlugin` serves it. So the accessors take that answer from their caller
 * (`diagnostics/messaging-host.ts` reads it from the configuration).
 *
 * @module
 */

import type { SeamSpec } from './seam-spec.ts';
import { CONTROLLERS_SEAM, FUNCTIONAL_CONTROLLERS_SEAM } from './http.ts';
import { COMMAND_HANDLER_SEAM, QUERY_HANDLER_SEAM } from './cqrs.ts';
import { EVENTS_SEAM } from './events.ts';
import { INGRESS_SEAM } from './ingress.ts';
import { JOBS_SEAM } from './jobs.ts';
import { FUNCTIONAL_HEALTH_SEAM, HEALTH_SEAM } from './health.ts';
import { MESSAGING_BARREL, RESPONDER_SEAM, SUBSCRIPTION_SEAM } from './messaging.ts';
import { METRICS_SEAM } from './metrics.ts';
import { MIDDLEWARE_SEAM } from './middleware.ts';
import { PLUGINS_SEAM } from './plugins.ts';
import { FUNCTIONAL_SERVICES_SEAM, SERVICES_SEAM } from './services.ts';
import type { GeneratorMode } from '../utils/generator-mode.ts';
import { generatorMode } from '../utils/generator-mode.ts';

/**
 * Every wired family, keyed by the schematic name that emits it.
 *
 * A `Map` rather than an object literal so a lookup of an inherited property name
 * (`constructor`, `__proto__`) misses cleanly instead of returning something from
 * `Object.prototype` — the reason the schematic and template registries are Maps too.
 */
const SEAM_REGISTRY: ReadonlyMap<string, SeamSpec> = new Map<string, SeamSpec>([
  [CONTROLLERS_SEAM.schematic, CONTROLLERS_SEAM],
  [SERVICES_SEAM.schematic, SERVICES_SEAM],
  [MIDDLEWARE_SEAM.schematic, MIDDLEWARE_SEAM],
  [PLUGINS_SEAM.schematic, PLUGINS_SEAM],
  [HEALTH_SEAM.schematic, HEALTH_SEAM],
  [METRICS_SEAM.schematic, METRICS_SEAM],
  [COMMAND_HANDLER_SEAM.schematic, COMMAND_HANDLER_SEAM],
  [QUERY_HANDLER_SEAM.schematic, QUERY_HANDLER_SEAM],
  [EVENTS_SEAM.schematic, EVENTS_SEAM],
  [INGRESS_SEAM.schematic, INGRESS_SEAM],
  [JOBS_SEAM.schematic, JOBS_SEAM],
  [SUBSCRIPTION_SEAM.schematic, SUBSCRIPTION_SEAM],
  [RESPONDER_SEAM.schematic, RESPONDER_SEAM],
]);

/**
 * Lists every wired family's seam, in registration order.
 *
 * The registry's only accessor. A lookup-by-name helper was deliberately NOT kept
 * alongside it: every schematic imports its own spec directly, which is type-safe and
 * needs no non-null assertion, so a by-name lookup had no reader outside the tests —
 * dead surface by the rule that every declared symbol must be read on a real code path.
 * A test needing one builds it from this list.
 *
 * @returns The seams
 */
export function listSeamSpecs(): readonly SeamSpec[] {
  return [...SEAM_REGISTRY.values()];
}

/**
 * Swaps every family that a HOST scaffolds into a generator mode's shape.
 *
 * Applied by both accessors below, because each of these families has a real
 * registration site in BOTH modes — `registerGeneratedRoutes(app.router)` for
 * the controller family, `HealthPlugin({ indicators })` for health — so the host
 * scaffolds the barrel either way and only the artifact shape differs.
 *
 * @param specs - The registry's specs
 * @param mode - The target's generator mode
 * @returns The specs, with each family in that mode's shape
 */
function withHostShapes(specs: readonly SeamSpec[], mode: GeneratorMode): readonly SeamSpec[] {
  if (mode === 'class-based') return specs;
  const functional = new Map<string, SeamSpec>([
    [FUNCTIONAL_CONTROLLERS_SEAM.schematic, FUNCTIONAL_CONTROLLERS_SEAM],
    // `health-indicator` is here rather than in the scan-only set because its
    // barrel IS imported by `setu.config.ts` — the shape has to be right at
    // scaffold time, not only when an artifact is admitted (A2).
    [FUNCTIONAL_HEALTH_SEAM.schematic, FUNCTIONAL_HEALTH_SEAM],
  ]);
  return specs
    .filter((spec) => spec !== INGRESS_SEAM)
    .map((spec) => functional.get(spec.schematic) ?? spec);
}

/**
 * Keeps the messaging families only where their barrel has a place: a class-based
 * project registers the same handlers through the ingress barrel, and one more
 * barrel would deliver each message twice.
 */
function withMessaging(
  specs: readonly SeamSpec[],
  mode: GeneratorMode,
  messaging: boolean,
): readonly SeamSpec[] {
  return messaging && mode !== 'class-based'
    ? specs
    : specs.filter((spec) => spec.barrel !== MESSAGING_BARREL);
}

/**
 * The seams to SCAN a target project with, for its generator mode.
 *
 * The registry describes the class-based shape of each family, because that is
 * the shape whose barrel a `setu.config.ts` imports. Scanning is different: it
 * reads the files a project actually holds, and two families have two shapes.
 * `readArtifactNames` admits a file only when it exports every symbol the barrel
 * will import, so scanning a functional project with a class spec rejects every
 * artifact the CLI itself wrote and reports it as needing regeneration. It does
 * not; the regenerated file is identical.
 *
 * @param installed - The `@setu-ts` packages detected in the target project
 * @param messaging - Whether the project has messaging and the CLI owns its barrel
 * @returns Every family's seam, in the project's own shape
 */
export function scanSeamSpecs(
  installed: ReadonlySet<string>,
  messaging = false,
): readonly SeamSpec[] {
  const mode = generatorMode(installed);
  const withHost = withMessaging(withHostShapes(listSeamSpecs(), mode), mode, messaging).filter(
    (spec) => spec !== JOBS_SEAM || (mode !== 'class-based' && installed.has('queue-plugin')),
  );
  if (mode === 'class-based') return withHost;
  return withHost.map((spec) =>
    spec.schematic === SERVICES_SEAM.schematic ? FUNCTIONAL_SERVICES_SEAM : spec,
  );
}

/**
 * The seams a HOST scaffolds and wires, in its own generator mode.
 *
 * The `service` family is deliberately NOT swapped here, which is the one place
 * this differs from {@linkcode scanSeamSpecs}. `FUNCTIONAL_SERVICES_SEAM` is a
 * convenience re-export with no registration site — M65 states it is "selected
 * explicitly, by generator mode, at the two places that need it: the schematic
 * that renders it and the scan that admits its artifacts", and a host is
 * neither. Swapping it in here would scaffold a barrel nothing imports.
 *
 * The gate then drops any seam whose backing plugin the host does not install,
 * because emitting its barrel would put an unresolvable import in the config.
 *
 * @param installed - Bare `@setu-ts` package names the host registers
 * @param messaging - Whether the host has messaging and the CLI owns its barrel
 * @returns The consumable seams, in registry order
 */
export function hostSeamSpecs(
  installed: ReadonlySet<string>,
  messaging = false,
): readonly SeamSpec[] {
  const mode = generatorMode(installed);
  const shaped = withMessaging(withHostShapes(listSeamSpecs(), mode), mode, messaging);
  // A class-based host receives command, query and event handlers through
  // `DecoratorPlugin`'s ingress barrel, NOT through the Cqrs and Events plugin
  // options. Scaffolding the functional barrels those options read would emit
  // dead surface no class-based schematic writes — and any handler placed there
  // would be registered twice (`seams/ingress.ts`). This is the mirror of
  // `withHostShapes` dropping `INGRESS_SEAM` in functional mode.
  const classBasedIngress =
    mode === 'class-based'
      ? new Set([
          COMMAND_HANDLER_SEAM.schematic,
          QUERY_HANDLER_SEAM.schematic,
          EVENTS_SEAM.schematic,
          JOBS_SEAM.schematic,
        ])
      : new Set<string>();
  return shaped
    .filter((spec) => !classBasedIngress.has(spec.schematic))
    .filter((spec) => spec.requiresPlugin === undefined || installed.has(spec.requiresPlugin));
}
