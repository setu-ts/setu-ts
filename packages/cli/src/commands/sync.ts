/** Rewrites only CLI-managed barrels using their schematic renderers. @module */
import { describeReconcileFailure, reconcileMembers } from '../workspace/reconcile.ts';
import { runWithProjectLock, type IProjectLockDependencies } from '../utils/project-lock.ts';
import { reportAgentsHint, withRefreshedBriefs } from '../agents/refresh.ts';
import { dirArgument } from '../utils/dir-argument.ts';
import { findBriefWorkspace } from '../agents/workspace-walk.ts';
import { stringFlag, type ParsedArgs } from '../args.ts';
import {
  forEachProject,
  reportManifestProblem,
  type ICheckDependencies,
  type ICheckPassOutcome,
} from './check.ts';
import { refuseSymlinkedMember } from '../utils/symlinked-member.ts';
import { dropAdoptRecord } from '../workspace/adopt-record.ts';
import { readWorkspaceManifest, WORKSPACE_MANIFEST } from '../workspace/manifest.ts';
import { logContainerOutcomes } from '../workspace/compose.ts';
import { managedFiles } from './workspace.ts';
import { diagnoseProject } from '../diagnostics/diagnose.ts';
import {
  refuseDuplicateNames,
  refuseParseTimeout,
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
  PathEscapesProjectError,
  preflightWrites,
  reportDryRunPlan,
  resolveDir,
  writeFiles,
  type GeneratedFile,
} from '../utils/file-writer.ts';
import { isFileSystemFailure, refusedPathOf, failureText } from '../utils/filesystem-errors.ts';
import type { UnreadableArtifact } from '../utils/artifact-scanner.ts';
import { formatForTarget } from '../utils/prettier-format.ts';
import { plannedFileSystem } from '../utils/planned-file-system.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import { EXIT_ERROR, EXIT_INTERRUPTED, EXIT_OK } from '../constants.ts';
import type { IFileSystem } from '@setu-ts/common';
import { workspaceMemberOf } from '../app-loader.ts';
import { memberTransportModule } from '../workspace/rewire.ts';
import { TRANSPORT_MODULE } from '../workspace/transport-module.ts';
import { MESSAGING_BARREL, MESSAGING_BARREL_MARKER } from '../seams/messaging.ts';
import { MODULE_INDEX_MARKER } from '../seams/modules.ts';

/** A module's CLI-owned index, the one managed file that carries an ownership marker. */
const MODULE_INDEX_PATH = /^src\/modules\/[^/]+\/index\.ts$/;

/**
 * The line `setu sync` prints for a moved controller or service it will not
 * re-point because its path holds a character the declaration's quoted import
 * cannot carry as written (the literal's quote, a backslash, a line break).
 *
 * @param module - The module whose declaration keeps its import
 * @param path - The project-relative path that was refused
 * @returns One self-contained line naming the module, the path and the remedy
 */
function unquotableSkipLine(module: string, path: string): string {
  return (
    `setu sync did not re-point an import of module ${escapeName(module)} to ${escapeName(path)}: ` +
    'an import cannot carry its name as written; rename the folder without quotes, backslashes or line breaks, then run setu sync again.'
  );
}

/**
 * The one line naming a module whose declaration imports were not relocated:
 * the module, the project-relative path that held them out and the remedy.
 * The blocked path is escaped, and a link target never reaches it. The line
 * carries its own remedy rather than pointing at a finding: a refused write,
 * in a dry run too, prints no findings, and a silenced `setu.E013` still holds
 * the module out while its finding stays hidden.
 *
 * @param module - The module's name
 * @param blocked - The project-relative path that blocked the walk
 * @param remedy - The remedy clause for this arm
 * @returns The line for the error sink
 */
function relocationSkipLine(module: string, blocked: string, remedy: string): string {
  return (
    `setu sync did not relocate the declaration imports of module ${escapeName(module)}: ` +
    `${escapeName(blocked)} cannot be read or walked; ${remedy}, then run setu sync again.`
  );
}

/**
 * The remedy for a refusal that holds a module out of relocation, by its
 * reason, in a clause that fits the skip line — a link replaced with what it
 * points at, an unsafe or unreadable directory restored, a too-deep path moved
 * up, an unsafe name renamed, and a file restored as a regular file, a
 * readable file, or one under 1 MiB. For a scan refusal it is the same fix as
 * the path's `setu.E013` finding; for the module's own index, which setu.E004
 * reports with one generic remedy, it is the specific fix for that reason.
 *
 * @param reason - Why the scan refused the path
 * @returns The remedy clause
 * @internal Exported for its unit test only; not part of the package surface.
 */
export function heldRemedy(reason: UnreadableArtifact['reason'] | 'outside-link'): string {
  switch (reason) {
    // `symbolic-link` reaches here only from the module's own index read
    // through a link; the fix is the same as for any refused link.
    case 'link-refused':
    case 'outside-link':
    case 'symbolic-link':
      return 'replace the link with the files it points at';
    case 'unsafe-directory':
    case 'unreadable-directory':
      return 'restore an ordinary readable directory';
    case 'depth-limit':
      return 'move it within the scan limit of 8 subdirectories';
    case 'unsafe-name':
      return 'rename it without the backslash';
    case 'not-a-file':
      return 'restore a regular file at that path';
    case 'unclassifiable':
      return 'restore a readable file at that path';
    case 'too-large':
      return 'restore a regular, readable file under 1 MiB';
  }
}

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

/** Whether this run only plans: a dry run, or a check that nothing needs rewriting. */
function planOnly(args: ParsedArgs): boolean {
  return args.flags['dry-run'] === true || args.flags.check === true;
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
    !planOnly(args) && args.flags.help !== true && args.flags.h !== true,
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
 * @param dir - The workspace root, as the member pass classified it (never re-detected, so a
 *   manifest deleted between the passes is refused rather than skipped)
 * @param code - The exit code members already reported
 * @param drift - Set when a dry run finds a file the real run would change
 * @returns The combined exit code
 */
async function regenerateRootManagedFiles(
  args: ParsedArgs,
  deps: ICheckDependencies,
  dir: string,
  code: number,
  drift: { found: boolean },
): Promise<number> {
  const read = await readWorkspaceManifest(deps.fs, dir);
  // The manifest read for the members but fails now (it changed mid-run):
  // reported exactly as forEachProject reports a refused manifest.
  if (!read.ok) return Math.max(code, reportManifestProblem(deps, dir, read.problem));
  for (const warning of read.warnings) deps.error(`warning: ${warning}`);
  // The manifest is this pass's input, never its output: writing a re-rendered copy back
  // would overwrite an edit saved while the files were being formatted, and the project
  // lock does not cover an editor. The reader derives what an older manifest lacks.
  const files = managedFiles(read.manifest)
    .filter((file) => file.path !== WORKSPACE_MANIFEST && !file.path.endsWith('/main.dev.ts'))
    .map((file) => ({ ...file, path: joinPath(dir, file.path) }));
  // A dry run never reaches the writer, so it checks the signal itself, after
  // the formatting — which it skips when Ctrl-C already came during the member pass.
  const dryRun = planOnly(args);
  const formatted =
    dryRun && deps.interrupt?.aborted === true
      ? files
      : await formatForTarget(files, read.manifest.runtime, dir, deps.error, undefined, deps);
  try {
    if (dryRun) {
      if (deps.interrupt?.aborted === true) {
        deps.error('Interrupted; nothing was written.');
        return EXIT_INTERRUPTED;
      }
      // The same containment check the writer runs first, so a plan the real run
      // refuses (a linked member's discovery module) is refused here too.
      await preflightWrites(deps.fs, formatted, dir);
      const dry = await reportDryRunPlan(deps, formatted, undefined, drift);
      return Math.max(code, dry);
    }
    const outcomes = await writeFiles(deps.fs, formatted, {
      root: dir,
      ...(deps.interrupt === undefined ? {} : { signal: deps.interrupt }),
    });
    for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
    logContainerOutcomes(deps.log, outcomes, dir);
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(`Cannot sync ${escapeName(dir)}: ${failureText(cause)}`);
    return EXIT_ERROR;
  }
  return code;
}

/** Reconciles workspace members beneath the callers single lock. */
async function syncUnlocked(args: ParsedArgs, deps: ICheckDependencies): Promise<number> {
  if (args.flags.help === true || args.flags.h === true) {
    deps.log('Usage: setu sync [--dir <path>] [--dry-run | --check]');
    deps.log('  --dir <path>  Sync this project or workspace instead of the CWD');
    deps.log(
      '  --dry-run     Print the file plan and the findings a sync would leave, write nothing',
    );
    deps.log(
      '  --check       The same as --dry-run, and exit 1 when a sync would change a file (for CI)',
    );
    return EXIT_OK;
  }
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  // One set per invocation, as in `setu check`: the first finding of an id
  // prints its Docs and Repair lines once, across every member of the run.
  const seen = new Set<string>();
  const dryRun = planOnly(args);
  const drift = { found: false };
  const outcome: ICheckPassOutcome = { workspaceRoot: false, manifestRefused: false };
  // Before any member is touched: the root pass writes into every listed member, so
  // one whose folder is gone would come back as a folder holding two generated files.
  const root = await readWorkspaceManifest(deps.fs, dir);
  if (root.ok) {
    const reconciliation = await reconcileMembers(deps.fs, dir, root.manifest);
    if (!reconciliation.ok) {
      deps.error(describeReconcileFailure(reconciliation));
      return EXIT_ERROR;
    }
    // Left behind only when `setu adopt` was killed at its very last step.
    if (!dryRun) await dropAdoptRecord(deps.fs, dir);
  }
  const code = await forEachProject(
    dir,
    deps,
    async (dir, deps) => {
      try {
        const installed = await detectPlugins(deps.fs, dir);
        const transportModule = await workspaceTransportModule(deps.fs, dir);
        // The membership answer the Repair pointer's form follows, found by the
        // same walk `setu check` uses: a member's pointer names the path two
        // levels up. One walk per project; both of this project's finding
        // prints share the answer.
        const workspace = await findBriefWorkspace(deps.fs, dir, deps.warnAboutAncestorManifest);
        const diagnosis = await diagnoseProject(deps.fs, dir, installed);
        if (refuseDuplicateNames(diagnosis, deps.error)) return EXIT_ERROR;
        if (refuseParseTimeout(diagnosis, deps.error)) return EXIT_ERROR;
        // Hand registrations are read from `setu.config.ts`; without it the scan cannot
        // tell which artifacts a barrel must leave out, and a rewrite could register one
        // twice. So nothing is written, whatever a silence entry says about E012.
        if (diagnosis.findings.some((finding) => finding.kind === 'config-unreadable')) {
          const result = await readSilence(deps.fs, dir, diagnosis.findings);
          renderCheckFindings(result.findings, deps.error, false, {
            seen,
            member: workspace !== undefined,
          });
          // The transport module does not depend on the config, so it is still
          // regenerated: it is what a member migrating to it needs first.
          if (transportModule !== undefined) {
            const formatted = await formatForTarget(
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
              undefined,
              deps,
            );
            if (dryRun) {
              // A refused target ends the run here, as the write's refusal does.
              const code = await reportDryRunPlan(deps, formatted, dir, drift);
              if (code !== EXIT_OK) return code;
            } else {
              const outcomes = await writeFiles(deps.fs, formatted, {
                root: dir,
                ...(deps.interrupt === undefined ? {} : { signal: deps.interrupt }),
              });
              for (const outcome of outcomes)
                deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
            }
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
            // Checked again just before the write (findExisting): a file that lost
            // its marker since the diagnosis is the project's own, and is refused.
            ...(MODULE_INDEX_PATH.test(path)
              ? { ownedMarker: MODULE_INDEX_MARKER }
              : path === MESSAGING_BARREL
                ? { ownedMarker: MESSAGING_BARREL_MARKER }
                : {}),
          });
        };
        if (transportModule !== undefined) plan(TRANSPORT_MODULE, transportModule);
        // The same renders `setu check` compares: every CLI-owned barrel and module
        // index, restored when absent, a family with an unreadable artifact held back
        // (M118 audit F7), and a module index without the marker line left alone.
        for (const [path, contents] of diagnosis.managedRenders) plan(path, contents);
        // Any path a scan refused under a module holds that module out of the
        // declaration-relocation walk below: a module sync cannot fully read is
        // in an unknown state, and sync never rewrites one (the rule
        // one-home-rules.test.ts pins). That covers a refusal that would stop
        // the walk — a link, an unreadable or unsafe directory, an unsafe
        // name — and one that would not: a depth-limit hold (the walk itself
        // has no depth bound) and a file the readers refuse (too large, not a
        // regular file, unclassifiable). The walk catches only what the scans
        // accepted, so one refusal never turns the whole sync into
        // `Cannot sync`: the line names the module, the path and its own
        // remedy, and a silenced setu.E013 still holds.
        const unreadable = diagnosis.findings.flatMap((finding) =>
          finding.kind === 'artifact-unreadable'
            ? [{ path: finding.path, reason: finding.reason }]
            : [],
        );
        // A class controller or service moved within its module (into a subfolder,
        // say) leaves the module's own declaration importing the old path.
        if (diagnosis.mode === 'class-based')
          for (const module of diagnosis.modules) {
            const moduleDir = `src/modules/${module}`;
            const declaration = `${moduleDir}/${module}.module.ts`;
            const read = await readBarrel(deps.fs, dir, joinPath(dir, declaration));
            // A declaration that cannot be read as source has no imports to
            // relocate: nothing was held out, so nothing is named.
            if (read.kind !== 'source') continue;
            const held = unreadable.find((finding) => finding.path.startsWith(`${moduleDir}/`));
            if (held !== undefined) {
              deps.error(relocationSkipLine(module, held.path, heldRemedy(held.reason)));
              continue;
            }
            // The module's own index is read here rather than taken from its
            // setu.E004: that finding's `unclassifiable` also covers an index
            // that reads and does not parse (readable, so relocated), and its
            // `too-large` also covers a spent diagnosis parse budget. Reading
            // it directly, with no parse and no budget, holds the module only
            // when sync cannot read the file.
            const moduleIndex = `${moduleDir}/index.ts`;
            const index = await readBarrel(deps.fs, dir, joinPath(dir, moduleIndex));
            if (index.kind === 'unreadable') {
              deps.error(relocationSkipLine(module, moduleIndex, heldRemedy(index.reason)));
              continue;
            }
            // What the scans accepted still stops the walk: it lists and stats
            // every path under the module — it reads no contents — and a link
            // under it, in or out of the project, or a path the filesystem
            // refuses, throws. One such file must not abort the whole sync: the
            // refusal leaves that module's declaration imports alone and names
            // the module, the path and the remedy; an interruption, or anything
            // that is not a path escape or a filesystem failure, propagates.
            // An index that reads but does not parse is still relocated; one
            // sync cannot read was held out above by its own read.
            let walked: readonly string[];
            try {
              walked = await walkProjectFiles(deps.fs, dir, moduleDir);
            } catch (cause) {
              if (!(cause instanceof PathEscapesProjectError || isFileSystemFailure(cause)))
                throw cause;
              deps.error(
                relocationSkipLine(
                  module,
                  refusedPathOf(cause, dir) ?? moduleDir,
                  'replace the link or fix the path',
                ),
              );
              continue;
            }
            const relocated = withRelocatedDeclarationImports(
              read.source,
              walked.map((path) => path.slice(moduleDir.length + 1)),
            );
            for (const path of relocated.refused)
              deps.error(unquotableSkipLine(module, `${moduleDir}/${path}`));
            if (relocated.source !== undefined) plan(declaration, relocated.source);
          }
        const formatted = await withRefreshedBriefs(
          deps.fs,
          dir,
          await formatForTarget(
            [...files.values()],
            await detectTargetRuntime(deps.fs, dir),
            dir,
            deps.error,
            undefined,
            deps,
          ),
        );
        renderEditWarnings(
          diagnosis.rewriteLosses,
          dir,
          formatted.map((file) => file.path),
          deps.error,
        );
        // What the sync leaves, printed after the write; a dry run reads the tree
        // through its plan instead, so both runs report and exit the same.
        const reportRemaining = async (fs: ICheckDependencies['fs']): Promise<number> => {
          const result = await readSilence(
            fs,
            dir,
            (await diagnoseProject(fs, dir, installed)).findings,
          );
          const counts = renderCheckFindings(result.findings, deps.error, false, {
            seen,
            member: workspace !== undefined,
          });
          return counts.errors > 0 ? EXIT_ERROR : EXIT_OK;
        };
        if (dryRun) {
          const code = await reportDryRunPlan(deps, formatted, dir, drift);
          // A refused plan writes nothing, and neither run prints findings then.
          if (code !== EXIT_OK) return code;
          return await reportRemaining(await plannedFileSystem(deps.fs, formatted));
        }
        // A module index or messaging barrel that lost its marker line since the diagnosis is the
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
          await reportAgentsHint(
            deps,
            dir,
            await detectTargetRuntime(deps.fs, dir),
            dirArgument(stringFlag(args.flags, 'dir')),
          );
        return await reportRemaining(deps.fs);
      } catch (cause) {
        const interrupted = interruptionMessage(cause);
        if (interrupted !== undefined) {
          deps.error(interrupted);
          return EXIT_INTERRUPTED;
        }
        deps.error(`Cannot sync ${escapeName(dir)}: ${failureText(cause)}`);
        return EXIT_ERROR;
      }
    },
    'setu sync',
    outcome,
  );
  // An interrupted member pass (it printed the interruption) stops here: the root
  // pass would read and format the whole workspace before the writer noticed the
  // signal. A signal after the members finished reaches the root pass's writer,
  // which reports it; a single project has no root pass and keeps its exit code.
  if (code === EXIT_INTERRUPTED) return code;
  // Only the root forEachProject classified, and only when it did not already
  // refuse (and report) the manifest.
  const result =
    !outcome.workspaceRoot || outcome.manifestRefused
      ? code
      : await regenerateRootManagedFiles(args, deps, dir, code, drift);
  if (args.flags.check !== true || !drift.found || result === EXIT_INTERRUPTED) return result;
  deps.error('Files the CLI writes are out of date. Run setu sync and commit the result.');
  return EXIT_ERROR;
}
