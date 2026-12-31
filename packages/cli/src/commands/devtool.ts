/**
 * `setu devtool enable` — enabling the devtool on a project that already
 * exists.
 *
 * `setu new --devtool` and `setu generate app <name> --devtool` only CREATE;
 * this command is the entry point for everything else, and its commonest input
 * is a project scaffolded before the devtool letter existed. It is dispatched
 * before the schematic registry and is deliberately NOT a schematic: a
 * `Schematic` is a pure `(names, options) => GeneratedFile[]` with no I/O,
 * while this reads manifests, merges into them, and refuses.
 *
 * Every write into an existing `deno.json` is a MERGE from the parsed object
 * (the `withDependency` precedent), never a rewrite — except that the `tasks`
 * and `imports` maps are NOT sorted here: `denoTasks` emits tasks in a fixed
 * insertion order, so sorting would put this merge permanently at odds with
 * the emitter. A key already present with a different value refuses by name;
 * one byte-identical to what this command would write is a no-op, which is
 * what makes the command idempotent.
 *
 * @module
 */

import { runWithProjectLock, type IProjectLockDependencies } from '../utils/project-lock.ts';
import {
  exactFrameworkSpecifier,
  FRAMEWORK_RANGE,
  frameworkSpecifier,
} from '../templates/framework-specifier.ts';
import { DENO_CLI_IMPORTS } from '../templates/root-settings.ts';
import type { IFileSystem } from '@setu-ts/common';
import { isMissingPath, failureText } from '../utils/filesystem-errors.ts';
import {
  DOCKERFILE,
  DOCKERIGNORE,
  dryRunLine,
  isPreloadPath,
  logContainerOutcomes,
  workspaceContainerFiles,
} from '../workspace/compose.ts';
import type { WriteOutcome } from '../utils/file-writer.ts';
import { brokerSpec } from '../workspace/transport.ts';
import { detectTargetRuntime } from '../utils/runtime-detector.ts';
import { detectPackageManager, installCommand } from '../utils/package-manager.ts';
import { escapeName } from '../utils/names.ts';

import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import {
  CONFIG_MODULE,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  PROGRAM_NAME,
  VERSION,
} from '../constants.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import { readJsonManifest } from '../utils/manifest-reader.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import {
  readDevtoolSourceNames,
  renderDevtoolSources,
  withDevtoolSourceWiring,
} from '../devtool/sources.ts';
import { nodeDevtoolEnvFileFlag, planNodeDevtool } from '../devtool/npm-manifest.ts';
import type { NodeDevtoolEnvFileFlag } from '../devtool/npm-manifest.ts';
import { envFileDeclaration } from '../diagnostics/env-declaration.ts';
import { reportAgentsHint, withRefreshedBriefs } from '../agents/refresh.ts';
import { dirArgument } from '../utils/dir-argument.ts';
import { devEntryPort, isDevEntry, renderDevEntry } from '../devtool/dev-entry.ts';
import {
  DEFAULT_DEVTOOL_PORT,
  deriveDevTask,
  DEVTOOL_ENTRY_MODULE,
  devtoolCheckTask,
  devtoolDevRunner,
  devtoolRunnerRefusal,
  devtoolRuntimeRefusal,
  factoryRefusal,
  standaloneDevtoolPort,
  starterConfigRefusal,
} from '../devtool/planner.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import {
  joinPath,
  refusedDryRunContainment,
  resolveDir,
  writeFiles,
} from '../utils/file-writer.ts';
import { DISCOVERY_SPECIFIER, SERVICE_PORT_EXPORT } from '../workspace/discovery-module.ts';
import {
  allocateDevtoolPort,
  devtoolRangeStart,
  manifestProblemDetail,
  MAX_PORT,
  MEMBERS_DIR,
  readPortFlag,
  readWorkspaceManifest,
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  type WorkspaceManifest,
} from '../workspace/manifest.ts';
import { assumePortAvailable, type PortProbe } from '../workspace/port-probe.ts';
import { LEGACY_DENO_RUN_ALL, workspaceProfile } from '../workspace/runtime-profile.ts';

import { cliInvocation, cliCheckCommand } from '../templates/project-files.ts';
import { refuseSymlinkedMember, type AncestorManifestWarning } from '../utils/symlinked-member.ts';

/** The import-map key the development entry resolves the plugin through. */
const DEVTOOL_DEPENDENCY = '@setu-ts/diagnostics-plugin';

/**
 * The exact specifier the entry's import must resolve to. The create-time
 * paths pin the same range from `packageImports`, so a project scaffolded with
 * `--devtool` and one enabled later carry the identical entry — which is what
 * makes the byte-identical no-op outcome reachable on both.
 */
const DEVTOOL_IMPORT = frameworkSpecifier('diagnostics-plugin', 'deno');

/** Dependencies reached by the devtool command. */
export interface DevtoolCommandDependencies extends IProjectLockDependencies {
  /** Reports skipped ancestor manifests through the current command. */
  readonly warnAboutAncestorManifest: AncestorManifestWarning;
  /** The filesystem all reads and writes go through. */
  readonly fs: IFileSystem;
  /** The working directory a relative `--dir` resolves against (absolute). */
  readonly cwd: string;
  /**
   * The shell's logical working directory, when it exported a trustworthy one:
   * walked only to refuse a member reached through a link, never to authorize a write.
   */
  readonly logicalCwd?: string;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
  /** Checks whether a candidate port is currently bindable. */
  readonly portAvailable?: PortProbe;
  /** Cooperative interruption signal checked at write boundaries. */
  readonly interrupt?: AbortSignal;
}

/** One planned change to an existing file, or a new file this command creates. */
interface PlannedWrite {
  readonly path: string;
  readonly contents: string;
  /** True when the file does not exist yet — the dry-run wording differs. */
  readonly creating: boolean;
  /** Written only when it does not exist — an existing file is left byte for byte. */
  readonly createOnly?: boolean;
}

/** Appends the agent briefs the planned files make stale, so they are written together. */
async function planBriefWrites(
  fs: IFileSystem,
  dir: string,
  planned: PlannedWrite[],
): Promise<void> {
  for (const brief of (await withRefreshedBriefs(fs, dir, [...planned])).slice(planned.length))
    planned.push({ path: brief.path, contents: brief.contents, creating: false });
}

/** Reads the target manifest and dotenv declaration and plans its conservative merge. */
async function planNodeManifestWrite(
  fs: IFileSystem,
  dir: string,
  planned: PlannedWrite[],
  configSource?: string,
): Promise<string | undefined> {
  const path = joinPath(dir, 'package.json');
  let source: string;
  try {
    source = new TextDecoder().decode(await fs.readFile(path));
  } catch (cause) {
    if (isMissingPath(cause))
      return `No deno.json or package.json in ${escapeName(dir)} — this is not a Setu-TS project.`;
    return `Cannot read ${escapeName(path)} — this is not a readable Setu-TS project: ${escapeName(describeCause(cause))}`;
  }
  if (configSource === undefined) {
    try {
      configSource = new TextDecoder().decode(await fs.readFile(joinPath(dir, CONFIG_MODULE)));
    } catch {
      // The command reports the missing configuration after the manifest's own refusals.
      configSource = '';
    }
  }
  const declaration = await envFileDeclaration(configSource);
  // A declaration the reader cannot follow does not end the command here: the
  // planner keeps an existing script of the CLI's shape with its preload and
  // valid env-file paths (never recomputed from a guess), and every other case
  // is refused with the line to write.
  const envFileFlag: NodeDevtoolEnvFileFlag =
    declaration.kind === 'paths'
      ? nodeDevtoolEnvFileFlag(declaration.paths)
      : declaration.kind === 'unreadable'
        ? { unreadableConfigPath: joinPath(dir, CONFIG_MODULE) }
        : nodeDevtoolEnvFileFlag();
  const plan = planNodeDevtool(source, path, envFileFlag);
  if (!plan.ok) return plan.message;
  if (plan.contents !== undefined) planned.push({ path, contents: plan.contents, creating: false });
  return undefined;
}

/**
 * A `deno.json` opened for merging.
 *
 * Every other top-level key survives untouched: only `tasks` and `imports` are
 * rewritten, and only the keys this command adds. Serialization is
 * insertion-ordered at two-space indent, which is what every other emitter
 * here writes — no sort, because the CLI's own task emitter is
 * insertion-ordered and sorting here would reorder a file the CLI wrote.
 */
interface DenoJsonHandle {
  /** The live tasks map — mutate it to plan an edit. */
  readonly tasks: Record<string, string>;
  /** The tasks map as it was when the file was read. */
  readonly originalTasks: string;
  /** The live imports map — mutate it to plan an edit. */
  readonly imports: Record<string, string>;
  /** The imports map as it was when the file was read. */
  readonly originalImports: string;
  /** Re-serializes the file with the mutated tasks and imports maps. */
  readonly serialize: () => string;
  /** The absolute path, for refusals. */
  readonly path: string;
}

/**
 * Opens a `deno.json` for merging.
 *
 * @param path - The absolute path, for refusals
 * @param source - The file's current contents
 * @returns The handle
 * @throws {SyntaxError} When the source is not JSON — callers refuse with
 * the file named rather than letting this escape
 */
function openDenoJson(path: string, value: unknown): DenoJsonHandle {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('manifest root must be an object');
  }
  const record = value as Record<string, unknown>;
  const rawTasks = record['tasks'];
  const tasks: Record<string, string> =
    rawTasks !== null && typeof rawTasks === 'object'
      ? { ...(rawTasks as Record<string, string>) }
      : {};
  const rawImports = record['imports'];
  const hadImports = rawImports !== null && typeof rawImports === 'object';
  const imports: Record<string, string> = hadImports
    ? { ...(rawImports as Record<string, string>) }
    : {};
  return {
    tasks,
    originalTasks: JSON.stringify(tasks),
    imports,
    originalImports: JSON.stringify(imports),
    path,
    serialize: () => {
      const out: Record<string, unknown> = { ...record, tasks };
      // A file that declared no imports map gains one only when a pin was
      // added — a tasks-only merge (the root widening) must not grow the file
      // with an empty key.
      if (hadImports || Object.keys(imports).length > 0) out['imports'] = imports;
      else delete out['imports'];
      return `${JSON.stringify(out, null, 2)}\n`;
    },
  };
}

type WritableManifestRead =
  | { readonly kind: 'ok'; readonly handle: DenoJsonHandle }
  | { readonly kind: 'missing'; readonly expectedPath: string }
  | { readonly kind: 'refused'; readonly message: string };

async function readWritableDenoManifest(
  fs: IFileSystem,
  directory: string,
): Promise<WritableManifestRead> {
  const candidates = ['deno.json', 'deno.jsonc'] as const;
  for (const file of candidates) {
    const path = joinPath(directory, file);
    const read = await readJsonManifest(fs, path);
    if (read.kind === 'missing') continue;
    if (read.kind === 'unreadable') {
      return {
        kind: 'refused',
        message: `Cannot read ${escapeName(path)} as JSON: ${escapeName(read.reason)}`,
      };
    }
    if (read.format === 'jsonc' || file === 'deno.jsonc') {
      return {
        kind: 'refused',
        message:
          `${escapeName(
            path,
          )} is JSONC (comments, trailing commas); rewriting it would discard them. ` +
          `Add this line under "imports" yourself: ` +
          `"${DEVTOOL_DEPENDENCY}": "${DEVTOOL_IMPORT}"`,
      };
    }
    try {
      return { kind: 'ok', handle: openDenoJson(path, read.value) };
    } catch (cause) {
      return {
        kind: 'refused',
        message: `Cannot read ${escapeName(path)}: ${failureText(cause)}`,
      };
    }
  }
  return { kind: 'missing', expectedPath: joinPath(directory, 'deno.json') };
}

/**
 * Merges one task into a handle's map.
 *
 * @param handle - The manifest being merged into
 * @param key - The task name
 * @param expected - The exact body this command would write
 * @returns The refusal message when the task exists with a DIFFERENT value —
 * a task a developer wrote is theirs, and silently replacing it is the failure
 * mode this command exists to avoid — or `undefined` when merged or already
 * byte-identical
 */
function mergeTask(
  handle: DenoJsonHandle,
  key: string,
  expected: string,
  predecessor?: string,
): string | undefined {
  const current = handle.tasks[key];
  if (current === expected) return undefined;
  if (current !== undefined && current !== predecessor) {
    return (
      `Refusing to replace the existing "${key}" task in ${escapeName(handle.path)}:\n` +
      `  current: ${escapeName(current)}\n` +
      `  would write: ${escapeName(expected)}\n` +
      `A task you wrote is yours to change; update it to match, or remove it, and run this again.`
    );
  }
  handle.tasks[key] = expected;
  return undefined;
}

/** Migrates CLI-owned check tasks and pins the executable used by the locked task. */
function mergeDenoCheck(handle: DenoJsonHandle): string | undefined {
  const modules = 'deno check main.ts setu.config.ts';
  const legacyCli = `deno run -A --no-lock ${exactFrameworkSpecifier('cli')} check`;
  const current = handle.tasks['check'];
  const predecessor =
    current === `${modules} && ${legacyCli}` ||
    current === `${modules} ${DEVTOOL_ENTRY_MODULE} && ${legacyCli}`
      ? current
      : `${modules} && ${cliCheckCommand('deno')}`;
  const refusal = mergeTask(handle, 'check', devtoolCheckTask(), predecessor);
  if (refusal !== undefined) return refusal;
  Object.assign(handle.imports, DENO_CLI_IMPORTS);
  return undefined;
}

/**
 * Merges the diagnostics-plugin pin into a handle's imports map.
 *
 * The development entry imports `@setu-ts/diagnostics-plugin`, so the project
 * MUST declare it or its own check task fails on an unresolvable specifier —
 * which is what a pre-devtool project's import map lacks, and what the
 * create-time paths get from `withDevtool`'s packageImports. Three outcomes,
 * the same contract as the tasks: absent → add; byte-identical → no-op;
 * different → refuse by name (a pin a developer rewrote is theirs).
 *
 * @param handle - The manifest being merged into
 * @param expected - The full specifier to record
 * @returns The refusal message when the specifier exists with a DIFFERENT
 * value, or `undefined` when merged or already byte-identical
 */
function mergeImport(handle: DenoJsonHandle, expected: string): string | undefined {
  const current = handle.imports[DEVTOOL_DEPENDENCY];
  if (current === expected) return undefined;
  if (current !== undefined) {
    return (
      `Refusing to replace the existing "${DEVTOOL_DEPENDENCY}" import in ${escapeName(
        handle.path,
      )}:\n` +
      `  current: ${escapeName(current)}\n` +
      `  would write: ${escapeName(expected)}\n` +
      `A pin you rewrote is yours to change; update it to match, or remove it, and run this again.`
    );
  }
  handle.imports[DEVTOOL_DEPENDENCY] = expected;
  return undefined;
}

/**
 * Collects a rewrite for every manifest whose merges actually changed it.
 *
 * Called only after every merge has succeeded, so a refusal never leaves a
 * half-planned write behind and `--dry-run` reports the exact plan rather than
 * a prediction.
 *
 * @param planned - The write list, appended to in file order
 * @param handles - Every manifest opened for this run
 */
function planManifestWrites(planned: PlannedWrite[], handles: readonly DenoJsonHandle[]): void {
  for (const handle of handles) {
    const tasksChanged = JSON.stringify(handle.tasks) !== handle.originalTasks;
    const importsChanged = JSON.stringify(handle.imports) !== handle.originalImports;
    if (!tasksChanged && !importsChanged) continue;
    planned.push({ path: handle.path, contents: handle.serialize(), creating: false });
  }
}

/** Shares source generation with scaffolding; all reads precede the write transaction. */
async function planSourceWrites(
  deps: DevtoolCommandDependencies,
  dir: string,
  configPath: string,
  config: string,
  planned: PlannedWrite[],
): Promise<void> {
  const installed = await detectPlugins(deps.fs, dir);
  const names = await readDevtoolSourceNames(deps.fs, dir, installed, config);
  const module = renderDevtoolSources(installed, names);
  const modulePath = joinPath(dir, module.path);
  let existing: string | undefined;
  try {
    existing = new TextDecoder().decode(await deps.fs.readFile(modulePath));
  } catch {
    /* Created below. */
  }
  if (existing !== module.contents) {
    planned.push({ path: modulePath, contents: module.contents, creating: existing === undefined });
  }
  const wiring = withDevtoolSourceWiring(config, installed, names.customBackplane === true);
  if (wiring.source !== config) {
    planned.push({ path: configPath, contents: wiring.source, creating: false });
  }
  for (const line of wiring.setup) deps.log(`  In setu.config.ts: ${escapeName(line)}`);
  for (const line of wiring.manual) {
    deps.log(`  Configure the development source in setu.config.ts: ${escapeName(line)}`);
  }
}

/** Prints the command's usage. */
function printUsage(log: (message: string) => void): void {
  log(`Usage: setu devtool enable [member] [--devtool-port <n>] [--dir <path>] [--dry-run]`);
  log('');
  log('Enables the local diagnostics connector on a project that already exists:');
  log('writes main.dev.ts, adds the `dev` and `check` tasks, and widens the root');
  log('workspace `dev` task with the credential-variable grant it forwards.');
  log('');
  log('Inside a workspace the member name is required. Outside one, no member');
  log('name is accepted.');
  log('');
  log('Options:');
  log(
    '  --devtool-port <n>  The loopback port the connector binds (default ' +
      `${DEFAULT_DEVTOOL_PORT} standalone; allocated in a workspace)`,
  );
  log('  --dir <path>        Operate on this directory instead of the CWD');
  log('  --dry-run           Print what would change, write nothing');
}

/** The usage line shared by every subcommand refusal. */
const USAGE = `Usage: setu devtool enable [member] [--devtool-port <n>] [--dir <path>] [--dry-run]`;

/**
 * Runs `setu devtool enable`.
 *
 * @param args - Arguments after the `devtool` verb, already parsed
 * @param deps - Filesystem, working directory, and output sinks
 * @returns `0` on success, `1` on a runtime error, `2` on a usage error
 */
export async function runDevtoolCommand(
  args: ParsedArgs,
  deps: DevtoolCommandDependencies,
): Promise<number> {
  if (args.flags['help'] === true || args.flags['h'] === true) {
    printUsage(deps.log);
    return EXIT_OK;
  }
  if (args.positionals[0] !== 'enable') {
    deps.error(USAGE);
    return EXIT_USAGE;
  }

  const requestedPort = readPortFlag(args.flags, 'devtool-port');
  if (!requestedPort.ok) {
    deps.error(requestedPort.message);
    return EXIT_USAGE;
  }

  // A member reached through a link refuses before anything is read or planned:
  // enabling writes the member's entry, tasks and policy, and a link would put
  // them wherever it points.
  const refusal = await refuseSymlinkedMember(
    deps.fs,
    deps.logicalCwd,
    stringFlag(args.flags, 'dir'),
    deps.cwd,
    'setu devtool enable <member>',
    deps.warnAboutAncestorManifest,
  );
  if (refusal !== undefined) return reportInapplicable(deps, refusal);
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const memberName = args.positionals[1];

  return await runWithProjectLock(
    deps,
    dir,
    args.flags['dry-run'] !== true,
    'devtool enable',
    async () => {
      const read = await readWorkspaceManifest(deps.fs, dir);
      if (read.ok) {
        for (const warning of read.warnings) deps.error(`warning: ${warning}`);
        return enableInWorkspace(read.manifest, dir, memberName, requestedPort.port, args, deps);
      }
      // An unusable manifest may still govern this directory. Only absence allows
      // planning standalone files.
      if (read.problem.kind === 'unreadable') return reportInapplicable(deps, read.problem.message);
      if (read.problem.kind !== 'absent') {
        deps.error(
          `A ${WORKSPACE_MANIFEST} exists in ${escapeName(dir)} but cannot be read (version` +
            ` ${
              read.problem.kind === 'unsupported-version'
                ? escapeName(String(read.problem.version))
                : 'unknown or invalid'
            }),` +
            ` so the devtool cannot tell whether this is a workspace. Fix or remove the manifest first.`,
        );
        const detail = manifestProblemDetail(read.problem);
        if (detail !== undefined) deps.error(detail);
        return EXIT_ERROR;
      }
      return enableStandalone(dir, memberName, requestedPort.port, args, deps);
    },
  );
}

/** Why an inapplicable project was refused, worded the way the plan names. */
function reportInapplicable(deps: DevtoolCommandDependencies, message: string): number {
  deps.error(message);
  return EXIT_ERROR;
}

/**
 * Enables the devtool on one member of an existing workspace: the member's dev
 * entry and tasks, the root `dev` task's grant, and the recorded devtool port.
 *
 * @param manifest - The workspace as it currently reads
 * @param dir - The workspace root (absolute)
 * @param memberName - The `enable` subcommand's member positional
 * @param requestedPort - The explicit `--devtool-port`, when given
 * @param args - The parsed arguments, read for `--dry-run`
 * @param deps - Filesystem, working directory, and output sinks
 * @returns The exit code
 */
async function enableInWorkspace(
  manifest: WorkspaceManifest,
  dir: string,
  memberName: string | undefined,
  requestedPort: number | undefined,
  args: ParsedArgs,
  deps: DevtoolCommandDependencies,
): Promise<number> {
  const runtimeRefusal = devtoolRuntimeRefusal(manifest.runtime, 'enable');
  if (runtimeRefusal !== undefined) return reportInapplicable(deps, runtimeRefusal);

  if (memberName === undefined) {
    deps.error(
      `A member name is required inside a workspace: \`${cliInvocation(manifest.runtime)} devtool enable <member>\`.` +
        ` Members: ${
          manifest.members.map((member) => escapeName(member.name)).join(', ') || 'none'
        }.`,
    );
    return EXIT_USAGE;
  }

  const member = manifest.members.find((candidate) => candidate.name === memberName);
  if (member === undefined) {
    deps.error(
      `Workspace member "${escapeName(memberName)}" is not in ${WORKSPACE_MANIFEST}.` +
        ` Members: ${
          manifest.members.map((entry) => escapeName(entry.name)).join(', ') || 'none'
        }.`,
    );
    return EXIT_ERROR;
  }
  const memberRoot = joinPath(MEMBERS_DIR, member.name);
  // From the workspace root the member is named, not walked to: its entry under
  // the root must not be a link either, for the same reason.
  const memberRefusal = await refuseSymlinkedMember(
    deps.fs,
    undefined,
    joinPath(dir, memberRoot),
    dir,
    `setu devtool enable ${escapeName(member.name)}`,
    deps.warnAboutAncestorManifest,
  );
  if (memberRefusal !== undefined) return reportInapplicable(deps, memberRefusal);

  const configPath = joinPath(dir, memberRoot, CONFIG_MODULE);
  let configSource: string;
  try {
    configSource = new TextDecoder().decode(await deps.fs.readFile(configPath));
  } catch {
    return reportInapplicable(
      deps,
      `No ${CONFIG_MODULE} in ${escapeName(
        joinPath(memberRoot),
      )} — this is not a Setu-TS project member.`,
    );
  }
  // Starter FIRST. `LEGACY_FACTORY_SHAPES` carries the pre-devtool starter
  // signature too, so a starter-composed project scaffolded before this letter
  // matches the legacy check as well — and that check's remedy is the
  // PLUGIN-LIST signature, which a developer following it would apply by
  // rewriting `createFullStackAppFromConfig` away. The starter refusal is the
  // true one for that project (a starter owns its construction, so the devtool
  // can never be enabled there at all), and it has no cannot-classify
  // fallback, so evaluating it first cannot mask a legacy plugin-list factory —
  // that shape is not async and never matches it.
  const starter = starterConfigRefusal(configSource);
  if (starter !== undefined) return reportInapplicable(deps, starter);
  const legacy = factoryRefusal(configSource);
  if (legacy !== undefined) return reportInapplicable(deps, legacy);

  const handles: DenoJsonHandle[] = [];
  const planned: PlannedWrite[] = [];

  if (manifest.runtime === 'node') {
    const refusal = await planNodeManifestWrite(
      deps.fs,
      joinPath(dir, memberRoot),
      planned,
      configSource,
    );
    if (refusal !== undefined) return reportInapplicable(deps, refusal);
  } else {
    const memberRead = await readWritableDenoManifest(deps.fs, joinPath(dir, memberRoot));
    if (memberRead.kind === 'missing') {
      return reportInapplicable(
        deps,
        `No deno.json in ${escapeName(joinPath(memberRoot))} — this is not a Setu-TS project member.`,
      );
    }
    if (memberRead.kind === 'refused') {
      deps.error(memberRead.message);
      return EXIT_ERROR;
    }
    const memberHandle = memberRead.handle;
    const pinRefusal = frameworkPinRefusal(memberHandle);
    if (pinRefusal !== undefined) return reportInapplicable(deps, pinRefusal);
    const memberManifestPath = memberHandle.path;
    handles.push(memberHandle);

    const start = memberHandle.tasks['start'];
    if (start === undefined) {
      return reportInapplicable(
        deps,
        `The member has no "start" task in ${escapeName(
          memberManifestPath,
        )}; the devtool derives the` +
          ` \`dev\` task from it, and there is nothing to derive from.`,
      );
    }
    const devTask = deriveDevTask(start);
    if (devTask === undefined) {
      return reportInapplicable(
        deps,
        `Cannot derive a "dev" task from the current "start" task:\n` +
          `  ${escapeName(start)}\n` +
          `The devtool requires a start task that runs main.ts directly, so the two tasks` +
          ` differ only in the entry module. Change the entry, then run this again.`,
      );
    }
    const devRefusal = mergeTask(memberHandle, 'dev', devTask);
    if (devRefusal !== undefined) return reportInapplicable(deps, devRefusal);
    const checkRefusal = mergeDenoCheck(memberHandle);
    if (checkRefusal !== undefined) return reportInapplicable(deps, checkRefusal);
    // The entry imports the diagnostics plugin, so the MEMBER's import map must
    // pin it — the root map is untouched: the root has no development entry of
    // its own.
    const importRefusal = mergeImport(memberHandle, DEVTOOL_IMPORT);
    if (importRefusal !== undefined) return reportInapplicable(deps, importRefusal);

    // The root `dev` task is a MODIFICATION of an existing string, not an added
    // key, and `managedFiles` contains no deno.json — so this command is the
    // only place it can happen. Three outcomes: unmodified CLI output is
    // widened; already widened is a no-op; anything else is the developer's edit
    // and refuses with its current value.
    const rootRead = await readWritableDenoManifest(deps.fs, dir);
    if (rootRead.kind === 'missing') {
      return reportInapplicable(
        deps,
        `No deno.json in ${escapeName(
          dir,
        )}: a Deno workspace root declares one, and the root \`dev\`` +
          ` task's grant must be widened in place for the devtool to run.`,
      );
    }
    if (rootRead.kind === 'refused') {
      deps.error(rootRead.message);
      return EXIT_ERROR;
    }
    const rootHandle = rootRead.handle;
    const rootPins = frameworkPinRefusal(rootHandle);
    if (rootPins !== undefined) return reportInapplicable(deps, rootPins);
    const rootManifestPath = rootHandle.path;
    handles.push(rootHandle);
    const expectedRunAll = workspaceProfile('deno').runAll;
    const currentRunAll = rootHandle.tasks['dev'];
    if (currentRunAll === expectedRunAll) {
      // Already widened — a workspace created after the grant existed.
    } else if (currentRunAll === LEGACY_DENO_RUN_ALL) {
      // Mutated only; planManifestWrites renders it once, after every merge has
      // succeeded.
      rootHandle.tasks['dev'] = expectedRunAll;
    } else {
      return reportInapplicable(
        deps,
        `Refusing to replace the existing "dev" task in ${escapeName(rootManifestPath)}:\n` +
          `  current: ${currentRunAll === undefined ? '(none)' : escapeName(currentRunAll)}\n` +
          `  would write: ${escapeName(expectedRunAll)}\n` +
          `A task you wrote is yours to change; update it to match, or remove it, and run this again.`,
      );
    }
  }

  // The root `dev` task is only half the handoff: the SCRIPT it runs has to
  // read the three variables and hand them to one child. A workspace created
  // before the devtool carries the old runner, which nothing regenerates —
  // widening the task above while leaving that script stale is a command that
  // reports success and leaves the connector unreachable.
  const runner = devtoolDevRunner(manifest.runtime);
  const runnerPath = joinPath(dir, runner.path);
  let existingRunner: string | undefined;
  try {
    existingRunner = new TextDecoder().decode(await deps.fs.readFile(runnerPath));
  } catch {
    existingRunner = undefined;
  }
  const runnerRefusal = devtoolRunnerRefusal(existingRunner, runner.path);
  if (runnerRefusal !== undefined) return reportInapplicable(deps, runnerRefusal);

  if (
    member.devtoolPort !== undefined &&
    requestedPort !== undefined &&
    member.devtoolPort !== requestedPort
  ) {
    return reportInapplicable(
      deps,
      `Member ${escapeName(
        member.name,
      )} already uses devtool port ${member.devtoolPort}; use ports --reallocate to move it.`,
    );
  }
  const devtoolPort =
    member.devtoolPort ?? (await resolveDevtoolPort(manifest, requestedPort, deps));
  if (typeof devtoolPort === 'string') return reportInapplicable(deps, devtoolPort);

  const entryPath = joinPath(dir, memberRoot, DEVTOOL_ENTRY_MODULE);
  const entry = renderDevEntry(
    {
      devtoolPort,
      port: { symbol: SERVICE_PORT_EXPORT, from: DISCOVERY_SPECIFIER },
    },
    manifest.runtime,
  );
  let existingEntry: string | undefined;
  try {
    existingEntry = new TextDecoder().decode(await deps.fs.readFile(entryPath));
  } catch {
    existingEntry = undefined;
  }
  if (existingEntry !== undefined && !isDevEntry(existingEntry, devtoolPort)) {
    return reportInapplicable(
      deps,
      `Refusing to overwrite ${escapeName(
        joinPath(memberRoot, DEVTOOL_ENTRY_MODULE),
      )}: it exists with` +
        ` different contents. The file is yours once written — review it, remove it, and` +
        ` run this again.`,
    );
  }

  const nextManifest: WorkspaceManifest = {
    ...manifest,
    devtoolBasePort: manifest.devtoolBasePort ?? requestedPort ?? devtoolRangeStart(manifest),
    members: manifest.members.map((entry_) =>
      entry_.name === member.name ? { ...entry_, devtoolPort } : entry_,
    ),
  };

  for (const file of workspaceContainerFiles(
    nextManifest,
    brokerSpec(manifest.broker, manifest.redisClient),
    workspaceProfile(manifest.runtime),
  )) {
    // The Dockerfile and the ignore file are the devtool's own; the preload is
    // the member's, and it is kept create-only so the filter is widened to it.
    if (file.path !== DOCKERFILE && file.path !== DOCKERIGNORE && !isPreloadPath(file.path))
      continue;
    planned.push({
      ...file,
      path: joinPath(dir, file.path),
      creating: false,
    });
  }
  planManifestWrites(planned, handles);
  await planSourceWrites(deps, joinPath(dir, memberRoot), configPath, configSource, planned);
  if (existingRunner === undefined) {
    planned.push({ path: runnerPath, contents: runner.contents, creating: true });
  }
  // An accepted older rendering (the 0.8.0 entry) is rewritten to the current one.
  if (existingEntry !== entry) {
    planned.push({ path: entryPath, contents: entry, creating: existingEntry === undefined });
  }
  planned.push({
    path: joinPath(dir, WORKSPACE_MANIFEST),
    contents: renderWorkspaceManifest(nextManifest),
    creating: false,
  });

  for (let index = planned.length - 1; index >= 0; index--) {
    const write = planned[index]!;
    try {
      const existing = new TextDecoder().decode(await deps.fs.readFile(write.path));
      if (existing === write.contents || write.createOnly === true) {
        // A byte-identical file is a no-op, create-only or not. A create-only
        // file that already exists is never written at all — even when the
        // project's own Prettier config laid it out differently than this
        // rendering — so it is not a change to make either.
        planned.splice(index, 1);
      }
    } catch {
      // A missing file is created; a create-only file that is already there is
      // never marked creating.
      if (write.createOnly !== true) planned[index] = { ...write, creating: true };
    }
  }
  await planBriefWrites(deps.fs, dir, planned);
  if (args.flags['dry-run'] === true) {
    if (await refusedDryRunContainment(deps, planned as readonly GeneratedFile[], dir))
      return EXIT_ERROR;
    for (const write of planned) deps.log(await dryRunLine(deps.fs, write));
    return EXIT_OK;
  }

  if (planned.length === 0) {
    deps.log(`The devtool is already enabled for ${escapeName(member.name)}; nothing to change.`);
    return EXIT_OK;
  }

  let outcomes: readonly WriteOutcome[];
  try {
    outcomes = await writeFiles(
      deps.fs,
      planned as readonly GeneratedFile[],
      deps.interrupt === undefined ? { root: dir } : { root: dir, signal: deps.interrupt },
    );
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(`Failed to enable the devtool: ${failureText(cause)}`);
    return EXIT_ERROR;
  }

  for (const outcome of outcomes) {
    deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
  }
  logContainerOutcomes(deps.log, outcomes, dir);
  deps.log('');
  deps.log(
    `Enabled the devtool for ${escapeName(member.name)}: the connector listens on` +
      ` 127.0.0.1:${devtoolPort} while the member runs.`,
  );
  deps.log('Next, from the workspace root:');
  if (manifest.runtime === 'node')
    deps.log(`  ${installCommand('node', await detectPackageManager(deps.fs, dir))}`);
  deps.log(
    `  SETU_DEVTOOL_MEMBER=${escapeName(member.name)} ${workspaceProfile(manifest.runtime).runScript('dev')}`,
  );
  deps.log('The launcher supplies the session credentials through the environment.');
  if (
    !(await reportAgentsHint(
      deps,
      dir,
      manifest.runtime,
      dirArgument(stringFlag(args.flags, 'dir')),
    ))
  )
    await reportAgentsHint(
      deps,
      joinPath(dir, memberRoot),
      manifest.runtime,
      dirArgument(stringFlag(args.flags, 'dir')),
    );
  return EXIT_OK;
}

/**
 * Enables the devtool on a standalone Deno or Node project.
 *
 * @param dir - The project directory (absolute)
 * @param memberName - The `enable` subcommand's member positional
 * @param requestedPort - The explicit `--devtool-port`, when given
 * @param args - The parsed arguments, read for `--dry-run`
 * @param deps - Filesystem, working directory, and output sinks
 * @returns The exit code
 */
async function enableStandalone(
  dir: string,
  memberName: string | undefined,
  requestedPort: number | undefined,
  args: ParsedArgs,
  deps: DevtoolCommandDependencies,
): Promise<number> {
  if (memberName !== undefined) {
    deps.error(
      `\`${PROGRAM_NAME} devtool enable\` takes no member name outside a workspace:` +
        ` ${escapeName(dir)} carries no ${WORKSPACE_MANIFEST}, so there is no member to name.`,
    );
    return EXIT_USAGE;
  }

  let runtime;
  try {
    runtime = await detectTargetRuntime(deps.fs, dir);
  } catch (cause) {
    return reportInapplicable(deps, escapeName(describeCause(cause)));
  }
  const runtimeRefusal = devtoolRuntimeRefusal(runtime, 'enable');
  if (runtimeRefusal !== undefined) return reportInapplicable(deps, runtimeRefusal);
  const planned: PlannedWrite[] = [];
  let handle: DenoJsonHandle | undefined;
  if (runtime === 'node') {
    const refusal = await planNodeManifestWrite(deps.fs, dir, planned);
    if (refusal !== undefined) return reportInapplicable(deps, refusal);
  } else {
    const manifestRead = await readWritableDenoManifest(deps.fs, dir);
    if (manifestRead.kind === 'missing') {
      return reportInapplicable(
        deps,
        `No deno.json or package.json in ${escapeName(dir)} — this is not a Setu-TS project.`,
      );
    }
    if (manifestRead.kind === 'refused') {
      deps.error(manifestRead.message);
      return EXIT_ERROR;
    }
    handle = manifestRead.handle;
    const pins = frameworkPinRefusal(handle);
    if (pins !== undefined) return reportInapplicable(deps, pins);
  }

  const configPath = joinPath(dir, CONFIG_MODULE);
  let configSource: string;
  try {
    configSource = new TextDecoder().decode(await deps.fs.readFile(configPath));
  } catch {
    return reportInapplicable(
      deps,
      `No ${CONFIG_MODULE} in ${escapeName(dir)} — this is not a Setu-TS project.`,
    );
  }
  // Starter FIRST, for the reason spelled out at the workspace site above.
  const starter = starterConfigRefusal(configSource);
  if (starter !== undefined) return reportInapplicable(deps, starter);
  const legacy = factoryRefusal(configSource);
  if (legacy !== undefined) return reportInapplicable(deps, legacy);

  if (handle !== undefined) {
    const start = handle.tasks['start'];
    if (start === undefined) {
      return reportInapplicable(
        deps,
        `This project has no "start" task in ${escapeName(handle.path)}; the devtool derives the` +
          ` \`dev\` task from it, and there is nothing to derive from.`,
      );
    }
    const devTask = deriveDevTask(start);
    if (devTask === undefined) {
      return reportInapplicable(
        deps,
        `Cannot derive a "dev" task from the current "start" task:\n` +
          `  ${escapeName(start)}\n` +
          `The devtool requires a start task that runs main.ts directly, so the two tasks` +
          ` differ only in the entry module. Change the entry, then run this again.`,
      );
    }

    const devRefusal = mergeTask(handle, 'dev', devTask);
    if (devRefusal !== undefined) return reportInapplicable(deps, devRefusal);
    const checkRefusal = mergeDenoCheck(handle);
    if (checkRefusal !== undefined) return reportInapplicable(deps, checkRefusal);
    const importRefusal = mergeImport(handle, DEVTOOL_IMPORT);
    if (importRefusal !== undefined) return reportInapplicable(deps, importRefusal);
  }

  const entryPath = joinPath(dir, DEVTOOL_ENTRY_MODULE);
  let existingEntry: string | undefined;
  try {
    existingEntry = new TextDecoder().decode(await deps.fs.readFile(entryPath));
  } catch {
    existingEntry = undefined;
  }
  const recordedPort = existingEntry === undefined ? undefined : devEntryPort(existingEntry);
  const devtoolPort =
    requestedPort ??
    recordedPort ??
    (existingEntry === undefined ? await standaloneDevtoolPort(deps.portAvailable) : undefined);
  if (devtoolPort === undefined) {
    return reportInapplicable(
      deps,
      existingEntry === undefined
        ? 'No bindable standalone devtool port remains between 4919 and 5019.'
        : `Refusing to overwrite ${DEVTOOL_ENTRY_MODULE}: it exists with different contents.` +
            ' The file is yours once written — review it, remove it, and run this again.',
    );
  }
  const entry = renderDevEntry({ devtoolPort }, runtime);
  if (existingEntry !== undefined && !isDevEntry(existingEntry, devtoolPort, false)) {
    return reportInapplicable(
      deps,
      `Refusing to overwrite ${DEVTOOL_ENTRY_MODULE}: it exists with different contents.` +
        ` The file is yours once written — review it, remove it, and run this again.`,
    );
  }

  if (handle !== undefined) planManifestWrites(planned, [handle]);
  await planSourceWrites(deps, dir, configPath, configSource, planned);
  // An accepted older rendering (the 0.8.0 entry) is rewritten to the current one.
  if (existingEntry !== entry) {
    planned.push({ path: entryPath, contents: entry, creating: existingEntry === undefined });
  }

  await planBriefWrites(deps.fs, dir, planned);
  if (args.flags['dry-run'] === true) {
    // Classified like the first path's plan: a byte-identical file is a no-op,
    // which is what the real write reports for it too.
    if (await refusedDryRunContainment(deps, planned as readonly GeneratedFile[], dir))
      return EXIT_ERROR;
    for (const write of planned) deps.log(await dryRunLine(deps.fs, write));
    return EXIT_OK;
  }

  if (planned.length === 0) {
    deps.log(`The devtool is already enabled on this project.`);
    return EXIT_OK;
  }

  try {
    await writeFiles(
      deps.fs,
      planned as readonly GeneratedFile[],
      deps.interrupt === undefined ? { root: dir } : { root: dir, signal: deps.interrupt },
    );
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(`Failed to enable the devtool: ${failureText(cause)}`);
    return EXIT_ERROR;
  }

  for (const write of planned) {
    deps.log(`${write.creating ? 'created' : 'updated'} ${escapeName(write.path)}`);
  }
  deps.log('');
  deps.log(
    `Enabled the devtool: the connector listens on 127.0.0.1:${devtoolPort} while the project runs.`,
  );
  deps.log('Next:');
  if (runtime === 'node') {
    const manager = await detectPackageManager(deps.fs, dir);
    deps.log(`  ${installCommand(runtime, manager)}`);
  }
  deps.log(`  ${workspaceProfile(runtime).runScript('dev')}`);
  deps.log('The launcher supplies the session credentials through the environment.');
  await reportAgentsHint(deps, dir, runtime, dirArgument(stringFlag(args.flags, 'dir')));
  return EXIT_OK;
}

/**
 * Resolves the devtool port for a workspace member: the explicit flag,
 * collision-checked against every recorded port, or the next port the widened
 * allocator hands out — probed for bindability when a probe is available, so a
 * port another process holds is skipped exactly as an application port is.
 *
 * @param manifest - The workspace as it currently reads
 * @param requestedPort - The explicit `--devtool-port`, when given
 * @param deps - Filesystem, working directory, and output sinks
 * @returns The port, or the refusal message
 */
async function resolveDevtoolPort(
  manifest: WorkspaceManifest,
  requestedPort: number | undefined,
  deps: DevtoolCommandDependencies,
): Promise<number | string> {
  const probe = deps.portAvailable ?? assumePortAvailable;
  if (requestedPort !== undefined) {
    const taken = manifest.members.find(
      (member) => member.port === requestedPort || member.devtoolPort === requestedPort,
    );
    if (taken !== undefined) {
      return (
        `Port ${requestedPort} is already used by the member "${escapeName(
          taken.name,
        )}" in this workspace` +
        `${taken.devtoolPort === requestedPort ? ' (its devtool port)' : ''}. Two listeners on` +
        ` one port cannot both bind, and the launcher would connect to whichever process won.`
      );
    }
    if (deps.portAvailable !== undefined && !(await probe(requestedPort))) {
      return `Port ${requestedPort} is already in use outside this workspace.`;
    }
    return requestedPort;
  }

  let candidate = allocateDevtoolPort(manifest);
  while (candidate !== undefined && !(await probe(candidate))) {
    // Same marker trick the application port uses: a member carrying the
    // occupied value as its port pushes the allocator past it.
    candidate = allocateDevtoolPort({
      ...manifest,
      members: [
        ...manifest.members,
        {
          name: '__occupied__',
          port: candidate,
          devtoolPort: candidate,
        },
      ],
    });
  }
  if (candidate === undefined) {
    return (
      `This workspace has no port left to allocate: every number from its base up to` +
      ` ${MAX_PORT} is taken.`
    );
  }
  return candidate;
}

/**
 * Refuses mixed framework versions before any manifest merge.
 *
 * Accepts the current npm package range and the exact CLI pins used by the
 * locked check task. The old caret CLI import can be migrated on enable.
 */
function frameworkPinRefusal(handle: DenoJsonHandle): string | undefined {
  const wrong = Object.entries(handle.imports).flatMap(([key, value]) => {
    const cliPin = Object.hasOwn(DENO_CLI_IMPORTS, key) ? DENO_CLI_IMPORTS[key] : undefined;
    if (cliPin !== undefined) {
      if (
        value === cliPin ||
        (key === '@setu-ts/cli' && value === frameworkSpecifier('cli', 'deno'))
      )
        return [];
      return [{ key, value, expected: cliPin }];
    }
    if (
      !key.startsWith('@setu-ts/') ||
      (typeof value === 'string' &&
        /^npm:@setu-ts\/[^@]+@(\^[^/]+)(?:\/.*)?$/.exec(value)?.[1] === FRAMEWORK_RANGE)
    )
      return [];
    return [{ key, value, expected: frameworkSpecifier(key.slice('@setu-ts/'.length), 'deno') }];
  });
  if (wrong.length === 0) return undefined;
  return (
    `Framework pins in ${escapeName(handle.path)} disagree with this CLI:\n` +
    wrong
      .map(
        ({ key, value, expected }) =>
          `  ${escapeName(key)}: ${escapeName(String(value))}; expected ${escapeName(expected)}`,
      )
      .join('\n') +
    `\nThe devtool entry imports types that exist only at ${VERSION}; upgrade the project first (see docs/upgrading.md), then run this again.`
  );
}

/** A thrown value's message, or its string form. */
function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
