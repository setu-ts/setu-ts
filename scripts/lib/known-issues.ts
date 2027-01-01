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

import { scanFences } from '../check-docs.ts';
import { bumpKind } from '../release-shape.ts';

/** The page the check reads, relative to the repository root. */
export const KNOWN_ISSUES_PAGE = 'docs/known-issues.md';

/** A `## ` heading that starts with a version, however the version is written. */
const VERSION_HEADING = /^## +(\[?v?\d+\.\d+\.\d+.*?)\s*$/;

/** A heading text that is one SemVer version and nothing else. */
const PLAIN_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The page's lines with code blocks and HTML comments blanked. */
function visibleLines(page: string): readonly string[] {
  const lines = page.split('\n');
  const { fenced } = scanFences(lines);
  return (
    lines
      .map((line, index) => (fenced[index] === true ? '' : line))
      .join('\n')
      // Inline code stays content and a comment goes, whichever of the two opens first.
      .replace(/(`+)[^`\n]+\1|<!--[\s\S]*?(?:-->|$)/g, (text) =>
        text.startsWith('`') ? 'code' : text.replace(/[^\n]/g, ''),
      )
      .split('\n')
  );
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
  const lines = visibleLines(page);
  const headings: { readonly name: string; readonly line: number }[] = [];
  for (const [index, text] of lines.entries()) {
    const match = VERSION_HEADING.exec(text);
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
  if (!PLAIN_VERSION.test(heading.name)) {
    return [
      `${KNOWN_ISSUES_PAGE} has the heading '## ${heading.name}' — write only the version, ` +
        "for example '## 0.15.0'.",
    ];
  }
  // Older means the page still describes the previous release; newer is the
  // next release already written up, which CI sees before the version moves.
  // A prerelease of this release is older too; two prereleases compare by their numbers.
  const core = heading.name.split('-')[0]!;
  const olderPrerelease =
    heading.name !== core &&
    version.split('-')[0] === core &&
    (version === core || heading.name.localeCompare(version, 'en', { numeric: true }) < 0);
  if (olderPrerelease || bumpKind(version, core) === 'backwards') {
    return [
      `${KNOWN_ISSUES_PAGE} names ${heading.name}, older than the release ${version} — set its ` +
        'heading to the version being cut. A newer version passes: CI runs this check before ' +
        'the version is raised.',
    ];
  }
  // The section runs from its heading to the next `## ` heading, and a
  // sub-heading alone leaves nothing a reader could follow.
  const rest = lines.slice(heading.line + 1);
  const end = rest.findIndex((text) => /^## /.test(text));
  const hasContent = rest
    .slice(0, end === -1 ? undefined : end)
    .some((text) => text.trim() !== '' && !text.startsWith('#'));
  if (!hasContent) {
    return [
      `${KNOWN_ISSUES_PAGE}'s ${heading.name} section is empty — write "No confirmed issue." ` +
        'or the confirmed entries, each with what happens, who is affected and the way out.',
    ];
  }
  return [];
}
