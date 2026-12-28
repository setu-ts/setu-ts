/**
 * Keeps an existing agent brief true after a command that changes what it says.
 *
 * `setu agents` writes a project's brief and is the only command that adds one to an existing
 * project. The commands that later change what the brief describes rewrite its section in the same
 * write as their own files, so the brief is never left behind by the CLI itself. A section that
 * was already out of step before the command ran belongs to somebody else's edit: it is left alone,
 * and the command's reminder says so.
 *
 * @module
 */
import { ConfigParseTimeoutError } from '../diagnostics/config-ast.ts';
import type { IFileSystem } from '@setu-ts/common';
import { VERSION, type TargetRuntime } from '../constants.ts';
import { cliInvocation } from '../templates/project-files.ts';
import { assertAgentWorkspaceOwnership } from '../utils/agent-workspace-ownership.ts';
import {
  joinPath,
  readExistingText,
  type GeneratedFile,
  type ICliFileSystem,
} from '../utils/file-writer.ts';
import { failureText } from '../utils/filesystem-errors.ts';
import { memberPath } from '../utils/member-path.ts';
import { escapeName } from '../utils/names.ts';
import { plannedFileSystem } from '../utils/planned-file-system.ts';
import { MEMBERS_DIR, WORKSPACE_MANIFEST } from '../workspace/manifest.ts';
import { BRIEF_BEGIN, briefSection, normalizeBrief, spliceBrief } from './brief-file.ts';
import { gatherFacts } from './facts.ts';
import { renderBrief, renderWorkspaceRoot } from './render.ts';
import { collectBriefStates } from './staleness.ts';
import { findBriefWorkspace } from './workspace-walk.ts';

const BRIEF_FILE = 'AGENTS.md';

type BriefWorkspace = Awaited<ReturnType<typeof findBriefWorkspace>>;

/** The workspace `dir` belongs to. The command running this has already warned about ancestors. */
function workspaceOf(fs: ICliFileSystem, dir: string): Promise<BriefWorkspace> {
  return findBriefWorkspace(fs, dir, () => {});
}

/** The section `setu agents` renders for one directory, read through `fs`. */
async function renderSection(
  fs: ICliFileSystem,
  dir: string,
  workspace: BriefWorkspace,
): Promise<string> {
  return workspace !== undefined && memberPath(workspace.root) === memberPath(dir)
    ? renderWorkspaceRoot(workspace.manifest, VERSION)
    : renderBrief(await gatherFacts(fs, dir), workspace !== undefined);
}

/**
 * Refuses a brief `setu agents` would refuse to write: another user's workspace, a read-only file.
 * A member folder the command itself creates has nothing to ask the second question of yet.
 */
async function assertWritable(
  fs: ICliFileSystem,
  dir: string,
  workspace: BriefWorkspace,
  creating = false,
): Promise<void> {
  if (workspace !== undefined) await assertAgentWorkspaceOwnership(fs, [workspace.root, dir]);
  const path = joinPath(dir, BRIEF_FILE);
  if (!creating && fs.canWrite !== undefined && !(await fs.canWrite(path)))
    throw new Error(`${path}: not writable by you`);
}

/** Whether `path` is inside `dir`. */
function isInside(path: string, dir: string): boolean {
  return memberPath(path).startsWith(`${memberPath(dir)}/`);
}

/**
 * Adds to a command's planned files the briefs those files make stale.
 *
 * A brief is added when its file already holds a `setu agents` section, that section was up to date
 * (the version it is stamped with aside), and the planned files change what it says. Only the text
 * between its markers changes. A brief that cannot be read, compared or written is left out.
 * {@linkcode reportAgentsHint} reports stale sections and skips the reminder after a configuration parse timeout.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The project, member or workspace root the command works on (absolute)
 * @param files - The files the command is about to write, formatted, with absolute paths
 * @param newMember - The folder of a workspace member the command creates: it gets a brief of its
 *   own when the root has one, because the root's points at it
 * @returns The same files, followed by the briefs to write with them
 */
export async function withRefreshedBriefs(
  fs: ICliFileSystem,
  dir: string,
  files: readonly GeneratedFile[],
  newMember?: string,
): Promise<readonly GeneratedFile[]> {
  if (files.length === 0) return files;
  const briefs: GeneratedFile[] = [];
  try {
    const planned = await plannedFileSystem(fs, files);
    const before = await workspaceOf(fs, dir);
    const after = await workspaceOf(planned, dir);
    const directories = new Set([dir]);
    if (after !== undefined) {
      if (
        files.some(
          (file) => memberPath(file.path) === memberPath(joinPath(after.root, WORKSPACE_MANIFEST)),
        )
      )
        directories.add(after.root);
      for (const member of after.manifest.members) {
        const memberDir = joinPath(after.root, MEMBERS_DIR, member.name);
        if (files.some((file) => isInside(file.path, memberDir))) directories.add(memberDir);
      }
    }
    for (const directory of directories) {
      try {
        const path = joinPath(directory, BRIEF_FILE);
        const existing = await readExistingText(fs, path);
        if (directory === newMember) {
          const root = await readExistingText(fs, joinPath(dir, BRIEF_FILE));
          if (existing !== undefined || briefSection(root ?? '') === undefined) continue;
        } else {
          if (existing?.includes(BRIEF_BEGIN) !== true) continue;
          const section = await renderSection(fs, directory, before);
          if (
            normalizeBrief(section) ===
            normalizeBrief(await renderSection(planned, directory, after))
          )
            continue;
          const [state] = await collectBriefStates(fs, before?.root ?? directory, [
            { dir: directory, section },
          ]);
          if (state.state === 'stale') continue;
        }
        await assertWritable(fs, directory, after, directory === newMember);
        briefs.push({
          path,
          contents: spliceBrief(existing ?? '', await renderSection(planned, directory, after)),
          managed: true,
        });
      } catch {
        // A parse timeout leaves the brief alone and suppresses the reminder.
      }
    }
  } catch {
    // An unreadable workspace cannot be compared.
  }
  return [...files, ...briefs];
}

/**
 * Prints the `setu agents` reminder when a project's brief is still out of date after a command.
 *
 * A project without a brief, or with an up-to-date one, prints nothing. The command's own success
 * does not depend on this.
 *
 * @param deps - Filesystem and output sinks
 * @param dir - The project or workspace root whose brief is asked about (absolute)
 * @param runtime - The project's runtime, for the command the reminder prints
 * @param at - The ` --dir=…` the command ran with, or `''`
 * @returns Whether a reminder was printed, so a workspace command can print it once
 */
export async function reportAgentsHint(
  deps: {
    readonly fs: IFileSystem;
    readonly log: (line: string) => void;
    readonly error: (line: string) => void;
  },
  dir: string,
  runtime: TargetRuntime,
  at = '',
): Promise<boolean> {
  const fs: ICliFileSystem = deps.fs;
  const path = joinPath(dir, BRIEF_FILE);
  try {
    if ((await readExistingText(fs, path))?.includes(BRIEF_BEGIN) !== true) return false;
  } catch (cause) {
    deps.error(`Cannot inspect AGENTS.md: ${failureText(cause)}`);
    return false;
  }
  let reason = `${escapeName(path)}: its section was edited by hand or written for an earlier state of the project`;
  try {
    const workspace = await workspaceOf(fs, dir);
    const [state] = await collectBriefStates(fs, workspace?.root ?? dir, [
      { dir, section: await renderSection(fs, dir, workspace) },
    ]);
    if (state.state !== 'stale') return false;
    await assertWritable(fs, dir, workspace);
  } catch (cause) {
    if (cause instanceof ConfigParseTimeoutError) return false;
    reason = failureText(cause);
  }
  deps.log(`Left the agent brief as it is. ${reason}.`);
  deps.log(
    `Run \`${cliInvocation(runtime)} agents${at}\` to update AGENTS.md. Check freshness with \`${cliInvocation(runtime)} agents --check${at}\`.`,
  );
  return true;
}
