/**
 * Markdown documentation linter — catches the class of defect that renders a
 * committed doc wrong while every other gate stays green.
 *
 * The motivating defect: `PUBLIC_API.md` opened a code block in one section and
 * never closed it. That was papered over by making the opener a FOUR-backtick
 * fence and adding a matching four-backtick line as the file's last line, which
 * a three-backtick line cannot close. The result was one code block spanning
 * ~5,300 lines — two-thirds of the document rendered as source, 121 of 228
 * headings stopped being headings, and 27 of 44 table-of-contents links pointed
 * at anchors that no longer existed.
 *
 * Nothing could see it. A four-backtick fence is valid CommonMark, so
 * `deno fmt` accepted it; no test parses the file; and the loss is visible only
 * once the page is rendered. Three checks close that gap:
 *
 *   - **Unclosed fence** — the direct form of the root cause.
 *   - **Swallowed headings** — the form the real defect took. That fence was
 *     technically BALANCED, because the stray four-backtick line closed it, so
 *     an unclosed-fence check alone would have passed the file and caught the
 *     defect only through its link symptoms. A code block whose language does
 *     not treat `#` as a comment has no business containing `##` heading lines;
 *     when it does, it has swallowed the document.
 *   - **Unresolved anchor link** — the symptom, and independently worth
 *     catching: a heading renamed without updating its links is the ordinary
 *     way a contents list rots.
 *   - **Section missing from the contents** — a file carrying a
 *     "Table of Contents" must link every one of its own `##` sections.
 *     `PUBLIC_API.md` had sixteen with no entry at all, mostly plugins whose
 *     milestone added the section and forgot the row.
 *   - **Malformed table row** — a later addition, from the same family: a
 *     committed table that does not render as written. `PUBLIC_API.md`'s
 *     `RenderDecorator` row wrote a union type inside a code span with its
 *     pipes UNESCAPED, so the cell split, GFM dropped the excess, and the
 *     published signature rendered with its whole return type missing from M92
 *     until 2026-09-16. `packages/static-plugin/README.md` independently wrote
 *     a default value as `` `'/`'` ``. Both were found by a reviewer and a
 *     hand-written sweep; nothing in the toolchain looked.
 *   - **Unlabelled upgrade step** — every `### ` step under `## Unreleased` in
 *     `docs/upgrading.md` must be linked from an Unreleased `CHANGELOG.md`
 *     entry that is labelled `BREAKING —` or says `Not breaking`.
 *   - **Internal planning code** — a milestone number or a review-line code
 *     (`M44`, `V13-226`, `H-70c-4`) named in a reader-facing document. The
 *     published docs are read by people outside the project, who cannot
 *     decipher an internal code; it must go, or name the release version.
 *
 * Fence tracking follows CommonMark rather than toggling on every ``` line: a
 * fence is closed only by a line of the SAME character, at least as long as the
 * opener, carrying no info string. A naive toggler mis-parses nested fences and
 * would have reported this file's own examples wrong — a checker that lies is
 * worse than no checker.
 *
 * Known limitation: indented (4-space) code blocks are not tracked, only fenced
 * ones. Distinguishing an indented code block from list continuation needs a
 * full block parser, and every code sample in this repo's docs is fenced.
 *
 * Usage:
 *   node scripts/check-docs.ts              # the default set
 *   node scripts/check-docs.ts a.md b.md    # specific files
 *
 * Exits 1 on any finding.
 */
import { runToolchainProseCheck } from './toolchain-prose.ts';
import { apiModulePage } from './generate-api-docs.ts';
import { stat, readFile, readdir } from 'node:fs/promises';
import { statSync, type Dirent } from 'node:fs';
/* eslint-disable no-console -- console output is sanctioned in scripts (AI_GUIDELINES §11.6) */

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

/** Directories whose markdown is not part of the maintained documentation. */
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', 'build', '.wrangler', 'dist']);

/**
 * Generated output skipped by path. TypeDoc copies every linked Markdown file into
 * `docs/api/media/` and writes its own scripts beside them, so scanning the reference
 * would report the copies, which carry no `version:history` context, as stale prose.
 */
const SKIP_PATHS = new Set(['docs/api']);

/**
 * Roots scanned when no explicit file list is given.
 *
 * The repository root is walked one level deep, so a subdirectory is checked
 * only by being named here. `compat` was not, which left its README outside
 * every check — including the version claims added below.
 */
const SCAN_ROOTS: readonly string[] = ['.', 'docs', 'packages', 'apps', 'compat'];

/**
 * Fence info strings whose language does NOT treat `#` as a line comment, so a
 * `##`-prefixed line inside one is a swallowed markdown heading rather than a
 * legitimate comment. Shell, YAML, TOML, and Python are deliberately absent —
 * `# comment` is ordinary there — as is `markdown`, where a heading is the
 * point.
 */
const HASH_IS_NOT_COMMENT = new Set([
  'typescript',
  'ts',
  'tsx',
  'javascript',
  'js',
  'jsx',
  'json',
  'jsonc',
  'java',
  'c',
  'cpp',
  'go',
  'rust',
  'css',
  'html',
  'proto',
]);

/** Heading lines inside one code block before it is reported as a swallow. */
const SWALLOW_THRESHOLD = 2;

/**
 * A heading parsed out of a document, with the anchor a renderer derives from
 * it.
 */
interface Heading {
  readonly line: number;
  readonly text: string;
  readonly level: number;
  readonly anchor: string;
}

/**
 * Derives the anchor a markdown renderer assigns to a heading: lowercased,
 * punctuation dropped except hyphens and underscores, spaces to hyphens.
 *
 * @param text - The heading text, without its leading `#` characters
 * @returns The anchor, without a leading `#`
 */
export function anchorFor(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/<[^>]*>/g, '')
    .replace(/[^a-z0-9 \-_]/g, '')
    .replace(/ /g, '-');
}

/** One fenced code block: its opening line, declared language, and body range. */
export interface FenceBlock {
  /** 1-based line of the opening delimiter. */
  readonly line: number;
  /** Lowercased first word of the info string (`''` when none). */
  readonly info: string;
  /** 0-based index of the first body line. */
  readonly bodyStart: number;
  /** 0-based index one past the last body line. */
  readonly bodyEnd: number;
}

/**
 * Splits a document into lines and marks which of them sit inside a fenced code
 * block, following CommonMark: an opening fence is three or more backticks or
 * tildes, and only a line of the same character at least as long, with no info
 * string, closes it.
 *
 * Tracking fence LENGTH is what makes this faithful. A toggle-on-every-backtick
 * scanner treats a ```` fence as closed by the next ``` line, which is exactly
 * the mis-parse that let the motivating defect hide.
 *
 * @param lines - The document's lines
 * @returns A parallel array where `true` means the line is fenced or is itself
 * a fence delimiter, the opening line of any fence left unclosed, and every
 * complete block
 */
export function scanFences(lines: readonly string[]): {
  readonly fenced: readonly boolean[];
  readonly unclosedAt: number | null;
  readonly blocks: readonly FenceBlock[];
} {
  const fenced: boolean[] = [];
  const blocks: FenceBlock[] = [];
  let open: { char: string; length: number; line: number; info: string } | null = null;

  for (const [index, line] of lines.entries()) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open === null) {
      // A backtick fence's info string may not itself contain a backtick.
      if (match !== null) {
        const delim = match[1] as string;
        const info = match[2] as string;
        if (!(delim.startsWith('`') && info.includes('`'))) {
          open = {
            char: delim[0] as string,
            length: delim.length,
            line: index + 1,
            info: (info.trim().split(/\s+/)[0] ?? '').toLowerCase(),
          };
          fenced.push(true);
          continue;
        }
      }
      fenced.push(false);
      continue;
    }
    fenced.push(true);
    if (match === null) {
      continue;
    }
    const delim = match[1] as string;
    const closes =
      delim[0] === open.char && delim.length >= open.length && (match[2] as string).trim() === '';
    if (closes) {
      blocks.push({ line: open.line, info: open.info, bodyStart: open.line, bodyEnd: index });
      open = null;
    }
  }

  return { fenced, unclosedAt: open === null ? null : open.line, blocks };
}

/**
 * Finds code blocks that have swallowed markdown headings.
 *
 * A block whose declared language does not treat `#` as a comment should never
 * contain `##` heading lines. When it does, a fence has run past its intended
 * end and the document below it is rendering as source — the defect this script
 * exists for, in the form that an unclosed-fence check cannot see because the
 * runaway fence was closed by a stray delimiter far below.
 *
 * @param lines - The document's lines
 * @param blocks - Complete blocks from {@linkcode scanFences}
 * @returns One entry per suspect block, with the headings it swallowed
 */
export function findSwallowedHeadings(
  lines: readonly string[],
  blocks: readonly FenceBlock[],
): readonly { readonly block: FenceBlock; readonly headings: readonly string[] }[] {
  const suspects: { block: FenceBlock; headings: string[] }[] = [];
  for (const block of blocks) {
    if (!HASH_IS_NOT_COMMENT.has(block.info)) {
      continue;
    }
    const headings: string[] = [];
    for (let i = block.bodyStart; i < block.bodyEnd; i += 1) {
      const match = /^(#{2,6})\s+(\S.*)$/.exec(lines[i] as string);
      if (match !== null) {
        headings.push(match[2] as string);
      }
    }
    if (headings.length >= SWALLOW_THRESHOLD) {
      suspects.push({ block, headings });
    }
  }
  return suspects;
}

/**
 * Collects the headings of a document, skipping fenced regions, and assigns the
 * `-1`/`-2` suffixes a renderer uses to disambiguate repeated headings.
 *
 * @param lines - The document's lines
 * @param fenced - Per-line fenced flags from {@linkcode scanFences}
 * @returns The headings in document order
 */
export function collectHeadings(
  lines: readonly string[],
  fenced: readonly boolean[],
): readonly Heading[] {
  const seen = new Map<string, number>();
  const headings: Heading[] = [];
  for (const [index, line] of lines.entries()) {
    if (fenced[index] === true) {
      continue;
    }
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match === null) {
      continue;
    }
    const text = match[2] as string;
    const base = anchorFor(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    headings.push({
      line: index + 1,
      text,
      level: (match[1] as string).length,
      anchor: count === 0 ? base : `${base}-${count}`,
    });
  }
  return headings;
}

/**
 * Collects every in-document anchor link (`](#target)`), skipping fenced
 * regions.
 *
 * @param lines - The document's lines
 * @param fenced - Per-line fenced flags from {@linkcode scanFences}
 * @returns Each link's line, label, and target anchor
 */
export function collectAnchorLinks(
  lines: readonly string[],
  fenced: readonly boolean[],
): readonly { readonly line: number; readonly label: string; readonly target: string }[] {
  const links: { line: number; label: string; target: string }[] = [];
  for (const [index, line] of lines.entries()) {
    if (fenced[index] === true) {
      continue;
    }
    for (const match of line.matchAll(/\[([^\]]*)\]\(#([^)\s]+)\)/g)) {
      links.push({ line: index + 1, label: match[1] as string, target: match[2] as string });
    }
  }
  return links;
}

/** A delimiter row: `| --- |`, `|:---|---:|`, and the pipe-less variants. */
const TABLE_DELIMITER = /^\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?$/;

/** Why a table row is malformed. */
export type MalformedRowReason = 'unterminated-span' | 'unescaped-pipe';

/** One offending table row. */
export interface MalformedRow {
  /** 1-based line. */
  readonly line: number;
  /** The trimmed row text. */
  readonly text: string;
  /** Which rule fired. */
  readonly reason: MalformedRowReason;
}

/**
 * Reads a code span starting at the backtick run at `start`.
 *
 * GFM opens a span with a run of N backticks and closes it with the next run of
 * exactly N, which is why this counts runs rather than toggling on every
 * backtick.
 *
 * @param row - The row text
 * @param start - Index of the first backtick of the opening run
 * @returns The span's inner text and the index just past its closing run, or
 * `null` when the run never closes
 */
export function readCodeSpan(
  row: string,
  start: number,
): { readonly inner: string; readonly next: number } | null {
  let openLength = 0;
  while (row[start + openLength] === '`') {
    openLength++;
  }
  const innerStart = start + openLength;

  let cursor = innerStart;
  while (cursor < row.length) {
    if (row[cursor] !== '`') {
      cursor++;
      continue;
    }
    let runLength = 0;
    while (row[cursor + runLength] === '`') {
      runLength++;
    }
    if (runLength === openLength) {
      return { inner: row.slice(innerStart, cursor), next: cursor + runLength };
    }
    cursor += runLength;
  }
  return null;
}

/**
 * Whether `text` contains a `|` that is not backslash-escaped.
 *
 * @param text - The text to scan
 * @returns `true` when a raw pipe is present
 */
function hasUnescapedPipe(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\\') {
      index++;
      continue;
    }
    if (text[index] === '|') {
      return true;
    }
  }
  return false;
}

/**
 * Splits a trimmed table row into its cells the way its author meant them,
 * with the escape and code-span rules in one place:
 *
 * - a cell ends at every unescaped `|`;
 * - a backslash escapes the next character — a pipe, a backtick, another
 *   backslash — so the pair is one literal unit and no boundary or span run
 *   can open inside it;
 * - a code span of any backtick-run length is opaque, and an escaped pipe
 *   inside one is unescaped in the cell, which is how a table renderer shows
 *   it;
 * - an unterminated span runs to the end of the row, so nothing after it can
 *   open a cell.
 *
 * The caller trims whitespace; the leading and trailing pipes are dropped
 * here, exactly as {@linkcode countCells} always read them.
 *
 * @param text - The trimmed row, with or without its outer pipes
 * @returns The trimmed cells, at least one
 * @since 0.14.0
 */
export function splitTableCells(text: string): readonly string[] {
  let body = text;
  if (body.startsWith('|')) {
    body = body.slice(1);
  }
  // A trailing pipe is dropped whether or not it is escaped: an escaped one is
  // the last cell's own content, and either reading leaves the count the same.
  if (body.endsWith('|')) {
    body = body.slice(0, -1);
  }

  const cells: string[] = [];
  let current = '';
  let index = 0;
  while (index < body.length) {
    const ch = body[index] as string;
    if (ch === '\\') {
      const next = body[index + 1];
      current += next === '|' ? '|' : body.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === '`') {
      const span = readCodeSpan(body, index);
      if (span === null) {
        current += body.slice(index);
        break;
      }
      current += body.slice(index, span.next).replaceAll('\\|', '|');
      index = span.next;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      index += 1;
      continue;
    }
    current += ch;
    index += 1;
  }

  cells.push(current.trim());
  return cells;
}

/**
 * Counts a row's cells the way its author intended them, treating each code
 * span as opaque.
 *
 * GFM splits a cell at every unescaped `|`, code span or not — that is the
 * whole premise of this check. But the count wanted here is the INTENDED one:
 * a header whose own span holds a raw pipe reports an inflated rendered count
 * that would never match its delimiter, and skipping such a block would turn
 * rule 1 off for the row most worth reporting. Reading spans as opaque asks
 * "how many cells would this row have had, written correctly?", which is the
 * question {@linkcode findMalformedTableRows} needs to decide whether a block
 * was meant to be a table at all.
 *
 * The rules live in {@linkcode splitTableCells}; this is its length.
 *
 * @param text - The trimmed row
 * @returns The cell count, at least 1
 */
export function countCells(text: string): number {
  return splitTableCells(text).length;
}

/**
 * Classifies one table row, reporting at most one reason.
 *
 * Walks the row span by span rather than counting backticks. Counting is the
 * obvious implementation and it is UNSOUND: `` `` ` `` `` — a double-backtick
 * span holding a literal backtick, which is how this repository's own prose
 * shows one — has five backticks and would be reported as unterminated. The
 * walk consumes each span through {@linkcode readCodeSpan}, which matches the
 * opening run's length, so that row parses cleanly and a genuinely unclosed run
 * is still caught.
 *
 * Whichever defect appears FIRST wins, and a row yields at most one finding:
 * once a row is damaged, a raw pipe further along is a symptom of the same
 * break rather than a second defect.
 *
 * @param text - The trimmed row text
 * @returns The rule that fired, or `null` when the row is well-formed
 */
function classifyRow(text: string): MalformedRowReason | null {
  let index = 0;
  while (index < text.length) {
    if (text[index] === '\\') {
      // A backslash escape, `\|` or `` \` `` — neither char can open a span.
      index += 2;
      continue;
    }
    if (text[index] !== '`') {
      index++;
      continue;
    }
    const span = readCodeSpan(text, index);
    if (span === null) {
      return 'unterminated-span';
    }
    if (hasUnescapedPipe(span.inner)) {
      return 'unescaped-pipe';
    }
    index = span.next;
  }

  return null;
}

/**
 * Finds table rows whose code spans will not render as written.
 *
 * Two rules, which are the same defect at two stages of its life. Both real
 * instances came from a `|` the author did not escape — a pipe ends a table
 * cell even inside a code span, and GFM then DROPS the cells beyond the
 * header's width:
 *
 * 1. **`unescaped-pipe`** — a span still holding a raw `|`, caught before the
 *    damage is visible. Written as `` `A | B` `` the cell splits and the tail
 *    is dropped; written as `` `A \| B` `` it renders whole.
 * 2. **`unterminated-span`** — a span opened and never closed. That is what the
 *    damage looks like AFTER the fact, once the dropped cells have taken the
 *    closing backtick with them.
 *
 * `PUBLIC_API.md`'s `RenderDecorator` row is why both exist. It held
 * `` `(...args: never[]) => P | HandlerResult | Promise<P | HandlerResult>` ``
 * unescaped, so the visible cell ended mid-span at `=> P` and the published
 * signature rendered with its entire return union missing, from M92 until
 * 2026-09-16. A later `deno fmt` normalised the row back to its table's cell
 * count, which is why a cell-count check cannot find it — measured on the
 * committed text, that row carries exactly as many pipes as every other row in
 * its table. Rule 2 is what still catches it; rule 1 is what would have caught
 * it the day it was written. `packages/static-plugin/README.md` supplied a
 * second, independent instance of rule 2, writing the `urlPrefix` default as
 * `` `'/`'` ``.
 *
 * A row counts only from a real GFM header/delimiter pair, and that is not
 * pedantry: `deno fmt` wraps a long paragraph mid-line, so an inline union such
 * as `` `string | number | boolean | null` `` can leave a `|` at the start of a
 * continuation line. `CHANGELOG.md`'s `SseMessage.data` entry is exactly that,
 * and is not a table. (Cited by content rather than by line: this file grows at
 * the top, so a line number into it rots on the next release — these citations
 * were already stale once, by the CHANGELOG entry announcing this very check.)
 *
 * Requiring the pair — rather than a delimiter anywhere in the block — is what
 * keeps a two-cell header carrying an open span, sitting above a one-cell
 * delimiter, from being read as a table at all. GFM does not recognise that as
 * a table, because a header must match its delimiter in cell count, so
 * reporting the open span there would block CI on a paragraph. The widths
 * are compared with {@linkcode countCells}, which reads spans as opaque, so a
 * header whose own span holds a raw pipe still matches its delimiter and is
 * still reported; comparing rendered widths instead would silently exempt the
 * one row where this defect does the most damage. A block whose leading lines
 * are prose keeps them out of the table they precede, since the scan starts at
 * the pair.
 *
 * A table written without leading pipes is out of scope — `deno fmt` normalises
 * every table in this repository to carry them, and the block scan keys on that.
 *
 * Backslash escapes are skipped, so `` \` `` and `\|` are inert, and spans are
 * matched by run length rather than counted — see {@linkcode classifyRow} for
 * why counting is unsound. Both allowances exist because a false positive here
 * blocks CI on correct prose.
 *
 * @param lines - The document's lines
 * @param fenced - Per-line fenced flags from {@linkcode scanFences}
 * @returns One entry per offending row, at most one per row
 */
export function findMalformedTableRows(
  lines: readonly string[],
  fenced: readonly boolean[],
): readonly MalformedRow[] {
  const rows: MalformedRow[] = [];
  let index = 0;

  while (index < lines.length) {
    if (fenced[index] === true || !(lines[index] as string).trim().startsWith('|')) {
      index++;
      continue;
    }

    // Consume the whole run of pipe-leading, unfenced lines.
    let end = index;
    while (
      end < lines.length &&
      fenced[end] !== true &&
      (lines[end] as string).trim().startsWith('|')
    ) {
      end++;
    }

    const run = lines.slice(index, end).map((line) => line.trim());

    // GFM starts a table at a header whose NEXT line is a delimiter of the
    // same width; anything above that pair is an ordinary paragraph. Scanning
    // for the pair rather than for a delimiter anywhere in the run is what
    // keeps a pipe-leading prose line out of the table it happens to precede.
    const header = run.findIndex((text, offset) => {
      const next = run[offset + 1];
      return (
        next !== undefined && TABLE_DELIMITER.test(next) && countCells(text) === countCells(next)
      );
    });

    if (header !== -1) {
      for (let offset = header; offset < run.length; offset++) {
        const text = run[offset] as string;
        if (TABLE_DELIMITER.test(text)) {
          continue;
        }
        const reason = classifyRow(text);
        if (reason !== null) {
          rows.push({ line: index + offset + 1, text, reason });
        }
      }
    }

    index = end;
  }

  return rows;
}

/**
 * The word limit for one `CHANGELOG.md` entry, as `docs/releasing.md` sets it:
 * an entry is one or two sentences, about 40 words, and `check:docs` refuses
 * one over this. What is counted: every whitespace-separated token of the
 * entry — its `- ` marker included — after each Markdown link target, the
 * `](…)` after its label, has been collapsed away, so a long anchor or URL
 * adds no words of its own.
 */
export const CHANGELOG_ENTRY_WORD_LIMIT = 60;

/**
 * The word limit for one `docs/upgrading.md` step's prose, as
 * `docs/releasing.md` sets it: `check:docs` refuses a step with more than this
 * many words of prose, code blocks excluded. What is counted: every
 * whitespace-separated token of every line of the step that is neither fenced
 * nor an HTML comment line, with Markdown link targets collapsed as for
 * {@linkcode CHANGELOG_ENTRY_WORD_LIMIT}. The step's `### ` heading is not
 * counted.
 */
export const UPGRADE_STEP_WORD_LIMIT = 120;

/**
 * A `##` heading that opens a `0.1.0-alpha.N` release section, in either file's
 * form (`## [0.1.0-alpha.3] — …` in the CHANGELOG, `## 0.1.0-alpha.3` in the
 * upgrade guide). The alpha sections predate the length rules and are kept as
 * they were written, so both length checks skip them.
 */
const ALPHA_SECTION_HEADING = /^## \[?0\.1\.0-alpha\./;

/**
 * Marks the lines that sit inside a `0.1.0-alpha.N` release section: from an
 * unfenced {@linkcode ALPHA_SECTION_HEADING} up to the next unfenced `## `
 * heading, the alpha heading itself included.
 *
 * @param lines - The document's lines
 * @param fenced - Per-line fenced flags from {@linkcode scanFences}
 * @returns One flag per line, true inside an alpha section
 */
function alphaSectionLines(lines: readonly string[], fenced: readonly boolean[]): boolean[] {
  let inAlpha = false;
  return lines.map((line, index) => {
    if (fenced[index] !== true && line.startsWith('## ')) {
      inAlpha = ALPHA_SECTION_HEADING.test(line);
    }
    return inAlpha;
  });
}

/** A line that is nothing but an HTML comment: `<!-- … -->`. */
const HTML_COMMENT_LINE = /^\s*<!--.*-->\s*$/;

/**
 * Counts the words in one or more lines of Markdown prose.
 *
 * Every whitespace-separated token counts, with one removal: each Markdown
 * link's target — the `](…)` following its label — is collapsed to `]` first,
 * so a long anchor or URL, and any title carried beside it, contribute no
 * words. Without the collapse a target holding spaces would be counted as the
 * prose it is not.
 *
 * @param lines - The prose lines, in document order
 * @returns The number of words, as both length rules count them
 */
function countWords(lines: readonly string[]): number {
  return lines
    .join('\n')
    .replace(/\]\([^)]*\)/g, ']')
    .split(/\s+/)
    .filter((word) => word !== '').length;
}

/**
 * Reads the `CHANGELOG.md` entries of a document.
 *
 * An entry starts at an unfenced line that begins with `- ` at column 0 and
 * continues over the following lines that begin with two spaces. A blank line
 * — including one holding only spaces — a heading, a fenced line, or the next
 * `- ` line ends it, so what follows belongs to no entry.
 *
 * @param lines - The document's lines
 * @param fenced - Per-line fenced flags from {@linkcode scanFences}
 * @param includeStart - Whether an entry starting at a line index counts; the
 *   length rule excludes `0.1.0-alpha.N` sections and the upgrade-step rule
 *   keeps only the `## [Unreleased]` section
 * @returns One entry per `- ` line that counts, in document order, with the
 *   1-based line of the entry's first line and its lines
 */
function readChangelogEntries(
  lines: readonly string[],
  fenced: readonly boolean[],
  includeStart: (index: number) => boolean,
): readonly { readonly line: number; readonly lines: readonly string[] }[] {
  const entries: { line: number; lines: string[] }[] = [];
  for (let index = 0; index < lines.length; index++) {
    // A fenced `- ` line is an example, not an entry.
    if (fenced[index] === true || !includeStart(index)) continue;
    if (!(lines[index] as string).startsWith('- ')) continue;
    const entry: string[] = [lines[index] as string];
    let end = index + 1;
    while (
      end < lines.length &&
      fenced[end] !== true &&
      (lines[end] as string).startsWith('  ') &&
      (lines[end] as string).trim() !== ''
    ) {
      entry.push(lines[end] as string);
      end++;
    }
    entries.push({ line: index + 1, lines: entry });
  }
  return entries;
}

/**
 * Finds the `CHANGELOG.md` entries over {@linkcode CHANGELOG_ENTRY_WORD_LIMIT}.
 *
 * An entry starts at an unfenced line that begins with `- ` at column 0 and
 * continues over the following lines that begin with two spaces. A blank line
 * — including one holding only spaces — a heading, a fenced line, or the next
 * `- ` line ends it, so what follows belongs to no entry and is counted
 * nowhere. The words counted are the entry's own lines' — see
 * {@linkcode countWords}. An entry in a `0.1.0-alpha.N` section is not checked
 * (see {@linkcode ALPHA_SECTION_HEADING}).
 *
 * @param lines - The document's lines
 * @param fenced - Per-line fenced flags from {@linkcode scanFences}
 * @returns One entry per long entry, in document order, with the 1-based line
 * of the entry's first line
 */
export function findLongChangelogEntries(
  lines: readonly string[],
  fenced: readonly boolean[],
): readonly { line: number; words: number }[] {
  const alpha = alphaSectionLines(lines, fenced);
  const long: { line: number; words: number }[] = [];
  for (const entry of readChangelogEntries(lines, fenced, (index) => alpha[index] !== true)) {
    const words = countWords(entry.lines);
    if (words > CHANGELOG_ENTRY_WORD_LIMIT) {
      long.push({ line: entry.line, words });
    }
  }
  return long;
}

/**
 * Finds the `docs/upgrading.md` steps over {@linkcode UPGRADE_STEP_WORD_LIMIT}.
 *
 * A step starts at an unfenced line beginning with `### ` and runs until the
 * next unfenced line beginning with `#`, so a `##` section boundary ends it
 * and a heading-shaped line inside a fence does not. Its prose is every line
 * in between that is neither fenced — a fence delimiter counts as fenced, so
 * the delimiters themselves are excluded too — nor an HTML comment line, and
 * the step's own heading is not counted. A step in a `0.1.0-alpha.N` section
 * is not checked (see {@linkcode ALPHA_SECTION_HEADING}).
 *
 * @param lines - The document's lines
 * @param fenced - Per-line fenced flags from {@linkcode scanFences}
 * @returns One entry per long step, in document order, with the 1-based line
 * of the step's heading
 */
export function findLongUpgradeSteps(
  lines: readonly string[],
  fenced: readonly boolean[],
): readonly { line: number; words: number }[] {
  const long: { line: number; words: number }[] = [];
  const alpha = alphaSectionLines(lines, fenced);
  for (let index = 0; index < lines.length; index++) {
    // A fenced `### ` line is an example, not a step.
    if (fenced[index] === true || alpha[index] === true) continue;
    if (!(lines[index] as string).startsWith('### ')) continue;
    const prose: string[] = [];
    let end = index + 1;
    while (end < lines.length) {
      const line = lines[end] as string;
      // The step ends at the next unfenced heading of any level; a `#` inside
      // a fence is source, not a boundary.
      if (fenced[end] !== true && line.startsWith('#')) break;
      // `fenced` is true for a delimiter as well as for a line inside a fence,
      // so this one test excludes both, and a whole-line HTML comment is not
      // prose either.
      if (fenced[end] !== true && !HTML_COMMENT_LINE.test(line)) {
        prose.push(line);
      }
      end++;
    }
    const words = countWords(prose);
    if (words > UPGRADE_STEP_WORD_LIMIT) {
      long.push({ line: index + 1, words });
    }
  }
  return long;
}

/** The `## Unreleased` heading that opens the upgrade guide's current section. */
const GUIDE_UNRELEASED_HEADING = /^## Unreleased\s*$/;

/** The `## [Unreleased]` heading that opens the CHANGELOG's current section. */
const CHANGELOG_UNRELEASED_HEADING = /^## \[Unreleased\]\s*$/;

/**
 * The range of an Unreleased section: from its unfenced opening heading to the
 * next unfenced `## ` heading, or to the end of the document.
 *
 * @param lines - The document's lines
 * @param fenced - Per-line fenced flags from {@linkcode scanFences}
 * @param opening - The heading that opens the section
 * @returns The 0-based index of the opening heading and the 0-based index of
 *   the first line past the section, or `null` when the document has no
 *   Unreleased section
 */
function unreleasedSectionRange(
  lines: readonly string[],
  fenced: readonly boolean[],
  opening: RegExp,
): { readonly start: number; readonly end: number } | null {
  let start = -1;
  for (const [index, line] of lines.entries()) {
    if (fenced[index] !== true && opening.test(line)) {
      start = index;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (fenced[index] !== true && (lines[index] as string).startsWith('## ')) {
      end = index;
      break;
    }
  }
  return { start, end };
}

/**
 * Finds upgrade steps no Unreleased CHANGELOG entry answers.
 *
 * A step is an unfenced `### ` heading inside the `## Unreleased` section of
 * `docs/upgrading.md`; released sections are never checked. An entry answers a
 * step when it links the step — a Markdown link whose target is exactly
 * `docs/upgrading.md#<anchor>` — and either starts with `- **BREAKING — ` or
 * contains the words `Not breaking`. Anchors come from {@linkcode collectHeadings}
 * over the whole guide, so a repeated heading's `-1` suffix is honoured. A
 * guide or changelog with no Unreleased section gives no findings.
 *
 * @param changelog - The `CHANGELOG.md` contents
 * @param guide - The `docs/upgrading.md` contents
 * @returns One finding per unlabelled step, reported at `docs/upgrading.md`
 *   with the line of the step's heading
 */
export function findUnlabelledUpgradeSteps(changelog: string, guide: string): readonly Finding[] {
  const guideLines = guide.split('\n');
  const guideFenced = scanFences(guideLines).fenced;
  const guideRange = unreleasedSectionRange(guideLines, guideFenced, GUIDE_UNRELEASED_HEADING);
  if (guideRange === null) return [];
  const steps = collectHeadings(guideLines, guideFenced).filter(
    (heading) =>
      heading.level === 3 &&
      heading.line - 1 > guideRange.start &&
      heading.line - 1 < guideRange.end,
  );
  if (steps.length === 0) return [];

  const changelogLines = changelog.split('\n');
  const changelogFenced = scanFences(changelogLines).fenced;
  const changelogRange = unreleasedSectionRange(
    changelogLines,
    changelogFenced,
    CHANGELOG_UNRELEASED_HEADING,
  );
  if (changelogRange === null) return [];

  const entries = readChangelogEntries(
    changelogLines,
    changelogFenced,
    (index) => index > changelogRange.start && index < changelogRange.end,
  ).map((entry) => {
    // Joining with a single space and collapsing whitespace keeps `Not
    // breaking` findable when prettier wraps between the two words, and
    // makes links match on the same joined text.
    const joined = entry.lines.join(' ').replace(/\s+/g, ' ');
    const anchors = new Set<string>();
    for (const match of joined.matchAll(/\]\(([^)\s]+)[^)]*\)/g)) {
      const target = match[1] as string;
      if (target.startsWith('docs/upgrading.md#')) {
        anchors.add(target.slice('docs/upgrading.md#'.length));
      }
    }
    return {
      line: entry.line,
      anchors,
      answers: joined.startsWith('- **BREAKING — ') || joined.includes('Not breaking'),
    };
  });

  const findings: Finding[] = [];
  for (const step of steps) {
    const linking = entries.filter((entry) => entry.anchors.has(step.anchor));
    if (linking.length === 0) {
      findings.push({
        file: 'docs/upgrading.md',
        line: step.line,
        message:
          `Upgrade step "${step.text}" is not linked from an Unreleased CHANGELOG entry. ` +
          `Link it as docs/upgrading.md#${step.anchor} from its entry, and start that entry ` +
          `with "**BREAKING — <packages>**".`,
      });
    } else if (!linking.some((entry) => entry.answers)) {
      findings.push({
        file: 'docs/upgrading.md',
        line: step.line,
        message:
          `Upgrade step "${step.text}" is linked from CHANGELOG.md:${linking[0]?.line as number}, ` +
          `which is not labelled. Start that entry with "**BREAKING — <packages>**", or say ` +
          `"Not breaking" in it.`,
      });
    }
  }
  return findings;
}

/**
 * Headings a package README may place above its Installation section: what the
 * package is for and what it supports, which a reader needs before installing.
 */
const README_LEAD_SECTION =
  /^(?:overview|why|when to use it|features|runtime support|trust model\b.*|.*\bcompatibility|.*\bversion support)$/i;

/**
 * Finds the sections a package README places above Installation that a reader
 * does not need before installing: a feature section added at the top pushes the
 * install and the first example down the page.
 *
 * @param headings - The README's headings, from {@linkcode collectHeadings}
 * @returns Each misplaced level-2 heading; empty when the README has no
 *   Installation section
 */
export function findSectionsAboveInstallation(
  headings: readonly { readonly level: number; readonly text: string; readonly line: number }[],
): readonly { readonly line: number; readonly text: string }[] {
  const sections = headings.filter((heading) => heading.level === 2);
  const install = sections.findIndex((heading) => /^install/i.test(heading.text.trim()));
  if (install === -1) return [];
  return sections
    .slice(0, install)
    .filter((heading) => !README_LEAD_SECTION.test(heading.text.trim()))
    .map((heading) => ({ line: heading.line, text: heading.text }));
}

/**
 * The internal planning codes the published documents must not name: a
 * milestone (`M44`, `M16b`, `M111e2`, `Milestone 4`) or a register row
 * (`V9-50`, `X51-1`, `H-70c-4`).
 *
 * `M` takes 10–99 and 100–199 only, so `M4` and `M365` stay ordinary text, as
 * does a lower-case "milestone 2". A code inside a longer word never matches.
 */
const INTERNAL_CODE_PATTERN =
  /(?<![A-Za-z0-9])(?:M(?:1[0-9][0-9]|[1-9][0-9])(?:[a-z][0-9]?)?|(?:Milestones? +[0-9]{1,3}|milestones? +[1-9][0-9]{1,2})(?:[a-z][0-9]?)?|V[0-9]{1,2}-[0-9]{1,3}|X[0-9]{1,3}[a-z]?-[0-9]{1,2}|H-[0-9]{1,3}(?:[a-z][0-9]?)?-[0-9]{1,3})(?![A-Za-z0-9])/g;

/**
 * Ordinary text with the shape of a code, removed from a line before it is
 * searched: an SVG path, a processor or graphics card, a MongoDB Atlas tier and
 * a GitHub milestone. Add an entry here when a document needs another one.
 */
const ORDINARY_TEXT_LIKE_CODES: readonly RegExp[] = [
  /\bd="[^"]*"/g,
  /\b(?:Cortex-|Tesla )M[0-9]+\b/g,
  /\bAtlas\b(?:[^A-Za-z0-9]|tier)*M(?:[1-6]0|80|[1-47]00|140)\b/g,
  /\bM(?:[1-6]0|80|[1-47]00|140) (?:cluster|tier)s?\b/g,
  /\bGitHub milestones? [0-9]+\b/g,
];

/** Link targets and URLs, in the forms Markdown and HTML write them. */
const LINK_TARGETS: readonly RegExp[] = [
  /(?<=\])\([^)]*\)/g,
  /(?<=^\s*\[[^\]]+\]:\s*)\S+/g,
  /\b(?:href|src)="[^"]*"/g,
  /https?:\/\/[^\s|<>]+/g,
];

/**
 * Files the internal-code rule leaves out although their folder or role is
 * public: the change record and the two contributor runbooks, whose readers
 * know the codes. Every other unchecked path is left out by
 * {@linkcode isInternalCodeCheckedPath}.
 */
export const INTERNAL_CODES_LEFT_OUT: readonly string[] = [
  'CHANGELOG.md',
  'docs/releasing.md',
  'docs/local-ci.md',
];

/**
 * Whether {@linkcode findInternalCodes} reads a document: `PUBLIC_API.md`,
 * `ARCHITECTURE.md`, `README.md`, the Markdown files directly in `docs/`,
 * `packages/<name>/` and `packages/starters/<name>/`, and every one under
 * `apps/`, except {@linkcode INTERNAL_CODES_LEFT_OUT}. Everything else is left
 * out, for example `ROADMAP.md`, `CLAUDE.md`, `AI_GUIDELINES.md`, `AGENTS.md`,
 * `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `compat/`, `plans/`,
 * test fixtures and the CLI's skill files.
 *
 * @param file - Repository-relative path, with or without a leading `./`
 * @returns `true` when the document is read for internal codes
 */
export function isInternalCodeCheckedPath(file: string): boolean {
  const path = file.startsWith('./') ? file.slice(2) : file;
  if (INTERNAL_CODES_LEFT_OUT.includes(path)) return false;
  if (path === 'PUBLIC_API.md' || path === 'ARCHITECTURE.md' || path === 'README.md') return true;
  return (
    /^docs\/[^/]+\.md$/.test(path) ||
    /^packages\/(?!starters\/)[^/]+\/[^/]+\.md$/.test(path) ||
    /^packages\/starters\/[^/]+\/[^/]+\.md$/.test(path) ||
    /^apps\/(?:[^/]+\/)*[^/]+\.md$/.test(path)
  );
}

/**
 * Finds the internal planning codes a document names.
 *
 * Prose, headings, tables and code fences are all read, because a reader sees
 * all of them, one line at a time. Link targets, URLs and
 * {@linkcode ORDINARY_TEXT_LIKE_CODES} are not.
 *
 * @param file - Repository-relative path; an unchecked path yields nothing
 * @param lines - The document's lines
 * @returns One entry per code, in document order, with its 1-based line
 */
export function findInternalCodes(
  file: string,
  lines: readonly string[],
): readonly { readonly line: number; readonly code: string }[] {
  if (!isInternalCodeCheckedPath(file)) return [];
  const hits: { line: number; code: string }[] = [];
  for (const [index, rawLine] of lines.entries()) {
    const line = [...LINK_TARGETS, ...ORDINARY_TEXT_LIKE_CODES].reduce(
      (text, pattern) => text.replace(pattern, ' '),
      rawLine,
    );
    for (const match of line.matchAll(INTERNAL_CODE_PATTERN)) {
      hits.push({ line: index + 1, code: match[0] });
    }
  }
  return hits;
}

/**
 * Runs every per-document check over one document.
 *
 * @param file - Path used in findings
 * @param source - The document's full text
 * @returns Every finding, in line order
 */
export function checkDocument(file: string, source: string): readonly Finding[] {
  const lines = source.split('\n');
  const findings: Finding[] = [];

  const { fenced, unclosedAt, blocks } = scanFences(lines);

  for (const { block, headings } of findSwallowedHeadings(lines, blocks)) {
    const sample = headings
      .slice(0, 3)
      .map((h) => `"${h}"`)
      .join(', ');
    findings.push({
      file,
      line: block.line,
      message:
        `This \`${block.info}\` block contains ${headings.length} markdown headings ` +
        `(${sample}${headings.length > 3 ? ', …' : ''}) and runs to line ${block.bodyEnd}. ` +
        `A fence has almost certainly run past its intended end, so the document below it is ` +
        `rendering as source. Check the opening delimiter's length against its closer.`,
    });
  }

  if (unclosedAt !== null) {
    findings.push({
      file,
      line: unclosedAt,
      message:
        'Unclosed code fence opened here — everything below it renders as code, so its headings ' +
        'and links stop working. Close it, and check that the opener is not longer than its ' +
        'intended closer (a ```` fence is not closed by ```).',
    });
    // Heading and link positions below the opener are unreliable once the
    // document is mis-fenced; reporting them too would be noise.
    return findings;
  }

  const headings = collectHeadings(lines, fenced);
  const anchors = new Set(headings.map((h) => h.anchor));

  for (const link of collectAnchorLinks(lines, fenced)) {
    if (!anchors.has(link.target)) {
      findings.push({
        file,
        line: link.line,
        message: `Link [${link.label}](#${link.target}) matches no heading in this file.`,
      });
    }
  }

  for (const row of findMalformedTableRows(lines, fenced)) {
    const excerpt = row.text.length > 120 ? `${row.text.slice(0, 120)}…` : row.text;
    findings.push({
      file,
      line: row.line,
      message:
        row.reason === 'unescaped-pipe'
          ? `Table row has a \`|\` inside a code span: ${excerpt} — a pipe ends the cell even ` +
            `inside backticks, so the cell splits and GFM drops whatever runs past the header's ` +
            `width. Escape it as \`\\|\`.`
          : `Table row has an unterminated code span: ${excerpt} — usually a ` +
            `\`|\` inside a span that was not escaped as \`\\|\`, which took the closing backtick ` +
            `with the dropped cells; otherwise a misplaced backtick.`,
    });
  }

  // Rule 3: a released section of `CHANGELOG.md` (any `## [x.y.z]`) that names
  // `upgrading.md` together with `Unreleased` is refused. The `Unreleased`
  // heading is renamed at each release, so a released entry that points at it
  // describes a state that no longer exists.
  if (file.endsWith('CHANGELOG.md')) {
    let inReleasedSection = false;
    for (const [index, line] of lines.entries()) {
      // A fenced example is not release guidance, whatever it names.
      if (fenced[index] === true) continue;
      const section = line.match(/^##\s+\[(\d+\.\d+\.\d+)\]/);
      if (/^##\s/.test(line)) {
        inReleasedSection = section !== null;
        continue;
      }
      if (inReleasedSection && line.includes('upgrading.md') && line.includes('Unreleased')) {
        findings.push({
          file,
          line: index + 1,
          message:
            `Released section names "upgrading.md" and "Unreleased": the Unreleased heading is ` +
            `renamed at each release, so a released entry cannot point at it.`,
        });
      }
    }
  }

  // A CHANGELOG entry and an upgrade-guide step are both short by design —
  // `docs/releasing.md`, "Writing the CHANGELOG and the upgrade guide": an
  // entry is one or two sentences, a step is a Who line plus a code pair or a
  // few bullets, and the reasoning belongs in the PR description.
  // These two files are the only ones the length rules police; the same text
  // in any other document is prose, not a release record.
  if (file.endsWith('CHANGELOG.md')) {
    for (const entry of findLongChangelogEntries(lines, fenced)) {
      findings.push({
        file,
        line: entry.line,
        message:
          `CHANGELOG entry has ${entry.words} words; the limit is ${CHANGELOG_ENTRY_WORD_LIMIT}. ` +
          'Keep it to one or two sentences and move the detail to the PR ' +
          'description (docs/releasing.md, "Writing the CHANGELOG and the upgrade guide").',
      });
    }
  }
  if (file.endsWith('docs/upgrading.md')) {
    for (const step of findLongUpgradeSteps(lines, fenced)) {
      findings.push({
        file,
        line: step.line,
        message:
          `Upgrade step has ${step.words} words of prose; the limit is ${UPGRADE_STEP_WORD_LIMIT}. ` +
          'Keep it to a Who line and a code pair or a few bullets, and move the detail to the PR ' +
          'description (docs/releasing.md, "Writing the CHANGELOG and the upgrade guide").',
      });
    }
  }

  // A package README opens with what the package is and how to install it; a
  // feature section above Installation (M150 put one at the top of 28 READMEs)
  // buries the install and the first example.
  if (/^packages\/.+\/README\.md$/.test(file.replace(/^\.\//, ''))) {
    for (const section of findSectionsAboveInstallation(headings)) {
      findings.push({
        file,
        line: section.line,
        message:
          `Section "${section.text}" sits above Installation. A package README opens with ` +
          'what the package is for, then Installation and a first example; move this section ' +
          'below them.',
      });
    }
  }

  // Internal planning codes, code fences included.
  for (const { line, code } of findInternalCodes(file, lines)) {
    findings.push({
      file,
      line,
      message:
        `\`${code}\` is an internal planning code. Readers do not know internal codes. ` +
        `Remove it, or give the release version instead.`,
    });
  }

  const hasToc = headings.some((h) => /^table of contents$/i.test(h.text.trim()));
  if (hasToc) {
    const linked = new Set(collectAnchorLinks(lines, fenced).map((l) => l.target));
    for (const heading of headings) {
      if (heading.level !== 2 || /^table of contents$/i.test(heading.text.trim())) {
        continue;
      }
      if (!linked.has(heading.anchor)) {
        findings.push({
          file,
          line: heading.line,
          message: `Section "${heading.text}" has no Table of Contents entry.`,
        });
      }
    }
  }

  return findings.sort((a, b) => a.line - b.line);
}

const REQUIRED_GUIDES = [
  'docs/getting-started.md',
  'docs/plugin-architecture.md',
  'docs/how-it-fits-together.md',
  'docs/plugins.md',
  'docs/cli.md',
  'docs/programmatic-api.md',
  'docs/decorators.md',
  'docs/mvc.md',
  'docs/custom-plugins.md',
  'docs/migration-nestjs.md',
  'docs/migration-fastify.md',
  'docs/examples.md',
  'docs/runtime-deployment.md',
  'docs/authorization.md',
];

/** The canonical absolute URL of the committed public-API ledger. */
const PUBLIC_API_URL = 'https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md';

/**
 * Checks how a package README points a reader at `PUBLIC_API.md`.
 *
 * Three failures this catches, all of which shipped:
 *
 * 1. **A relative link.** JSR resolves a README's relative links against
 *    `jsr.io/@setu-ts/`, so `../../PUBLIC_API.md` returns a 400 on the package
 *    page — the link is not merely imprecise, it is broken for the audience the
 *    README exists to serve. (`sdk` and `static-plugin` both carried these.)
 * 2. **A bare link.** 31 of 36 READMEs linked to the top of an 8,000-line
 *    document, leaving the reader to guess which of ~58 sections was theirs.
 * 3. **A dangling anchor.** Renaming a section silently breaks every README
 *    pointing at the old fragment, and nothing else in the toolchain looks:
 *    these are absolute `https://` URLs, which the local-link checker skips as
 *    external.
 *
 * @param readmePath - Repository-relative README path
 * @param readme - The README contents
 * @param publicApiAnchors - Every anchor `PUBLIC_API.md` actually defines
 * @returns Findings for missing, relative, bare, or dangling links
 */
export function checkReadmeApiLink(
  readmePath: string,
  readme: string,
  publicApiAnchors: ReadonlySet<string>,
): readonly Finding[] {
  const findings: Finding[] = [];
  const lines = readme.split('\n');

  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(/\]\((\.\.[^)\s]*\.md[^)\s]*)\)/g)) {
      findings.push({
        file: readmePath,
        line: index + 1,
        message:
          `Relative link "${match[1]}" to a repository document. JSR resolves a README's ` +
          `relative links against jsr.io/@setu-ts/, so this returns a 400 on the package page. ` +
          `Use the absolute https://github.com/setu-ts/setu-ts/blob/main/... form.`,
      });
    }
  }

  if (!readme.includes('PUBLIC_API.md')) {
    findings.push({
      file: readmePath,
      line: 1,
      message:
        'No link to PUBLIC_API.md. Every package README points at its own section so a reader ' +
        'on jsr.io can reach the full surface.',
    });
    return findings;
  }

  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(
      /\]\((https:\/\/github\.com\/[^)\s]*PUBLIC_API\.md[^)\s]*)\)/g,
    )) {
      const url = match[1] as string;
      const hash = url.indexOf('#');
      if (hash === -1) {
        findings.push({
          file: readmePath,
          line: index + 1,
          message:
            'Link to PUBLIC_API.md carries no anchor, so it lands at the top of an 8,000-line ' +
            "document. Point it at this package's own section.",
        });
        continue;
      }
      const anchor = url.slice(hash + 1);
      if (!publicApiAnchors.has(anchor)) {
        findings.push({
          file: readmePath,
          line: index + 1,
          message: `Link to PUBLIC_API.md#${anchor} matches no heading in PUBLIC_API.md.`,
        });
      }
      if (!url.startsWith(PUBLIC_API_URL)) {
        findings.push({
          file: readmePath,
          line: index + 1,
          message: `Link to PUBLIC_API.md does not use the canonical ${PUBLIC_API_URL} base.`,
        });
      }
    }
  }

  return findings;
}

/**
 * Collects every anchor `PUBLIC_API.md` defines, at any heading depth.
 *
 * @param publicApiSource - The contents of PUBLIC_API.md
 * @returns The set of anchors, without leading `#`
 */
export function publicApiAnchors(publicApiSource: string): Set<string> {
  const lines = publicApiSource.split('\n');
  const { fenced } = scanFences(lines);
  const anchors = new Set<string>();
  for (const heading of collectHeadings(lines, fenced)) anchors.add(heading.anchor);
  return anchors;
}

/**
 * Checks that all required guides exist.
 *
 * @param files - Array of markdown file paths
 * @returns Findings for missing guides
 */
export function checkRequiredGuides(files: readonly string[]): readonly Finding[] {
  const findings: Finding[] = [];
  const fileSet = new Set(files);

  for (const guide of REQUIRED_GUIDES) {
    if (!fileSet.has(guide)) {
      findings.push({
        file: guide,
        line: 1,
        message: `Required guide "${guide}" is missing.`,
      });
    }
  }

  return findings;
}

/**
 * Builds the set of generated API page paths that `pnpm run docs:api`
 * produces from a list of manifest export targets. Each target maps to the
 * TypeDoc module page `apiModulePage` names (`packages/<pkg>/src/index.ts` →
 * `docs/api/modules/<pkg>_src.html`).
 *
 * @param targets - The manifest export targets (from collectApiEntrypoints)
 * @returns The set of generated API page paths
 */
export function buildGeneratedApiPages(targets: readonly string[]): Set<string> {
  const pages = new Set<string>();
  // TypeDoc always emits a top-level site index at
  // docs/api/index.html (the landing page listing every symbol). Include it
  // so a doc that links to the bare top-level index resolves instead of
  // false-positiving as "does not resolve to a known generated page".
  pages.add('docs/api/index.html');
  for (const target of targets) {
    pages.add(`docs/api/${apiModulePage(target)}`);
  }
  return pages;
}

/**
 * Checks that local Markdown links resolve to existing files/anchors.
 *
 * Resolves each relative target from the containing document's directory.
 * Handles files, directories (with README fallback), anchors/fragments,
 * root-relative policy, decoded URI paths/fragments, query strings, and
 * URL/mailto exclusions. Generated API links (`./api/...`) are validated
 * against a deterministic manifest-derived page set when one is supplied,
 * rather than unconditionally accepted.
 *
 * @param file - The file being checked (repository-relative)
 * @param source - The file contents
 * @param allFiles - Complete set of existing repository paths a link may point
 *   at. This is deliberately WIDER than the set of documents being checked: it
 *   includes `.ts`/`.js` so a guide linking to a source file resolves.
 * @param generatedApiPages - Optional set of valid generated API page paths;
 *   when null, generated API links are skipped (output not yet generated)
 * @returns Findings for broken links
 */
export async function checkLocalLinks(
  file: string,
  source: string,
  allFiles: readonly string[],
  generatedApiPages?: Set<string> | null,
): Promise<readonly Finding[]> {
  const findings: Finding[] = [];
  const lines = source.split('\n');

  // Build a set of all known markdown files for resolution
  const knownFiles = new Set(allFiles);
  // Also track directory paths (for README fallback)
  const knownDirs = new Set<string>();
  for (const f of allFiles) {
    const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.';
    knownDirs.add(dir);
  }

  // The containing directory of the file being checked
  const fileDir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.';

  // First, scan fences to know which lines are inside code blocks
  const { fenced } = scanFences(lines);

  // Link pattern: matches [text](target) but not [text](#anchor) or URLs
  const linkPattern = /\[([^\]]*)\]\(([^)]+)\)/g;
  for (const [index, line] of lines.entries()) {
    // Skip lines inside fenced code blocks
    if (fenced[index] === true) {
      continue;
    }
    for (const match of line.matchAll(linkPattern)) {
      let link = match[2] as string;

      // Rule 1: a link to the repository's own GitHub tree/blob is checked as a
      // local link to the named path, so a file or heading that moves before
      // release is caught here (the current tree stands in for the `<ref>`).
      // A `tree/` directory resolves to its `README.md` by the ordinary
      // resolution below. Rewriting to a root-relative path lets the existing
      // resolver (and its README fallback) do the work.
      const repoLink = link.match(
        /^https:\/\/github\.com\/setu-ts\/setu-ts\/(?:blob|tree)\/[^/]+\/(.+?)(?:#(.+))?$/,
      );
      if (repoLink) {
        // Kept encoded: the resolution below decodes the link once, as for any other link.
        link = `/${repoLink[1] as string}${repoLink[2] !== undefined ? `#${repoLink[2]}` : ''}`;
      }

      // Skip external links and mailto/tel. A bare `#anchor` is a same-file
      // anchor that must be validated against the current document's headings.
      if (
        link.startsWith('http://') ||
        link.startsWith('https://') ||
        link.startsWith('mailto:') ||
        link.startsWith('tel:')
      ) {
        continue;
      }

      // Decode URI-encoded characters in the link before splitting/resolving.
      link = decodeURIComponent(link);

      // Strip a query string before resolving the path (e.g. "?raw=true").
      const queryIndex = link.indexOf('?');
      if (queryIndex !== -1) {
        link = link.slice(0, queryIndex);
      }

      // Split path and anchor
      const hashIndex = link.indexOf('#');
      const linkPath = hashIndex === -1 ? link : link.slice(0, hashIndex);
      const anchor = hashIndex === -1 ? null : decodeURIComponent(link.slice(hashIndex + 1));

      // A bare anchor with no path is a same-file anchor.
      if (!linkPath) {
        // Rule 2 applies inside the two files whose `Unreleased` heading is renamed, too.
        if (
          anchor === 'unreleased' &&
          (file.endsWith('docs/upgrading.md') || file.endsWith('CHANGELOG.md'))
        ) {
          findings.push({
            file,
            line: index + 1,
            message: `Link to "#unreleased" is refused: that heading is renamed at each release, so the link breaks on the next publish.`,
          });
          continue;
        }
        if (anchor !== null && anchor !== '') {
          const headings = collectHeadings(lines, scanFences(lines).fenced);
          const anchorSet = new Set(headings.map((h) => h.anchor));
          if (!anchorSet.has(anchor)) {
            findings.push({
              file,
              line: index + 1,
              message: `Same-file anchor "#${anchor}" matches no heading in this file.`,
            });
          }
        }
        continue;
      }

      // Rule 2: the `#unreleased` heading is renamed to the version at each
      // release, so a link to it from any file is broken by the very next
      // `release:publish`. Refuse it wherever it points.
      if (
        anchor === 'unreleased' &&
        (linkPath.endsWith('docs/upgrading.md') || linkPath.endsWith('CHANGELOG.md'))
      ) {
        findings.push({
          file,
          line: index + 1,
          message: `Link to "${linkPath}#unreleased" is refused: that heading is renamed at each release, so the link breaks on the next publish.`,
        });
        continue;
      }

      // Resolve relative path from the containing document's directory
      let resolvedPath: string;
      if (linkPath.startsWith('./')) {
        // Relative to current file's directory
        resolvedPath = `${fileDir}/${linkPath.slice(2)}`;
      } else if (linkPath.startsWith('../')) {
        // Walk up from current file's directory
        const dirParts = fileDir === '.' ? [] : fileDir.split('/');
        const relParts = linkPath.split('/').filter((p) => p !== '.');
        let upCount = 0;
        for (const part of relParts) {
          if (part === '..') upCount++;
        }
        const targetParts = dirParts.slice(0, dirParts.length - upCount);
        const remaining = relParts.filter((p) => p !== '..' && p !== '.');
        resolvedPath = [...targetParts, ...remaining].join('/');
      } else if (linkPath.startsWith('/')) {
        // Root-relative: resolve from repo root
        resolvedPath = linkPath.slice(1);
      } else {
        // Bare path — treat as relative to current directory
        resolvedPath = `${fileDir}/${linkPath}`;
      }

      // Normalize path (remove ./, resolve //, etc.)
      resolvedPath = resolvedPath
        .replace(/^\.\//, '') // Strip leading ./
        .split('/')
        .filter((p) => p !== '')
        .join('/');

      // Generated API links: validate against the manifest-derived page set
      // rather than unconditionally accepting. When the set is null/undefined
      // (output not yet generated), skip — the gate runs before `pnpm run docs:api`.
      //
      // The bare site root (`./api/`) must be handled here too. Normalization
      // above drops the trailing slash, so it arrives as `docs/api`, which a
      // `startsWith('docs/api/')` test does NOT match — the link then fell
      // through to ordinary directory resolution and failed on any tree where
      // `docs/api/` had not been generated. That is every clean checkout,
      // including CI, while every developer machine that had run
      // `pnpm run docs:api` passed. TypeDoc emits the site index at
      // `docs/api/index.html`, so the directory link resolves to it.
      if (resolvedPath === 'docs/api' || resolvedPath.startsWith('docs/api/')) {
        if (generatedApiPages == null) {
          continue;
        }
        const generatedTarget = resolvedPath === 'docs/api' ? 'docs/api/index.html' : resolvedPath;
        if (!generatedApiPages.has(generatedTarget)) {
          findings.push({
            file,
            line: index + 1,
            message: `Generated API link "${linkPath}" does not resolve to a known generated page (${resolvedPath}).`,
          });
        }
        continue;
      }

      // Check if the path resolves to a known file, directory, or anchor
      let resolved = false;
      let resolvedFilePath: string | null = null;

      // Direct file match (any file type, not just markdown)
      if (knownFiles.has(resolvedPath)) {
        resolved = true;
        resolvedFilePath = resolvedPath;
      }

      // Check for file:line anchor format (e.g., "packages/foo.ts:79")
      if (!resolved && resolvedPath.includes(':')) {
        const colonIdx = resolvedPath.indexOf(':');
        const filePath = resolvedPath.slice(0, colonIdx);
        // Check if the file portion exists (markdown or any file type)
        if (knownFiles.has(filePath) || knownFiles.has(`${filePath}.md`)) {
          resolved = true;
          resolvedFilePath = knownFiles.has(filePath) ? filePath : `${filePath}.md`;
        } else {
          try {
            const info = await stat(filePath);
            if (info.isFile()) {
              resolved = true;
              resolvedFilePath = filePath;
            }
          } catch {
            // File doesn't exist
          }
        }
      }

      // Directory with README fallback
      if (!resolved && knownFiles.has(`${resolvedPath}/README.md`)) {
        resolved = true;
        resolvedFilePath = `${resolvedPath}/README.md`;
      }

      // .md extension fallback
      if (!resolved && knownFiles.has(`${resolvedPath}.md`)) {
        resolved = true;
        resolvedFilePath = `${resolvedPath}.md`;
      }

      // Check if the path exists on disk (file or directory) — non-Markdown
      // assets (images, configs) are valid link targets but are NOT parsed as
      // documents, so a fragment on one is not validated against headings.
      if (!resolved) {
        try {
          const info = await stat(resolvedPath);
          if (info.isFile() || info.isDirectory()) {
            resolved = true;
            resolvedFilePath = info.isFile() ? resolvedPath : null;
          }
        } catch {
          // Path doesn't exist
        }
      }

      // Cross-file anchor: if the link targets a Markdown file with a fragment,
      // parse the TARGET file's headings and reject a missing fragment even when
      // the file exists. Same-file anchors were handled above.
      if (anchor !== null && anchor !== '') {
        if (resolvedFilePath && resolvedFilePath.endsWith('.md') && resolvedFilePath !== file) {
          // Cross-file anchor: parse the target file's renderer-compatible anchors.
          let targetSource: string;
          try {
            targetSource = await readFile(resolvedFilePath, 'utf8');
          } catch {
            targetSource = '';
          }
          const targetLines = targetSource.split('\n');
          const targetHeadings = collectHeadings(targetLines, scanFences(targetLines).fenced);
          const targetAnchors = new Set(targetHeadings.map((h) => h.anchor));
          if (!targetAnchors.has(anchor)) {
            findings.push({
              file,
              line: index + 1,
              message: `Cross-file anchor "${linkPath}#${anchor}" matches no heading in ${resolvedFilePath}.`,
            });
            // The file exists, but the anchor does not — report only the anchor.
            continue;
          }
        } else if (!resolvedFilePath || resolvedFilePath === file) {
          // Same-file anchor (file matched is the current document, or no file
          // path resolved — check the current document's headings).
          const headings = collectHeadings(lines, scanFences(lines).fenced);
          const anchorSet = new Set(headings.map((h) => h.anchor));
          if (!anchorSet.has(anchor)) {
            if (!resolved) {
              findings.push({
                file,
                line: index + 1,
                message: `Local link "${linkPath}" does not resolve to an existing file or directory.`,
              });
            } else {
              findings.push({
                file,
                line: index + 1,
                message: `Same-file anchor "#${anchor}" matches no heading in this file.`,
              });
            }
          }
        }
        // For non-Markdown assets with a fragment, the fragment is not
        // validated (assets are not parsed as documents).
      } else if (!resolved) {
        findings.push({
          file,
          line: index + 1,
          message: `Local link "${linkPath}" does not resolve to an existing file or directory.`,
        });
      }
    }
  }

  return findings;
}

/**
 * Reports whether a document actually LINKS to an application directory.
 *
 * A bare `content.includes(dir)` cannot do this job, and the failure is not
 * theoretical: deleting both the `database` table row and its `### database`
 * section from `docs/examples.md` left the gate green, because the word
 * "database" still appeared in unrelated prose ("SSR with database
 * integration", "D1 database queries", `DatabasePlugin`). Every app whose name
 * is an ordinary word — `database`, `minimal`, `realtime`, `cloudflare`,
 * `grpc` — was effectively unpoliced.
 *
 * So a reference means a Markdown link whose TARGET names the directory as its
 * final path segment. That covers both spellings in use — `](./minimal)` in
 * `apps/README.md` and `](../apps/database)` in `docs/examples.md` — while
 * prose mentioning the word, and a longer sibling directory such as
 * `apps/database-extra`, do not satisfy it.
 *
 * @param content - The Markdown document to search
 * @param dir - The application directory name
 * @returns True when the document links to that directory
 */
function referencesAppDirectory(content: string, dir: string): boolean {
  const segment = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const endsWithDir = new RegExp(`(?:^|/)${segment}/?$`);
  for (const match of content.matchAll(/\]\(([^)\s]+)[^)]*\)/g)) {
    const target = (match[1] as string).split('#')[0] as string;
    if (endsWithDir.test(target)) return true;
  }
  return false;
}

/**
 * Checks that the examples guide covers all directories under apps/.
 *
 * The expected set is derived from the filesystem (`Deno.readDir('apps')`), not
 * from the index it polices, so a stale index cannot mask its own blind spots.
 *
 * @param examplesGuideContent - The content of docs/examples.md
 * @param appDirs - Array of directory names under apps/ (from filesystem)
 * @returns Findings for missing examples
 */
export function checkExamplesCoverage(
  examplesGuideContent: string,
  appDirs: readonly string[],
): readonly Finding[] {
  const findings: Finding[] = [];

  for (const dir of appDirs) {
    if (!referencesAppDirectory(examplesGuideContent, dir)) {
      findings.push({
        file: 'docs/examples.md',
        line: 1,
        message:
          `Example app "${dir}" is not documented in docs/examples.md ` +
          `(no Markdown link resolves to apps/${dir}).`,
      });
    }
  }

  return findings;
}

/**
 * Checks that the apps README covers all directories under apps/.
 *
 * @param appsReadmeContent - The content of apps/README.md
 * @param appDirs - Array of directory names under apps/ (from filesystem)
 * @returns Findings for missing entries
 */
export function checkAppsReadmeCoverage(
  appsReadmeContent: string,
  appDirs: readonly string[],
): readonly Finding[] {
  const findings: Finding[] = [];

  for (const dir of appDirs) {
    if (!referencesAppDirectory(appsReadmeContent, dir)) {
      findings.push({
        file: 'apps/README.md',
        line: 1,
        message:
          `Example app "${dir}" is not listed in apps/README.md ` +
          `(no Markdown link resolves to that directory).`,
      });
    }
  }

  return findings;
}

/**
 * The runtime compatibility flags a catalog entry must reflect. The catalog
 * uses ✅/❌ cells; this maps the metadata flags to the expected cell symbol.
 */
interface RuntimeCompatFlags {
  readonly deno?: boolean;
  readonly node?: boolean;
  readonly bun?: boolean;
  readonly workerd?: boolean;
}

/**
 * Packages whose catalog section must include an explicit provider/resource
 * caveat (e.g. SMTP/raw-socket brokers, worker threads, DNS-SRV unavailable on
 * Workers). Keyed by package short name; the value is a substring the section
 * must mention. This is the explicit checked metadata map the plan requires.
 */
const REQUIRED_CAVEATS: Readonly<Record<string, string>> = {
  'mail-plugin': 'SMTP',
  'messaging-plugin': 'broker',
  'queue-plugin': 'Redis',
  'scheduler-plugin': 'lock',
  'storage-plugin': 'S3',
  'service-discovery-plugin': 'Consul',
  'worker-pool-plugin': 'thread',
  'realtime-backplane-plugin': 'redis',
};

/**
 * An explicit, source-grounded override that permits a runtime cell to disagree
 * with the package-level {@linkcode PACKAGE_METADATA} flag. Each entry names the
 * package, the runtime whose cell is overridden, the provider/resource that
 * justifies the override, and the owning package that actually implements it.
 *
 * The previous catalog checker accepted ANY `✅ (...)` parenthetical as a
 * provider-level note, which let a fictional provider (`✅ (HTTP brokers)` on a
 * raw-socket package, `✅ (Workers Queues)` attributed to the wrong package)
 * pass without source grounding. This enumerated map is the closed set of valid
 * overrides: a `✅` cell whose base disagrees with metadata is accepted ONLY
 * when an exact entry here names the real provider and the owning package, and
 * the cell's parenthetical text mentions that provider. Anything else is a
 * finding.
 *
 * `ownerPackage` is the package whose source implements the provider — not
 * necessarily the package whose section carries the cell. It exists so a cell
 * can say "this package is usable on Workers via a provider owned by another
 * package" honestly (e.g. storage-plugin's R2 arm is served by cloudflare-plugin's
 * `R2Storage`), while rejecting a cross-attribution that claims the provider
 * lives in THIS package when it does not.
 */
interface CatalogOverride {
  /** The package whose catalog section carries the overridden cell. */
  readonly package: string;
  /** The runtime whose cell is overridden (`'deno'|'node'|'bun'|'workers'`). */
  readonly runtime: 'deno' | 'node' | 'bun' | 'workers';
  /** The provider/resource name the cell's parenthetical must mention. */
  readonly provider: string;
  /** The package whose source actually implements the provider. */
  readonly ownerPackage: string;
}

/**
 * The closed set of source-grounded catalog overrides. Each was verified against
 * package source: the provider exists in `ownerPackage`'s barrel, and the
 * overriding package consumes it through an injectable/custom arm rather than
 * implementing it itself.
 *
 * - `database-plugin` Workers `✅ (with adapters)`: the D1 adapter lives in
 *   `cloudflare-plugin` (`D1Adapter`), handed to `DatabasePlugin({ type: 'custom' })`.
 * - `cache-plugin` Workers `✅ (KV)`: the KV store lives in `cloudflare-plugin`
 *   (`KvCacheStore`), handed to `CachePlugin({ store })`.
 * - `storage-plugin` Workers `✅ (R2)`: the R2 store lives in `cloudflare-plugin`
 *   (`R2Storage`), handed to `StoragePlugin` via its custom arm.
 * - `audit-plugin` Workers `✅ (KV)`: audit storage is pluggable; a KV-backed
 *   store is app-constructed. (The package is `PORTABLE`, so this is a provider
 *   note, not a metadata disagreement — but it is enumerated for completeness.)
 * - `session-plugin` Workers `✅ (KV)`: `KvSessionStore` lives in
 *   `cloudflare-plugin`, handed to `SessionPlugin({ store })`.
 * - `secrets-plugin` Workers `✅ (env)`: the `EnvProvider` reads `runtime.env`,
 *   which Workers populates when `env` is passed to `RuntimePlugin`.
 * - `mail-plugin`/`notification-plugin` Workers `✅ (HTTP)`: the HTTP providers
 *   (SendGrid/Twilio/Slack/FCM) are fetch-based and Workers-portable.
 * - `service-discovery-plugin` Workers `✅ (HTTP)`: Consul/Kubernetes are plain
 *   HTTP JSON over an injectable `IDiscoveryHttp` seam.
 */
const CATALOG_OVERRIDES: readonly CatalogOverride[] = [
  {
    package: 'database-plugin',
    runtime: 'workers',
    provider: 'adapter',
    ownerPackage: 'cloudflare-plugin',
  },
  {
    package: 'cache-plugin',
    runtime: 'workers',
    provider: 'KV',
    ownerPackage: 'cloudflare-plugin',
  },
  {
    package: 'storage-plugin',
    runtime: 'workers',
    provider: 'R2',
    ownerPackage: 'cloudflare-plugin',
  },
  {
    package: 'audit-plugin',
    runtime: 'workers',
    provider: 'KV',
    ownerPackage: 'cloudflare-plugin',
  },
  {
    package: 'session-plugin',
    runtime: 'workers',
    provider: 'KV',
    ownerPackage: 'cloudflare-plugin',
  },
  { package: 'secrets-plugin', runtime: 'workers', provider: 'env', ownerPackage: 'runtime' },
  { package: 'mail-plugin', runtime: 'workers', provider: 'HTTP', ownerPackage: 'mail-plugin' },
  {
    package: 'notification-plugin',
    runtime: 'workers',
    provider: 'HTTP',
    ownerPackage: 'notification-plugin',
  },
  {
    package: 'service-discovery-plugin',
    runtime: 'workers',
    provider: 'HTTP',
    ownerPackage: 'service-discovery-plugin',
  },
];

/**
 * The cross-package provider attributions the catalog must NOT make — a
 * provider owned by one package must not be attributed to another. Each entry
 * names the package whose section must not claim the provider, the provider
 * name, and the package that actually owns it. A catalog section mentioning the
 * provider as if THIS package implements it is a finding.
 */
const FORBIDDEN_CROSS_ATTRIBUTIONS: readonly {
  readonly package: string;
  readonly provider: string;
  readonly ownerPackage: string;
}[] = [
  {
    package: 'messaging-plugin',
    provider: 'HTTP broker',
    ownerPackage: '(none — no HTTP broker exists)',
  },
  { package: 'queue-plugin', provider: 'Workers Queues', ownerPackage: 'cloudflare-plugin' },
  {
    package: 'realtime-backplane-plugin',
    provider: 'Durable Objects',
    ownerPackage: 'cloudflare-plugin',
  },
  { package: 'static-plugin', provider: 'R2', ownerPackage: 'cloudflare-plugin' },
];

/** Allowed runtime cell values in the catalog's compatibility table. */
const RUNTIME_CELL_VALUES = new Set(['✅', '❌', '⚠️', 'N/A']);

/**
 * Parses the catalog into bounded per-package sections keyed by
 * `### @setu-ts/<name>` headings. Each section's body is the text from its
 * heading line up to the next `###` heading or a `---` separator.
 *
 * @param content - The docs/plugins.md content
 * @returns A map of package short name → section body text
 */
export function parseCatalogSections(content: string): {
  sections: Map<string, string>;
  duplicates: Set<string>;
} {
  const sections = new Map<string, string>();
  const duplicates = new Set<string>();
  const lines = content.split('\n');
  let currentName: string | null = null;
  let currentBody: string[] = [];
  const flush = () => {
    if (currentName !== null) {
      if (sections.has(currentName)) {
        duplicates.add(currentName);
      }
      sections.set(currentName, currentBody.join('\n'));
      currentName = null;
      currentBody = [];
    }
  };
  for (const line of lines) {
    const headingMatch = /^###\s+@setu-ts\/([^\s]+)\s*$/.exec(line);
    if (headingMatch) {
      flush();
      currentName = headingMatch[1] as string;
      currentBody = [];
      continue;
    }
    if (currentName !== null) {
      // A `---` separator or a same-level `##` heading ends the section.
      if (line.trim() === '---' || /^##\s/.test(line)) {
        flush();
        continue;
      }
      currentBody.push(line);
    }
  }
  flush();
  return { sections, duplicates };
}

/**
 * Extracts the runtime compatibility table cells from a section body. Returns
 * the four cell values (Deno, Node, Bun, Workers) in order, or null if no
 * table row is found.
 */
/**
 * Extracts the base value of a runtime cell, stripping any parenthetical
 * caveat (e.g. "✅ (KV)" → "✅"). The parenthetical is a provider-level note,
 * not a different status.
 */
function cellBase(value: string): string {
  return value.replace(/\s*\([^)]*\)\s*/g, '').trim();
}

function extractRuntimeCells(
  sectionBody: string,
): { deno: string; node: string; bun: string; workers: string } | null {
  const lines = sectionBody.split('\n');
  // Find the header row with Deno|Node|Bun|Workers, then the next data row.
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/Deno\s*\|\s*Node\s*\|\s*Bun\s*\|\s*Workers/.test(lines[i] as string)) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) return null;
  // Skip the separator row (|---|---|), then the data row.
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = (lines[i] as string).trim();
    if (line.startsWith('|') && !line.includes('-')) {
      const cells = line
        .split('|')
        .map((c) => c.trim())
        .filter((c) => c !== '');
      if (cells.length >= 4) {
        return { deno: cells[0]!, node: cells[1]!, bun: cells[2]!, workers: cells[3]! };
      }
    }
  }
  return null;
}

/**
 * Structurally validates the package catalog in docs/plugins.md.
 *
 * Parses bounded per-package sections keyed by `### @setu-ts/<name>` headings
 * and requires, within each section:
 * - exactly one expected heading/record;
 * - a Purpose line;
 * - an exact README link;
 * - an exact valid generated API link;
 * - explicit Deno/Node/Bun/Workers compatibility cells with allowed values;
 * - a provider/resource caveat where required by {@linkcode REQUIRED_CAVEATS}.
 *
 * Rejects duplicate/extra/missing sections, fields moved into another
 * package, wrong README/API links, absent/invalid runtime cells, and missing
 * required caveats. One unstructured paragraph cannot pass.
 *
 * @param pluginsMdContent - The content of docs/plugins.md
 * @param runtimeMdContent - The content of docs/runtime-deployment.md
 * @param publishedPackages - Authoritative list of published package paths
 * @param packageMetadata - Package metadata map with runtime compat flags
 * @returns Findings for structural catalog defects
 */
export function checkPackageCatalog(
  pluginsMdContent: string,
  runtimeMdContent: string,
  publishedPackages: readonly string[],
  packageMetadata: Readonly<
    Record<string, { description: string; runtimeCompat: RuntimeCompatFlags }>
  >,
): readonly Finding[] {
  const findings: Finding[] = [];

  // Check runtime columns in runtime-deployment.md
  if (
    !runtimeMdContent.includes('Deno') ||
    !runtimeMdContent.includes('Node') ||
    !runtimeMdContent.includes('Bun') ||
    !runtimeMdContent.includes('Workers')
  ) {
    findings.push({
      file: 'docs/runtime-deployment.md',
      line: 1,
      message: 'Runtime deployment guide must have columns for Deno, Node, Bun, and Workers.',
    });
  }

  // Derive the expected package set (short name → path) from authoritative sources.
  const expected = new Map<string, string>();
  for (const pkgPath of publishedPackages) {
    const match = pkgPath.match(/^packages\/([^/]+)(?:\/([^/]+))?/);
    if (!match) continue;
    const first = match[1] as string;
    const second = match[2];
    const shortName = first === 'starters' && second ? second : first;
    expected.set(shortName, pkgPath);
  }
  // "starters" is a directory, not a package — remove it.
  expected.delete('starters');

  // Parse the catalog into bounded sections.
  const { sections, duplicates } = parseCatalogSections(pluginsMdContent);

  // Reject duplicate sections (same package heading appears more than once).
  for (const name of duplicates) {
    findings.push({
      file: 'docs/plugins.md',
      line: 1,
      message: `Duplicate catalog section "@setu-ts/${name}" appears more than once in docs/plugins.md.`,
    });
  }

  // Reject extra sections not in the expected set.
  for (const name of sections.keys()) {
    if (!expected.has(name)) {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Extra catalog section "@setu-ts/${name}" is not in PUBLISHED_PACKAGES.`,
      });
    }
  }

  // Validate each expected package's section structurally.
  for (const [pkg, pkgPath] of expected) {
    // Check README exists on disk.
    const readmePath = pkgPath.includes('starters/')
      ? `${pkgPath}/README.md`
      : `packages/${pkg}/README.md`;
    try {
      statSync(readmePath);
    } catch {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Package "${pkg}" has no README at ${readmePath}.`,
      });
    }

    // Check metadata entry exists.
    if (!packageMetadata[pkg]) {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Package "${pkg}" has no metadata entry in PACKAGE_METADATA.`,
      });
    }

    const section = sections.get(pkg);
    if (!section) {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Package "${pkg}" has no catalog section (### @setu-ts/${pkg}) in docs/plugins.md.`,
      });
      continue;
    }

    // Required: a Purpose line.
    if (!/\*\*Purpose:\*\*/.test(section)) {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Package "${pkg}" catalog section has no **Purpose:** line.`,
      });
    }

    // Required: exact README link within this section.
    const expectedReadmeLink = pkgPath.includes('starters/')
      ? `../packages/starters/${pkg}/README.md`
      : `../packages/${pkg}/README.md`;
    if (!section.includes(`[README](${expectedReadmeLink})`)) {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Package "${pkg}" catalog section has a wrong or missing README link (expected [README](${expectedReadmeLink})).`,
      });
    }

    // Required: exact valid generated API link within this section.
    const expectedApiLink = `./api/${apiModulePage(`${pkgPath}/src/index.ts`)}`;
    if (!section.includes(`[API Reference](${expectedApiLink})`)) {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Package "${pkg}" catalog section has a wrong or missing API link (expected [API Reference](${expectedApiLink})).`,
      });
    }

    // Required: explicit runtime compatibility cells with allowed values.
    const cells = extractRuntimeCells(section);
    if (!cells) {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Package "${pkg}" catalog section has no runtime compatibility table.`,
      });
    } else {
      const cellMap: Record<string, string> = {
        deno: cells.deno,
        node: cells.node,
        bun: cells.bun,
        workers: cells.workers,
      };
      for (const [runtime, value] of Object.entries(cellMap)) {
        const base = cellBase(value);
        if (!RUNTIME_CELL_VALUES.has(base)) {
          findings.push({
            file: 'docs/plugins.md',
            line: 1,
            message: `Package "${pkg}" has an invalid ${runtime} runtime cell "${value}" (allowed: ${[
              ...RUNTIME_CELL_VALUES,
            ].join(', ')}).`,
          });
        }
      }
      // Cross-check cells against metadata flags when metadata exists. The base
      // value (stripped of any parenthetical caveat) must match. `N/A` is
      // compatible with a `false` flag (both mean "not applicable here"). A `✅`
      // cell that disagrees with a `❌` metadata flag is accepted ONLY when an
      // exact entry in {@linkcode CATALOG_OVERRIDES} names this package, this
      // runtime, and a provider the cell's parenthetical mentions — the closed
      // set of source-grounded overrides. The previous checker accepted ANY
      // `✅ (...)` parenthetical, which let fictional providers and cross-package
      // attributions pass; this enumerated map is the fix.
      const meta = packageMetadata[pkg];
      if (meta) {
        const flags = meta.runtimeCompat;
        const expectedCells: Record<string, string> = {
          deno: flags.deno ? '✅' : '❌',
          node: flags.node ? '✅' : '❌',
          bun: flags.bun ? '✅' : '❌',
          workers: flags.workerd ? '✅' : '❌',
        };
        for (const [runtime, expectedValue] of Object.entries(expectedCells)) {
          const rawCell = cellMap[runtime]!;
          const actualBase = cellBase(rawCell);
          // N/A is compatible with a false metadata flag.
          if (actualBase === 'N/A' && expectedValue === '❌') continue;
          // A ✅ cell disagreeing with a ❌ metadata flag needs an exact,
          // source-grounded override whose provider the cell mentions.
          if (actualBase === '✅' && expectedValue === '❌') {
            const override = CATALOG_OVERRIDES.find(
              (o) => o.package === pkg && o.runtime === runtime,
            );
            const cellMentionsProvider =
              override !== undefined &&
              rawCell.toLowerCase().includes(override.provider.toLowerCase());
            if (!cellMentionsProvider) {
              findings.push({
                file: 'docs/plugins.md',
                line: 1,
                message:
                  `Package "${pkg}" ${runtime} cell "${rawCell}" is ✅ but PACKAGE_METADATA says ❌, and no source-grounded override names this package/runtime/provider. ` +
                  `Either correct the cell to ❌, or add a verified entry to CATALOG_OVERRIDES naming the real provider and owning package.`,
              });
            }
            continue;
          }
          if (actualBase !== expectedValue) {
            findings.push({
              file: 'docs/plugins.md',
              line: 1,
              message: `Package "${pkg}" ${runtime} cell "${rawCell}" does not match PACKAGE_METADATA (expected "${expectedValue}").`,
            });
          }
        }
      }

      // Reject cross-package provider attributions: a provider owned by another
      // package (or no package at all) must not be claimed as this package's
      // own. A section that LISTS the provider (a `- provider` list line under
      // an "Adapters"/"Transports"/"Providers" heading) as if THIS package
      // implements it is a finding. A blockquote that mentions the provider to
      // point AT the owning package ("Workers Queues belong to
      // cloudflare-plugin") is a legitimate cross-reference, not an
      // attribution — so the check scans list-item lines, not the whole section.
      for (const forbidden of FORBIDDEN_CROSS_ATTRIBUTIONS) {
        if (forbidden.package !== pkg) continue;
        const sectionLines = section.split('\n');
        const attributedInList = sectionLines.some((line) => {
          // A list-item line (`- ...`) that names the provider. A blockquote
          // (`> ...`) is excluded even if it starts with `-` inside the quote,
          // because it is commentary pointing at the owner, not an attribution.
          if (line.trim().startsWith('>')) return false;
          if (!/^\s*-\s/.test(line)) return false;
          return line.includes(forbidden.provider);
        });
        if (attributedInList) {
          findings.push({
            file: 'docs/plugins.md',
            line: 1,
            message:
              `Package "${pkg}" catalog section attributes "${forbidden.provider}" to this package, but it is owned by ${forbidden.ownerPackage}. ` +
              `Remove the list-item attribution or reword it to point at the owning package.`,
          });
        }
      }
    }

    // Required: provider/resource caveat where the metadata map demands it.
    const requiredCaveat = REQUIRED_CAVEATS[pkg];
    if (requiredCaveat && !section.toLowerCase().includes(requiredCaveat.toLowerCase())) {
      findings.push({
        file: 'docs/plugins.md',
        line: 1,
        message: `Package "${pkg}" catalog section is missing the required caveat mentioning "${requiredCaveat}".`,
      });
    }
  }

  return findings;
}

/**
 * Collects markdown files under a root, skipping build and vendor directories.
 *
 * @param root - Directory to walk
 * @returns Markdown file paths, sorted
 */
/**
 * Documents whose stale version references are a RECORD rather than a defect.
 *
 * A changelog states what a past release did, and a release runbook walks through
 * one as a worked example; rewriting either to the current version would falsify
 * it. Everything else — a package README's install line, a guide's snippet — tells
 * a reader what to run TODAY, and a version there that JSR no longer serves as the
 * newest is simply wrong.
 */
const VERSION_HISTORY_DOCS: readonly string[] = [
  'CHANGELOG.md',
  'ROADMAP.md',
  'CLAUDE.md',
  'docs/releasing.md',
];

/**
 * Versions this project has shipped, as a regex alternation.
 *
 * Deliberately NOT a general semver pattern, and the reason is measured rather
 * than cautious: across the scanned corpus `\d+\.\d+\.\d+` also matches the
 * bind address `0.0.0.0`, the loopback `127.0.0.1`, Drizzle's `0.45.2`, and the
 * Prometheus text format's `0.0.4` — every one a false positive on a string that
 * is not a Setu-TS version at all.
 *
 * **A release that starts a new version LINE must add it here.** Miss that and
 * both gates below match nothing, so every stale claim naming the old line goes
 * invisible while `check:docs` stays green — the failure mode is a silent pass,
 * not a red run. `docs/releasing.md` carries this as a release step.
 */
export const POST_ALPHA_MINOR_LINES: readonly string[] = [
  '0.2',
  '0.3',
  '0.4',
  '0.5',
  '0.6',
  '0.7',
  '0.8',
  '0.9',
  '0.10',
  '0.11',
  '0.12',
  '0.13',
  '0.14',
];

/**
 * The post-alpha arm of {@link SHIPPED_VERSION_LINES}, built from complete
 * minor lines.
 *
 * A list joined into an alternation rather than a character class, because a
 * class holds single digits and so cannot express a two-digit minor at all:
 * `0\.[23456]` reads `0.10` as `0.1` and then fails on the second `0`, and the
 * obvious repair — adding `0` to the class — silently keeps matching nothing
 * for that line while looking like it was added. That is the one failure this
 * constant exists to prevent, so the representation has to survive reaching
 * `0.10` rather than merely fit every line shipped so far.
 *
 * @param minors - Complete minor lines, e.g. `['0.2', '0.10']`
 * @returns A self-contained regex alternative matching those lines' releases
 */
export function postAlphaLineArm(minors: readonly string[]): string {
  const lines = minors.map((minor) => minor.replaceAll('.', String.raw`\.`)).join('|');
  return (
    `(?:${lines})` +
    String.raw`\.\d+` +
    String.raw`(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?` +
    String.raw`(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`
  );
}

const SHIPPED_VERSION_LINES = [
  String.raw`0\.1\.0-alpha\.\d+`, // v0.1.0-alpha.1 … v0.1.0-alpha.10
  // The post-alpha 0.x lines, ENUMERATED one minor at a time (`0.2`, `0.3`, …)
  // rather than matched generally. A release opening a new minor line must add
  // it here — `docs/releasing.md` carries that as a release step — because a
  // line this pattern does not name makes both gates below match nothing and
  // report a clean pass while checking nothing at all.
  //
  // General `0\.\d+\.\d+` is NOT usable: measured against the scanned corpus
  // it also claims third-party versions that are none of this project's
  // business — Drizzle's `0.45.2` and the Prometheus text format's `0.0.4`.
  //
  // The optional suffixes keep a
  // FUTURE prerelease readable (`0.2.1-rc.1`): without them the pattern
  // captures the `0.2.1` prefix, which never equals the shipping version, so
  // every correct reference in the tree would be reported stale.
  //
  // Both follow SemVer exactly — dot-separated identifiers of alphanumerics
  // AND hyphens, then optional `+` build metadata — because anything narrower
  // truncates a version JSR accepts: `0.2.1-rc-1` would capture `0.2.1-rc`
  // and `0.2.1+build.7` would capture `0.2.1`. Identifiers require at least
  // one character after each dot, so a trailing sentence period is not
  // swallowed into the version.
  postAlphaLineArm(POST_ALPHA_MINOR_LINES),
].join('|');

/**
 * Token boundaries for a version match.
 *
 * `NOT_AFTER` rejects a match that continues a longer number to its left —
 * without it the `0.2.1` inside an unrelated `10.2.1` or `127.0.2.1` is read as
 * a Setu-TS claim and reported stale. `NOT_BEFORE` rejects one that continues
 * to its right, while still allowing a version that ends a sentence, which is
 * why it is two narrow lookaheads rather than `(?![\w.])`.
 */
const NOT_AFTER = String.raw`(?<![\d.])`;
const NOT_BEFORE = String.raw`(?!\d)(?!\.\d)`;

/**
 * Reports install snippets pinning a version older than the one being shipped.
 *
 * These drift silently and in the worst possible place: a package README's
 * install line is the first thing a new user runs, and `packages/sdk/README.md`
 * sat two releases behind while every gate stayed green. Nothing else can see it
 * — `release:verify` checks manifests and cross-package specifiers, not prose, and
 * a stale-but-real version still resolves on JSR, so the command in the README
 * WORKS while installing something two releases old.
 *
 * Only `@setu-ts/…` specifiers are read, and only ones naming this project's own
 * `0.1.0-alpha.N` line, so a third-party pin in a guide is left alone.
 *
 * @param contents - Every checked document, by path
 * @param current - The version this workspace ships
 * @returns One finding per stale reference
 */
export function checkInstallVersions(
  contents: ReadonlyMap<string, string>,
  current: string,
): Finding[] {
  const findings: Finding[] = [];
  const reference = new RegExp(
    String.raw`@setu-ts/[a-z0-9-]+@\^?(${SHIPPED_VERSION_LINES})${NOT_BEFORE}`,
    'g',
  );

  for (const [file, source] of contents) {
    const relative = file.startsWith('./') ? file.slice(2) : file;
    if (VERSION_HISTORY_DOCS.includes(relative) || relative.startsWith('plans/')) continue;

    for (const [index, line] of source.split('\n').entries()) {
      for (const match of line.matchAll(reference)) {
        if (match[1] === current) continue;
        findings.push({
          file: relative,
          line: index + 1,
          message:
            `Names @setu-ts version ${match[1]}, but this workspace ships ${current}. ` +
            `An install snippet has to name the version being shipped — a stale one still ` +
            `resolves on JSR, so the command works and installs something old.`,
        });
      }
    }
  }
  return findings;
}

/**
 * The marker that exempts a block from {@link checkVersionClaims}.
 *
 * Spelled without comment syntax so one token works in every language the check
 * reads: `<!-- version:history -->` in Markdown, `# version:history` in YAML,
 * `// version:history` in a Dockerfile comment or TypeScript.
 *
 * It exempts the block it sits in, and — when it is the only thing in its block
 * — the block after it as well. That second rule is what makes it usable in
 * Markdown: `deno fmt` treats an HTML comment as a block-level element and
 * forces blank lines around it, so a marker written inline at the head of a
 * paragraph is reformatted into its own block, splitting the sentence it was
 * attached to. Standing the marker above the paragraph is the shape that
 * survives formatting.
 */
const HISTORY_MARKER = 'version:history';

/**
 * Non-Markdown files that state the shipping version as a fact about the
 * CURRENT release, rather than using a version string as data.
 *
 * A list rather than a repository-wide sweep, and deliberately short. A sweep
 * reports every test fixture and usage example that happens to name a version —
 * measured at 34 references across 13 files — and a gate whose output is mostly
 * noise gets a blanket exemption instead of a fix. These three are claims:
 * a chart's `appVersion` names the release its manifests target, and each
 * Dockerfile quotes the resolution error a reader would see today.
 */
const VERSIONED_ARTIFACTS: readonly string[] = [
  'k8s/chart/Chart.yaml',
  'docker/Dockerfile',
  'docker/Dockerfile.compiled',
];

/**
 * Splits a source into blocks for {@link checkVersionClaims}, with each block's
 * first line number.
 *
 * A blank line separates blocks, and so does a line holding nothing but a
 * blockquote marker — without that second rule, the whole `> [!IMPORTANT]`
 * status block at the top of README.md is ONE block, so a history marker on its
 * "alpha.5 renamed the project" paragraph would also exempt the status sentence
 * two lines above it, which is the single reference that most needs checking.
 *
 * Blocks rather than lines because `deno fmt` reflows Markdown prose: a marker
 * pinned to a line moves off the reference it exempts the first time a sentence
 * above it grows. Reflow never crosses a blank line.
 *
 * @param source - File contents
 * @returns One entry per block: its text and the 1-based line it starts on
 */
function splitBlocks(source: string): { text: string; firstLine: number }[] {
  const blocks: { text: string; firstLine: number }[] = [];
  let current: string[] = [];
  let firstLine = 1;

  const flush = (): void => {
    if (current.length > 0) blocks.push({ text: current.join('\n'), firstLine });
    current = [];
  };

  for (const [index, line] of source.split('\n').entries()) {
    if (/^\s*>?\s*$/.test(line)) {
      flush();
      firstLine = index + 2;
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

/**
 * Whether a block holds the history marker and nothing else of substance.
 *
 * Comment syntax and blockquote markers are stripped, so `> <!-- version:history
 * -->`, `# version:history` and `// version:history` all qualify. A block that
 * also carries prose does not: it exempts itself, but nothing after it.
 *
 * @param text - The block's text
 * @returns True when the block is only the marker
 */
function isMarkerOnly(text: string): boolean {
  const stripped = text
    .replaceAll('<!--', '')
    .replaceAll('-->', '')
    .split('\n')
    .map((line) => line.replace(/^\s*(>\s*)?(\/\/|#)?\s*/, '').trim())
    .join(' ')
    .trim();
  return stripped === HISTORY_MARKER;
}

/**
 * Reports version claims naming a release other than the one shipping.
 *
 * {@link checkInstallVersions} reads `@setu-ts/<pkg>@<version>` specifiers, which
 * is the common form and not the only one. Cutting `0.1.0-alpha.7` found four
 * stale references it could not see, because none carried a package name:
 * README.md's "all 47 packages are published in `v0.1.0-alpha.6`" — the first
 * line a reader reads — the same claim repeated below the install snippets, the
 * sentence explaining that `@^0.1.0-alpha.6` is required, and the chart's
 * `appVersion`.
 *
 * A bare version is ambiguous in a way a specifier is not: "`v0.1.0-alpha.5`
 * renamed the project" is a true statement that must never be rewritten. So a
 * block carrying {@link HISTORY_MARKER} is skipped, which makes the exemption
 * explicit and greppable instead of guessed from phrasing.
 *
 * @param contents - Every checked file, by path
 * @param current - The version this workspace ships
 * @returns One finding per stale claim
 */
export function checkVersionClaims(
  contents: ReadonlyMap<string, string>,
  current: string,
): Finding[] {
  const findings: Finding[] = [];
  const reference = new RegExp(`${NOT_AFTER}v?(${SHIPPED_VERSION_LINES})${NOT_BEFORE}`, 'g');

  for (const [file, source] of contents) {
    const relative = file.startsWith('./') ? file.slice(2) : file;
    if (VERSION_HISTORY_DOCS.includes(relative) || relative.startsWith('plans/')) continue;

    let carriedMarker = false;
    for (const block of splitBlocks(source)) {
      const marked = carriedMarker || block.text.includes(HISTORY_MARKER);
      // A block whose only content is the marker exempts the next one too; see
      // HISTORY_MARKER for why Markdown needs that.
      carriedMarker = isMarkerOnly(block.text);
      if (marked) continue;

      for (const [offset, line] of block.text.split('\n').entries()) {
        for (const match of line.matchAll(reference)) {
          if (match[1] === current) continue;
          // A specifier is checkInstallVersions' finding; reporting it twice
          // would make one stale install line produce two entries.
          const before = line.slice(0, match.index);
          if (/@setu-ts\/[a-z0-9-]+@\^?$/.test(before)) continue;

          findings.push({
            file: relative,
            line: block.firstLine + offset,
            message:
              `Names version ${match[1]}, but this workspace ships ${current}. ` +
              `If this is a statement about the current release, update it; if it is a ` +
              `record of a past one, mark the block with \`${HISTORY_MARKER}\` in a comment.`,
          });
        }
      }
    }
  }
  return findings;
}

/**
 * Lists the Markdown and source files under one scan root, as repository-relative paths.
 *
 * @param root - A scan root, relative to `base`
 * @param base - The directory paths are relative to; the repository root by default
 * @returns The sorted paths, skipping dot entries, {@link SKIP_DIRS} and {@link SKIP_PATHS}
 */
export async function collectMarkdown(root: string, base = '.'): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries: Dirent[] = [];
    try {
      for await (const entry of await readdir(`${base}/${dir}`, { withFileTypes: true })) {
        entries.push(entry);
      }
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) {
        continue;
      }
      const path = dir === '.' ? entry.name : `${dir}/${entry.name}`;
      if (SKIP_PATHS.has(path)) continue;
      if (entry.isDirectory()) {
        // The repo root is walked one level deep only; nested roots are listed
        // explicitly in SCAN_ROOTS so an unrelated tree cannot join silently.
        if (dir !== '.') {
          await walk(path, depth + 1);
        }
      } else if (
        entry.name.endsWith('.md') ||
        entry.name.endsWith('.ts') ||
        entry.name.endsWith('.js')
      ) {
        found.push(path);
      }
    }
  };
  await walk(root, 0);
  return found.sort();
}

/** Repository entry point; returns a status without exiting its caller. */
export async function runDocsMain(
  args: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const paths = args.filter((a) => !a.startsWith('-'));
  // Two distinct sets, deliberately not one:
  //   `files`      — the DOCUMENTS to check. Markdown only; `checkDocument` is
  //                  a Markdown checker and running it over TypeScript source
  //                  is meaningless (a JSDoc `@example` fence is not a runaway
  //                  document fence).
  //   `linkTargets`— the paths that EXIST, used solely to resolve links. This
  //                  must include `.ts`/`.js`, because guides legitimately link
  //                  to source files; collecting them is what makes those links
  //                  resolvable, and it is the only reason they are walked.
  // Conflating the two made the gate read ~1500 TypeScript files into memory,
  // scan each for Markdown defects, and then report the total as "markdown
  // files" — a false count over work that could not find anything.
  let files: string[];
  let linkTargets: string[];
  if (paths.length > 0) {
    files = [...paths];
    linkTargets = [...paths];
  } else {
    const collected = new Set<string>();
    for (const root of SCAN_ROOTS) {
      for (const file of await collectMarkdown(root)) {
        collected.add(file);
      }
    }
    // Also include markdown files from docs/ subdirectories
    const docsRoots = ['docs'];
    for (const root of docsRoots) {
      try {
        for await (const entry of await readdir(root, { withFileTypes: true })) {
          if (!entry.name.startsWith('.') && entry.name.endsWith('.md')) {
            const path = `${root}/${entry.name}`;
            collected.add(path);
          }
        }
      } catch {
        // Skip if directory doesn't exist
      }
    }
    linkTargets = [...collected].sort();
    files = linkTargets.filter((file) => file.endsWith('.md'));
  }

  // Read contents for the documents actually being checked.
  const fileContents = new Map<string, string>();
  for (const file of files) {
    try {
      fileContents.set(file, await readFile(file, 'utf8'));
    } catch (error) {
      console.error(`Cannot read ${file}: ${(error as Error).message}`);
      return 1;
    }
  }

  const findings: Finding[] = [];
  if (paths.length === 0) {
    for (const finding of await runToolchainProseCheck(process.cwd())) {
      findings.push({
        file: finding.path,
        line: finding.line,
        message: `${finding.rule}: ${finding.message}`,
      });
    }
  }

  // Run document checks (fences, anchors, TOC)
  for (const file of files) {
    const source = fileContents.get(file)!;
    findings.push(...checkDocument(file, source));
  }

  // Every Unreleased upgrade step needs a labelled Unreleased CHANGELOG
  // entry. This pairs the two files, so it runs once, outside the
  // default-scan-only block, whenever both were read.
  const changelog = fileContents.get('CHANGELOG.md');
  const upgrading = fileContents.get('docs/upgrading.md');
  if (changelog !== undefined && upgrading !== undefined) {
    findings.push(...findUnlabelledUpgradeSteps(changelog, upgrading));
  }

  // Install snippets that name a version other than the one shipping. The
  // workspace version is read from one manifest rather than passed in, because
  // `release:verify` already proves all 47 agree.
  const kernelManifest = JSON.parse(await readFile('packages/kernel/deno.json', 'utf8')) as {
    version?: string;
  };
  if (kernelManifest.version === undefined) {
    findings.push({
      file: 'packages/kernel/deno.json',
      line: 1,
      message: 'No version field, so no document version can be checked against it.',
    });
  } else {
    findings.push(...checkInstallVersions(fileContents, kernelManifest.version));

    // Bare version claims, in the documents above plus the deployment artifacts
    // that state a version outside Markdown. Only in default scan mode: an
    // explicit file list is a targeted run, and pulling in files the caller did
    // not name would report findings they cannot act on from that invocation.
    if (paths.length === 0) {
      const claimSources = new Map(fileContents);
      for (const artifact of VERSIONED_ARTIFACTS) {
        try {
          claimSources.set(artifact, await readFile(artifact, 'utf8'));
        } catch {
          findings.push({
            file: artifact,
            line: 1,
            message:
              'Listed in VERSIONED_ARTIFACTS but cannot be read — remove it from the ' +
              'list, or restore the file whose version claim it was checking.',
          });
        }
      }
      findings.push(...checkVersionClaims(claimSources, kernelManifest.version));
    }
  }

  // Run local link checks (only in default scan mode, only on markdown files)
  // Skip archived plan files as they may reference historical paths.
  // Collect the deterministic manifest-derived generated API page set so
  // generated links are validated rather than unconditionally accepted.
  if (paths.length === 0) {
    let generatedApiPages: Set<string> | null;
    try {
      const { collectApiEntrypoints } = await import('./generate-api-docs.ts');
      const fs = {
        readTextFile: (path: string) => readFile(path, 'utf8'),
        readDir: async (path: string) => await readdir(path, { withFileTypes: true }),
        stat: (path: string) => stat(path),
      };
      const { targets } = await collectApiEntrypoints(fs);
      generatedApiPages = buildGeneratedApiPages(targets);
    } catch {
      // If entrypoint collection fails, skip generated-link validation.
      generatedApiPages = null;
    }

    for (const file of files) {
      if (!file.endsWith('.md')) continue;
      const source = fileContents.get(file)!;
      const linkFindings = await checkLocalLinks(file, source, linkTargets, generatedApiPages);
      findings.push(...linkFindings);
    }

    // Check required guides
    findings.push(...checkRequiredGuides(files));

    // Check examples coverage
    const examplesContent = fileContents.get('docs/examples.md');
    if (examplesContent) {
      try {
        const appDirs: string[] = [];
        for await (const entry of await readdir('apps', { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            appDirs.push(entry.name);
          }
        }
        findings.push(...checkExamplesCoverage(examplesContent, appDirs));
      } catch {
        // If apps/ doesn't exist, skip
      }
    }

    // Check apps README coverage
    const appsReadmeContent = fileContents.get('apps/README.md');
    if (appsReadmeContent) {
      try {
        const appDirs: string[] = [];
        for await (const entry of await readdir('apps', { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            appDirs.push(entry.name);
          }
        }
        findings.push(...checkAppsReadmeCoverage(appsReadmeContent, appDirs));
      } catch {
        // If apps/ doesn't exist, skip
      }
    }

    // Check package catalog completeness
    const pluginsContent = fileContents.get('docs/plugins.md');
    const runtimeContent = fileContents.get('docs/runtime-deployment.md');
    if (pluginsContent && runtimeContent) {
      // Import authoritative sources
      const { PUBLISHED_PACKAGES } = await import('./release-packages.ts');
      const { PACKAGE_METADATA } = await import('./jsr-metadata.ts');
      findings.push(
        ...checkPackageCatalog(
          pluginsContent,
          runtimeContent,
          PUBLISHED_PACKAGES,
          PACKAGE_METADATA,
        ),
      );
    }

    // Package README navigation: every README reaches its own PUBLIC_API
    // section, by an absolute URL, through an anchor that exists.
    const publicApiSource = fileContents.get('PUBLIC_API.md');
    if (publicApiSource !== undefined) {
      const { PUBLISHED_PACKAGES } = await import('./release-packages.ts');
      const anchors = publicApiAnchors(publicApiSource);
      for (const pkgPath of PUBLISHED_PACKAGES) {
        const readmePath = `${pkgPath}/README.md`;
        const readme = fileContents.get(readmePath);
        if (readme === undefined) continue;
        findings.push(...checkReadmeApiLink(readmePath, readme, anchors));
      }
    }

    // Package README `## Exports` tables must match the real barrels.
    {
      const { PUBLISHED_PACKAGES } = await import('./release-packages.ts');
      const { collectPackageExports, diffExportsTable } =
        await import('./package-export-collection.ts');
      try {
        const exportsByPackage = await collectPackageExports(PUBLISHED_PACKAGES);
        for (const pkgPath of PUBLISHED_PACKAGES) {
          const readme = fileContents.get(`${pkgPath}/README.md`);
          const groups = exportsByPackage.get(pkgPath);
          if (readme === undefined || groups === undefined) continue;
          for (const message of diffExportsTable(readme, groups)) {
            findings.push({
              file: `${pkgPath}/README.md`,
              line: 1,
              message: `Exports table drift — ${message}. Run \`pnpm run docs:exports\`.`,
            });
          }
        }
      } catch (error) {
        findings.push({
          file: 'scripts/package-export-collection.ts',
          line: 1,
          message: `Could not resolve package exports: ${(error as Error).message}`,
        });
      }
    }
  }

  if (findings.length === 0) {
    console.log(
      `Documentation check passed: ${files.length} markdown files ` +
        `(${linkTargets.length} link targets), 0 findings.`,
    );
    return 0;
  }

  console.error(`Documentation check FAILED: ${findings.length} findings.\n`);
  for (const finding of findings) {
    console.error(`  ${finding.file}:${finding.line}`);
    console.error(`    ${finding.message}\n`);
  }
  return 1;
}

if (import.meta.main) process.exitCode = await runDocsMain();
