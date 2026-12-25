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
 * `@opentelemetry/instrumentation` not installed, resolving the hook throws, the
 * `catch` swallows it, and the application starts with nothing wrapped. That
 * is what lets every Node project carry the preload, telemetry or not.
 *
 * Worker threads inherit `--import`, and no plugin enables an instrumentation
 * inside one, so the preload registers its hook on the main thread only. It
 * resolves the hook first, so a project without the instrumentation package
 * starts no loader thread either.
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
 * A database driver the preload also hooks, when the project declares it and a
 * hook-based instrumentation exists for it.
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
  // Prisma on PostgreSQL runs the pg driver under its adapter.
  pg: ['pg', '@prisma/adapter-pg'],
  mysql2: ['mysql2'],
  mongodb: ['mongodb'],
};

/** Every driver, in the order the preload lists them. */
const DRIVER_ARMS: readonly TelemetryDriverArm[] = ['pg', 'mysql2', 'mongodb'];

/**
 * The modules the preload's loader hook wraps: the base set, plus those of each
 * database driver given (`pg` hooks `pg` and `pg-pool`).
 *
 * @param arms - The drivers the project declares
 * @returns The hook module list
 * @since 0.14.1
 */
export function telemetryHookModules(arms: readonly TelemetryDriverArm[] = []): readonly string[] {
  return [
    ...BASE_TELEMETRY_HOOK_MODULES,
    ...DRIVER_ARMS.filter((arm) => arms.includes(arm)).flatMap((arm) => DRIVER_HOOK_MODULES[arm]),
  ];
}

/** The hook modules the arm-less preload wraps (fixed set). @since 0.14.1 */
export const TELEMETRY_HOOK_MODULES: readonly string[] = telemetryHookModules();

/**
 * Reads every database driver a project's dependency names declare. Prisma on
 * MySQL names none on purpose: it runs through the mariadb adapter, which has no
 * OpenTelemetry instrumentation, so it stays uninstrumented and the CLI says so.
 *
 * @param dependencies - The dependency names the project's manifests declare
 * @returns The drivers, in the order the preload lists them
 * @since 0.15.0
 */
export function telemetryArmsOfDependencies(
  dependencies: Iterable<string>,
): readonly TelemetryDriverArm[] {
  const names = new Set(dependencies);
  return DRIVER_ARMS.filter((arm) =>
    DRIVER_DEPENDENCIES[arm].some((dependency) => names.has(dependency)),
  );
}

/** Every set of drivers a project can declare, the empty one first. */
function driverSets(): readonly (readonly TelemetryDriverArm[])[] {
  return DRIVER_ARMS.reduce<readonly (readonly TelemetryDriverArm[])[]>(
    (sets, arm) => [...sets, ...sets.map((set) => [...set, arm])],
    [[]],
  );
}

/**
 * Whether a preload is one the CLI wrote, for any set of drivers, so a run may
 * replace it. Anything else is the developer's.
 *
 * @param contents - The file on disk
 * @returns Whether the text is the CLI's own
 * @since 0.15.0
 */
export function isGeneratedTelemetryPreload(contents: string): boolean {
  return driverSets().some(
    (arms) =>
      contents === telemetryPreloadContents(arms) || contents === everyThreadPreloadContents(arms),
  );
}

/**
 * Builds the preload's contents, hooking the project's database drivers.
 *
 * @param arms - The drivers the project declares
 * @returns The preload file contents
 * @since 0.14.1
 */
export function telemetryPreloadContents(arms: readonly TelemetryDriverArm[] = []): string {
  const modules = telemetryHookModules(arms);
  return `// Registers OpenTelemetry's ESM loader hook before the application loads, so
// the Redis, AMQP and Kafka drivers the plugins import lazily can be traced.
// The start scripts and the image run this with \`node --import\`.
//
// Without @opentelemetry/instrumentation installed this does nothing and the
// application starts normally. \`setu add telemetry\` installs it.
import { register } from 'node:module';
import { isMainThread } from 'node:worker_threads';

// Worker threads run this file too, and nothing there uses the hook.
if (isMainThread) {
  try {
    register(import.meta.resolve('@opentelemetry/instrumentation/hook.mjs'), {
      data: {
        include: [
${modules.map((name) => `          '${name}',`).join('\n')}
        ],
      },
    });
  } catch {
    // No instrumentation package: start without the hook.
  }
}
`;
}

/**
 * The preload releases before 0.15.0 wrote, which registered the hook in every
 * thread. Kept so `setu add telemetry` still recognises that file as its own.
 */
function everyThreadPreloadContents(arms: readonly TelemetryDriverArm[]): string {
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
${telemetryHookModules(arms)
  .map((name) => `        '${name}',`)
  .join('\n')}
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
