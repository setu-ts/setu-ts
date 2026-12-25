/**
 * The `setu generate library` command — adds a shared library to a workspace.
 *
 * Dispatched from `generate` the way `app` and `custom` are, and for the same
 * reason: `Schematic` is a pure `(names, options) => GeneratedFile[]` performing
 * no I/O, while this reads the workspace manifest and may edit the root's member
 * glob.
 *
 * @module
 */

import type { CommandRunner } from '../utils/run-command.ts';
import { reportAgentsHint } from '../utils/agents-hint.ts';
import { formatForTarget } from '../utils/prettier-format.ts';
import type { IFileSystem } from '@setu-ts/common';

import type { ParsedArgs } from '../args.ts';
import {
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  LIBRARY_VERB,
  PROGRAM_NAME,
} from '../constants.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import {
  deriveNames,
  escapeName,
  IDENTIFIER_NAME_RULE,
  asciiNameHint,
  isIdentifierSafe,
  overlongComponent,
} from '../utils/names.ts';
import {
  findExisting,
  reportDryRunPlan,
  firstDuplicatePath,
  type GeneratedFile,
  joinPath,
  readExistingText,
  writeFiles,
} from '../utils/file-writer.ts';
import {
  libraryFiles,
  librarySpecifier,
  LIBS_DIR,
  BUNFIG_FILE,
  planBunWorkspaceLinker,
} from '../workspace/library.ts';
import {
  reportUnusableWorkspace,
  readWorkspaceManifest,
  WORKSPACE_MANIFEST,
} from '../workspace/manifest.ts';
import { planRootWorkspaceGlob } from '../workspace/root-manifest.ts';
import { workspaceProfile } from '../workspace/runtime-profile.ts';

/** Everything `runLibraryCommand` reaches the outside world through. */
export interface LibraryDependencies {
  /** Runs external tools; formatting a Deno project's files runs `deno fmt`. */
  readonly runCommand?: CommandRunner;
  /** The filesystem to read the workspace through and write the library with. */
  readonly fs: IFileSystem;
  /** The workspace root to operate on (absolute, already `--dir`-resolved). */
  readonly dir: string;
  /** The ` --dir=…` an advised command needs to reach this workspace, or nothing. @since 0.15.0 */
  readonly at?: string;
  /** Writes a line of normal output. */
  readonly log: (message: string) => void;
  /** Writes a line of error output. */
  readonly error: (message: string) => void;
  /** Cooperative interruption signal checked at write boundaries. */
  readonly interrupt?: AbortSignal;
}

/**
 * Prints the command's usage.
 *
 * @param log - Output sink
 */
function printUsage(log: (message: string) => void): void {
  log(`Usage: ${PROGRAM_NAME} generate ${LIBRARY_VERB} <name> [--scope <scope>] [--dir <path>]`);
  log('');
  log(`Adds shared code to a Setu workspace: creates ${LIBS_DIR}/<name>/, which every`);
  log(`member can import by name. No member's manifest changes — a workspace resolves`);
  log(`a member by its declared name, under every supported toolchain. On npm and Bun`);
  log(`the link is made by the install, so re-run it before importing the library.`);
  log('');
  log('Options:');
  log('  --scope <scope>     Import scope, without the @ (default: the workspace directory)');
  log('  --dir <path>        The workspace root, instead of the working directory');
  log('  --dry-run           Print what would be created, write nothing');
  log('  --yes, -y           Accepted for scripts; generate never prompts');
}

/**
 * The scope a library's specifier is published under.
 *
 * Derived from the workspace ROOT DIRECTORY rather than recorded in
 * `setu.workspace.json`, because the manifest has no name field and adding one
 * would be a shape change for a value the directory already carries. `--scope`
 * overrides it for a workspace whose directory is not what its packages should be
 * called.
 *
 * @param dir - The workspace root (absolute)
 * @param override - The `--scope` value, when given
 * @returns The scope, without the leading `@`
 */
function resolveScope(dir: string, override?: string): string {
  if (override !== undefined) return override.replace(/^@/, '');
  const base =
    dir
      .split('/')
      .filter((part) => part !== '')
      .at(-1) ?? 'workspace';
  return deriveNames(base).kebab;
}

/**
 * Runs `setu generate library`.
 *
 * @param args - Arguments after the `generate` verb, already parsed
 * @param deps - Filesystem, workspace root, and output sinks
 * @returns `0` on success, `1` on a runtime error, `2` on a usage error
 */
export async function runLibraryCommand(
  args: ParsedArgs,
  deps: LibraryDependencies,
): Promise<number> {
  if (args.flags['help'] === true || args.flags['h'] === true) {
    printUsage(deps.log);
    return EXIT_OK;
  }

  const rawName = args.positionals[1];
  if (rawName === undefined) {
    printUsage(deps.error);
    return EXIT_USAGE;
  }

  const names = deriveNames(rawName);
  if (!isIdentifierSafe(names)) {
    // Quoting the name back as typed, so through `escapeName`: a control
    // character here would forge a standalone line in the rendered message.
    deps.error(
      `Invalid name "${escapeName(rawName)}": ${IDENTIFIER_NAME_RULE}${asciiNameHint(rawName, isIdentifierSafe)}`,
    );
    return EXIT_USAGE;
  }

  // A library is only importable by NAME from inside a workspace, so this is
  // refused outside one rather than producing a directory nothing can reach.
  const read = await readWorkspaceManifest(deps.fs, deps.dir);
  if (!read.ok) {
    reportUnusableWorkspace(deps.dir, read.problem, deps.error);
    // Only an ABSENT manifest is fixed by creating a workspace; for a malformed
    // one `setu new --workspace` would create a different workspace instead of
    // repairing this one, so the caller is pointed at the manifest instead.
    if (read.problem.kind === 'absent')
      deps.error(
        `A library is resolved by the workspace, so it needs one: create it with ` +
          `\`${PROGRAM_NAME} new <name> --workspace\`.`,
      );
    else if (read.problem.kind === 'malformed')
      deps.error(
        `The manifest exists but this CLI cannot use it: fix ${WORKSPACE_MANIFEST}, then run ` +
          `this again.`,
      );
    return EXIT_ERROR;
  }

  const rawScope = args.flags['scope'];
  if (rawScope !== undefined && typeof rawScope !== 'string') {
    deps.error('--scope needs a value: the import scope, without the leading @.');
    return EXIT_USAGE;
  }
  const scope = resolveScope(deps.dir, rawScope);

  // The workspace's own toolchain: a library carrying a deno.json inside an npm
  // workspace is invisible to every member that would import it.
  const profile = workspaceProfile(read.manifest.runtime);
  const files: GeneratedFile[] = [...libraryFiles(scope, names, profile)];
  if (profile.runtime === 'bun') {
    let bunfig: string | undefined;
    try {
      bunfig = await readExistingText(deps.fs, joinPath(deps.dir, BUNFIG_FILE));
    } catch (cause) {
      // A linked, oversized or non-regular bunfig.toml is refused like any other
      // unreadable input — a named error, not an uncaught stack (M120 re-audit N1).
      deps.error(escapeName(cause instanceof Error ? cause.message : String(cause)));
      return EXIT_ERROR;
    }
    const linker = planBunWorkspaceLinker(bunfig);
    if (linker.kind === 'refused') {
      deps.error(linker.message);
      return EXIT_ERROR;
    }
    if (linker.kind === 'update') files.push(linker.file);
  }

  // Only ever an edit for a workspace created before libraries existed: a root
  // this CLI wrote already declares the glob, so this is `unchanged` there.
  let rootManifest = '';
  try {
    rootManifest = new TextDecoder().decode(
      await deps.fs.readFile(joinPath(deps.dir, profile.rootManifestFile)),
    );
  } catch {
    // Left empty: the planner refuses an unreadable root, naming the library.
  }
  const rootPlan = planRootWorkspaceGlob(
    rootManifest,
    profile.memberGlob(LIBS_DIR),
    names.kebab,
    profile.rootManifestFile,
    profile.globKey,
  );
  if (rootPlan.kind === 'refused') {
    deps.error(rootPlan.message);
    return EXIT_ERROR;
  }
  if (rootPlan.kind === 'update') files.push(rootPlan.file);

  const duplicate = firstDuplicatePath(files);
  if (duplicate !== undefined) {
    deps.error(
      `Refusing to plan ${escapeName(duplicate)} twice; it would be written and then overwritten.`,
    );
    return EXIT_ERROR;
  }

  // The kebab is bounded by the name guard, but `test/<kebab>.test.ts` extends
  // it: refused here, before `--dry-run` prints a plan the real run could not
  // carry out and before the overwrite probe meets `File name too long`.
  const overlong = overlongComponent(files.map((file) => file.path));
  if (overlong !== undefined) {
    deps.error(
      `Cannot generate "${escapeName(rawName)}": the file name ${overlong} is over 255 bytes, ` +
        `the limit for one path component. Use a shorter name.`,
    );
    return EXIT_USAGE;
  }

  const planned = files.map((file) => ({ ...file, path: joinPath(deps.dir, file.path) }));

  if (args.flags['dry-run'] === true) {
    const code = await reportDryRunPlan(deps, planned, deps.dir);
    return code;
  }

  const existing = await findExisting(deps.fs, planned);
  if (existing.length > 0) {
    deps.error('Refusing to overwrite existing files:');
    for (const path of existing) deps.error(`  ${escapeName(path)}`);
    return EXIT_ERROR;
  }

  try {
    const outcomes = await writeFiles(
      deps.fs,
      await formatForTarget(planned, profile.runtime, deps.dir, deps.error, undefined, deps),
      deps.interrupt === undefined
        ? { root: deps.dir }
        : { root: deps.dir, signal: deps.interrupt },
    );
    for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(
      `Failed to write: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
    );
    return EXIT_ERROR;
  }

  deps.log('');
  deps.log(`Added the ${librarySpecifier(scope, names.kebab)} library. Import it anywhere:`);
  deps.log(`  import { ${names.camel} } from '${librarySpecifier(scope, names.kebab)}';`);

  // Not advice — a requirement, and measured: on npm and Bun a workspace package
  // is reachable through a symlink the INSTALL creates in the root
  // `node_modules`, so until that runs again the import above fails to resolve.
  // Deno needs nothing: it resolves a member from the manifest glob directly.
  if (profile.manifestKind === 'npm') {
    deps.log('');
    deps.log(
      `Run \`${profile.install}\` in the workspace root first — a workspace package is linked`,
    );
    deps.log(`into node_modules by the install, so the import above cannot resolve until it does.`);
  }
  await reportAgentsHint(deps, deps.dir, profile.runtime, deps.at);
  return EXIT_OK;
}
