/**
 * The OpenTelemetry preload a generated Node project starts with (M131a X88-4).
 *
 * Every Redis, AMQP and Kafka driver this framework uses is loaded lazily, by a
 * guarded `await import('ioredis')` that the Workers bundling rule requires. In
 * an ESM application, OpenTelemetry's instrumentations can only patch such an
 * import when the `import-in-the-middle` loader hook is registered BEFORE the
 * driver loads; registering it from inside a plugin is too late, and would need
 * a runtime-specific API in plugin code. So the hook is registered by a preload
 * passed to `node --import`, ahead of the application.
 *
 * Measured on Node 24 (x88-io, 2026-11-02): with this preload a bare
 * `await import('ioredis')` is instrumented; without it, it is not; with
 * `@opentelemetry/instrumentation` not installed, `register` throws, the
 * `catch` swallows it, and the application starts with nothing wrapped. That
 * is what lets every Node project carry the preload, telemetry or not.
 *
 * Node only: Deno and Bun scripts carry no preload, since OpenTelemetry's
 * auto-instrumentation records `unsupported platform` there anyway.
 *
 * @module
 */

/** The preload's path, relative to the project (or workspace member) root. */
export const TELEMETRY_PRELOAD_PATH: string = 'instrumentation.mjs';

/** The `node` flag that runs the preload before the application. */
export const TELEMETRY_PRELOAD_FLAG: string = `--import ./${TELEMETRY_PRELOAD_PATH}`;

/**
 * The database arm whose driver the preload also hooks: the
 * `setu add database` arm the project runs, when a hook-based driver
 * instrumentation exists for it.
 *
 * @since 0.14.1
 */
export type TelemetryDriverArm = 'pg' | 'mysql2' | 'mongodb';

/** The modules the ESM hook wraps for every project (fetch uses diagnostics_channel). */
const BASE_TELEMETRY_HOOK_MODULES: readonly string[] = [
  'http',
  'https',
  'ioredis',
  'redis',
  '@redis/client',
  '@node-redis/client',
  'amqplib',
  'kafkajs',
];

/** The driver modules each database arm adds. */
const DRIVER_HOOK_MODULES: Readonly<Record<TelemetryDriverArm, readonly string[]>> = {
  pg: ['pg', 'pg-pool'],
  mysql2: ['mysql2', 'mysql2/promise'],
  mongodb: ['mongodb'],
};

/** The driver dependency that names each arm. */
const DRIVER_DEPENDENCIES: Readonly<Record<TelemetryDriverArm, readonly string[]>> = {
  pg: ['pg'],
  mysql2: ['mysql2'],
  mongodb: ['mongodb'],
};

/**
 * The modules the preload's loader hook wraps: the base set, plus the project's
 * database driver when an arm is given (the `pg` arm hooks `pg` and
 * `pg-pool`).
 *
 * @param arm - The project's database arm, when it has one
 * @returns The hook module list
 * @since 0.14.1
 */
export function telemetryHookModules(arm?: TelemetryDriverArm): readonly string[] {
  return arm === undefined
    ? BASE_TELEMETRY_HOOK_MODULES
    : [...BASE_TELEMETRY_HOOK_MODULES, ...DRIVER_HOOK_MODULES[arm]];
}

/** The hook modules the arm-less preload wraps (fixed set). @since 0.14.1 */
export const TELEMETRY_HOOK_MODULES: readonly string[] = telemetryHookModules();

/**
 * Reads a project's database arm from its dependency names: the first driver
 * the manifests declare. Prisma names no driver here on purpose — Prisma on
 * MySQL runs through the mariadb adapter, which has no OpenTelemetry
 * instrumentation, so the project stays uninstrumented and the CLI says so.
 *
 * @param dependencies - The dependency names the project's manifests declare
 * @returns The database arm, or `undefined` when none matches
 * @since 0.14.1
 */
export function telemetryArmOfDependencies(
  dependencies: Iterable<string>,
): TelemetryDriverArm | undefined {
  const names = new Set(dependencies);
  for (const [arm, markers] of Object.entries(DRIVER_DEPENDENCIES) as [
    TelemetryDriverArm,
    readonly string[],
  ][]) {
    if (markers.some((marker) => names.has(marker))) return arm;
  }
  return undefined;
}

/**
 * Builds the preload's contents, hooking the project's database driver when an
 * arm is given.
 *
 * @param arm - The project's database arm, when it has one
 * @returns The preload file contents
 * @since 0.14.1
 */
export function telemetryPreloadContents(arm?: TelemetryDriverArm): string {
  const modules = telemetryHookModules(arm);
  return `// Registers OpenTelemetry's ESM loader hook before the application loads, so
// the Redis, AMQP and Kafka drivers the plugins import lazily can be traced.
// The start scripts and the image run this with \`node --import\`.
//
// Without @opentelemetry/instrumentation installed this does nothing and the
// application starts normally. \`setu add telemetry\` installs it.
import { register } from 'node:module';

try {
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, {
    data: {
      include: [
${modules.map((name) => `        '${name}',`).join('\n')}
      ],
    },
  });
} catch {
  // No instrumentation package: start without the hook.
}
`;
}

/** The preload's contents without a database driver (fixed set). @since 0.14.1 */
export const TELEMETRY_PRELOAD_CONTENTS: string = telemetryPreloadContents();
