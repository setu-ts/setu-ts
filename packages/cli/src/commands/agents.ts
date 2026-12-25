/** The opt-in agent brief writer and read-only freshness check. */
import { failureText } from '../utils/filesystem-errors.ts';
import { runWithProjectLock, type IProjectLockDependencies } from '../utils/project-lock.ts';
import type { IFileSystem } from '@setu-ts/common';
import { stringFlag, type ParsedArgs } from '../args.ts';
import { EXIT_ERROR, EXIT_INTERRUPTED, EXIT_OK, EXIT_USAGE, VERSION } from '../constants.ts';
import { gatherFacts, type ProjectFacts } from '../agents/facts.ts';
import { renderBrief, renderWorkspaceRoot } from '../agents/render.ts';
import { spliceBrief } from '../agents/brief-file.ts';
import { collectBriefStates } from '../agents/staleness.ts';
import { findBriefWorkspace } from '../agents/workspace-walk.ts';
import { cardWarnings } from '../agents/card-presence.ts';
import { detectProject } from '../utils/project-detector.ts';
import {
  joinPath,
  resolveDir,
  writeFiles,
  reportDryRunPlan,
  readExistingText,
  type GeneratedFile,
  type ICliFileSystem,
} from '../utils/file-writer.ts';
import { refuseSymlinkedMember, type AncestorManifestWarning } from '../utils/symlinked-member.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import { escapeName } from '../utils/names.ts';
import { cliInvocation } from '../templates/project-files.ts';
import { assertAgentWorkspaceOwnership } from '../utils/agent-workspace-ownership.ts';
import { WORKSPACE_MANIFEST, MEMBERS_DIR, type WorkspaceManifest } from '../workspace/manifest.ts';

/** The same dependencies used when new invokes this writer after scaffolding. */
export interface IAgentsDependencies extends IProjectLockDependencies {
  /** Reports skipped ancestor manifests through the current command. */
  readonly warnAboutAncestorManifest: AncestorManifestWarning;
  /** New scaffolds have not installed their agent cards yet. */
  readonly installPending?: true;
  readonly fs: ICliFileSystem;
  readonly cwd: string;
  readonly log: (message: string) => void;
  readonly error: (message: string) => void;
  /**
   * The shell's logical working directory, when it is absolute and resolves to
   * the same place as the physical `cwd`. Used ONLY to refuse a write through a
   * symlinked workspace member; it never authorizes one.
   */
  readonly logicalCwd?: string;
  readonly interrupt?: AbortSignal;
}

async function existingBrief(fs: IFileSystem, path: string): Promise<string> {
  return (await readExistingText(fs, path)) ?? '';
}

/**
 * The planned briefs whose bytes differ from what is on disk.
 *
 * A brief whose spliced bytes match the file exactly is not rewritten; the real
 * run reports it `unchanged`, which is what the file's write outcome would say.
 */
function changedBriefs(
  files: readonly GeneratedFile[],
  unchanged: ReadonlySet<string>,
): readonly GeneratedFile[] {
  return files.filter((file) => !unchanged.has(file.path));
}

/**
 * The changed briefs whose target the invoking user cannot write.
 *
 * Advisory: the Node writer maps a permission failure after this probe too. A
 * filesystem without `canWrite` (the fakes) skips the preflight.
 */
async function unwritableBriefs(
  fs: ICliFileSystem,
  files: readonly GeneratedFile[],
): Promise<readonly string[]> {
  if (fs.canWrite === undefined) return [];
  const refused: string[] = [];
  for (const file of files) if (!(await fs.canWrite(file.path))) refused.push(file.path);
  return refused;
}

/** Render all affected files before touching any of them. */
export async function runAgentsCommand(
  args: ParsedArgs,
  deps: IAgentsDependencies,
): Promise<number> {
  if (args.flags['help'] === true || args.flags['h'] === true) {
    deps.log('Usage: setu agents [--check] [--dir <path>] [--dry-run]');
    deps.log('  --check     Refuse missing or stale sections, writing nothing');
    deps.log('  --strict    With --check, also refuse a brief whose agent cards are not installed');
    deps.log('  --dir <path> Operate on this project or workspace');
    deps.log('  --dry-run   Print the paths that would be written');
    return EXIT_OK;
  }
  if (args.flags['check'] === true && args.flags['dry-run'] === true) {
    deps.error('--check cannot be combined with --dry-run.');
    return EXIT_USAGE;
  }
  // `--check` deliberately answers without an install (C1): the card probe is
  // opt-in, and naming it without the mode it extends is a usage error rather
  // than a silently ignored flag.
  if (args.flags['strict'] === true && args.flags['check'] !== true) {
    deps.error('--strict requires --check.');
    return EXIT_USAGE;
  }
  if (args.flags['dir'] !== undefined && typeof args.flags['dir'] !== 'string') {
    deps.error('--dir requires a path.');
    return EXIT_USAGE;
  }
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  if (args.flags['check'] === true || args.flags['dry-run'] === true)
    return await writeAgentBriefs(args, deps);
  // The briefs of a whole workspace are written from any folder inside it, so
  // its root carries the lock. A root this command refuses to write below gets
  // no lock either; the run then reports that refusal itself.
  let root: string | undefined;
  try {
    const found = await findBriefWorkspace(deps.fs, dir, () => {});
    if (found !== undefined)
      await assertAgentWorkspaceOwnership(deps.fs, briefDirectories(found.root, found.manifest));
    // The lock would be a folder written at the link's target, as `sync` explains.
    else if (
      (await refuseSymlinkedMember(
        deps.fs,
        deps.logicalCwd,
        stringFlag(args.flags, 'dir'),
        deps.cwd,
        'setu agents',
        () => {},
      )) !== undefined
    )
      return await writeAgentBriefs(args, deps);
    root = found?.root ?? dir;
  } catch {
    return await writeAgentBriefs(args, deps);
  }
  return await runWithProjectLock(deps, root, true, 'agents', () => writeAgentBriefs(args, deps));
}

/** The folders a workspace's briefs are written in: its root, then each member's. */
function briefDirectories(root: string, workspace: WorkspaceManifest): readonly string[] {
  return [root, ...workspace.members.map((member) => joinPath(root, MEMBERS_DIR, member.name))];
}

/**
 * Renders the briefs and writes or checks them; the caller holds the project's lock when it writes.
 *
 * @param args - Validated arguments after the verb
 * @param deps - Filesystem, working directory and output sinks
 * @returns `0` on success, `1` for a stale brief or a failure, `2` outside a project
 */
export async function writeAgentBriefs(
  args: ParsedArgs,
  deps: IAgentsDependencies,
): Promise<number> {
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  try {
    // The shared bounded walk: `setu check` renders briefs with the same
    // membership answer, so the two commands can never disagree.
    let root = dir;
    const found = await findBriefWorkspace(deps.fs, dir, deps.warnAboutAncestorManifest);
    const workspaceRoot = found?.root;
    const workspace = found?.manifest;
    // The physical walk cannot find a workspace from inside a symlinked member.
    // When the shell's logical path differs, ask whether that path is a member:
    // a yes refuses in every mode and never authorizes a write.
    if (
      workspaceRoot === undefined &&
      deps.logicalCwd !== undefined &&
      deps.logicalCwd !== deps.cwd
    ) {
      const refusal = await refuseSymlinkedMember(
        deps.fs,
        deps.logicalCwd,
        stringFlag(args.flags, 'dir'),
        deps.cwd,
        'setu agents',
        deps.warnAboutAncestorManifest,
      );
      if (refusal !== undefined) throw new Error(refusal);
    }
    const briefs: { dir: string; section: string; facts?: ProjectFacts }[] = [];
    if (workspaceRoot !== undefined && workspace !== undefined) {
      // --check writes nothing, so a tree other users can rearrange is no risk to it.
      // --dry-run keeps the check, so it never promises a plan the real run refuses.
      if (args.flags['check'] !== true)
        await assertAgentWorkspaceOwnership(deps.fs, briefDirectories(workspaceRoot, workspace));
      root = workspaceRoot;
      briefs.push({ dir: root, section: renderWorkspaceRoot(workspace, VERSION) });
      for (const member of workspace.members) {
        const memberDir = joinPath(root, 'apps', member.name);
        const facts = await gatherFacts(deps.fs, memberDir);
        briefs.push({ dir: memberDir, section: renderBrief(facts, true), facts });
      }
    } else {
      const project = await detectProject(deps.fs, dir);
      if (project.kind === 'workspace-root')
        throw new Error(`Cannot read ${joinPath(dir, WORKSPACE_MANIFEST)}: invalid workspace`);
      if (project.kind === 'none') {
        deps.error(
          `${escapeName(dir)} holds no Setu-TS project manifest; run inside a project or pass --dir.`,
        );
        return EXIT_USAGE;
      }
      const facts = await gatherFacts(deps.fs, dir);
      briefs.push({ dir, section: renderBrief(facts), facts });
    }
    // The freshness comparison is the one `setu check` shares: it refuses and
    // reads every brief before the write loop touches any.
    const states = await collectBriefStates(deps.fs, root, briefs);
    const files: GeneratedFile[] = [];
    const unchanged = new Set<string>();
    for (const brief of briefs) {
      const path = joinPath(brief.dir, 'AGENTS.md');
      const before = await existingBrief(deps.fs, path);
      try {
        const contents = spliceBrief(before, brief.section);
        if (contents === before) unchanged.add(path);
        files.push({ path, contents, managed: true });
      } catch (cause) {
        throw new Error(`${path}: ${cause instanceof Error ? cause.message : String(cause)}`, {
          cause,
        });
      }
    }
    if (args.flags['check'] === true) {
      const stale = states.filter((state) => state.state === 'stale');
      for (const state of stale)
        deps.error(`${escapeName(state.path)}: missing or stale setu agents section`);
      // A version stamp alone is not staleness — the run passes and names both
      // versions once, per stamp-only brief.
      for (const state of states)
        if (state.state === 'stamped')
          deps.log(
            `${escapeName(state.path)}: agent brief is stamped for Setu-TS ${escapeName(state.version)}; this CLI is ${VERSION} — run setu agents to refresh it`,
          );
      let cardRefusals = 0;
      if (args.flags['strict'] === true) {
        for (const brief of briefs) {
          if (brief.facts === undefined) continue;
          const briefPath = joinPath(brief.dir, 'AGENTS.md');
          for (const warning of await cardWarnings(
            deps.fs,
            brief.dir,
            brief.facts.installed,
            workspaceRoot,
          )) {
            deps.error(`${escapeName(briefPath)}: ${escapeName(warning)}`);
            cardRefusals++;
          }
        }
      }
      return stale.length === 0 && cardRefusals === 0 ? EXIT_OK : EXIT_ERROR;
    }
    const changed = changedBriefs(files, unchanged);
    const refused = await unwritableBriefs(deps.fs, changed);
    if (args.flags['dry-run'] === true) {
      if (refused.length > 0) {
        for (const path of refused)
          deps.error(`WOULD REFUSE: ${escapeName(path)} is not writable by you`);
        return EXIT_ERROR;
      }
      return await reportDryRunPlan(deps, files, root);
    }
    // Before the first byte: a partial batch is worse than a named refusal.
    if (refused.length > 0) {
      for (const path of refused)
        deps.error(`${escapeName(path)}: not writable by you; nothing was written`);
      return EXIT_ERROR;
    }
    const outcomes =
      changed.length === 0
        ? []
        : await writeFiles(deps.fs, changed, {
            root,
            ...(deps.interrupt === undefined ? {} : { signal: deps.interrupt }),
          });
    const outcomeFor = new Map(outcomes.map((result) => [result.path, result.outcome]));
    for (const file of files)
      deps.log(`${outcomeFor.get(file.path) ?? 'unchanged'} ${escapeName(file.path)}`);
    if (deps.installPending === true) {
      const runtime =
        workspace?.runtime ?? briefs.find((brief) => brief.facts !== undefined)?.facts?.runtime;
      const pm = runtime === 'deno' ? 'deno' : runtime === 'bun' ? 'bun' : 'npm';
      deps.error(
        `agent cards resolve after \`${pm} install\`; then run \`${cliInvocation(runtime ?? 'node')} agents --check --strict\``,
      );
    } else
      for (const brief of briefs) {
        if (brief.facts === undefined) continue;
        for (const warning of await cardWarnings(
          deps.fs,
          brief.dir,
          brief.facts.installed,
          workspaceRoot,
        ))
          deps.error(escapeName(warning));
      }
    return EXIT_OK;
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    deps.error(interrupted ?? failureText(cause));
    return interrupted === undefined ? EXIT_ERROR : EXIT_INTERRUPTED;
  }
}
