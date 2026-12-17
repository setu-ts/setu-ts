/**
 * The pure serialization behind `setu check --json`: findings and counts become
 * one project entry, and the entries become the one document the command
 * writes. Shares the text path's sort, severity and wording through
 * `prepareCheckFindings`, and its pointers through `pointers.ts`.
 *
 * @module
 */
import type { Finding } from './diagnose.ts';
import { findingPath } from './ids.ts';
import { findingDocsUrl, findingRepairPath } from './pointers.ts';
import { prepareCheckFindings } from './render.ts';
import { escapeName } from '../utils/names.ts';

/**
 * One finding in the `--json` document: the effective severity, the escaped
 * path and rendered text, and both repair pointers on every finding.
 *
 * @since 0.14.0
 */
export interface ICheckJsonFinding {
  /** The stable identity, for example `setu.E001`. */
  readonly id: string;
  /** The effective severity: `error` for an E id, or any id under `--strict`. */
  readonly severity: 'error' | 'warning';
  /** The project-relative location, escaped like every rendered name. */
  readonly path: string;
  /** The first rendered line, with the unwired finding's ` (<barrel>)` suffix. */
  readonly message: string;
  /** The remaining rendered lines: the fix hints. */
  readonly lines: readonly string[];
  /** The site URL of the id's repair section. */
  readonly docsUrl: string;
  /** The installed repair path, in the member form for a workspace member. */
  readonly repair: string;
}

/**
 * One project's entry in the `--json` document, with the counts the text run
 * computes for the same findings.
 *
 * @since 0.14.0
 */
export interface ICheckJsonProject {
  /** The project's absolute directory, escaped like the text summary prints it. */
  readonly dir: string;
  /**
   * The workspace member name, escaped like the text output's member prefix;
   * present only when the run reached it from a workspace root.
   */
  readonly member?: string;
  /** The effective error count (`--strict` counts warnings as errors). */
  readonly errors: number;
  /** The warning count left after `--strict` promotion. */
  readonly warnings: number;
  /** How many findings `.setu-ts/check.json` silenced. */
  readonly silenced: number;
  /** The findings, in the order the text output prints them. */
  readonly findings: readonly ICheckJsonFinding[];
}

/**
 * The one document `setu check --json` writes to stdout.
 *
 * @since 0.14.0
 */
export interface ICheckJsonDocument {
  /** The document shape's version. */
  readonly version: 1;
  /** One entry per checked project, in the order the run checked them. */
  readonly projects: readonly ICheckJsonProject[];
}

/**
 * The inputs for one project's `--json` entry.
 *
 * @since 0.14.0
 */
export interface ICheckJsonProjectInput {
  /** The project's absolute directory. */
  readonly dir: string;
  /** The workspace member name; omitted when the run did not reach it from a workspace root. */
  readonly member?: string;
  /**
   * Whether `findBriefWorkspace` found a workspace for this project — the same
   * answer the brief and the text pointer lines use — selecting the
   * `../../node_modules/…` repair path form.
   */
  readonly workspaceMember: boolean;
  /** The findings left after silencing, in any order. */
  readonly findings: readonly Finding[];
  /** How many findings were silenced. */
  readonly silenced: number;
  /** Whether warnings count as errors. */
  readonly strict: boolean;
}

/**
 * Builds one project's `--json` entry: the shared sort, severity and wording
 * from `prepareCheckFindings`, the escaped directory and paths, and both
 * pointers on every finding.
 *
 * @param input - The project's directory, membership, findings and counts
 * @returns The project entry, its `member` present only when `input.member` is
 * @since 0.14.0
 */
export function checkJsonProject(input: ICheckJsonProjectInput): ICheckJsonProject {
  const { views, errors, warnings } = prepareCheckFindings(input.findings, input.strict);
  return {
    dir: escapeName(input.dir),
    ...(input.member === undefined ? {} : { member: escapeName(input.member) }),
    errors,
    warnings,
    silenced: input.silenced,
    findings: views.map((view) => ({
      id: view.id,
      severity: input.strict ? 'error' : view.severity,
      path: escapeName(findingPath(view.finding)),
      message: view.message,
      lines: view.lines,
      docsUrl: findingDocsUrl(view.id),
      repair: findingRepairPath(view.id, input.workspaceMember),
    })),
  };
}

/**
 * Wraps the run's project entries in the versioned document `setu check --json`
 * writes once, at the end of the run.
 *
 * @param projects - The entries, in the order the run checked them
 * @returns The `{ version: 1, projects }` document
 * @since 0.14.0
 */
export function checkJsonDocument(projects: readonly ICheckJsonProject[]): ICheckJsonDocument {
  return { version: 1, projects };
}
