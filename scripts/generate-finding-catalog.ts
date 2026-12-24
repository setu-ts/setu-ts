/* eslint-disable no-console -- the catalog generator prints its result or the ids it refuses. */
/**
 * @module
 *
 * Generates `packages/cli/skills/setu-check/findings.json`, the machine-readable
 * catalog of the `setu check` finding ids, from three hand-kept sources:
 *
 * - `FINDING_IDS` in `packages/cli/src/diagnostics/ids.ts` — the set of ids; the
 *   id letter is the default severity,
 * - the finding table in `docs/cli-check.md` under `## Wiring check` — the `trigger`
 *   and `severity` cells per id, verbatim,
 * - the per-id sections of `packages/cli/skills/setu-check/SKILL.md` — the
 *   repair, the first sentence of the id's section.
 *
 * Each entry is `{ id, severity, trigger, repair, docsUrl }`, a bare JSON array
 * sorted by id; `docsUrl` is the same URL the finding's `Docs:` pointer prints
 * ({@linkcode findingDocsUrl}). The sources cannot drift silently: a
 * disagreement on the id set, a table severity that disagrees with the id
 * letter, or a section with no repair sentence refuses the run with the id
 * named.
 *
 * Run from anywhere:
 *
 *   node scripts/generate-finding-catalog.ts            # writes the file
 *   node scripts/generate-finding-catalog.ts --check    # exit 1 when stale
 *
 * `test/finding-catalog.test.ts` imports the parsers below and fails when the
 * sources (or the committed file) disagree.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readCodeSpan, scanFences, splitTableCells } from './check-docs.ts';
import { FINDING_IDS } from '../packages/cli/src/diagnostics/ids.ts';
import { findingDocsUrl } from '../packages/cli/src/diagnostics/pointers.ts';

/** The guide whose finding table is a catalog source. */
export const CLI_DOC = 'docs/cli-check.md';

/** The repair skill whose per-id sections are a catalog source. */
export const SKILL_MD = 'packages/cli/skills/setu-check/SKILL.md';

/** The catalog the generator writes. */
export const CATALOG_JSON = 'packages/cli/skills/setu-check/findings.json';

/** The `docs/cli-check.md` section that holds the finding table. */
export const FINDING_TABLE_HEADING = '## Wiring check';

/** One `setu.Xnnn` finding id, as every source spells it. */
const ID_PATTERN = /^setu\.[EW]\d{3}$/;

/**
 * The shape of the committed `FINDING_IDS` table: an id per finding kind, with
 * the two `unwired` outcomes nested one level.
 */
export type FindingIdTable = Readonly<Record<string, string | Readonly<Record<string, string>>>>;

/** One row of the `docs/cli-check.md` finding table, its cells verbatim. */
export interface FindingTableRow {
  /** The second cell: `error` for a `setu.E…` id, `warning` for a `setu.W…` id. */
  readonly severity: string;
  /** The third cell, verbatim. */
  readonly trigger: string;
}

/** The three sources {@linkcode buildCatalog} reads. */
export interface CatalogSources {
  /** Every id, in any order; duplicates collapse. */
  readonly ids: readonly string[];
  /** The finding table's rows, by id. */
  readonly table: ReadonlyMap<string, FindingTableRow>;
  /** The skill's `###` sections, heading text to section body. */
  readonly sections: ReadonlyMap<string, string>;
}

/** One entry of the generated catalog. */
export interface CatalogEntry {
  /** The finding id, for example `setu.E001`. */
  readonly id: string;
  /** The table's severity cell, equal to the id letter. */
  readonly severity: string;
  /** The table's trigger cell, verbatim. */
  readonly trigger: string;
  /** The first sentence of the id's skill section. */
  readonly repair: string;
  /** The repair page URL the finding's `Docs:` pointer prints. */
  readonly docsUrl: string;
}

/** The repository root, the directory the committed paths resolve from. */
export function repoRoot(): string {
  return resolve(import.meta.dirname, '..');
}

/**
 * Every finding id a `FINDING_IDS` table carries, in source order: the string
 * values, plus the string values of each nested outcome map.
 *
 * @param ids - The committed table, or any other table of the same shape
 * @returns The ids, in the order the table spells them
 * @since 0.14.0
 */
export function collectFindingIds(ids: FindingIdTable): readonly string[] {
  const found: string[] = [];
  for (const value of Object.values(ids)) {
    if (typeof value === 'string') found.push(value);
    else for (const nested of Object.values(value)) found.push(nested);
  }
  return found;
}

/**
 * The `docs/cli-check.md` finding table: id → severity and trigger cells, verbatim.
 *
 * The table is the one under {@linkcode FINDING_TABLE_HEADING}. A row whose Id
 * cell is not a `setu.Xnnn` id, or a second row for one id, refuses: the table
 * is a source, so a malformed row must not pass silently. Cells are split by
 * {@linkcode splitTableCells}, the docs gate's own reader.
 *
 * @param markdown - The full `docs/cli-check.md` text
 * @param file - The file name refusals name
 * @returns The rows keyed by id, in table order
 * @throws When the section or the table header cannot be found, a row has no
 *   finding id in its Id cell, or an id appears twice
 * @since 0.14.0
 */
export function parseFindingTable(
  markdown: string,
  file: string = CLI_DOC,
): ReadonlyMap<string, FindingTableRow> {
  const lines = markdown.split('\n');
  const sectionAt = lines.findIndex((line) => line.startsWith(FINDING_TABLE_HEADING));
  if (sectionAt === -1) throw new Error(`${file}: could not find "${FINDING_TABLE_HEADING}"`);
  const headerAt = lines.findIndex(
    (line) =>
      line.trim().startsWith('|') &&
      splitTableCells(line.trim())
        .map((cell) => cell.toLowerCase())
        .join('|') === 'id|severity|finding',
  );
  if (
    headerAt === -1 ||
    headerAt < sectionAt ||
    lines.slice(sectionAt + 1, headerAt).some((line) => line.startsWith('## '))
  )
    throw new Error(`${file}: the wiring check section has no finding table (Id|Severity|Finding)`);
  const separator = lines[headerAt + 1];
  if (
    separator === undefined ||
    !splitTableCells(separator.trim()).every((cell) => /^:?-+$/.test(cell))
  )
    throw new Error(`${file}: the finding table has no separator under its header row`);
  const rows = new Map<string, FindingTableRow>();
  for (let i = headerAt + 2; i < lines.length && lines[i].trim().startsWith('|'); i++) {
    const cells = splitTableCells(lines[i].trim());
    const id = (cells[0] ?? '').replace(/^`|`$/g, '');
    if (!ID_PATTERN.test(id))
      throw new Error(`${file}:${i + 1}: no finding id in the row's Id cell: ${lines[i].trim()}`);
    if (rows.has(id)) throw new Error(`${file}: \`${id}\` appears twice in the finding table`);
    rows.set(id, { severity: cells[1] ?? '', trigger: cells[2] ?? '' });
  }
  return rows;
}

/**
 * The first sentence of a section body: the text up to the first `.` that is
 * followed by whitespace or the end of the text and is NOT inside a backtick
 * code span, so `setu.config.ts` and `setu.E003` never end it. A span is read
 * the way `scripts/check-docs.ts` reads one — a run of N backticks closed by
 * the next run of exactly N — so a double-backtick span holding a single
 * backtick is opaque as a whole, and a backslash escapes the next character:
 * `\`` opens no span, and `\.` ends nothing.
 *
 * @param body - The section body, its lines joined with single spaces
 * @returns The sentence including its period, or the empty string when no
 *   sentence ends — including when a code span never closes, since nothing
 *   after it is outside code
 * @since 0.14.0
 */
export function firstSentence(body: string): string {
  let index = 0;
  while (index < body.length) {
    const ch = body[index] as string;
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === '`') {
      const span = readCodeSpan(body, index);
      if (span === null) return '';
      index = span.next;
      continue;
    }
    if (ch === '.') {
      const next = body[index + 1];
      if (next === undefined || /\s/.test(next)) return body.slice(0, index + 1);
    }
    index += 1;
  }
  return '';
}

/**
 * The skill's per-id sections: heading text (for example `setu.E001`) → the
 * section body, its lines trimmed and joined with single spaces. A section
 * runs from its `###` heading to the next heading of any level. Lines inside
 * a fenced code block are ignored — for headings and for bodies alike — so a
 * `### setu.E009` shown inside an example never starts a section and fence
 * lines never leak into the section before them; the fences are read by
 * {@linkcode scanFences}.
 *
 * @param markdown - The full `SKILL.md` text
 * @param file - The file name refusals name
 * @returns The bodies keyed by heading text, in file order
 * @throws When one heading carries two sections
 * @since 0.14.0
 */
export function parseSkillSections(
  markdown: string,
  file: string = SKILL_MD,
): ReadonlyMap<string, string> {
  const lines = markdown.split('\n');
  const { fenced } = scanFences(lines);
  const sections = new Map<string, string>();
  let heading: string | undefined;
  let body: string[] = [];
  const flush = (): void => {
    if (heading === undefined) return;
    if (sections.has(heading)) throw new Error(`${file}: \`${heading}\` has two sections`);
    sections.set(
      heading,
      body
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .join(' '),
    );
  };
  for (const [index, line] of lines.entries()) {
    if (fenced[index] === true) continue;
    if (line.startsWith('### ')) {
      flush();
      heading = line.slice(4).trim();
      body = [];
    } else if (line.startsWith('#')) {
      // Any other heading ends the section; the H1 and the H2 groups carry no
      // id, so their text is simply not a key here.
      flush();
      heading = undefined;
      body = [];
    } else if (heading !== undefined) {
      body.push(line);
    }
  }
  flush();
  return sections;
}

/** Lists the ids one side of a set comparison is missing, for a refusal message. */
function missingIn(have: ReadonlyMap<string, unknown>, want: readonly string[]): readonly string[] {
  return want.filter((id) => !have.has(id));
}

/**
 * The catalog: one entry per id, sorted by id, from the three sources.
 *
 * @param sources - The ids, the finding table and the skill sections
 * @returns The entries, sorted by id
 * @throws Naming the id, when the three sources disagree on the id set, a
 *   table severity disagrees with the id letter, or a section has no repair
 *   sentence
 * @since 0.14.0
 */
export function buildCatalog(sources: CatalogSources): readonly CatalogEntry[] {
  const ids = [...new Set(sources.ids)].sort();
  const problems: string[] = [];
  for (const id of missingIn(sources.table, ids))
    problems.push(`${CLI_DOC}: no finding table row for \`${id}\``);
  for (const id of [...sources.table.keys()].filter((id) => !ids.includes(id)))
    problems.push(`${CLI_DOC}: finding table row \`${id}\` is not a FINDING_IDS value`);
  for (const id of missingIn(sources.sections, ids))
    problems.push(`${SKILL_MD}: no \`### ${id}\` section`);
  for (const id of [...sources.sections.keys()].filter((id) => !ids.includes(id)))
    problems.push(`${SKILL_MD}: section \`${id}\` is not a FINDING_IDS value`);
  const entries: CatalogEntry[] = [];
  for (const id of ids) {
    const row = sources.table.get(id);
    if (row === undefined) continue;
    const expected = id.startsWith('setu.E') ? 'error' : 'warning';
    if (row.severity !== expected)
      problems.push(`${CLI_DOC}: \`${id}\` table severity "${row.severity}" is not "${expected}"`);
    const repair = firstSentence(sources.sections.get(id) ?? '');
    if (repair === '')
      problems.push(
        `${SKILL_MD}: \`${id}\` has no repair sentence (end its first sentence with a period)`,
      );
    entries.push({
      id,
      severity: row.severity,
      trigger: row.trigger,
      repair,
      docsUrl: findingDocsUrl(id),
    });
  }
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return entries;
}

/**
 * The committed catalog text: a bare JSON array, two-space indented, with one
 * trailing newline.
 *
 * @param entries - The entries from {@linkcode buildCatalog}
 * @returns The bytes to write
 * @since 0.14.0
 */
export function renderCatalog(entries: readonly CatalogEntry[]): string {
  return `${JSON.stringify(entries, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The per-id lines a stale committed file differs from the sources by: a
 * missing entry, an entry that is not in the sources, or a field that moved.
 *
 * @param committed - The committed catalog text, when it could be read
 * @param entries - The entries the sources build
 * @returns One line per difference, each naming its id; empty when the texts
 *   agree
 * @since 0.14.0
 */
export function catalogDiffs(
  committed: string,
  entries: readonly CatalogEntry[],
): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(committed) as unknown;
  } catch {
    return ['  the committed file is not valid JSON'];
  }
  if (!Array.isArray(parsed)) return ['  the committed file is not a JSON array'];
  const expected = new Map(entries.map((entry) => [entry.id, entry]));
  const committedIds = new Set<string>();
  const lines: string[] = [];
  for (const [index, item] of parsed.entries()) {
    if (!isRecord(item) || typeof item.id !== 'string') {
      lines.push(`  entry ${index} is not an object with an id`);
      continue;
    }
    committedIds.add(item.id);
    const want = expected.get(item.id);
    if (want === undefined) {
      lines.push(`  ${item.id}: not in the sources`);
      continue;
    }
    for (const field of ['severity', 'trigger', 'repair', 'docsUrl'] as const) {
      if (item[field] !== want[field])
        lines.push(
          `  ${item.id}: ${field} ${JSON.stringify(item[field])} → ${JSON.stringify(want[field])}`,
        );
    }
  }
  for (const entry of entries)
    if (!committedIds.has(entry.id)) lines.push(`  ${entry.id}: missing from the committed file`);
  return lines;
}

/**
 * Runs the executable path: builds the catalog from the committed sources and
 * writes it, or with `--check` compares it against the committed file and
 * exits 1 with a per-id diff when they differ. Refusals name the id and never
 * write.
 *
 * @param argv - The command-line arguments after the script name
 * @param root - The repository root the committed paths resolve from
 * @param log - The progress channel
 * @param err - The refusal channel
 * @returns The process exit code: 0 written or up to date, 1 refused or
 *   stale, 2 a usage error
 * @since 0.14.0
 */
export async function runFindingCatalogMain(
  argv: readonly string[] = process.argv.slice(2),
  root: string = repoRoot(),
  log: (line: string) => void = console.log,
  err: (line: string) => void = console.error,
): Promise<number> {
  if (argv.some((flag) => flag !== '--check')) {
    err('usage: node scripts/generate-finding-catalog.ts [--check]');
    return 2;
  }
  let entries: readonly CatalogEntry[];
  try {
    const [table, sections] = await Promise.all([
      readFile(join(root, CLI_DOC), 'utf8'),
      readFile(join(root, SKILL_MD), 'utf8'),
    ]);
    entries = buildCatalog({
      ids: collectFindingIds(FINDING_IDS),
      table: parseFindingTable(table),
      sections: parseSkillSections(sections),
    });
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const rendered = renderCatalog(entries);
  if (argv.includes('--check')) {
    const committed = await readFile(join(root, CATALOG_JSON), 'utf8').catch(() => null);
    if (committed === null) {
      err(`${CATALOG_JSON} does not exist; run \`pnpm run generate:finding-catalog\``);
      return 1;
    }
    if (committed === rendered) {
      log(`${CATALOG_JSON} is up to date (${entries.length} ids)`);
      return 0;
    }
    err(`${CATALOG_JSON} is stale; run \`pnpm run generate:finding-catalog\``);
    for (const line of catalogDiffs(committed, entries)) err(line);
    return 1;
  }
  await writeFile(join(root, CATALOG_JSON), rendered);
  log(`wrote ${CATALOG_JSON} (${entries.length} ids)`);
  return 0;
}

if (import.meta.main) process.exitCode = await runFindingCatalogMain();
