/** Rewrites only CLI-managed barrels using their schematic renderers. @module */
import { runWithProjectLock, type IProjectLockDependencies } from '../utils/project-lock.ts';
import { reportAgentsHint } from '../utils/agents-hint.ts';
import { stringFlag, type ParsedArgs } from '../args.ts';
import { forEachProject, type ICheckDependencies } from './check.ts';
import { refuseSymlinkedMember } from '../utils/symlinked-member.ts';
import { detectProject } from '../utils/project-detector.ts';
import { readWorkspaceManifest, WORKSPACE_MANIFEST } from '../workspace/manifest.ts';
import { managedFiles } from './workspace.ts';
import { diagnoseProject } from '../diagnostics/diagnose.ts';
import {
  refuseDuplicateNames,
  renderCheckFindings,
  renderEditWarnings,
} from '../diagnostics/render.ts';
import { readSilence } from '../diagnostics/silence.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import { detectTargetRuntime } from '../utils/runtime-detector.ts';
import { readBarrel } from '../diagnostics/barrel-drift.ts';
import { withRelocatedDeclarationImports } from '../utils/module-declaration.ts';
import { walkProjectFiles } from '../workspace/adopt.ts';
import { escapeName } from '../utils/names.ts';
import {
  findExisting,
  joinPath,
  preflightWrites,
  reportDryRunPlan,
  resolveDir,
  writeFiles,
  type GeneratedFile,
} from '../utils/file-writer.ts';
import { formatForTarget } from '../utils/prettier-format.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import { EXIT_ERROR, EXIT_INTERRUPTED, EXIT_OK } from '../constants.ts';
import type { IFileSystem } from '@setu-ts/common';
import { workspaceMemberOf } from '../app-loader.ts';
import { memberTransportModule } from '../workspace/rewire.ts';
import { TRANSPORT_MODULE } from '../workspace/transport-module.ts';
import { MODULE_INDEX_MARKER } from '../seams/modules.ts';

/** A module's CLI-owned index, the one managed file that carries an ownership marker. */
const MODULE_INDEX_PATH = /^src\/modules\/[^/]+\/index\.ts$/;

/**
 * The transport module a workspace member's sync rewrites, if `dir` is a member.
 *
 * Found by walking up to `setu.workspace.json`, so `setu sync` run inside a
 * member regenerates it as well as one run at the root. The module depends on the
 * manifest and the member's packages, never on `setu.config.ts`, so it is
 * regenerated even when the config cannot be read (M138 §3.7).
 *
 * @param fs - The filesystem
 * @param dir - The project directory
 * @returns The module's contents, or `undefined` outside a workspace
 */
async function workspaceTransportModule(fs: IFileSystem, dir: string): Promise<string | undefined> {
  const found = await workspaceMemberOf(fs, dir);
  return found === undefined
    ? undefined
    : (await memberTransportModule(fs, found.root, found.manifest, found.member)).contents;
}

/** Plans, formats and transactionally writes the same barrels as generate. */
export async function runSyncCommand(
  args: ParsedArgs,
  deps: ICheckDependencies & IProjectLockDependencies,
): Promise<number> {
  // A member reached through a link refuses before the write lock is taken: the lock
  // itself is a directory written at the link's target (security audit F2).
  if (args.flags.help !== true && args.flags.h !== true) {
    const refusal = await refuseSymlinkedMember(
      deps.fs,
      deps.logicalCwd,
      stringFlag(args.flags, 'dir'),
      deps.cwd,
      'setu sync',
      deps.warnAboutAncestorManifest,
    );
    if (refusal !== undefined) {
      deps.error(refusal);
      return EXIT_ERROR;
    }
  }
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  return await runWithProjectLock(
    deps,
    dir,
    args.flags['dry-run'] !== true && args.flags.help !== true && args.flags.h !== true,
    'sync',
    () => syncUnlocked(args, deps),
  );
}

/**
 * Regenerates the managed files at a workspace root.
 *
 * `setu sync` at the root rewrites the Compose stack, Kubernetes objects and the Dockerfile from
 * the manifest — the set `ports --reallocate` already owns, less the manifest itself — plus the
 * per-member discovery modules and the transport modules the root does not cover. A member's own
 * source and devtool entries (`main.dev.ts`) stay developer-owned. An unknown deploy key inside
 * the manifest warns once per run.
 *
 * @param args - The parsed sync arguments
 * @param deps - The command dependencies
 * @param dir - The workspace root
 * @param code - The exit code members already reported
 * @returns The combined exit code
 */
async function regenerateRootManagedFiles(
  args: ParsedArgs,
  deps: ICheckDependencies,
  dir: string,
  code: number,
): Promise<number> {
  const project = await detectProject(deps.fs, dir);
  if (project.kind !== 'workspace-root') return code;
  const read = await readWorkspaceManifest(deps.fs, dir);
  // forEachProject already reported a broken manifest; nothing else to say.
  if (!read.ok) return Math.max(code, EXIT_ERROR);
  for (const warning of read.warnings) deps.error(`warning: ${warning}`);
  // The manifest is this pass's input, never its output: writing a re-rendered copy back
  // would overwrite an edit saved while the files were being formatted, and the project
  // lock does not cover an editor. The reader derives what an older manifest lacks.
  const files = managedFiles(read.manifest)
    .filter((file) => file.path !== WORKSPACE_MANIFEST && !file.path.endsWith('/main.dev.ts'))
    .map((file) => ({ ...file, path: joinPath(dir, file.path) }));
  // A dry run never reaches the writer, so it checks the signal itself, after
  // the formatting — which it skips when Ctrl-C already came during the member pass.
  const dryRun = args.flags['dry-run'] === true;
  const formatted =
    dryRun && deps.interrupt?.aborted === true
      ? files
      : await formatForTarget(files, read.manifest.runtime, dir, deps.error);
  try {
    if (dryRun) {
      if (deps.interrupt?.aborted === true) {
        deps.error('Interrupted; nothing was written.');
        return EXIT_INTERRUPTED;
      }
      // The same containment check the writer runs first, so a plan the real run
      // refuses (a linked member's discovery module) is refused here too.
      await preflightWrites(deps.fs, formatted, dir);
      const dry = await reportDryRunPlan(deps, formatted);
      return Math.max(code, dry);
    }
    const outcomes = await writeFiles(deps.fs, formatted, {
      root: dir,
      ...(deps.interrupt === undefined ? {} : { signal: deps.interrupt }),
    });
    for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(
      `Cannot sync ${escapeName(dir)}: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
    );
    return EXIT_ERROR;
  }
  return code;
}

/** Reconciles workspace members beneath the callers single lock. */
async function syncUnlocked(args: ParsedArgs, deps: ICheckDependencies): Promise<number> {
  if (args.flags.help === true || args.flags.h === true) {
    deps.log('Usage: setu sync [--dir <path>] [--dry-run]');
    deps.log('  --dir <path>  Sync this project or workspace instead of the CWD');
    deps.log('  --dry-run     Print the project or workspace file plan, write nothing');
    return EXIT_OK;
  }
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const code = await forEachProject(
    dir,
    deps,
    async (dir, deps) => {
      try {
        const installed = await detectPlugins(deps.fs, dir);
        const transportModule = await workspaceTransportModule(deps.fs, dir);
        const diagnosis = await diagnoseProject(deps.fs, dir, installed);
        if (refuseDuplicateNames(diagnosis, deps.error)) return EXIT_ERROR;
        // Hand registrations are read from `setu.config.ts`; without it the scan cannot
        // tell which artifacts a barrel must leave out, and a rewrite could register one
        // twice. So nothing is written, whatever a silence entry says about E012.
        if (diagnosis.findings.some((finding) => finding.kind === 'config-unreadable')) {
          const result = await readSilence(deps.fs, dir, diagnosis.findings);
          renderCheckFindings(result.findings, deps.error);
          // The transport module does not depend on the config, so it is still
          // regenerated: it is what a member migrating to it needs first.
          if (transportModule !== undefined && args.flags['dry-run'] !== true) {
            const outcomes = await writeFiles(
              deps.fs,
              await formatForTarget(
                [
                  {
                    path: joinPath(dir, TRANSPORT_MODULE),
                    contents: transportModule,
                    managed: true,
                  },
                ],
                await detectTargetRuntime(deps.fs, dir),
                dir,
                deps.error,
              ),
              { root: dir, ...(deps.interrupt === undefined ? {} : { signal: deps.interrupt }) },
            );
            for (const outcome of outcomes)
              deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
          }
          deps.error(
            `setu sync wrote ${transportModule === undefined ? 'nothing' : 'no barrels'}: setu.config.ts cannot be read, so hand registrations cannot be checked.`,
          );
          return EXIT_ERROR;
        }
        const files = new Map<string, GeneratedFile>();
        const plan = (path: string, contents: string): void => {
          files.set(path, {
            path: joinPath(dir, path),
            contents,
            managed: true,
            // Checked again just before the write (findExisting): an index that lost
            // its marker since the diagnosis is the project's own, and is refused.
            ...(MODULE_INDEX_PATH.test(path) ? { ownedMarker: MODULE_INDEX_MARKER } : {}),
          });
        };
        if (transportModule !== undefined) plan(TRANSPORT_MODULE, transportModule);
        // The same renders `setu check` compares: every CLI-owned barrel and module
        // index, restored when absent, a family with an unreadable artifact held back
        // (M118 audit F7), and a module index without the marker line left alone.
        for (const [path, contents] of diagnosis.managedRenders) plan(path, contents);
        const unreadable = diagnosis.findings.flatMap((finding) =>
          finding.kind === 'artifact-unreadable' ? [finding.path] : [],
        );
        // A class controller or service moved within its module (into a subfolder,
        // say) leaves the module's own declaration importing the old path.
        if (diagnosis.mode === 'class-based')
          for (const module of diagnosis.modules) {
            const moduleDir = `src/modules/${module}`;
            if (unreadable.some((path) => path.startsWith(`${moduleDir}/`))) continue;
            const declaration = `${moduleDir}/${module}.module.ts`;
            const read = await readBarrel(deps.fs, dir, joinPath(dir, declaration));
            if (read.kind !== 'source') continue;
            const relocated = withRelocatedDeclarationImports(
              read.source,
              (await walkProjectFiles(deps.fs, dir, moduleDir)).map((path) =>
                path.slice(moduleDir.length + 1),
              ),
            );
            if (relocated !== undefined) plan(declaration, relocated);
          }
        const formatted = await formatForTarget(
          [...files.values()],
          await detectTargetRuntime(deps.fs, dir),
          dir,
          deps.error,
        );
        renderEditWarnings(
          diagnosis.rewriteLosses,
          dir,
          formatted.map((file) => file.path),
          deps.error,
        );
        if (args.flags['dry-run'] === true) return reportDryRunPlan(deps, formatted, dir);
        // A module index that lost its marker line since the diagnosis is the
        // project's own by now (D16): refuse the whole write, as a dry run would.
        const refused = await findExisting(deps.fs, formatted);
        if (refused.length > 0) {
          for (const [path, file] of files)
            if (refused.includes(file.path))
              deps.error(
                `setu sync wrote nothing: ${escapeName(path)} no longer starts with setu's CLI-owned marker line, so it is the project's own.`,
              );
          return EXIT_ERROR;
        }
        const outcomes = await writeFiles(deps.fs, formatted, {
          root: dir,
          ...(deps.interrupt === undefined ? {} : { signal: deps.interrupt }),
        });
        for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
        // Only a sync that rewrote a barrel can have moved what the brief describes.
        if (outcomes.some((outcome) => outcome.outcome !== 'unchanged'))
          await reportAgentsHint(deps, dir, await detectTargetRuntime(deps.fs, dir));
        const result = await readSilence(
          deps.fs,
          dir,
          (await diagnoseProject(deps.fs, dir, installed)).findings,
        );
        const counts = renderCheckFindings(result.findings, deps.error);
        return counts.errors > 0 ? EXIT_ERROR : EXIT_OK;
      } catch (cause) {
        const interrupted = interruptionMessage(cause);
        if (interrupted !== undefined) {
          deps.error(interrupted);
          return EXIT_INTERRUPTED;
        }
        deps.error(
          `Cannot sync ${escapeName(dir)}: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
        );
        return EXIT_ERROR;
      }
    },
    'setu sync',
  );
  // An interrupted member pass (it printed the interruption) stops here: the root
  // pass would read and format the whole workspace before the writer noticed the
  // signal. A signal after the members finished reaches the root pass's writer,
  // which reports it; a single project has no root pass and keeps its exit code.
  if (code === EXIT_INTERRUPTED) return code;
  return await regenerateRootManagedFiles(args, deps, dir, code);
}
