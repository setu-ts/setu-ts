/**
 * What a workspace's runtime target changes about the workspace itself.
 *
 * A Setu workspace was a **Deno** workspace by construction, which contradicted
 * the framework's own headline claim: Node and Bun are supported runtimes, a
 * scaffolded standalone project already runs on both, and only the MONOREPO was
 * Deno-only — which is precisely where the application generator lives.
 *
 * Declared as one record per runtime, the way {@linkcode BrokerSpec} is, so a
 * runtime difference is stated once rather than switched on at each of a dozen
 * render sites. Everything here was measured against real toolchains rather than
 * inferred:
 *
 * - **Bun needs no root shape of its own.** `bun install` reads npm `workspaces`
 *   from `package.json`, so `deno` and `npm` are the only two manifest kinds. What
 *   Bun changes is the COMMANDS, which is why
 *   {@linkcode WorkspaceRuntimeProfile.runScript} exists beside `manifestKind`: a
 *   next step derived from the shape alone tells a Bun developer to run `npm
 *   start`. It also installs into each member's own `node_modules` rather than
 *   only a hoisted root, which both generated ignore files account for.
 * - **Members install the framework from the npm registry under its own names.**
 *   No registry mapping is needed, so the workspace root carries no `.npmrc`.
 * - **A sibling library resolves by its package NAME under npm too**, through the
 *   symlinks npm creates in the root `node_modules` — the same property the Deno
 *   arm relies on, so libraries need no per-runtime design.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';

import type { TargetRuntime } from '../constants.ts';
import { GENERATED_LINE_WIDTH } from '../templates/root-settings.ts';
import { isMissingPath } from '../utils/filesystem-errors.ts';
import { readJsonManifest } from '../utils/manifest-reader.ts';
import { RuntimeMarkerUnreadableError, startScript } from '../utils/runtime-detector.ts';

/** The root manifest shape a workspace is defined by. */
export type WorkspaceManifestKind = 'deno' | 'npm';

/** How a workspace's runtime target renders. */
export interface WorkspaceRuntimeProfile {
  /** The `--runtime` value that selects it. */
  readonly runtime: TargetRuntime;
  /** One line for `--help` and the workspace README. */
  readonly description: string;
  /**
   * Which root manifest declares the members.
   *
   * Only two, because Bun reads npm's: `deno.json` with a `workspace` array of
   * globs, or `package.json` with a `workspaces` array.
   */
  readonly manifestKind: WorkspaceManifestKind;
  /** The root manifest's filename. */
  readonly rootManifestFile: string;
  /**
   * The key in it that lists the member globs.
   *
   * Deno's is singular and npm's is plural, which is exactly the kind of
   * difference that produces a command reading the right file for the wrong key
   * and reporting that the workspace is malformed.
   */
  readonly globKey: string;
  /**
   * Renders a member glob the way this toolchain matches it.
   *
   * Deno takes `./apps/*`; npm matches the pattern as written and conventionally
   * has no `./`. Both resolve the same directories, but a glob written in the
   * other's style is a glob that silently matches nothing.
   *
   * @param directory - The directory members live in
   * @returns The glob
   */
  readonly memberGlob: (directory: string) => string;
  /**
   * Renders an environment read with a fallback, as SOURCE for a generated file.
   *
   * One form on every runtime — `process.env.X || fallback`: Deno 2.8+ type-checks
   * `process` (its Node types are built in), so the Node form is the portable one
   * and the environment reads in a generated file are the same text on Deno, Node
   * and Bun. The read
   * sits on ONE line whenever it fits the generated width budget — the form
   * Prettier keeps on npm targets and `deno fmt` keeps on Deno alike; only a
   * read too long for any generated line keeps the wrapped form `deno fmt`
   * prints for an overflowing chain. A transport's connection value, each
   * sibling's host in the discovery map, the vector-store adapter module and
   * the registrations `setu add` prints all read this.
   *
   * @param variable - The environment variable to read
   * @param fallback - The value to use when it is unset
   * @returns The expression, as source
   */
  readonly envRead: (variable: string, fallback: string) => string;
  /**
   * Renders a conditional environment spread as SOURCE for a generated file.
   *
   * For the values a plugin option takes only when PRESENT: under
   * `exactOptionalPropertyTypes` an unset read cannot be assigned to the
   * optional property, so the option is spread in only when the variable is
   * non-empty. There is deliberately no fallback in the source: the local value
   * lives in the generated dotenv pair, and a deployed member without the
   * variable keeps the plugin's own fallback.
   *
   * @param variable - The environment variable to read
   * @param property - The option property the value is passed under
   * @returns The spread, as source
   */
  readonly envConditionalSpread: (variable: string, property: string) => string;
  /**
   * Renders an environment READ with no fallback, as SOURCE for a generated file.
   *
   * The same one form every runtime uses — the discovery arm reads `process.env`
   * on Deno too, because Deno 2.8+ type-checks it. A caller decides what an unset
   * read means — this renders only the read, because a generated file must never
   * invent a value the operator did not choose.
   *
   * @param variable - The environment variable to read
   * @returns The expression, as source
   */
  readonly envGet: (variable: string) => string;
  /** What a developer runs to install the workspace's dependencies. */
  readonly install: string;
  /** What invokes this workspace's dependency-aware development runner. */
  readonly runAll: string;
  /**
   * The toolchain's own recursion over every member's and library's `test` (M122). Measured for
   * all three: every package with a `test` script runs even after one fails, one without it is
   * skipped, and the exit code is the failure's. npm's `--workspaces` and Bun's `*` filter leave
   * the root out, so a root `test` script may run it. Deno's recursion (and `--filter '*'`)
   * INCLUDES the root: a root `test` task running it calls itself without end (measured: thousands
   * of nested runs in 30 s), so a Deno root carries no `test` task — see {@linkcode rootTestTask}.
   */
  readonly testAll: string;
  /** Whether the root manifest may carry a `test` entry that runs {@linkcode testAll}. */
  readonly rootTestTask: boolean;
  /** What a developer runs at the root to test every member. */
  readonly testFromRoot: string;
  /**
   * Renders the command that runs one named script in the current directory.
   *
   * Bun is why this exists rather than a branch on
   * {@linkcode WorkspaceRuntimeProfile.manifestKind}: it shares npm's manifest
   * shape and NOT its commands, so a next step derived from the shape tells a Bun
   * developer to run `npm start` in a workspace whose install line says
   * `bun install`.
   *
   * @param script - The script or task name, e.g. `start`
   * @returns The command to run it
   */
  readonly runScript: (script: string) => string;
  /** The lockfile this toolchain writes, for `.gitignore` and image copies. */
  readonly lockfile: string;
}

/**
 * The budget a one-line environment read must fit inside to be written on one
 * line: `GENERATED_LINE_WIDTH` minus the tightest line a generated file gives a
 * read — the Kafka arm's `brokers: [...]` element, at column ten — minus the
 * element's trailing comma.
 *
 * A read over the budget keeps the wrapped form `deno fmt` itself prints for an
 * overflowing chain (measured on the Service Bus emulator connection: the
 * one-line form fails `deno fmt --check`, and no generated layout breaks a
 * chain inside a returned literal), so the read is one line everywhere the
 * file can carry it — the form Prettier keeps on npm targets and `deno fmt`
 * keeps on Deno alike, which is what keeps each environment read the same text
 * across the toolchains.
 */
const ONE_LINE_ENV_READ_BUDGET = GENERATED_LINE_WIDTH - 11;

/**
 * Renders an environment read — the one form every runtime uses, because Deno
 * 2.8+ type-checks `process` (its Node types are built in).
 *
 * `process.env.X` rather than `process.env['X']`: every variable this renders is
 * a generated SCREAMING_SNAKE name, so the dot form is always valid, and it is
 * what a reader of the generated file expects to see. The read sits on ONE line
 * whenever it fits the budget above; the enclosing call is broken by
 * `renderPluginCall` or the module's own layout when the read does not fit.
 *
 * @param variable - The environment variable
 * @param fallback - The value when unset
 * @returns The expression, as source
 */
function nodeEnvRead(variable: string, fallback: string): string {
  const read = `process.env.${variable}`;
  const literal = stringLiteral(fallback);
  const single = `${read} || ${literal}`;
  return single.length <= ONE_LINE_ENV_READ_BUDGET ? single : `${read} ||\n          ${literal}`;
}

/**
 * Renders a conditional environment spread — the one form every runtime uses,
 * because Deno 2.8+ type-checks `process` (its Node types are built in).
 *
 * No assertion here: `process.env` reads answer `string | undefined`, and the
 * generated projects check without `exactOptionalPropertyTypes` — Deno's default
 * compiler options included — where the optional option property accepts the
 * union as-is; the spread of the conditional keeps the property optional even
 * under it (measured, deno 2.9.6). The generated ESLint (typescript-eslint
 * recommended) refuses a `!` outright. The `?` and `:` lines sit two columns
 * past the spread, which is where `deno fmt` keeps the ternary's continuations
 * at the nesting these generated files use.
 *
 * @param variable - The environment variable
 * @param property - The option property the value is passed under
 * @returns The spread, as source
 */
function nodeEnvConditionalSpread(variable: string, property: string): string {
  return (
    `...(process.env.${variable}` +
    `\n          ? { ${property}: process.env.${variable} }` +
    '\n          : {}' +
    ')'
  );
}

/**
 * Renders an environment read with no fallback.
 *
 * @param variable - The environment variable to read
 * @returns The expression, as source
 */
function nodeEnvGet(variable: string): string {
  return `process.env.${variable}`;
}

/**
 * Renders a value as a TypeScript string literal that evaluates to exactly that
 * value.
 *
 * The fallback reaches generated source from `--broker-url` and from a
 * workspace manifest a developer may have edited, so it is never interpolated
 * raw: a quote in it would close the literal and the rest would run as code in
 * every member. Single-quoted as the generated files are, byte-identical for
 * any value holding no quote, backslash or control character; a value holding
 * a single quote and no double quote takes double quotes instead, which is the
 * form `deno fmt` itself picks, so the generated file still formats clean.
 *
 * @param value - The value to render
 * @returns A string literal evaluating to `value`
 */
export function stringLiteral(value: string): string {
  // JSON.stringify escapes the backslash, the double quote and every C0
  // control character, which is exactly what a double-quoted literal needs.
  const doubleQuoted = JSON.stringify(value);
  if (value.includes("'") && !value.includes('"')) return doubleQuoted;
  // Each JSON escape pair is consumed whole, so a `\\` is never read as the
  // start of a `\"` that follows it.
  const body = doubleQuoted
    .slice(1, -1)
    .replace(/\\.|'/g, (token) => (token === '\\"' ? '"' : token === "'" ? "\\'" : token));
  return `'${body}'`;
}

/**
 * The root `dev` task's grant BEFORE M98c scoped an environment read into it,
 * kept for exactly one reader: `setu devtool enable`, which widens an existing
 * workspace root's `dev` task in place and must recognize the unmodified CLI
 * output to do it. Anything else in the root task — a developer's own edit — is
 * refused by name rather than widened, so a hand-written grant is never
 * silently replaced.
 */
export const LEGACY_DENO_RUN_ALL = 'deno run --allow-read --allow-run --allow-net scripts/dev.ts';

/**
 * The three environment variable names the devtool contract publishes, as the
 * scoped `--allow-env` list spells them.
 *
 * Measured under the previous unscoped read-free grant: `Deno.env.get` answers
 * `NotCapable` for every name, so the runner could not read the pair the
 * launcher handed it at all. Under the scoped grant it reads exactly these
 * three and still answers `NotCapable` for `HOME` — the scoping is the
 * least-privilege answer, not decoration. Renaming any of these is a breaking
 * change to every scaffolded project (the names are approved CLI surface).
 */
export const DEVTOOL_ENV_NAMES: readonly string[] = [
  'SETU_DEVTOOL_SESSION_ID',
  'SETU_DEVTOOL_SESSION_KEY',
  'SETU_DEVTOOL_MEMBER',
];

const PROFILES: Readonly<Record<TargetRuntime, WorkspaceRuntimeProfile>> = {
  ['deno']: {
    runtime: 'deno',
    description: 'Deno workspace — members resolved by a glob in the root deno.json',
    manifestKind: 'deno',
    rootManifestFile: 'deno.json',
    globKey: 'workspace',
    memberGlob: (directory) => `./${directory}/*`,
    // One environment read on every runtime — Deno 2.8+ type-checks `process`,
    // so the Node renderers are the portable ones (see their docs).
    envRead: nodeEnvRead,
    envConditionalSpread: nodeEnvConditionalSpread,
    envGet: nodeEnvGet,
    install: 'deno install',
    // The scoped `--allow-env` names exactly the three devtool variables the
    // runner forwards per child (see DEVTOOL_ENV_NAMES); passing `env` to
    // `Deno.Command` needs no environment permission, only `--allow-run`, so
    // the read is the entire cost. Unscoped `--allow-env`, or
    // `clearEnv: true` over `Deno.env.toObject()`, was rejected: either would
    // put an UNSCOPED grant on every generated workspace to read three names.
    runAll:
      'deno run --allow-read --allow-run --allow-net ' +
      `--allow-env=${DEVTOOL_ENV_NAMES.join(',')} scripts/dev.ts`,
    runScript: (script) => `deno task ${script}`,
    testAll: 'deno task --recursive test',
    rootTestTask: false,
    testFromRoot: 'deno task --recursive test',
    lockfile: 'deno.lock',
  },
  ['node']: {
    runtime: 'node',
    description: 'npm workspace — members resolved by the root package.json workspaces field',
    manifestKind: 'npm',
    rootManifestFile: 'package.json',
    globKey: 'workspaces',
    memberGlob: (directory) => `${directory}/*`,
    envRead: nodeEnvRead,
    envConditionalSpread: nodeEnvConditionalSpread,
    envGet: nodeEnvGet,
    install: 'npm install',
    runAll: 'node scripts/dev.mjs',
    runScript: (script) => `npm run ${script}`,
    // `--workspaces` rather than `--filter`: npm's own flag, and it runs the
    // script in every workspace that declares it.
    testAll: 'npm run test --workspaces --if-present',
    rootTestTask: true,
    testFromRoot: 'npm test',
    lockfile: 'package-lock.json',
  },
  ['bun']: {
    runtime: 'bun',
    description: 'Bun workspace — npm workspaces, installed and run by Bun',
    manifestKind: 'npm',
    rootManifestFile: 'package.json',
    globKey: 'workspaces',
    memberGlob: (directory) => `${directory}/*`,
    envRead: nodeEnvRead,
    envConditionalSpread: nodeEnvConditionalSpread,
    envGet: nodeEnvGet,
    install: 'bun install',
    runAll: 'bun scripts/dev.mjs',
    runScript: (script) => `bun run ${script}`,
    testAll: "bun run --filter '*' test",
    rootTestTask: true,
    testFromRoot: 'bun run test',
    // Measured: `bun install` populates each MEMBER's `node_modules` as well as
    // the hoisted root — which is why the generated `.gitignore` and
    // `.dockerignore` both name the member locations, not only the root one.
    lockfile: 'bun.lock',
  },
  // Present so the record is total over `TargetRuntime` and the lookup needs no
  // "cannot happen" branch. It is refused before it can be selected: each Worker
  // is its own deploy unit with its own `wrangler.toml`, so a workspace of them is
  // a different topology rather than a runtime swap.
  ['cloudflare-workers']: {
    runtime: 'cloudflare-workers',
    description: 'Not a workspace target — each Worker is its own deploy unit',
    manifestKind: 'npm',
    rootManifestFile: 'package.json',
    globKey: 'workspaces',
    memberGlob: (directory) => `${directory}/*`,
    envRead: nodeEnvRead,
    envConditionalSpread: nodeEnvConditionalSpread,
    envGet: nodeEnvGet,
    install: 'npm install',
    runAll: 'node scripts/dev.mjs',
    runScript: (script) => `npm run ${script}`,
    testAll: 'npm run test --workspaces --if-present',
    rootTestTask: true,
    testFromRoot: 'npm test',
    lockfile: 'package-lock.json',
  },
};

/** The runtimes a workspace can target. */
export const WORKSPACE_RUNTIMES: readonly TargetRuntime[] = ['deno', 'node', 'bun'];

/**
 * Reports whether a runtime can host a workspace.
 *
 * @param runtime - The target
 * @returns True when a workspace can be created for it
 */
export function isWorkspaceRuntime(runtime: TargetRuntime): boolean {
  return WORKSPACE_RUNTIMES.includes(runtime);
}

/**
 * Reads which toolchain an existing project is built with.
 *
 * Detected rather than asked for, because `setu adopt` converts a project that
 * already made this choice: one carrying a `package.json` and no `deno.json` is a
 * Node or Bun project, and wrapping it in a Deno workspace root would produce a
 * workspace whose only member its toolchain cannot install.
 *
 * Node and Bun are told apart by the LOCKFILE first, then by the `start` script,
 * which a project that was never installed still has. With neither naming Bun the
 * answer is `node`: its root shape is what Bun reads too, so the workspace still
 * installs and runs under either, and only the emitted commands differ.
 *
 * A second directory is probed as well. An adoption interrupted after some moves
 * leaves the manifest under the planned member (`apps/<member>`); reading only the
 * original root then re-detects a Deno project as Node, and the workspace's root
 * manifest pins commands its members cannot run.
 *
 * @param fs - The filesystem to probe
 * @param project - The project directory (absolute)
 * @param member - The planned member directory to probe beside it (absolute)
 * @returns The runtime it is built with
 * @throws {RuntimeMarkerUnreadableError} When a marker's metadata cannot be inspected
 */
export async function detectProjectRuntime(
  fs: IFileSystem,
  project: string,
  member?: string,
): Promise<TargetRuntime> {
  const has = async (name: string): Promise<boolean> => {
    for (const dir of member === undefined ? [project] : [project, member]) {
      const path = `${dir}/${name}`;
      try {
        await fs.stat(path);
        return true;
      } catch (cause) {
        // Absent here; the other directory may still hold it. Only a missing
        // path is absence: an access error or a link loop decides nothing, and
        // reading it as absent adopts a Bun project as a Node one. The original
        // failure rides along as `cause`, so the refusal can print its errno code
        // in the same shape as every other inspection refusal.
        if (!isMissingPath(cause)) {
          const failure = new RuntimeMarkerUnreadableError(
            path,
            cause instanceof Error ? cause.message : String(cause),
          );
          failure.cause = cause;
          throw failure;
        }
      }
    }
    return false;
  };

  if ((await has('deno.json')) || (await has('deno.jsonc'))) return 'deno';
  if (!(await has('package.json'))) return 'node';
  if ((await has('bun.lock')) || (await has('bun.lockb'))) return 'bun';
  // A project that was never installed has no lockfile, and its start command is
  // then the one thing that tells a Bun project from a Node one.
  for (const dir of member === undefined ? [project] : [project, member]) {
    const manifest = await readJsonManifest(fs, `${dir}/package.json`);
    if (manifest.kind === 'ok' && startScript(manifest.value).startsWith('bun')) return 'bun';
  }
  return 'node';
}

/**
 * Resolves an already-validated runtime to its profile.
 *
 * Total by construction: the record covers the whole union, so a manifest whose
 * runtime the reader has accepted needs no fallback branch.
 *
 * @param runtime - The workspace's runtime
 * @returns Its profile
 */
export function workspaceProfile(runtime: TargetRuntime): WorkspaceRuntimeProfile {
  return PROFILES[runtime];
}
