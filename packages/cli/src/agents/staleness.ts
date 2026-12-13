/**
 * The freshness comparison `setu agents --check` and `setu check` share.
 *
 * One implementation, so the two commands can never disagree about whether a
 * brief is current: both compare the section `setu agents` renders with the
 * one on disk, folding formatter whitespace through `normalizeBrief` and
 * ignoring the version the heading stamps.
 *
 * @module
 */
import type { IFileSystem } from '@setu-ts/common';
import { assertInsideProject, joinPath, readExistingText } from '../utils/file-writer.ts';
import { briefSection, normalizeBrief } from './brief-file.ts';

/**
 * A brief's AGENTS.md holds markers that do not form exactly one section.
 * `setu check` matches this refusal by class and stays quiet about it;
 * `setu agents` reports it loudly.
 *
 * @since 0.14.0
 */
export class MalformedBriefMarkersError extends Error {
  /**
   * @param message - The single-line explanation, prefixed with the brief's path
   * @param options - The standard Error options, carrying the original failure as `cause`
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MalformedBriefMarkersError';
  }
}

/** Every rendered brief carries this heading; its version is the part a stamp comparison ignores. */
const VERSION_HEADING = /^# Setu-TS (.+) — agent brief$/m;

/** Stands in for the whole heading line, so two sections differing only in version compare equal. */
const VERSION_STAMP = 'setu-agents-version-stamp';

/**
 * How an on-disk brief compares with the section this CLI renders for it.
 *
 * @since 0.14.0
 */
export type BriefState =
  /** The section matches after whitespace folding. */
  | 'current'
  /** The section differs beyond its heading's version. */
  | 'stale'
  /** The section differs only in the version its heading stamps. */
  | 'stamped';

/**
 * One brief's comparison, by the path of its AGENTS.md.
 *
 * @since 0.14.0
 */
export interface IBriefState {
  /** The brief's AGENTS.md, absolute. */
  readonly path: string;
  /** How the brief on disk compares with the rendered section. */
  readonly state: BriefState;
  /**
   * The version the on-disk heading stamps, or `''` when the file holds no
   * heading this can read. Only `stamped` relies on it: that state exists
   * precisely because the heading matched on both sides.
   */
  readonly version: string;
}

/**
 * Compares each planned brief with the AGENTS.md on disk. Each brief is
 * refused before it is read when its path resolves outside `root` through a
 * link, and its markers are refused as malformed before they are compared.
 *
 * A section matching only after the `# Setu-TS <version> — agent brief`
 * heading is replaced by a fixed token is `stamped`, never `stale`: a CLI
 * upgrade alone does not make a brief stale. `normalizeBrief` and
 * `spliceBrief` are unchanged, so write mode still rewrites the stamp.
 *
 * @param fs - The CLI's filesystem
 * @param root - The project or workspace root every brief lives under
 * @param briefs - The planned briefs: each directory and the section `setu agents` renders for it
 * @returns One state per brief, in the order given
 * @throws {MalformedBriefMarkersError} When a brief's markers are malformed, prefixed with its path
 * @throws {PathEscapesProjectError} When a brief's AGENTS.md resolves outside `root`
 * @since 0.14.0
 */
export async function collectBriefStates(
  fs: IFileSystem,
  root: string,
  briefs: readonly { readonly dir: string; readonly section: string }[],
): Promise<readonly IBriefState[]> {
  const states: IBriefState[] = [];
  for (const brief of briefs) {
    const path = joinPath(brief.dir, 'AGENTS.md');
    await assertInsideProject(fs, root, path);
    const before = (await readExistingText(fs, path)) ?? '';
    let range: { start: number; end: number } | undefined;
    try {
      range = briefSection(before);
    } catch (cause) {
      throw new MalformedBriefMarkersError(
        `${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    const existing = normalizeBrief(
      range === undefined ? '' : before.slice(range.start, range.end),
    );
    const planned = normalizeBrief(brief.section);
    const existingStamp = maskVersionStamp(existing);
    const plannedStamp = maskVersionStamp(planned);
    let state: BriefState;
    if (existing === planned) state = 'current';
    else if (
      existingStamp !== undefined &&
      plannedStamp !== undefined &&
      existingStamp.masked === plannedStamp.masked
    )
      state = 'stamped';
    else state = 'stale';
    states.push({ path, state, version: existingStamp?.version ?? '' });
  }
  return states;
}

/**
 * The section with its version heading replaced by a fixed token, plus the
 * version the heading carried, or `undefined` when it holds no readable heading.
 */
function maskVersionStamp(
  section: string,
): { readonly masked: string; readonly version: string } | undefined {
  const match = VERSION_HEADING.exec(section);
  if (match === null) return undefined;
  return { masked: section.replace(match[0], VERSION_STAMP), version: match[1] };
}
