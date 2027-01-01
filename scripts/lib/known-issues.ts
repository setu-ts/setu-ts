/**
 * @module
 *
 * The known-issues page's release section, checked as text.
 *
 * `docs/known-issues.md` carries exactly one `## <version>` section: the
 * release whose confirmed issues it lists. The release session rewrites it
 * (docs/releasing.md, "Prepare on a release branch"); a heading left on the
 * previous release publishes a release whose page describes the one before
 * it. {@linkcode knownIssuesProblems} is the check
 * `scripts/verify-release.ts` calls as a further check. A heading for a
 * NEWER version passes, because CI runs the check on every pull request,
 * before the version is raised.
 *
 * Pure: the caller supplies the page's full text (`undefined` when the file
 * could not be read) and the version being verified. Every version ORDER
 * comes from `bumpKind` (`scripts/release-shape.ts`); nothing here compares
 * versions itself.
 */

import { bumpKind } from '../release-shape.ts';

/** The page the check reads, relative to the repository root. */
export const KNOWN_ISSUES_PAGE = 'docs/known-issues.md';

/**
 * A `## <version>` heading: the whole heading text is one SemVer version.
 * Matching the SHAPE, never comparing values, is what keeps a heading such as
 * `## Notes` out of the count — and keeps a non-version string away from
 * `bumpKind`, which throws on one.
 */
const VERSION_HEADING = /^## (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\s*$/;

const FENCE = /^\s*(```|~~~)/;

/** One line of the page, with whether it counts as content. */
interface PageLine {
  readonly text: string;
  /** Outside every code fence and HTML comment. */
  readonly live: boolean;
}

/**
 * Marks each line as inside a code fence, inside an HTML comment, or neither.
 * Either may span several lines, and a marker of one inside the other is text.
 *
 * @param page - The page's full text
 * @returns One entry per line, in file order
 */
function scanLines(page: string): readonly PageLine[] {
  let openFence = false;
  let inComment = false;
  return page.split('\n').map((text) => {
    if (openFence) {
      if (FENCE.test(text)) openFence = false;
      return { text, live: false };
    }
    if (inComment) {
      if (text.includes('-->')) inComment = false;
      return { text, live: false };
    }
    if (FENCE.test(text)) {
      openFence = true;
      return { text, live: false };
    }
    if (text.includes('<!--')) {
      // A comment that opens and closes on one line leaves the state alone.
      if (text.indexOf('-->', text.indexOf('<!--') + 4) === -1) inComment = true;
      return { text, live: false };
    }
    return { text, live: true };
  });
}

/**
 * The problems the release check reports for one page, in verify-release's
 * problem-list prose. Empty means the page agrees with the release:
 *
 * - the page exists;
 * - exactly one `## <version>` heading stands outside code fences and HTML
 *   comments;
 * - that version is not OLDER than the one being released (equal or newer
 *   passes);
 * - the section under the heading has content — the entry template comment
 *   alone is not content.
 *
 * @param page - The page's full text, or `undefined` when it could not be read
 * @param version - The version being verified, without a leading `v`
 * @returns Every problem found; empty means the page agrees
 * @throws {Error} When `version` is not SemVer (`bumpKind` compares with it)
 */
export function knownIssuesProblems(page: string | undefined, version: string): readonly string[] {
  if (page === undefined) {
    return [
      `${KNOWN_ISSUES_PAGE} is missing — create it with a '## <version>' section for this ` +
        'release (docs/releasing.md, "Prepare on a release branch").',
    ];
  }
  const lines = scanLines(page);
  const headings: { readonly name: string; readonly line: number }[] = [];
  for (const [index, entry] of lines.entries()) {
    if (!entry.live) continue;
    const match = VERSION_HEADING.exec(entry.text);
    if (match !== null) headings.push({ name: match[1], line: index });
  }
  if (headings.length === 0) {
    return [
      `${KNOWN_ISSUES_PAGE} has no '## <version>' section heading — set one heading to the ` +
        'version whose confirmed issues the page lists.',
    ];
  }
  if (headings.length > 1) {
    const names = headings.map((heading) => heading.name).join(', ');
    return [
      `${KNOWN_ISSUES_PAGE} has ${headings.length} version headings (${names}) — keep exactly ` +
        'one, for the release whose confirmed issues the page lists.',
    ];
  }
  const heading = headings[0]!; // exactly one heading was found above
  // Older means the page still describes the previous release; newer is the
  // next release already written up, which CI sees before the version moves.
  if (bumpKind(version, heading.name) === 'backwards') {
    return [
      `${KNOWN_ISSUES_PAGE} names ${heading.name}, older than the release ${version} — set its ` +
        'heading to the version being cut. A newer version passes: CI runs this check before ' +
        'the version is raised.',
    ];
  }
  // The section runs from its heading to the next `## ` heading. Only live,
  // non-heading text counts, so the entry template comment alone leaves
  // nothing a reader could follow.
  let hasContent = false;
  for (const entry of lines.slice(heading.line + 1)) {
    if (!entry.live) continue;
    if (/^## /.test(entry.text)) break;
    if (!/^#/.test(entry.text) && entry.text.trim() !== '') {
      hasContent = true;
      break;
    }
  }
  if (!hasContent) {
    return [
      `${KNOWN_ISSUES_PAGE}'s ${heading.name} section is empty — write "No confirmed issue." ` +
        'or the confirmed entries, each with what happens, who is affected and the way out.',
    ];
  }
  return [];
}
