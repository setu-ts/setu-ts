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
import { refuseSymlinkedMember, type AncestorManifestWarning } from '../utils/symlinked-member.ts';
import {
  manifestProblemDetail,
  MEMBERS_DIR,
  readWorkspaceManifest,
  WORKSPACE_MANIFEST,
  type WorkspaceManifestProblem,
} from '../workspace/manifest.ts';
import { EXIT_ERROR, EXIT_OK, VERSION } from '../constants.ts';
import { findUnwiredMember } from '../workspace/member-wiring.ts';
import type { CommandRunner } from '../utils/run-command.ts';
import { escapeName } from '../utils/names.ts';
import { memberPath } from '../utils/member-path.ts';
import { isFileSystemFailure, isMissingPath } from '../utils/filesystem-errors.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import { ConfigParseTimeoutError } from '../diagnostics/config-ast.ts';
import { diagnoseProject, type Finding } from '../diagnostics/diagnose.ts';
import { readSilence } from '../diagnostics/silence.ts';
import { renderCheckFindings } from '../diagnostics/render.ts';
import {
  checkJsonDocument,
  checkJsonProject,
  type ICheckJsonProject,
} from '../diagnostics/check-json.ts';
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
  /** Runs external tools; `setu sync` formats a Deno project's files with `deno fmt`. */
  readonly runCommand?: CommandRunner;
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

/**
 * Reports a workspace manifest that could not be used and fails the run. An
 * unreadable manifest — a filesystem failure (EACCES, EIO) included — prints
 * the reader's message, the same text the CLI boundary would print for it, so
 * `setu check --json` still writes its document; any other problem names its
 * kind and, where there is one, its detail.
 *
 * @param deps - The command dependencies
 * @param dir - The workspace root (absolute)
 * @param problem - Why the manifest could not be used
 * @returns EXIT_ERROR
 */
export function reportManifestProblem(
  deps: ICheckDependencies,
  dir: string,
  problem: WorkspaceManifestProblem,
): number {
  if (problem.kind === 'unreadable') {
    deps.error(problem.message);
    return EXIT_ERROR;
  }
  deps.error(`Cannot read ${escapeName(joinPath(dir, WORKSPACE_MANIFEST))}: ${problem.kind}`);
  const detail = manifestProblemDetail(problem);
  if (detail !== undefined) deps.error(detail);
  return EXIT_ERROR;
}

/** What the member pass learned about the target, for the root pass that follows it (setu check's root brief, setu sync's root files). */
export interface ICheckPassOutcome {
  /** The target classified as a workspace root. */
  workspaceRoot: boolean;
  /** The workspace manifest was refused and already reported. */
  manifestRefused: boolean;
}

/**
 * Resolves one project or every member, preserving manifest order and output
 * prefixes. The run callback receives the member name only when the run
 * reached the project from a workspace root; a directly addressed project
 * receives `undefined`. `outcome.workspaceRoot` is set once `dir` classified
 * as a workspace root, and `outcome.manifestRefused` once the
 * workspace manifest itself was refused, so a later pass over the same manifest
 * neither re-detects the root nor reports the refusal a second time.
 */
export async function forEachProject(
  dir: string,
  deps: ICheckDependencies,
  run: (dir: string, deps: ICheckDependencies, member?: string) => Promise<number>,
  command: string,
  outcome: ICheckPassOutcome,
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
  outcome.workspaceRoot = true;
  const read = await readWorkspaceManifest(deps.fs, dir);
  if (!read.ok) {
    outcome.manifestRefused = true;
    return reportManifestProblem(deps, dir, read.problem);
  }
  // `setu sync` prints these with the root files it renders from the same manifest.
  if (command === 'setu check')
    for (const warning of read.warnings) deps.error(`warning: ${warning}`);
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
    code = Math.max(code, await run(memberDir, memberDeps, member.name));
  }
  return code;
}

/** The stale-brief check's answer: its findings, and a refusal to print when AGENTS.md could not be read. */
interface BriefCheck {
  readonly findings: readonly Finding[];
  readonly refusal?: string;
}

const NO_BRIEF_FINDINGS: BriefCheck = { findings: [] };

/**
 * The stale-brief findings for one project or workspace member, empty when its
 * AGENTS.md holds no brief markers, is refused by the bounded reader, or is
 * current or differs only by its version stamp.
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
 * A filesystem-level failure reading AGENTS.md itself (an errno code, such as
 * EACCES) is not quiet either: it comes back as a refusal naming the path and
 * the reason, which the caller prints on stderr with exit status 1 while the
 * rest of the project is still checked. A member's brief is rendered with the
 * member flag and the workspace root's from the root, exactly as `setu agents`
 * writes them.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The project or member directory (absolute)
 * @param renderSection - The section this CLI renders for the brief, called only when markers are present
 * @returns None, the single W008 finding for a stale brief, or a refusal for an AGENTS.md the filesystem would not read
 */
async function briefStaleFindings(
  fs: IFileSystem,
  dir: string,
  renderSection: () => string | Promise<string>,
): Promise<BriefCheck> {
  const path = joinPath(dir, 'AGENTS.md');
  const refused = (error: unknown): BriefCheck => ({
    findings: [],
    refusal: `Cannot read ${escapeName(path)}: ${escapeName(messageOf(error))}`,
  });
  let existing: string | undefined;
  try {
    existing = await readExistingText(fs, path);
  } catch (error) {
    // The bounded reader's refusals — oversized, not a regular file, not UTF-8,
    // a link — stay quiet; a filesystem-level failure (an errno code) is refused
    // by name. A missing AGENTS.md never reaches this catch: the reader returns
    // undefined for it, and that is not a refusal.
    if (isFileSystemFailure(error)) return refused(error);
    return NO_BRIEF_FINDINGS;
  }
  if (existing === undefined) return NO_BRIEF_FINDINGS;
  if (!existing.includes(BRIEF_BEGIN) || !existing.includes(BRIEF_END)) return NO_BRIEF_FINDINGS;
  // Rendering the section is the caller's work and deliberately outside every
  // quiet zone: a throw there is a programming error or a filesystem failure;
  // either fails the gate loudly instead of turning W008 off silently.
  const section = await renderSection();
  try {
    const [state] = await collectBriefStates(fs, dir, [{ dir, section }]);
    return state.state === 'stale'
      ? { findings: [{ kind: 'agent-brief-stale', path: 'AGENTS.md' }] }
      : NO_BRIEF_FINDINGS;
  } catch (error) {
    // Expected: the brief resolves outside the project through a link, or its
    // markers are malformed. Matched by class, never by message text. A
    // filesystem failure on the comparison's own re-read is refused by name;
    // anything else — a programming error — surfaces.
    if (error instanceof PathEscapesProjectError || error instanceof MalformedBriefMarkersError)
      return NO_BRIEF_FINDINGS;
    if (isFileSystemFailure(error)) return refused(error);
    throw error;
  }
}

/**
 * The workspace root's own brief, checked only when `forEachProject` classified
 * the run's target as a workspace root: `setu check --dir <member>` checks that
 * member's brief alone. The root is not re-detected here, so a manifest deleted
 * after the member pass is refused rather than skipped. The manifest is
 * read through the bounded, link-refusing `readWorkspaceManifest` that
 * `forEachProject` uses, so a manifest that is a link can never make this pass
 * read through it.
 *
 * @param target - The run's target directory (absolute)
 * @param strict - Whether warnings count as errors
 * @param noSilence - Whether .setu-ts/check.json is ignored
 * @param deps - The command dependencies
 * @param pointers - The invocation's shared seen-id set; the root brief is never a workspace member
 * @param jsonProjects - When present (`--json`), the collector the root's own project entry is appended to instead of printing text
 * @returns The root brief's exit code, EXIT_OK when its brief is not stale
 */
async function workspaceRootBrief(
  target: string,
  strict: boolean,
  noSilence: boolean,
  deps: ICheckDependencies,
  pointers: { readonly seen: Set<string>; readonly member: boolean },
  jsonProjects?: ICheckJsonProject[],
): Promise<number> {
  const read = await readWorkspaceManifest(deps.fs, target);
  // The manifest read for the members but fails now (it changed mid-run):
  // reported exactly as forEachProject reports a refused manifest.
  if (!read.ok) return reportManifestProblem(deps, target, read.problem);
  const brief = await briefStaleFindings(deps.fs, target, () =>
    renderWorkspaceRoot(read.manifest, VERSION),
  );
  if (brief.refusal !== undefined) {
    deps.error(brief.refusal);
    return EXIT_ERROR;
  }
  const findings = brief.findings;
  // A root with nothing to report stays as quiet as it is today: no summary
  // line, no JSON entry, and its own .setu-ts/check.json stays unread.
  if (findings.length === 0) return EXIT_OK;
  const result = noSilence
    ? { findings, silenced: 0 }
    : await readSilence(deps.fs, target, findings);
  if (jsonProjects !== undefined) {
    const entry = checkJsonProject({
      dir: target,
      workspaceMember: false,
      findings: result.findings,
      silenced: result.silenced,
      strict,
    });
    jsonProjects.push(entry);
    return entry.errors > 0 ? EXIT_ERROR : EXIT_OK;
  }
  const counts = renderCheckFindings(result.findings, deps.error, strict, pointers);
  deps.log(
    `setu check: ${counts.errors} error(s), ${counts.warnings} warning(s), ${result.silenced} silenced in ${escapeName(target)}.`,
  );
  return counts.errors > 0 ? EXIT_ERROR : EXIT_OK;
}

/** Runs setu check without loading application code or writing any file. */
export async function runCheckCommand(args: ParsedArgs, deps: ICheckDependencies): Promise<number> {
  if (args.flags.help === true || args.flags.h === true) {
    deps.log('Usage: setu check [--dir <path>] [--strict] [--no-silence] [--json]');
    deps.log('  --dir <path>  Check this project or workspace instead of the CWD');
    deps.log('  --strict      Treat warnings as errors');
    deps.log('  --no-silence  Ignore .setu-ts/check.json');
    deps.log('  --json        Print findings as one JSON document');
    return EXIT_OK;
  }
  const strict = args.flags.strict === true;
  const json = args.flags.json === true;
  // One set per invocation: the first finding of an id prints its pointer
  // lines once, across every member and the root brief (D5).
  const seen = new Set<string>();
  const jsonProjects: ICheckJsonProject[] = [];
  const target = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  const outcome: ICheckPassOutcome = { workspaceRoot: false, manifestRefused: false };
  const code = await forEachProject(
    target,
    deps,
    async (dir, deps, member) => {
      const installed = await detectPlugins(deps.fs, dir);
      const diagnosis = await diagnoseProject(deps.fs, dir, installed);
      const workspace = await findBriefWorkspace(deps.fs, dir, deps.warnAboutAncestorManifest);
      const configTimedOut = diagnosis.findings.some(
        (finding) =>
          finding.kind === 'config-unreadable' &&
          finding.path === 'setu.config.ts' &&
          'timedOut' in finding,
      );
      const brief = configTimedOut
        ? NO_BRIEF_FINDINGS
        : await briefStaleFindings(deps.fs, dir, async () => {
            const facts = await gatherFacts(deps.fs, dir);
            return workspace === undefined ? renderBrief(facts) : renderBrief(facts, true);
          }).catch((error: unknown): BriefCheck => {
            if (!(error instanceof ConfigParseTimeoutError)) throw error;
            return {
              findings: [
                {
                  kind: 'config-unreadable',
                  path: error.path ?? 'setu.config.ts',
                  reason: error.reason,
                  timedOut: true,
                },
              ],
            };
          });
      // An unreadable AGENTS.md is refused by name and fails the run; the rest
      // of the project is still checked, as for a member whose .env is a link.
      if (brief.refusal !== undefined) deps.error(brief.refusal);
      const entry = workspace?.manifest.members.find(
        ({ name }) => memberPath(joinPath(workspace.root, MEMBERS_DIR, name)) === memberPath(dir),
      );
      const configUnreadable = diagnosis.findings.some(
        (finding) => finding.kind === 'config-unreadable' && finding.path === 'setu.config.ts',
      );
      const unwired: Finding | undefined =
        workspace === undefined || entry === undefined || configUnreadable
          ? undefined
          : await findUnwiredMember(deps.fs, dir, workspace.root, workspace.manifest, entry).catch(
              (error: unknown): Finding => {
                if (!(error instanceof ConfigParseTimeoutError)) throw error;
                return {
                  kind: 'config-unreadable',
                  path: error.path ?? 'setu.config.ts',
                  reason: error.reason,
                  timedOut: true,
                };
              },
            );
      const findings = [
        ...diagnosis.findings,
        ...(unwired === undefined ? [] : [unwired]),
        ...brief.findings,
      ];
      const result =
        args.flags['no-silence'] === true
          ? { findings, silenced: 0 }
          : await readSilence(deps.fs, dir, findings);
      if (json) {
        const entry = checkJsonProject({
          dir,
          ...(member === undefined ? {} : { member }),
          workspaceMember: workspace !== undefined,
          findings: result.findings,
          silenced: result.silenced,
          strict,
        });
        jsonProjects.push(entry);
        return entry.errors > 0 || brief.refusal !== undefined ? EXIT_ERROR : EXIT_OK;
      }
      if (!diagnosis.hasSeams && result.findings.length === 0 && brief.refusal === undefined)
        deps.log(`No CLI-owned seams in ${escapeName(dir)}; nothing to check.`);
      const counts = renderCheckFindings(result.findings, deps.error, strict, {
        seen,
        member: workspace !== undefined,
      });
      deps.log(
        `setu check: ${counts.errors} error(s), ${counts.warnings} warning(s), ${result.silenced} silenced in ${escapeName(dir)}.`,
      );
      return counts.errors > 0 || brief.refusal !== undefined ? EXIT_ERROR : EXIT_OK;
    },
    'setu check',
    outcome,
  );
  // The workspace root's own brief is checked only when the run targets the
  // root; a member addressed directly checks its brief alone. The root is the
  // one forEachProject classified, never re-detected: a manifest deleted
  // between the passes must fail the run, not turn the root into a project. A
  // manifest forEachProject already refused is not read or reported again.
  const rootCode =
    !outcome.workspaceRoot || outcome.manifestRefused
      ? EXIT_OK
      : await workspaceRootBrief(
          target,
          strict,
          args.flags['no-silence'] === true,
          deps,
          { seen, member: false },
          json ? jsonProjects : undefined,
        );
  if (json) deps.log(JSON.stringify(checkJsonDocument(jsonProjects), null, 2));
  return Math.max(code, rootCode);
}
