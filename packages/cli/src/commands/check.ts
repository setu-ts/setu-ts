/** Read-only wiring gate for projects and workspace members. @module */
import type { IFileSystem } from '@setu-ts/common';
import { stringFlag, type ParsedArgs } from '../args.ts';
import { detectProject, projectDirectoryRefusal } from '../utils/project-detector.ts';
import {
  assertInsideProject,
  joinPath,
  PathEscapesProjectError,
  readExistingText,
  resolveDir,
} from '../utils/file-writer.ts';
import {
  readBoundedManifest,
  refuseSymlinkedMember,
  type AncestorManifestWarning,
} from '../utils/symlinked-member.ts';
import {
  manifestProblemDetail,
  readWorkspaceManifest,
  WORKSPACE_MANIFEST,
} from '../workspace/manifest.ts';
import { EXIT_ERROR, EXIT_OK, EXIT_USAGE, VERSION } from '../constants.ts';
import { escapeName } from '../utils/names.ts';
import { isMissingPath } from '../utils/filesystem-errors.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import { diagnoseProject, type Finding } from '../diagnostics/diagnose.ts';
import { readSilence } from '../diagnostics/silence.ts';
import { renderCheckFindings } from '../diagnostics/render.ts';
import { BRIEF_BEGIN, BRIEF_END } from '../agents/brief-file.ts';
import { collectBriefStates, MalformedBriefMarkersError } from '../agents/staleness.ts';
import { gatherFacts } from '../agents/facts.ts';
import { renderBrief, renderWorkspaceRoot } from '../agents/render.ts';
import { findBriefWorkspace } from '../agents/workspace-walk.ts';

/** External effects shared by check and sync. */
export interface ICheckDependencies {
  /** Reports skipped ancestor manifests through the current command. */
  readonly warnAboutAncestorManifest: AncestorManifestWarning;
  readonly fs: IFileSystem;
  readonly cwd: string;
  readonly log: (line: string) => void;
  readonly error: (line: string) => void;
  /**
   * The shell's logical working directory, when it is absolute and resolves to
   * the same place as the physical `cwd`. Used ONLY to refuse a write through a
   * symlinked workspace member; it never authorizes one.
   */
  readonly logicalCwd?: string;
  readonly interrupt?: AbortSignal;
}

/** A thrown value's message. */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Why a member's `.env` is unsafe for the generated Compose `env_file`, or `undefined` when it is
 * absent or a regular file inside the workspace.
 *
 * @param fs - The CLI's filesystem
 * @param root - The workspace root
 * @param path - `apps/<member>/.env`
 * @returns The refusal, or `undefined`
 */
export async function memberEnvProblem(
  fs: IFileSystem,
  root: string,
  path: string,
): Promise<string | undefined> {
  try {
    await assertInsideProject(fs, root, path);
  } catch (cause) {
    // Always a PathEscapesProjectError naming the link or what could not be resolved.
    return (
      `${messageOf(cause)} docker compose would follow it ` +
      "into this member's container through the generated env_file."
    );
  }
  let stat;
  try {
    stat = await fs.stat(path);
  } catch (cause) {
    if (isMissingPath(cause)) return undefined;
    return `${escapeName(path)} cannot be inspected: ${messageOf(cause)}`;
  }
  return stat.isFile
    ? undefined
    : `${escapeName(path)} is not a regular file; replace it with one.`;
}

/** Resolves one project or every member, preserving manifest order and output prefixes. */
export async function forEachProject(
  dir: string,
  deps: ICheckDependencies,
  run: (dir: string, deps: ICheckDependencies) => Promise<number>,
  command: string,
): Promise<number> {
  const project = await detectProject(deps.fs, dir);
  if (project.kind === 'none') {
    deps.error(
      `${escapeName(dir)} holds no deno.json, deno.jsonc or package.json — run this inside a project, or pass --dir.`,
    );
    return EXIT_ERROR;
  }
  if (project.kind === 'unreadable') {
    deps.error(`Cannot read ${escapeName(project.path)}: ${escapeName(project.reason)}`);
    return EXIT_ERROR;
  }
  if (project.kind === 'project') return run(dir, deps);
  const read = await readWorkspaceManifest(deps.fs, dir);
  if (!read.ok) {
    if (read.problem.kind === 'unreadable') {
      if (read.problem.filesystemError !== undefined) throw read.problem.filesystemError.error;
      deps.error(read.problem.message);
      return EXIT_ERROR;
    }
    deps.error(
      `Cannot read ${escapeName(joinPath(dir, WORKSPACE_MANIFEST))}: ${read.problem.kind}`,
    );
    const detail = manifestProblemDetail(read.problem);
    if (detail !== undefined) deps.error(detail);
    return EXIT_ERROR;
  }
  let code: number = EXIT_OK;
  for (const member of read.manifest.members) {
    const memberDeps: ICheckDependencies = {
      ...deps,
      log: (line) => deps.log(`${escapeName(member.name)}: ${line}`),
      error: (line) => deps.error(`${escapeName(member.name)}: ${line}`),
    };
    const memberDir = joinPath(dir, 'apps', member.name);
    const directoryRefusal = await projectDirectoryRefusal(deps.fs, memberDir);
    if (directoryRefusal !== undefined) {
      memberDeps.error(directoryRefusal);
      code = Math.max(code, EXIT_ERROR);
      continue;
    }
    // A member reached through a link would let this command write wherever the
    // link points, and the writer would accept it: it resolves the member root
    // it is handed. The member must stay inside the workspace that lists it.
    const refusal = await refuseSymlinkedMember(
      deps.fs,
      undefined,
      memberDir,
      dir,
      command,
      deps.warnAboutAncestorManifest,
    );
    if (refusal !== undefined) {
      memberDeps.error(refusal);
      code = Math.max(code, EXIT_ERROR);
      continue;
    }
    // The generated Compose file reads `apps/<member>/.env` through `env_file`, and Compose follows
    // a link. A branch committing that file as a link to a host file would put the file's variables
    // into its own container (M122 re-audit N4); the CLI cannot stop Compose, so `check` refuses it.
    const envProblem = await memberEnvProblem(deps.fs, dir, joinPath(memberDir, '.env'));
    if (envProblem !== undefined) {
      memberDeps.error(envProblem);
      code = Math.max(code, EXIT_ERROR);
    }
    const detected = await detectProject(deps.fs, memberDir);
    if (detected.kind !== 'project') {
      memberDeps.error(`${escapeName(memberDir)} is not a readable project (${detected.kind}).`);
      code = Math.max(code, EXIT_ERROR);
      continue;
    }
    code = Math.max(code, await run(memberDir, memberDeps));
  }
  return code;
}

/**
 * True when `error` is a filesystem-level failure — it carries an errno-style
 * `code` that is not the bounded reader's own encoding refusal — as opposed to
 * the reader's refusals, which are plain errors naming the path plus the
 * decoder's invalid-UTF-8 `TypeError`. The stale-brief gate stays quiet about
 * the refusals and lets filesystem failures surface; matched by code, never by
 * message text.
 */
function isFileSystemFailure(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string')
    return false;
  return error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA';
}

/**
 * The stale-brief findings for one project or workspace member, empty when its
 * AGENTS.md holds no brief markers, cannot be read, or is current or differs
 * only by its version stamp.
 *
 * `setu check` runs the shared staleness computation ONLY when the project's
 * AGENTS.md holds the brief markers. A brief the bounded reader refuses —
 * oversized, not a regular file (a directory or FIFO named AGENTS.md), not
 * UTF-8, a link — produces no finding rather than a failure; an AGENTS.md
 * that is simply absent yields no finding too, because the reader returns
 * `undefined` and that is not a refusal. Malformed markers and a brief that
 * resolves outside the project are quiet as well — `setu agents --check`
 * reports such files loudly. Rendering the section is deliberately outside
 * every quiet zone: a throw there is a programming error or a filesystem
 * failure; either fails the gate loudly instead of turning W008 off silently.
 * A member's brief is rendered with the member flag and the workspace root's
 * from the root, exactly as `setu agents` writes them.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The project or member directory (absolute)
 * @param renderSection - The section this CLI renders for the brief, called only when markers are present
 * @returns None, or the single W008 finding for a stale brief
 */
async function briefStaleFindings(
  fs: IFileSystem,
  dir: string,
  renderSection: () => string | Promise<string>,
): Promise<readonly Finding[]> {
  let existing: string | undefined;
  try {
    existing = await readExistingText(fs, joinPath(dir, 'AGENTS.md'));
  } catch (error) {
    // The bounded reader's refusals — oversized, not a regular file, not UTF-8,
    // a link — stay quiet; a filesystem-level failure (an errno code) surfaces.
    // A missing AGENTS.md never reaches this catch: the reader returns
    // undefined for it, and that is not a refusal.
    if (isFileSystemFailure(error)) throw error;
    return [];
  }
  if (existing === undefined) return [];
  if (!existing.includes(BRIEF_BEGIN) || !existing.includes(BRIEF_END)) return [];
  // Rendering the section is the caller's work and deliberately outside every
  // quiet zone: a throw there is a programming error or a filesystem failure;
  // either fails the gate loudly instead of turning W008 off silently.
  const section = await renderSection();
  try {
    const [state] = await collectBriefStates(fs, dir, [{ dir, section }]);
    return state.state === 'stale' ? [{ kind: 'agent-brief-stale', path: 'AGENTS.md' }] : [];
  } catch (error) {
    // Expected: the brief resolves outside the project through a link, or its
    // markers are malformed. Matched by class, never by message text; anything
    // else — a filesystem failure, a programming error — surfaces.
    if (error instanceof PathEscapesProjectError || error instanceof MalformedBriefMarkersError)
      return [];
    throw error;
  }
}

/**
 * The workspace root's own brief, checked only when the run targets the root:
 * `setu check --dir <member>` checks that member's brief alone. The manifest is
 * read through the bounded, link-refusing reader `setu agents` and
 * `forEachProject` use, so a manifest that is a link can never make this pass
 * read through it.
 *
 * @param target - The run's target directory (absolute)
 * @param strict - Whether warnings count as errors
 * @param noSilence - Whether .setu-ts/check.json is ignored
 * @param deps - The command dependencies
 * @returns The root brief's exit code, EXIT_OK when the root was not the target or its brief is not stale
 */
async function workspaceRootBrief(
  target: string,
  strict: boolean,
  noSilence: boolean,
  deps: ICheckDependencies,
): Promise<number> {
  const project = await detectProject(deps.fs, target);
  if (project.kind !== 'workspace-root') return EXIT_OK;
  const manifest = await readBoundedManifest(deps.fs, target);
  // forEachProject already reported a broken manifest; nothing new to say.
  if (manifest === undefined) return EXIT_OK;
  const findings = await briefStaleFindings(deps.fs, target, () =>
    renderWorkspaceRoot(manifest, VERSION),
  );
  // A root with nothing to report stays as quiet as it is today: no summary
  // line, and its own .setu-ts/check.json stays unread.
  if (findings.length === 0) return EXIT_OK;
  const result = noSilence
    ? { findings, silenced: 0 }
    : await readSilence(deps.fs, target, findings);
  const counts = renderCheckFindings(result.findings, deps.error, strict);
  deps.log(
    `setu check: ${counts.errors} error(s), ${counts.warnings} warning(s), ${result.silenced} silenced in ${escapeName(target)}.`,
  );
  return counts.errors > 0 ? EXIT_ERROR : EXIT_OK;
}

/** Runs setu check without loading application code or writing any file. */
export async function runCheckCommand(args: ParsedArgs, deps: ICheckDependencies): Promise<number> {
  if (args.flags.help === true || args.flags.h === true) {
    deps.log('Usage: setu check [--dir <path>] [--strict] [--no-silence]');
    deps.log('  --dir <path>  Check this project or workspace instead of the CWD');
    deps.log('  --strict      Treat warnings as errors');
    deps.log('  --no-silence  Ignore .setu-ts/check.json');
    return EXIT_OK;
  }
  // A value would otherwise read as "off" and keep the silences a CI run means to ignore.
  if (args.flags['no-silence'] !== undefined && args.flags['no-silence'] !== true) {
    deps.error('--no-silence takes no value: pass it bare, as setu check --no-silence.');
    return EXIT_USAGE;
  }
  const target = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const code = await forEachProject(
    target,
    deps,
    async (dir, deps) => {
      const installed = await detectPlugins(deps.fs, dir);
      const diagnosis = await diagnoseProject(deps.fs, dir, installed);
      const workspace = await findBriefWorkspace(deps.fs, dir, deps.warnAboutAncestorManifest);
      const findings = [
        ...diagnosis.findings,
        ...(await briefStaleFindings(deps.fs, dir, async () => {
          const facts = await gatherFacts(deps.fs, dir);
          return workspace === undefined ? renderBrief(facts) : renderBrief(facts, true);
        })),
      ];
      const result =
        args.flags['no-silence'] === true
          ? { findings, silenced: 0 }
          : await readSilence(deps.fs, dir, findings);
      if (!diagnosis.hasSeams && result.findings.length === 0)
        deps.log(`No CLI-owned seams in ${escapeName(dir)}; nothing to check.`);
      const counts = renderCheckFindings(result.findings, deps.error, args.flags.strict === true);
      deps.log(
        `setu check: ${counts.errors} error(s), ${counts.warnings} warning(s), ${result.silenced} silenced in ${escapeName(dir)}.`,
      );
      return counts.errors > 0 ? EXIT_ERROR : EXIT_OK;
    },
    'setu check',
  );
  // The workspace root's own brief is checked only when the run targets the
  // root; a member addressed directly checks its brief alone.
  return Math.max(
    code,
    await workspaceRootBrief(
      target,
      args.flags.strict === true,
      args.flags['no-silence'] === true,
      deps,
    ),
  );
}
