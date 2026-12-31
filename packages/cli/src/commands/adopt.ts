/**
 * The `setu adopt` command — converts an existing project into a workspace.
 *
 * A top-level verb rather than a `generate` one, because it is neither a
 * schematic nor an addition to an existing workspace: it CREATES the workspace,
 * which is `new`'s business, and it operates on a directory that already has a
 * project in it, which `new` refuses by design. Folding it into either would mean
 * a flag that inverts that command's own overwrite rule.
 *
 * @module
 */

import { LOCAL_POSTGRES_URL } from './add-database.ts';
import { loadsEnvValue } from '../utils/env-planning.ts';
import { runWithProjectLock, type IProjectLockDependencies } from '../utils/project-lock.ts';
import type { CommandRunner } from '../utils/run-command.ts';
import { rewriteLegacyPins } from '../workspace/legacy-pins.ts';
import { formatForTarget, loadPrettier, type PrettierLoader } from '../utils/prettier-format.ts';
import type { IFileSystem } from '@setu-ts/common';

import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import {
  APP_VERB,
  CONFIG_MODULE,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  PROGRAM_NAME,
  type TargetRuntime,
} from '../constants.ts';
import {
  awaitInterruptibly,
  interruptionMessage,
  throwIfInterrupted,
} from '../utils/interruption.ts';
import { isMissingPath, failureText } from '../utils/filesystem-errors.ts';
import { asciiNameHint, deriveNames, escapeName, IDENTIFIER_NAME_RULE } from '../utils/names.ts';
import {
  assertInsideProject,
  assertMovableSource,
  classifyFiles,
  findExisting,
  formatDryRunOutcome,
  readExistingText,
  type GeneratedFile,
  type WriteOutcome,
  type ICliFileSystem,
  joinPath,
  resolveDir,
  withFileTransaction,
  writeFiles,
} from '../utils/file-writer.ts';
import {
  ADOPTED_DIRECTORIES,
  inspectionFailureMessage,
  moveFile,
  planAdoption,
  probeSupport,
  pruneAdoptedDirectories,
  rewriteEntryPort,
} from '../workspace/adopt.ts';
import { detectTargetRuntime, RuntimeMarkerUnreadableError } from '../utils/runtime-detector.ts';
import { detectPluginsWith } from '../utils/plugin-detector.ts';
import { parseJsonc } from '../utils/manifest-reader.ts';
import {
  COMPOSE_FILE,
  logContainerOutcomes,
  workspaceContainerFiles,
} from '../workspace/compose.ts';
import { workspaceK8sFiles } from '../workspace/k8s.ts';
import {
  DISCOVERY_MODULE,
  DISCOVERY_SPECIFIER,
  renderDiscoveryModule,
  SERVICE_PORT_EXPORT,
} from '../workspace/discovery-module.ts';
import {
  DEFAULT_BASE_PORT,
  allocateDevPort,
  allocateDevtoolPort,
  devtoolRangeStart,
  isUsablePort,
  recordedPorts,
  type WorkspaceManifest,
  MEMBERS_DIR,
  MEMBER_NAME_RULE,
  isMemberName,
  readPortFlag,
  readWorkspaceManifest,
  renderWorkspaceManifest,
  workspaceProjectSlugOf,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
} from '../workspace/manifest.ts';
import { workspaceRootFiles } from '../workspace/root-files.ts';
import { BUNFIG_FILE, describeTomlValue, readBunfigInstall } from '../workspace/library.ts';
import { FRAMEWORK_PACKAGES } from '../framework-packages.ts';
import { renderReleaseAgeBunInstall, renderReleaseAgeNpmrc } from '../templates/root-settings.ts';
import {
  detectProjectRuntime,
  isWorkspaceRuntime,
  workspaceProfile,
} from '../workspace/runtime-profile.ts';
import { brokerSpec, memberServiceClash } from '../workspace/transport.ts';
import { planAdoptedBus, readDevEntryPort } from '../workspace/adopt-config.ts';
import { composeFileName, composeHostPorts } from '../workspace/compose-name.ts';
import { loadConfigParser } from '../diagnostics/config-ast.ts';
import { DEVTOOL_ENTRY_MODULE, devEntryPort, renderDevEntry } from '../devtool/dev-entry.ts';
import { devtoolRuntimeRefusal } from '../devtool/planner.ts';
import { nodeRedisModuleFile } from '../templates/node-redis.ts';

import { cliInvocation } from '../templates/project-files.ts';
import {
  renderFullStackDevEntry,
  servesPublicFiles,
  fullStackDevEntryVariants,
} from '../templates/full-stack-build-files.ts';
import { planInspectorRewrite } from '../workspace/development-ports.ts';
import {
  ADOPT_RECORD,
  type AdoptRecord,
  changedSinceCutOff,
  dropAdoptRecord,
  readAdoptRecord,
  undoCutOffAdoption,
  writeAdoptRecord,
  recordWrites,
} from '../workspace/adopt-record.ts';
import { splitRootOnlyFields } from '../workspace/root-only-fields.ts';
import { missingModuleCalls, memberTransportModule } from '../workspace/rewire.ts';

/**
 * Raised inside the conversion transaction when the conversion cannot finish.
 *
 * A return value would let the transaction commit its already-applied moves, so
 * the refusal is thrown instead: `withFileTransaction` rolls back on a throw and
 * only on a throw. The messages the command would have printed are carried out
 * to the call site, which prints them once the rollback has finished.
 */
class AdoptAbortedError extends Error {
  /** The lines to print, in order. */
  readonly messages: readonly string[];

  /**
   * @param messages - The lines to print, in order
   */
  constructor(messages: readonly string[]) {
    super(messages.join(' '));
    this.name = 'AdoptAbortedError';
    this.messages = messages;
  }
}

/** Everything `runAdoptCommand` reaches the outside world through. */
export interface AdoptDependencies extends IProjectLockDependencies {
  /** Runs external tools; formatting a Deno project's files runs `deno fmt`. */
  readonly runCommand?: CommandRunner;
  /** The filesystem to read the project through and write the workspace with. */
  readonly fs: ICliFileSystem;
  /** The working directory `--dir` resolves against (absolute). */
  readonly cwd: string;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
  /** Cooperative interruption signal checked at write boundaries. */
  readonly interrupt?: AbortSignal;
  /**
   * Loads Prettier for this command's formatter calls; defaults to the real
   * package. A real adoption loads the PROJECT's Prettier configuration inside
   * its file transaction — project code that can hang — which is why the load
   * is raced against {@linkcode AdoptDependencies.interrupt}.
   */
  readonly loadPrettier?: PrettierLoader;
}

/**
 * Prints the command's usage.
 *
 * @param log - Output sink
 */
function printUsage(log: (message: string) => void): void {
  log(`Usage: ${PROGRAM_NAME} adopt [--name <member>] [--port <n>] [--dir <path>]`);
  log('');
  log('Converts the project in this directory into a workspace holding it as the');
  log(`first member: its own files move into ${MEMBERS_DIR}/<name>/ and a workspace`);
  log('root is written above them.');
  log('');
  log('Only files of the service are moved. Anything else — .git, CI configuration,');
  log('deno.lock, node_modules — stays at the root, which is where a workspace');
  log('wants them.');
  log('');
  log('Options:');
  log('  --name <member>     The member name (default: the directory name)');
  log('  --port <n>          The port it binds, and the workspace base');
  log('  --dir <path>        The project to convert, instead of the working directory');
  log('  --dry-run           Print what would happen, change nothing');
}

/** The marker files the plugin and runtime probes read in a member directory. */
const MEMBER_PROBE_FILES = ['deno.json', 'deno.jsonc', 'package.json', 'bun.lock', 'bun.lockb'];

/**
 * Where an interrupted adoption's member directory stands with the probes.
 *
 * `memberDir` is the directory the probes may read, or `undefined` when it may
 * not. `ok: false` carries a refusal line: a marker that exists but cannot be
 * inspected is not an absent marker.
 */
type MemberProbe =
  | { readonly ok: true; readonly memberDir: string | undefined }
  | { readonly ok: false; readonly message: string };

/**
 * Whether a path resolves exactly to its place in the project.
 *
 * A link refusal is not an inspection failure: it only drops the member
 * directory from the probes, and the planning that follows still refuses the
 * move on its own terms.
 *
 * @param fs - The filesystem to resolve through
 * @param project - The project directory (absolute)
 * @param path - The path to verify
 * @returns Whether the path may be read
 */
async function resolvesInsideProject(
  fs: IFileSystem,
  project: string,
  path: string,
): Promise<boolean> {
  try {
    await assertInsideProject(fs, project, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decides whether an interrupted adoption's member directory may feed the probes.
 *
 * The directory and every marker file present in it must resolve exactly to its
 * place in the project: a link planted at `apps/<member>`, or at a manifest
 * inside it, would otherwise feed a foreign manifest into the persisted runtime
 * and probe support. An absent marker is simply absent; a marker whose `stat`
 * fails for any other reason refuses the conversion, because probing around it
 * would record a runtime and probe support from a directory it could not read.
 *
 * @param fs - The filesystem to probe
 * @param project - The project directory (absolute)
 * @param memberRoot - The planned member, relative to the project
 * @returns The member directory to probe, or the refusal to print
 */
async function memberProbeInsideProject(
  fs: IFileSystem,
  project: string,
  memberRoot: string,
): Promise<MemberProbe> {
  const member = joinPath(project, memberRoot);
  if (!(await resolvesInsideProject(fs, project, member))) {
    return { ok: true, memberDir: undefined };
  }
  for (const name of MEMBER_PROBE_FILES) {
    const path = joinPath(member, name);
    try {
      await fs.stat(path);
    } catch (cause) {
      if (isMissingPath(cause)) continue;
      return { ok: false, message: inspectionFailureMessage(path, cause) };
    }
    if (!(await resolvesInsideProject(fs, project, path))) {
      return { ok: true, memberDir: undefined };
    }
  }
  return { ok: true, memberDir: member };
}

/** What reading one plugin manifest produced: its parsed value, absence, or a refusal. */
type ManifestInspection =
  | { readonly ok: true; readonly value: Record<string, unknown> | undefined }
  | { readonly ok: false; readonly message: string };

/**
 * Narrows a parsed manifest to a keyed record.
 *
 * @param value - A parsed JSON value
 * @returns Whether manifest keys can be read from it
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Reads one manifest the plugin detection consults, once.
 *
 * `detectPlugins` is lenient by design: a missing or malformed manifest
 * contributes no packages, which is right for a command that only reports what a
 * project declares. Adoption RECORDS the answer — probe support in the workspace
 * manifest, the transport module's plugin set — so a manifest it cannot read or
 * parse refuses the conversion instead of being recorded as "none".
 *
 * @param fs - The filesystem to read through
 * @param path - The manifest path
 * @returns Its parsed object, `undefined` when absent, or the refusal line
 */
async function inspectManifest(fs: IFileSystem, path: string): Promise<ManifestInspection> {
  let text: string | undefined;
  try {
    // The bounded reader answers `undefined` for a path that is not there, even
    // one that vanishes between its stat and its read, so only a real failure
    // reaches this catch.
    text = await readExistingText(fs, path);
  } catch (cause) {
    return { ok: false, message: inspectionFailureMessage(path, cause) };
  }
  if (text === undefined) return { ok: true, value: undefined };
  let value: unknown;
  try {
    // The bounded reader keeps a byte-order mark; the manifest reader strips it.
    value = parseJsonc(text.replace(/^\uFEFF/, ''));
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return {
      ok: false,
      message: `${inspectionFailureMessage(
        path,
        `not valid JSON: ${reason}`,
      )}. Fix it, then run setu adopt again.`,
    };
  }
  return { ok: true, value: isRecord(value) ? value : undefined };
}

/**
 * The plugin facts one directory's manifests declare, from one read per file.
 *
 * The read order and the collection are the detector's
 * ({@linkcode detectPluginsWith}), so a later change to either reaches adoption
 * without a second copy to keep in step. Adoption supplies a reader that refuses
 * a manifest it cannot read or parse, where the lenient detector folds one into
 * "declares no packages": the refusal stops the conversion instead of recording
 * `healthProbes:false` and a transport module from a file nobody read.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project or member directory to inspect
 * @returns The bare package names, or the refusal to print
 */
async function pluginFacts(
  fs: IFileSystem,
  dir: string,
): Promise<
  | { readonly ok: true; readonly plugins: ReadonlySet<string> }
  | { readonly ok: false; readonly message: string }
> {
  try {
    const plugins = await detectPluginsWith(async (name) => {
      const inspected = await inspectManifest(fs, joinPath(dir, name));
      if (!inspected.ok) throw new Error(inspected.message);
      return inspected.value;
    });
    return { ok: true, plugins };
  } catch (cause) {
    // The reader throws only the refusal line `inspectManifest` produced; any
    // other failure still refuses rather than recording facts from a read it
    // could not complete.
    return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
  }
}

/**
 * The refusal line for a runtime probe that could not decide the project's
 * runtime.
 *
 * A marker the probe could not inspect names its own path and carries the errno
 * that refused it, so the line reads `<marker> (ELOOP)` like every other
 * inspection refusal. Any other failure needs the project root named.
 *
 * @param cause - The failure
 * @param project - The project root
 * @returns The refusal line
 */
function runtimeRefusal(cause: unknown, project: string): string {
  return cause instanceof RuntimeMarkerUnreadableError
    ? inspectionFailureMessage(cause.path, cause.cause ?? cause.reason)
    : inspectionFailureMessage(project, cause);
}

/**
 * The path a filesystem failure names.
 *
 * A `stat` or read error carries the path it was called with, as Node's and the
 * test filesystems' do. A failure that carries none names the project instead.
 *
 * @param cause - The failure
 * @param fallback - The path to name when the failure carries none
 * @returns The path to print
 */
function inspectionPath(cause: unknown, fallback: string): string {
  return cause instanceof Error && 'path' in cause && typeof cause.path === 'string'
    ? cause.path
    : fallback;
}

/** The project's agent brief, which describes the root it was written for. */
const BRIEF_FILE = 'AGENTS.md';

/** Compose files Docker finds at a project's root without being told. */
const ROOT_COMPOSE_FILES = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
] as const;

/**
 * The Compose name the new workspace runs under.
 *
 * The project's own Compose files keep their name, and with it their containers
 * and volumes, so the workspace takes another one when they would meet.
 *
 * @param fs - The filesystem to read through
 * @param project - The project directory (absolute)
 * @param compose - The project's `docker/compose.yaml`, when it has one
 * @returns The directory's name, or that name with `-workspace` after it
 */
async function adoptedWorkspaceName(
  fs: IFileSystem,
  project: string,
  compose: string | undefined,
): Promise<string> {
  const own = workspaceProjectSlugOf(project);
  if (compose !== undefined && composeFileName(compose) === own) return `${own}-workspace`;
  for (const name of ROOT_COMPOSE_FILES) {
    const path = joinPath(project, name);
    await assertInsideProject(fs, project, path);
    const text = await readExistingText(fs, path);
    // Without a name of its own, Compose names the project after this folder.
    if (text !== undefined && (composeFileName(text) ?? own) === own) return `${own}-workspace`;
  }
  return own;
}

/**
 * The top-level entries a conversion leaves where they are.
 *
 * Printed, so a file the member needs and this command does not know is seen
 * rather than discovered by a service that cannot start.
 *
 * @param fs - The filesystem to read through
 * @param project - The project directory (absolute)
 * @param handled - Root-relative paths the conversion moves or writes
 * @returns The names, sorted
 */
async function entriesLeftAtRoot(
  fs: IFileSystem,
  project: string,
  handled: readonly string[],
): Promise<readonly string[]> {
  const known = new Set(['.git', '.setu-ts', MEMBERS_DIR, ...ADOPTED_DIRECTORIES]);
  for (const path of handled) known.add(path.split('/')[0]!);
  return (await fs.readdir(project)).filter((name) => !known.has(name)).sort();
}

/**
 * The first way a parsed `[install]` table falls short of the workspace
 * settings, phrased as the sentence a refusal names, or `undefined` when the
 * table carries them all: a hoisted linker, a `minimumReleaseAge` that is a
 * finite positive number, and a `minimumReleaseAgeExcludes` listing every
 * framework package the generated file exempts — extras are fine.
 *
 * @param install - The parsed `[install]` table
 * @returns The problem sentence, or `undefined` when the settings are carried
 */
function workspaceSettingsGap(install: Readonly<Record<string, unknown>>): string | undefined {
  const linker = install['linker'];
  if (linker !== 'hoisted') {
    return linker === undefined
      ? 'It sets no [install] linker.'
      : `Its [install] linker is ${describeTomlValue(linker)}, not "hoisted".`;
  }
  const age = install['minimumReleaseAge'];
  if (typeof age !== 'number' || !Number.isFinite(age) || age <= 0) {
    return age === undefined
      ? 'It sets no minimumReleaseAge.'
      : `Its minimumReleaseAge is ${describeTomlValue(age)}, not a finite positive number.`;
  }
  const excludes = install['minimumReleaseAgeExcludes'];
  if (!Array.isArray(excludes)) {
    return excludes === undefined
      ? 'It sets no minimumReleaseAgeExcludes.'
      : `Its minimumReleaseAgeExcludes is ${describeTomlValue(excludes)}, not an array.`;
  }
  const listed = new Set(excludes.filter((entry): entry is string => typeof entry === 'string'));
  const missing: string[] = [];
  for (const name of FRAMEWORK_PACKAGES) {
    if (!listed.has(`@setu-ts/${name}`)) missing.push(`@setu-ts/${name}`);
  }
  if (missing.length === 0) return undefined;
  const few = missing.slice(0, 3).join(', ');
  return `Its minimumReleaseAgeExcludes is missing ${few}${
    missing.length > 3 ? ` and ${missing.length - 3} more` : ''
  }.`;
}

/** The files a conversion rewrites after it moved them, or replaces where they are. */
const REWRITTEN_FILES: readonly string[] = [
  'main.ts',
  'dev.ts',
  DEVTOOL_ENTRY_MODULE,
  'package.json',
  'deno.json',
  'deno.jsonc',
  BUNFIG_FILE,
];

/** Says which `package.json` fields go to the workspace root, and why. */
function rootFieldsLine(fields: readonly string[], verb: 'moved' | 'would move'): string {
  return (
    `${verb} ${fields.join(' and ')} to the root package.json: ` +
    `the package manager reads ${fields.length === 1 ? 'it' : 'them'} only there`
  );
}

/**
 * Runs `setu adopt`.
 *
 * @param args - Arguments after the verb, already parsed
 * @param deps - Filesystem, working directory, and output sinks
 * @returns `0` on success, `1` on a runtime error, `2` on a usage error
 */
export async function runAdoptCommand(args: ParsedArgs, deps: AdoptDependencies): Promise<number> {
  if (args.flags['help'] === true || args.flags['h'] === true) {
    printUsage(deps.log);
    return EXIT_OK;
  }

  const project = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  return await runWithProjectLock(deps, project, args.flags['dry-run'] !== true, 'adopt', () =>
    adoptProject(args, deps, project),
  );
}

/**
 * Plans the conversion and writes it, under the project's lock unless nothing is written.
 *
 * @param args - Arguments after the verb, already parsed
 * @param deps - Filesystem, working directory, and output sinks
 * @param project - The project directory (absolute)
 * @returns `0` on success, `1` on a runtime error, `2` on a usage error
 */
async function adoptProject(
  args: ParsedArgs,
  deps: AdoptDependencies,
  project: string,
): Promise<number> {
  // Refused before anything is planned: converting a workspace into a workspace
  // would write a second root over the first.
  const existing = await readWorkspaceManifest(deps.fs, project);
  if (!existing.ok && existing.problem.kind === 'unreadable') {
    deps.error(existing.problem.message);
    return EXIT_ERROR;
  }
  if (existing.ok) {
    if (args.flags['dry-run'] !== true) await dropAdoptRecord(deps.fs, project);
    deps.error(
      `${escapeName(joinPath(project, WORKSPACE_MANIFEST))} already exists: this IS a workspace.`,
    );
    deps.error(
      `Add a service to it with \`${cliInvocation(existing.manifest.runtime)} generate ${APP_VERB} <name>\`.`,
    );
    return EXIT_ERROR;
  }

  // No workspace, and the record of a conversion: that one was killed. It is undone, so this run
  // plans from the project as it was.
  try {
    const cutOff = await readAdoptRecord(deps.fs, project);
    if (cutOff !== undefined) {
      if (args.flags['dry-run'] === true) {
        deps.error(
          `An earlier setu adopt was stopped before it finished (${ADOPT_RECORD}). ` +
            'Run it without --dry-run: it puts the project back, then converts it.',
        );
        return EXIT_ERROR;
      }
      const changed = await changedSinceCutOff(deps.fs, project, cutOff);
      if (changed !== undefined) {
        deps.error(
          `An earlier setu adopt was stopped, and ${escapeName(changed)} changed after that, so nothing was put back. ` +
            `If the project's files are at the root again, delete ${ADOPT_RECORD} and the copy under ${MEMBERS_DIR}/, then run setu adopt again. ` +
            'Otherwise save your change outside the project and delete that file. If you had it before setu adopt, ' +
            'restore it from Git at its old path. Then run setu adopt again.',
        );
        return EXIT_ERROR;
      }
      await undoCutOffAdoption(deps.fs, project, cutOff);
      deps.log('Put back the files of an earlier setu adopt that was stopped. Starting again.');
    }
  } catch (cause) {
    deps.error(`Cannot continue an earlier setu adopt: ${failureText(cause)}`);
    return EXIT_ERROR;
  }

  const rawName =
    stringFlag(args.flags, 'name') ??
    project
      .split('/')
      .filter((part) => part !== '')
      .at(-1) ??
    '';
  const names = deriveNames(rawName);
  if (!isMemberName(names.kebab)) {
    deps.error(
      `Cannot use "${escapeName(rawName)}" as a member name: ${IDENTIFIER_NAME_RULE} ` +
        `${MEMBER_NAME_RULE}${asciiNameHint(rawName, (n) => isMemberName(n.kebab))} Pass --name <member>.`,
    );
    // Without the flag the name is the project's own, so the project refuses.
    return args.flags['name'] === undefined ? EXIT_ERROR : EXIT_USAGE;
  }

  const port = readPortFlag(args.flags);
  if (!port.ok) {
    deps.error(port.message);
    return EXIT_USAGE;
  }
  const basePort = port.port ?? DEFAULT_BASE_PORT;

  const memberRoot = joinPath(MEMBERS_DIR, names.kebab);
  const plan = await planAdoption(deps.fs, project, memberRoot);
  if (!plan.ok) {
    deps.error(plan.message);
    return EXIT_ERROR;
  }

  // A root `.npmrc` whose bytes are exactly the generated cooldown file: kept at
  // the root, not moved into the member. Inside a workspace npm ignores a
  // MEMBER's `.npmrc` — the root file is what applies — so relocating a file
  // `setu new` just wrote would leave the root carrying a second copy of the
  // same bytes for no effect. Any other contents are the developer's (a registry
  // mapping, most often) and move into the member as before. The read is
  // bounded, and it runs after the planner's containment refusal for this path
  // has had its say.
  let keptRootNpmrc = false;
  if (plan.files.some((file) => file.from === '.npmrc')) {
    const npmrcPath = joinPath(project, '.npmrc');
    let npmrc: string | undefined;
    try {
      npmrc = await readExistingText(deps.fs, npmrcPath);
    } catch (cause) {
      deps.error(inspectionFailureMessage(npmrcPath, cause));
      return EXIT_ERROR;
    }
    keptRootNpmrc = npmrc === renderReleaseAgeNpmrc();
  }
  const moves = keptRootNpmrc ? plan.files.filter((file) => file.from !== '.npmrc') : plan.files;

  // Read from the project's own manifest BEFORE anything moves, and persisted in
  // the member record: the Kubernetes renderer has only the manifest, and later
  // `generate app` / `ports --reallocate` re-renders must keep the same answer.
  // An interrupted adoption may already have moved the manifest under the planned
  // member, so both locations are probed; a fresh adoption has no member and the
  // union is the root's own answer. The member is read only when it is really
  // inside the project: a link planted at `apps/<member>` must not feed a foreign
  // manifest into the probes, so it is ignored here and the planning below refuses.
  const memberProbe = await memberProbeInsideProject(deps.fs, project, memberRoot);
  if (!memberProbe.ok) {
    deps.error(memberProbe.message);
    return EXIT_ERROR;
  }
  const memberDir = memberProbe.memberDir;
  // Recorded before anything is planned or written: a manifest the detector
  // reads but cannot parse would otherwise be persisted as "no plugins", and the
  // member's probe support and transport module rendered from facts nobody read.
  const plugins = new Set<string>();
  for (const dir of memberDir === undefined ? [project] : [project, memberDir]) {
    const facts = await pluginFacts(deps.fs, dir);
    if (!facts.ok) {
      deps.error(facts.message);
      return EXIT_ERROR;
    }
    for (const plugin of facts.plugins) plugins.add(plugin);
  }
  const support = probeSupport(plugins);

  // The bus the project's own config names. The members a workspace gains later
  // meet on it, and the transport module's lines would otherwise move this
  // service to another backend.
  const parser = await loadConfigParser();
  const bus = planAdoptedBus(parser, plan.config, plugins);

  // Every fact below comes from a file that is about to move.
  let devEntry: string | undefined;
  let projectCompose: string | undefined;
  let workspaceName: string;
  const dotenvs: (string | undefined)[] = [];
  try {
    for (const path of plan.envPaths)
      dotenvs.push(await readExistingText(deps.fs, joinPath(project, path)));
    devEntry = moves.some((file) => file.from === DEVTOOL_ENTRY_MODULE)
      ? await readExistingText(deps.fs, joinPath(project, DEVTOOL_ENTRY_MODULE))
      : undefined;
    projectCompose = await readExistingText(deps.fs, joinPath(project, COMPOSE_FILE));
    workspaceName = await adoptedWorkspaceName(deps.fs, project, projectCompose);
  } catch (cause) {
    deps.error(inspectionFailureMessage(inspectionPath(cause, project), cause));
    return EXIT_ERROR;
  }

  // The toolchain the project already uses, not a choice: a project with a
  // package.json is a Node or Bun one, and converting it into a Deno workspace
  // would leave a root whose members its toolchain cannot install.
  let detectedRuntime: TargetRuntime;
  try {
    detectedRuntime = await detectProjectRuntime(deps.fs, project, memberDir);
  } catch (cause) {
    deps.error(runtimeRefusal(cause, project));
    return EXIT_ERROR;
  }
  const profile = workspaceProfile(detectedRuntime);
  // The same refusal `new --workspace` gives: a Worker is its own deploy unit,
  // so a workspace cannot host it. Checked here, after the runtime is detected
  // and before anything is planned, so a refused conversion writes nothing.
  let unhostable: boolean;
  try {
    unhostable =
      !isWorkspaceRuntime(await detectTargetRuntime(deps.fs, project)) ||
      (memberDir !== undefined &&
        !isWorkspaceRuntime(await detectTargetRuntime(deps.fs, memberDir)));
  } catch (cause) {
    deps.error(runtimeRefusal(cause, project));
    return EXIT_ERROR;
  }
  if (unhostable) {
    deps.error(
      'A Cloudflare Workers project cannot be a workspace member: each Worker is its own ' +
        'deploy unit with its own wrangler.toml, so several of them are several deployments ' +
        'rather than members of one; keep this project standalone.',
    );
    return EXIT_ERROR;
  }

  const localPostgres = loadsEnvValue(dotenvs, 'DATABASE_URL', LOCAL_POSTGRES_URL);

  let manifest: WorkspaceManifest = {
    version: WORKSPACE_VERSION,
    // The root this project becomes, not the --name member: the Compose project
    // name and the <name>-<member>:dev tags must survive a later rename, so the
    // directory's own basename is what gets recorded, unless a Compose file the
    // project keeps already runs under it.
    name: workspaceName,
    runtime: profile.runtime,
    basePort,
    // Read from the project's own config, never asked for: recording another one
    // would change how a running service talks. `--broker` belongs to a workspace
    // created fresh.
    broker: bus.broker,
    ...(bus.brokerUrl === undefined ? {} : { brokerUrl: bus.brokerUrl }),
    ...(bus.redisClient === undefined ? {} : { redisClient: bus.redisClient }),
    ...(plan.libsDockerignore.length === 0 ? {} : { libsDockerignore: plan.libsDockerignore }),
    members: [
      {
        name: names.kebab,
        port: basePort,
        ...support,
        // At this address the member's container would look for a database in itself.
        ...(localPostgres ? { postgres: true } : {}),
        ...(plan.envFilePath === undefined ? {} : { envFilePaths: [plan.envFilePath] }),
        ...(plan.dockerignore.length === 0 ? {} : { deploy: { dockerignore: plan.dockerignore } }),
      },
    ],
  };
  for (const field of (plugins.has('react-router-plugin')
    ? ['inspectPort', 'vitePort']
    : ['inspectPort']) as readonly ('inspectPort' | 'vitePort')[]) {
    const port = allocateDevPort(manifest);
    if (port === undefined) {
      deps.error('No development ports remain; choose a lower --port.');
      return EXIT_ERROR;
    }
    manifest = {
      ...manifest,
      members: manifest.members.map((member) => ({ ...member, [field]: port })),
    };
  }
  // An entry this CLI rendered is rendered again for the member, on a port from
  // the workspace's own range. An edited one keeps its port when nothing here
  // uses it, so the launcher still finds the listener.
  const generatedDevEntry =
    devEntry !== undefined &&
    devtoolRuntimeRefusal(profile.runtime, 'enable') === undefined &&
    devEntryPort(devEntry) !== undefined;
  let devtoolPort: number | undefined;
  if (generatedDevEntry) {
    devtoolPort = allocateDevtoolPort(manifest);
    if (devtoolPort === undefined) {
      deps.error('No devtool ports remain; choose a lower --port.');
      return EXIT_ERROR;
    }
    manifest = { ...manifest, devtoolBasePort: devtoolRangeStart(manifest) };
  } else if (devEntry !== undefined) {
    const stated = readDevEntryPort(parser, devEntry);
    if (stated !== undefined && isUsablePort(stated) && !recordedPorts(manifest).has(stated))
      devtoolPort = stated;
  }
  if (devtoolPort !== undefined) {
    const recorded = devtoolPort;
    manifest = {
      ...manifest,
      members: manifest.members.map((member) => ({ ...member, devtoolPort: recorded })),
    };
  }
  const transport = brokerSpec(bus.broker, bus.redisClient);
  const clash = memberServiceClash(names.kebab, transport);
  if (clash !== undefined) {
    deps.error(`${clash} Pass --name <member>. Nothing was changed.`);
    return EXIT_ERROR;
  }

  // The root's own files, minus the one the project keeps at this level.
  // `.gitignore` is NOT adopted, so a project that has one keeps it exactly where
  // it is: a repository's ignore rules belong at its root, and the developer's
  // copy may say more than ours would.
  //
  // `README.md` is deliberately absent from this set even though the project has
  // one, because that copy MOVES into the member — suppressing the root's on the
  // strength of a file that is about to leave is how the workspace ends up with
  // no README at all.
  const keepExisting = new Set(['.gitignore']);
  const present = new Set<string>();
  for (const path of keepExisting) {
    const keptPath = joinPath(project, path);
    try {
      await deps.fs.stat(keptPath);
      present.add(path);
    } catch (cause) {
      // Only a positively missing file is absent, so the workspace root's own
      // copy is written instead. Anything else is a file adopt cannot inspect,
      // and it refuses rather than write over what it could not read.
      if (!isMissingPath(cause)) {
        deps.error(inspectionFailureMessage(keptPath, cause));
        return EXIT_ERROR;
      }
    }
  }

  const ownManifest =
    profile.manifestKind === 'npm'
      ? await inspectManifest(deps.fs, joinPath(project, 'package.json'))
      : undefined;
  if (ownManifest?.ok === false) {
    deps.error(ownManifest.message);
    return EXIT_ERROR;
  }
  const rootOnly =
    ownManifest?.value === undefined
      ? undefined
      : splitRootOnlyFields(ownManifest.value, profile.runtime);
  const rootFieldNames = Object.keys(rootOnly?.fields ?? {});

  const created: GeneratedFile[] = workspaceRootFiles(
    names.kebab,
    basePort,
    transport,
    profile,
    bus.brokerUrl,
  )
    .filter((file) => !present.has(file.path))
    // A kept `.npmrc` is the generated file already at the root, byte for byte:
    // the root write is skipped rather than re-written.
    .filter((file) => !(keptRootNpmrc && file.path === '.npmrc'))
    .map((file) =>
      file.path === WORKSPACE_MANIFEST
        ? { ...file, contents: renderWorkspaceManifest(manifest) }
        : file.path === 'package.json' && rootFieldNames.length > 0
          ? {
              ...file,
              contents: `${JSON.stringify({ ...JSON.parse(file.contents), ...rootOnly?.fields }, null, 2)}\n`,
            }
          : file.path === BUNFIG_FILE
            ? {
                ...file,
                // The BYTES decide below whether this write happens at all: the
                // scaffold's own bunfig.toml is replaced by the workspace's, a
                // file that already carries the workspace settings is kept and
                // leaves the plan, and anything else is refused before the first
                // move. `managed` only keeps the collision probe above from
                // pre-refusing the generated file — it never reaches a write with
                // user TOML underneath it.
                managed: true,
              }
            : file,
    );

  // Files the conversion writes beside the moves — currently the member's own
  // `.gitignore` for a moved dotenv file. They go through this same batch, so an
  // interruption rolls them back with everything else.
  for (const file of plan.creates ?? []) created.push(file);

  created.push({
    path: joinPath(memberRoot, DISCOVERY_MODULE),
    contents: renderDiscoveryModule(manifest.members[0]!, manifest.members, profile),
  });
  // The transport module, composed the same way the workspace's own members are:
  // rendered at plan time so a dry run prints it under "would create". The
  // preflight below refuses a move/write overlap before either run mode acts;
  // containment covers the path itself. The plugins this command unioned from
  // the project are passed in, because the member does not exist on disk yet —
  // the renderer cannot read it.
  created.push(
    await memberTransportModule(deps.fs, project, manifest, manifest.members[0]!, plugins),
  );
  // The generated module builds its node-redis clients through this helper. A
  // project that has one keeps its own.
  if (
    bus.redisClient === 'node-redis' &&
    (plugins.has('full-stack-starter') ||
      plugins.has('messaging-plugin') ||
      plugins.has('queue-plugin'))
  ) {
    const helper = nodeRedisModuleFile();
    created.push({ ...helper, path: joinPath(memberRoot, helper.path), createOnly: true });
  }
  // The project's own ignore rules are recorded on the member and its Dockerfile has moved,
  // so the root's copies are written whatever is at those paths now.
  for (const file of workspaceContainerFiles(manifest, transport, profile))
    created.push(file.keepEdited === true ? { ...file, keepEdited: false } : file);
  for (const file of workspaceK8sFiles(manifest, transport)) created.push(file);

  // The root `bunfig.toml` a Bun workspace root carries. Three cases, decided
  // from the file's bytes — read through the bounded reader, after an explicit
  // containment refusal for this path (the loop below has not run yet), and
  // before `planned` feeds the collision check, the containment loop and the
  // classification:
  //
  //  1. the bytes are exactly what `setu new` writes — a CRLF checkout of that
  //     file, compared after normalising to LF, still counts: the managed write
  //     stays in the plan and replaces the file with the workspace root's,
  //     through the same journaled batch as every other root file, so an
  //     interrupted adopt rolls it back;
  //  2. the parsed `[install]` carries the workspace settings — a hoisted
  //     linker, a finite positive `minimumReleaseAge`, and a
  //     `minimumReleaseAgeExcludes` listing every framework package (extras
  //     are fine): it is the developer's, it stays untouched, and it leaves
  //     `planned` the way a kept `.npmrc` leaves the root writes;
  //  3. anything else is refused before anything moves or is written, with
  //     what is wrong named — Setu does not rewrite user TOML, the same
  //     stance `planBunWorkspaceLinker` takes.
  let keptRootBunfig = false;
  if (created.some((file) => file.path === BUNFIG_FILE)) {
    const bunfigPath = joinPath(project, BUNFIG_FILE);
    try {
      await assertInsideProject(deps.fs, project, bunfigPath);
    } catch (cause) {
      deps.error(cause instanceof Error ? cause.message : String(cause));
      return EXIT_ERROR;
    }
    let bunfig: string | undefined;
    try {
      bunfig = await readExistingText(deps.fs, bunfigPath);
    } catch (cause) {
      deps.error(inspectionFailureMessage(bunfigPath, cause));
      return EXIT_ERROR;
    }
    // A CRLF checkout of the generated file is still Setu's.
    const normalized = bunfig?.replace(/\r\n/g, '\n');
    if (normalized !== undefined && normalized !== `[install]\n${renderReleaseAgeBunInstall()}`) {
      const read = readBunfigInstall(normalized);
      const problem = read.ok ? workspaceSettingsGap(read.install) : read.reason;
      if (problem === undefined) {
        keptRootBunfig = true;
      } else {
        const message =
          `${escapeName(bunfigPath)} is not the bunfig.toml Setu generates. ${problem} ` +
          'The workspace root needs [install] linker = "hoisted" and the cooldown keys ' +
          '(minimumReleaseAge, minimumReleaseAgeExcludes) so members can import workspace ' +
          'libraries under the dependency-age cooldown: merge those settings into the file, ' +
          'or remove it, then run setu adopt again.';
        deps.error(args.flags['dry-run'] === true ? `WOULD REFUSE: ${message}` : message);
        return EXIT_ERROR;
      }
    }
  }

  // A kept `bunfig.toml` leaves the plan entirely — neither collision-checked,
  // classified nor written — so the developer's file stays exactly as it is.
  const planned = (
    keptRootBunfig ? created.filter((file) => file.path !== BUNFIG_FILE) : created
  ).map((file) => {
    const path = joinPath(project, file.path);
    // Nothing at the root is this workspace's yet, so a file at a path the CLI
    // will own belongs to the project: it is moved, kept, or refused, never
    // replaced. The two exceptions had their contents read above.
    if (file.path === BUNFIG_FILE || plan.creates?.includes(file) === true)
      return { ...file, path };
    const { managed: _managed, ...unowned } = file;
    return { ...unowned, path };
  });
  const movedDestinations = new Set(moves.map((file) => joinPath(project, file.to)));
  const moveWriteCollisions = planned.flatMap((file) => {
    if (file.createOnly === true) return [];
    const move = moves.find((candidate) => joinPath(project, candidate.to) === file.path);
    return move === undefined ? [] : [{ file, from: move.from }];
  });
  if (moveWriteCollisions.length > 0) {
    deps.error('Refusing to overwrite project files that will be moved to planned write paths:');
    for (const { file, from } of moveWriteCollisions) {
      deps.error(
        `  ${escapeName(from)} (would move to ${escapeName(file.path.slice(project.length + 1))}, which adopt writes): Move or rename the project's file, then run setu adopt again.`,
      );
    }
    return EXIT_ERROR;
  }

  // The check runs against the POST-MOVE state, because the moves happen first:
  // anything this is about to relocate is no longer at the root by the time the
  // root's own copy is written. Derived from the plan rather than named as a
  // literal — an earlier version exempted `deno.json` alone, which is exactly the
  // set for a Deno project and misses `package.json` and `.npmrc`, so converting
  // any npm or Bun project refused every time.
  const vacated = new Set(moves.map((file) => joinPath(project, file.from)));
  // Metadata only: an unmanaged target's `stat` decides it is a collision, and a
  // managed one is skipped. Nothing here opens a file, which is what lets the
  // collision refusal stay ahead of every read below.
  let collisions: readonly string[];
  try {
    collisions = await findExisting(deps.fs, [
      ...planned.filter((file) => !vacated.has(file.path)),
      // Where each file lands, so a dry run refuses what the move itself would.
      ...moves.map((file) => ({ path: joinPath(project, file.to), contents: '' })),
    ]);
  } catch (cause) {
    // Only a stat that failed reaches here: the list is built from metadata
    // alone. Name the errno's own path so the line says which file, falling back
    // to the project when the failure carries none.
    deps.error(inspectionFailureMessage(inspectionPath(cause, project), cause));
    return EXIT_ERROR;
  }

  // Every path this writes or moves TO is checked here, BEFORE a dry run prints a
  // plan and before the transaction moves anything. The planner checks the
  // member's own generated files and every move's SOURCE; the root's generated
  // files are added above, and the moves' destinations are otherwise unchecked
  // until `moveFile` runs. A link committed at one of either (`.dockerignore` for
  // a write, `apps/svc/README.md` for a move) makes the real run refuse while
  // `findExisting` reports the link as absent — so the world would learn about it
  // only after the moves had started, and a dry run would have promised a clean
  // plan for it. That would be worse than no dry run.
  //
  // This loop also runs before the write-target inspection below: that
  // inspection READS each target, and a read follows a committed link out of the
  // project, so the refusal that exists to stop exactly that has to come first.
  for (const path of [
    ...planned.map((file) => file.path),
    ...moves.map((file) => joinPath(project, file.to)),
  ]) {
    try {
      await assertInsideProject(deps.fs, project, path);
    } catch (cause) {
      deps.error(cause instanceof Error ? cause.message : String(cause));
      return EXIT_ERROR;
    }
  }

  // A collision refuses the whole conversion before anything is inspected, moved
  // or written: the file is reported whatever its contents are, and an
  // unreadable, directory or oversized collision cannot replace the overwrite
  // refusal the developer needs. Both run modes keep the writer's own lines.
  if (collisions.length > 0) {
    if (args.flags['dry-run'] === true) {
      for (const path of collisions) deps.error(`WOULD REFUSE: ${escapeName(path)} already exists`);
    } else {
      deps.error('Refusing to overwrite existing files:');
      for (const path of collisions) deps.error(`  ${escapeName(path)}`);
    }
    return EXIT_ERROR;
  }

  // Every write target is inspected BEFORE the first move, and not only its
  // metadata: `classifyFiles` applies the writer's own checks — readable, a
  // regular file, under the read bound — so a target that `stat` succeeds on but
  // `readFile` refuses stops the conversion here instead of failing in
  // `writeFiles`' `previousBytes` after the moves. One file at a time, so a
  // refusal the CLI raises itself (a directory where a file belongs, a file over
  // the read bound) names that file rather than the batch. The managed files
  // (`.dockerignore`, `docker/*`, `k8s/*`, the transport module) are covered too,
  // though `findExisting` keeps them out of its collision list.
  for (const file of planned) {
    try {
      await classifyFiles(deps.fs, [file]);
    } catch (cause) {
      deps.error(inspectionFailureMessage(file.path, cause));
      return EXIT_ERROR;
    }
  }

  // Every file this MOVES is checked before the first move with the rule the
  // move itself applies. The planner proves each source stays inside the
  // project. Where the filesystem renames, the move and the journal's undo
  // never read the source, so a source only has to be an existing regular
  // file — checked from its own metadata, without following a link and
  // without opening it, so a FIFO under a moved directory is refused rather
  // than opened (an open of one blocks until a writer appears) — and size
  // does not matter. Without the rename the move is a journaled copy whose
  // `rm` snapshots the source through the writer's own checks: an existing
  // regular file, at most 1 MiB, readable. Either way a source the move would
  // refuse fails here, before the first earlier move, instead of after them
  // and rolled back.
  for (const file of moves) {
    const source = joinPath(project, file.from);
    try {
      await assertMovableSource(deps.fs, source);
    } catch (cause) {
      deps.error(inspectionFailureMessage(source, cause));
      return EXIT_ERROR;
    }
  }

  let left: readonly string[];
  try {
    left = await entriesLeftAtRoot(deps.fs, project, [
      ...moves.map((file) => file.from),
      ...planned.map((file) => file.path.slice(project.length + 1)),
    ]);
  } catch (cause) {
    deps.error(inspectionFailureMessage(inspectionPath(cause, project), cause));
    return EXIT_ERROR;
  }

  if (args.flags['dry-run'] === true) {
    for (const file of moves) {
      deps.log(`would move ${escapeName(file.from)} -> ${escapeName(file.to)}`);
    }
    // The kept `.npmrc` is part of the plan the real run performs, said out loud
    // so the absence of a move and a write for it reads as deliberate.
    if (keptRootNpmrc) {
      deps.log('would keep .npmrc at the root: its bytes are the generated cooldown file');
    }
    if (keptRootBunfig) {
      deps.log('would keep bunfig.toml at the root: it already carries the workspace settings');
    }
    // Classified from the FORMATTED bytes, because formatting is what the real
    // run writes: the unformatted render can differ from every file on disk
    // while the written one is byte-identical.
    const formatted = await formatForTarget(
      planned,
      profile.runtime,
      project,
      deps.error,
      deps.loadPrettier ?? loadPrettier,
      deps,
    );
    const outcomes: WriteOutcome[] = [];
    for (const file of formatted) {
      try {
        // One classified file yields exactly one outcome, so the first is present.
        const [outcome] = await classifyFiles(deps.fs, [file]);
        outcomes.push(outcome!);
      } catch (cause) {
        // The gate above already read every target; this one classifies the bytes
        // the real run would write, and a file that changed under the run refuses
        // here — named by the file — rather than escaping as an uncaught throw.
        deps.error(inspectionFailureMessage(file.path, cause));
        return EXIT_ERROR;
      }
    }
    for (const [index, file] of formatted.entries()) {
      // A move landing on this path is the file's own line — the move line covers it.
      if (movedDestinations.has(file.path)) continue;
      deps.log(formatDryRunOutcome(outcomes[index]!));
    }
    if (rootFieldNames.length > 0) deps.log(rootFieldsLine(rootFieldNames, 'would move'));
    if (left.length > 0) deps.log(`would leave at the root: ${left.map(escapeName).join(', ')}`);
    return EXIT_OK;
  }

  const originalDeps = deps;
  // The workspace manifest is written last: until it is there, a run that was killed is undone.
  const workspaceManifestPath = joinPath(project, WORKSPACE_MANIFEST);
  let record: AdoptRecord;
  try {
    const originals: Record<string, string> = {};
    for (const path of REWRITTEN_FILES) {
      const text = await readExistingText(deps.fs, joinPath(project, path));
      if (text !== undefined) originals[path] = text;
    }
    const creates: string[] = [];
    for (const file of planned) {
      const path = file.path.slice(project.length + 1);
      if (movedDestinations.has(file.path)) continue;
      if (
        vacated.has(file.path) ||
        (await findExisting(deps.fs, [{ path: file.path, contents: '' }])).length === 0
      )
        creates.push(path);
    }
    record = { moves, creates, originals, written: {} };
  } catch (cause) {
    deps.error(inspectionFailureMessage(inspectionPath(cause, project), cause));
    return EXIT_ERROR;
  }
  // The whole conversion — moves, rewrites and the manifest edits — runs under
  // the command-level claim (src/cli.ts) and the transaction's write-phase
  // claim: a signal aborts it (and the moves roll back) instead of ending the
  // process with the project half-moved, and one Ctrl-C arriving twice does
  // nothing while a move or a formatter load is in flight.
  const perform = async (fs: ICliFileSystem): Promise<number> => {
    await writeAdoptRecord(fs, project, record);
    const deps = { ...originalDeps, fs: recordWrites(fs, project, record) };
    // Moves first, so the root's `deno.json` is written into a directory the
    // project's own has already left.
    for (const file of moves) {
      const moved = await moveFile(deps.fs, project, file);
      throwIfInterrupted(deps.interrupt);
      if (!moved.ok) {
        throw new AdoptAbortedError([moved.message]);
      }
      deps.log(`moved ${escapeName(file.from)} -> ${escapeName(file.to)}`);
    }
    if (keptRootNpmrc) {
      deps.log('kept .npmrc at the root: its bytes are the generated cooldown file');
    }
    if (keptRootBunfig) {
      deps.log('kept bunfig.toml at the root: it already carries the workspace settings');
    }

    // The directories those files came out of: `moveFile` removes files, so an
    // emptied `src/` would otherwise sit beside `apps/` looking like a second place
    // source lives.
    const kept = await pruneAdoptedDirectories(deps.fs, project, [
      ...ADOPTED_DIRECTORIES,
      ...(plan.credentialsFolder === undefined ? [] : [plan.credentialsFolder]),
    ]);
    for (const directory of kept) {
      deps.log(`kept ${directory}/ — it still holds files this did not move`);
    }

    let outcomes: readonly WriteOutcome[];
    try {
      outcomes = await writeFiles(
        deps.fs,
        // The load runs project code (the project's own Prettier config) and
        // the whole phase holds the write-phase claim, so the wait is raced
        // against the interrupt: the first signal rejects it and the
        // transaction rolls back instead of hanging under the claim.
        await awaitInterruptibly(
          () =>
            formatForTarget(
              planned.filter((file) => file.path !== workspaceManifestPath),
              profile.runtime,
              project,
              deps.error,
              deps.loadPrettier ?? loadPrettier,
              deps,
            ),
          deps.interrupt,
        ),
        deps.interrupt === undefined
          ? { root: project }
          : { root: project, signal: deps.interrupt },
      );
    } catch (cause) {
      const interrupted = interruptionMessage(cause);
      if (interrupted !== undefined) {
        throw cause;
      }
      throw new AdoptAbortedError([`Failed to write: ${failureText(cause)}`]);
    }
    for (const outcome of outcomes) {
      if (outcome.outcome !== 'created') continue;
      deps.log(`created ${escapeName(outcome.path)}`);
    }
    logContainerOutcomes(deps.log, outcomes, project);

    // The entry has to bind the allocated port rather than the literal it carried as
    // a standalone project, or the member answers nothing at the address its
    // siblings will dial.
    const entryPath = joinPath(project, joinPath(memberRoot, 'main.ts'));
    let rewritten: string | undefined;
    try {
      const entry = new TextDecoder().decode(await deps.fs.readFile(entryPath));
      rewritten = rewriteEntryPort(entry, SERVICE_PORT_EXPORT, DISCOVERY_SPECIFIER);
    } catch (cause) {
      if (!isMissingPath(cause)) {
        throw new AdoptAbortedError([
          `Failed to read ${escapeName(entryPath)}: ${failureText(cause)}`,
        ]);
      }
      // No main.ts to rewrite.
    }
    if (rewritten !== undefined) {
      try {
        await writeFiles(
          deps.fs,
          await awaitInterruptibly(
            () =>
              formatForTarget(
                [{ path: entryPath, contents: rewritten, managed: true }],
                profile.runtime,
                project,
                deps.error,
                deps.loadPrettier ?? loadPrettier,
                deps,
              ),
            deps.interrupt,
          ),
          deps.interrupt === undefined
            ? { root: project }
            : { root: project, signal: deps.interrupt },
        );
      } catch (cause) {
        const interrupted = interruptionMessage(cause);
        if (interrupted !== undefined) {
          throw cause;
        }
        throw new AdoptAbortedError([
          `Failed to rewrite ${escapeName(entryPath)}: ${failureText(cause)}`,
        ]);
      }
    }

    try {
      const memberDir = joinPath(project, memberRoot);
      const inspector = await planInspectorRewrite(
        deps.fs,
        memberDir,
        profile.runtime,
        manifest.members[0]!.inspectPort!,
        deps.log,
      );
      if (inspector.length > 0)
        await writeFiles(
          deps.fs,
          inspector,
          deps.interrupt === undefined
            ? { root: project }
            : { root: project, signal: deps.interrupt },
        );
      if (generatedDevEntry && devtoolPort !== undefined)
        await writeFiles(
          deps.fs,
          [
            {
              path: joinPath(memberDir, DEVTOOL_ENTRY_MODULE),
              contents: renderDevEntry(
                {
                  devtoolPort,
                  port: { symbol: SERVICE_PORT_EXPORT, from: DISCOVERY_SPECIFIER },
                },
                profile.runtime,
              ),
              managed: true,
            },
          ],
          deps.interrupt === undefined
            ? { root: project }
            : { root: project, signal: deps.interrupt },
        );
      if (plugins.has('react-router-plugin')) {
        const devPath = joinPath(memberDir, 'dev.ts');
        const source = await readExistingText(deps.fs, devPath);
        const variants = fullStackDevEntryVariants(profile.runtime);
        const formattedStandalone = await awaitInterruptibly(
          () =>
            formatForTarget(
              variants,
              profile.runtime,
              memberDir,
              deps.error,
              deps.loadPrettier ?? loadPrettier,
              deps,
            ),
          deps.interrupt,
        );
        if (source === undefined) {
          // No dev.ts: nothing reads a Vite port to rewrite or to point at.
        } else if (
          [...variants, ...formattedStandalone].some((variant) => source === variant.contents)
        ) {
          // createApp accepts the option only in a project generated with it.
          const publicFiles = servesPublicFiles(source);
          await writeFiles(
            deps.fs,
            await awaitInterruptibly(
              () =>
                formatForTarget(
                  [
                    {
                      path: devPath,
                      contents: renderFullStackDevEntry(
                        {
                          symbol: SERVICE_PORT_EXPORT,
                          from: DISCOVERY_SPECIFIER,
                        },
                        profile.runtime,
                        { publicFiles },
                      ).contents,
                      managed: true,
                    },
                  ],
                  profile.runtime,
                  memberDir,
                  deps.error,
                  deps.loadPrettier ?? loadPrettier,
                  deps,
                ),
              deps.interrupt,
            ),
            deps.interrupt === undefined
              ? { root: project }
              : { root: project, signal: deps.interrupt },
          );
          if (!publicFiles) {
            deps.log(
              `The development server does not serve ${joinPath(memberRoot, 'public')} yet. To serve it as production does, make two edits:`,
            );
            deps.log(
              `  ${CONFIG_MODULE}: Pick<ReactRouterPluginOptions, 'assetsDir' | 'loadRequestHandler' | 'mode'>`,
            );
            deps.log("  dev.ts: assetsDir: './public/assets', beside mode: 'development'");
          }
        } else {
          deps.log(
            `Set the two development port lines in ${escapeName(devPath)} from the discovery module:`,
          );
          deps.log(`  import { SERVICE_PORT, VITE_PORT } from '${DISCOVERY_SPECIFIER}';`);
          deps.log('  const port = SERVICE_PORT; const vitePort = VITE_PORT;');
        }
      }
    } catch (cause) {
      if (interruptionMessage(cause) !== undefined) throw cause;
      throw new AdoptAbortedError([
        `Failed to rewrite member development entries: ${failureText(cause)}`,
      ]);
    }

    // A project may pin the framework through JSR or its npm alias, as the CLI did before 0.9, which
    // the workspace root no longer maps. Its manifest moves onto the npm names.
    const manifestKind = profile.manifestKind;
    // A Deno member's manifest is `deno.json` or `deno.jsonc` (both move), the
    // first found — Deno's own order. It may carry JSONC comments, which the
    // rewrite reads and keeps.
    let manifestPath = '';
    let pinSource: string | undefined;
    for (const file of manifestKind === 'deno' ? ['deno.json', 'deno.jsonc'] : ['package.json']) {
      manifestPath = joinPath(project, joinPath(memberRoot, file));
      try {
        pinSource = new TextDecoder().decode(await deps.fs.readFile(manifestPath));
        break;
      } catch (cause) {
        if (!isMissingPath(cause)) throw cause;
      }
    }
    const pins =
      pinSource === undefined
        ? { contents: undefined, rewrites: [] }
        : rewriteLegacyPins(pinSource, manifestKind);
    if (pins.unreadable !== undefined) {
      // Never silent: the project still pins the framework however it did before,
      // and the workspace root maps no JSR registry for it.
      deps.error(
        `Could not read ${escapeName(manifestPath)} to move its framework pins onto npm: ${escapeName(
          pins.unreadable,
        )}`,
      );
      deps.error(
        'Rewrite any jsr:@setu-ts/* or npm:@jsr/setu-ts__* pins to the npm packages by hand.',
      );
    }
    let contents = pins.contents;
    if (rootOnly !== undefined && rootFieldNames.length > 0 && pinSource !== undefined) {
      const { member } = splitRootOnlyFields(
        parseJsonc((contents ?? pinSource).replace(/^\uFEFF/, '')) as Record<string, unknown>,
        profile.runtime,
      );
      contents = `${JSON.stringify(member, null, 2)}\n`;
    }
    if (contents !== undefined) {
      const text = contents;
      await writeFiles(
        deps.fs,
        await awaitInterruptibly(
          () =>
            formatForTarget(
              [{ path: manifestPath, contents: text, managed: true }],
              profile.runtime,
              project,
              deps.error,
              deps.loadPrettier ?? loadPrettier,
              deps,
            ),
          deps.interrupt,
        ),
        deps.interrupt === undefined
          ? { root: project }
          : { root: project, signal: deps.interrupt },
      );
      for (const pin of pins.rewrites) {
        deps.log(
          `moved ${escapeName(pin.name)} from ${escapeName(pin.from)} to ${escapeName(pin.to)}`,
        );
      }
    }

    const [written] = await writeFiles(
      deps.fs,
      await awaitInterruptibly(
        () =>
          formatForTarget(
            planned.filter((file) => file.path === workspaceManifestPath),
            profile.runtime,
            project,
            deps.error,
            deps.loadPrettier ?? loadPrettier,
            deps,
          ),
        deps.interrupt,
      ),
      deps.interrupt === undefined ? { root: project } : { root: project, signal: deps.interrupt },
    );
    deps.log(`created ${escapeName(written!.path)}`);
    await fs.rm(joinPath(project, ADOPT_RECORD));

    deps.log('');
    deps.log(`Converted into a workspace with ${names.kebab} on port ${basePort}.`);
    // Printed only after the conversion succeeded: a "move it by hand" note
    // beside a conversion that was refused or rolled back would describe work
    // the developer never has to do.
    if (rootFieldNames.length > 0) deps.log(rootFieldsLine(rootFieldNames, 'moved'));
    for (const note of plan.notes ?? []) deps.log(note);
    for (const note of bus.notes) deps.log(note);
    if (projectCompose !== undefined) {
      const own = joinPath(memberRoot, COMPOSE_FILE);
      const shared = [...composeHostPorts(projectCompose)].filter((candidate) =>
        composeHostPorts(created.find((file) => file.path === COMPOSE_FILE)?.contents ?? '').has(
          candidate,
        ),
      );
      if (shared.length > 0)
        deps.log(
          `${own} and ${COMPOSE_FILE} both publish ${shared.length === 1 ? 'port' : 'ports'} ${shared.join(', ')}: stop one stack before you start the other.`,
        );
      for (const file of transport.compose?.files ?? [])
        if (movedDestinations.has(joinPath(project, memberRoot, file.path)))
          deps.log(
            `The project's stack reads ${joinPath(memberRoot, file.path)} and the workspace's reads ${file.path}: declare each topic in both.`,
          );
    }
    if (devEntry !== undefined && !generatedDevEntry) {
      deps.log(
        `${joinPath(memberRoot, DEVTOOL_ENTRY_MODULE)} was edited, so it moved unchanged. Bind the member's own port in it:`,
      );
      deps.log(`  import { ${SERVICE_PORT_EXPORT} } from '${DISCOVERY_SPECIFIER}';`);
      deps.log(`  await app.start({ port: ${SERVICE_PORT_EXPORT} });`);
      if (devtoolPort === undefined)
        deps.log(
          '  Its diagnostics port is not recorded: it is taken here, or not a literal the CLI can read.',
        );
    }
    if (left.length > 0) deps.log(`Left at the root: ${left.map(escapeName).join(', ')}`);
    if (left.includes(BRIEF_FILE))
      deps.log(
        `${BRIEF_FILE} describes the project as it was: run \`${cliInvocation(profile.runtime)} agents\` to describe the workspace.`,
      );
    if (rewritten === undefined) {
      deps.log('');
      deps.log(`Its entry does not carry the start line this rewrites, so bind the allocated`);
      deps.log(`port yourself — two lines in ${joinPath(memberRoot, 'main.ts')}:`);
      deps.log(`  import { ${SERVICE_PORT_EXPORT} } from '${DISCOVERY_SPECIFIER}';`);
      deps.log(`  await app.start({ port: ${SERVICE_PORT_EXPORT} });`);
    }
    // The lines the config is missing to call the transport module, printed once
    // — after a successful conversion, like the other post-success notes, and
    // never written into the config: adopt writes no source.
    const missing = await missingModuleCalls(deps.fs, project, manifest, manifest.members[0]!, {
      omitted: bus.omitted,
      emptyStaticDiscovery: plan.emptyStaticDiscovery,
    });
    if (missing.length > 0) {
      deps.log('');
      deps.log(
        `Add to ${joinPath(memberRoot, CONFIG_MODULE)}; without these lines the service keeps its own connections, and a broker or RPC switch can refuse:`,
      );
      for (const line of missing) deps.log(`  ${line}`);
    }
    deps.log('');
    deps.log('Next:');
    deps.log(
      `  ${cliInvocation(profile.runtime)} generate ${APP_VERB} <name>   # add a second service`,
    );
    // From the profile, which is the project's own detected toolchain: a converted
    // Node project has no `deno task`.
    deps.log(`  ${profile.runScript('dev')}   # run every member`);
    return EXIT_OK;
  };
  try {
    return await withFileTransaction(deps.fs, perform, deps.interrupt);
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    // The transaction has already undone every move and write by the time this
    // runs: a throw is what asked it to. Reporting "part-way" here would describe
    // a tree that no longer exists.
    if (cause instanceof AdoptAbortedError) {
      for (const message of cause.messages) deps.error(message);
      deps.error('Nothing was changed: every move was undone.');
      return EXIT_ERROR;
    }
    deps.error(`Failed to adopt: ${failureText(cause)}`);
    return EXIT_ERROR;
  }
}
