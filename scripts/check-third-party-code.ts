/* eslint-disable no-console -- a gate must print actionable findings. */
/**
 * @module
 *
 * Fails when a file in a published package's directory carries copyright or
 * licence text that has not been approved.
 *
 * Code copied from another repository usually arrives with its header: a
 * `Copyright (c)` line, an `SPDX-License-Identifier` tag, a `@license` comment,
 * or the opening words of a licence. Every one of those is a promise this
 * project must keep — the notice shipped with the code, and no copyleft code in
 * an MIT package. This gate finds them in every git-tracked file under a
 * directory in `PUBLISHED_PACKAGES`, except the package's top-level `test/`
 * folder and its own `LICENSE`, and refuses any that
 * {@linkcode APPROVED_THIRD_PARTY} does not list. Unshipped files such as
 * `tsconfig.json` are scanned too, and so is this project's own copyright line:
 * the package's `LICENSE` is the one place that belongs.
 *
 * What it cannot see is code copied with its header removed, or some notices:
 * one written as an HTML entity (`&copy;`) or a string escape, or one with no
 * year such as `copyright Example` in lowercase or a comment such as `// (C) Example`.
 * A UTF-16 file without a byte-order mark is read as binary and skipped.
 * Only comparing the source against other projects' code finds those.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { run as runProcess } from './lib/run.ts';
import { PUBLISHED_PACKAGES } from './release-packages.ts';

/** A marker that a file carries another project's copyright or licence text. */
export interface ThirdPartyMarker {
  /** A short name printed in the finding. */
  readonly name: string;
  /** Tested against each line on its own. */
  readonly pattern?: RegExp;
  /**
   * A phrase matched word by word across the whole file, ignoring comment
   * syntax, line breaks and punctuation other than a sentence end, so a header
   * wrapped in any comment style is found.
   */
  readonly words?: string;
  /** Match {@linkcode words} only as written or in capitals: a licence's name, not prose. */
  readonly properNoun?: true;
}

/** Names of known copyleft or source-available licences. */
export const LICENCE_NAMES: readonly string[] = [
  'GNU General Public License',
  'GNU Affero General Public License',
  'GNU Lesser General Public License',
  'GNU Library General Public License',
  'Mozilla Public License',
  'Eclipse Public License',
  'Common Development and Distribution License',
  'European Union Public Licence',
  'European Union Public License',
  'Creative Commons Attribution-ShareAlike',
  'Server Side Public License',
  'Open Software License',
  'GPL',
  'LGPL',
  'AGPL',
  'MPL',
  'EUPL',
  'CDDL',
  'SSPL',
  'EPL',
  'Business Source License',
  'BUSL',
];

/** One marker per name in {@linkcode LICENCE_NAMES}. */
const LICENCE_NAME_MARKERS: readonly ThirdPartyMarker[] = LICENCE_NAMES.map((words) =>
  // "Open Software License" also reads as ordinary English, and a short id is a
  // licence only in capitals, so those must be written as names; the long
  // names cannot occur as prose.
  words === 'Open Software License' || !words.includes(' ')
    ? { name: 'non-permissive licence', words, properNoun: true as const }
    : { name: 'non-permissive licence', words },
);

/** The markers the gate looks for; each one is tested in the gate's own suite. */
export const THIRD_PARTY_MARKERS: readonly ThirdPartyMarker[] = [
  { name: 'copyright notice', pattern: /\bcopyright\b\s*(?:\(c\)|©|\d{4})/i },
  { name: 'copyright notice', pattern: /(?:\(c\)|©)\s*\d{4}/i },
  { name: 'copyright notice', pattern: /^\s*\/\*!.*(?:\(c\)|©)/i },
  // "Copyright" written as a name, in capitals, or as a JSDoc tag, and the ©
  // sign, are a notice wherever they stand; lowercase "copyright" is not.
  { name: 'copyright notice', pattern: /\bCopyright\b|\bCOPYRIGHT\b|@copyright\b|©/ },
  { name: 'copyright notice', pattern: /SPDX-(?:File|Snippet)CopyrightText\s*:/i },
  { name: 'SPDX licence tag', pattern: /SPDX-License-Identifier\s*:/i },
  { name: 'licence comment tag', pattern: /@license\b/i },
  { name: 'licence grant', words: 'licensed under the' },
  { name: 'licence grant', words: 'permission is hereby granted, free of charge' },
  { name: 'licence grant', words: 'redistribution and use in source and binary forms' },
  { name: 'licence grant', words: 'permission to use, copy, modify, and distribute' },
  { name: 'licence grant', words: 'permission to use, copy, modify, and/or distribute' },
  { name: 'reserved rights', words: 'all rights reserved' },
  ...LICENCE_NAME_MARKERS,
];

/**
 * The SPDX ids an approval may name: permissive licences whose terms an MIT
 * package can meet by keeping the notice. Anything else, a compound expression
 * included, is refused.
 */
export const PERMISSIVE_LICENCES: readonly string[] = [
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MIT-0',
  'Unlicense',
  'Zlib',
];

/** One approved file that carries another project's code. */
export interface ApprovedThirdParty {
  /** Repository-relative path of the file. */
  readonly path: string;
  /** Where the code came from: a repository or file URL. */
  readonly source: string;
  /** The SPDX id of the licence the code is used under. */
  readonly licence: string;
  /**
   * Copyleft licence names the file may mention, written as in
   * {@linkcode LICENCE_NAMES}, and `@license` values other than the approved
   * or a permissive licence, written exactly: for a file that refers to another
   * licence without being under it, or whose notice names a product. Any other
   * such name or value in an approved file is refused.
   */
  readonly mentions?: readonly string[];
}

/**
 * Files approved to carry another project's code. An entry needs the code's
 * source, a licence from {@linkcode PERMISSIVE_LICENCES}, an
 * `SPDX-License-Identifier` tag in the file naming exactly that licence, every
 * copyleft licence name and every other `@license` value the file contains
 * listed in `mentions`, and a line in `THIRD_PARTY_NOTICES.md` at the repository
 * root that is `` - `<path>` ``, alone or followed by whitespace (see
 * {@linkcode creditsPath}); that file may not contain `<`, so write an email
 * without angle brackets and links as `[text](url)` (see {@linkcode hasHtml}). Keeping the
 * original notice in the file is the reviewer's to check; the gate does not.
 */
export const APPROVED_THIRD_PARTY: readonly ApprovedThirdParty[] = [];

/** One line that carries a marker in a file no approval covers. */
export interface ThirdPartyFinding {
  readonly path: string;
  readonly line: number;
  readonly marker: string;
  readonly text: string;
}

/** The outcome of one scan. */
export interface ThirdPartyResult {
  readonly findings: readonly ThirdPartyFinding[];
  /** Approval entries that cannot stand, each as a sentence. */
  readonly invalidApprovals: readonly string[];
  readonly scanned: number;
}

/**
 * Whether a tracked file belongs to the scan: inside a published package, not
 * under its top-level `test/` folder, and not the package's own licence file.
 *
 * @param path - Repository-relative path
 * @param packages - Published package directories
 * @returns `true` when the file ships, or may ship, with the package
 */
export function isScanned(path: string, packages: readonly string[]): boolean {
  const owner = packages.find((dir) => path.startsWith(`${dir}/`));
  if (owner === undefined) return false;
  const inside = path.slice(owner.length + 1);
  return inside !== 'LICENSE' && !inside.startsWith('test/');
}

/** A file's words in order, with a way back from an offset to its line. */
export interface LicenceWords {
  /** Every run of letters and digits, and each sentence break as `.`, each followed by one space. */
  readonly text: string;
  /** The zero-based line an offset in {@linkcode text} came from. */
  readonly lineOf: (offset: number) => number;
}

/**
 * Reduces lines to their words, so a phrase reads the same whatever comment
 * syntax, punctuation or line break sits between its words. A sentence end (a
 * `.`, `!` or `?` before whitespace) and a blank line become a `.` token that no
 * phrase can match across. Lines of code join too: a rare false match is
 * reworded, while a narrower join would let real headers through.
 *
 * @param lines - The file's lines
 * @returns The words and an offset-to-line lookup
 */
export function licenceWords(lines: readonly string[]): LicenceWords {
  const starts: number[] = [];
  let text = '';
  for (const line of lines) {
    starts.push(text.length);
    if (line.trim() === '') text += '. ';
    for (const token of line.match(/[A-Za-z0-9]+|[.!?](?=\s|$)/g) ?? []) {
      text += /^[.!?]$/.test(token) ? '. ' : `${token} `;
    }
  }
  return {
    text,
    lineOf: (offset) => {
      let line = 0;
      while (line + 1 < starts.length && starts[line + 1]! <= offset) line++;
      return line;
    },
  };
}

/**
 * Where a word-sequence marker first occurs in a file's words.
 *
 * @param marker - A marker with {@linkcode ThirdPartyMarker.words}
 * @param words - The file's words
 * @returns The offset of the match, or `-1`
 */
function wordsOffset(marker: ThirdPartyMarker, words: string): number {
  const phrase = (marker.words ?? '').match(/[A-Za-z0-9]+/g)!.join(' ');
  // A short id may carry its version: GPLv3, LGPLv2, GPL3.
  const version = phrase.includes(' ') ? '' : '(?:[vV]?\\d+)?';
  const forms = marker.properNoun === true ? [phrase, phrase.toUpperCase()] : [phrase];
  const flags = marker.properNoun === true ? '' : 'i';
  const offsets = forms
    .map((form) => new RegExp(`(?:^| )${form}${version} `, flags).exec(words))
    .filter((match) => match !== null)
    .map((match) => match.index + (match[0].startsWith(' ') ? 1 : 0));
  return offsets.length === 0 ? -1 : Math.min(...offsets);
}

/**
 * Every marker in one file's text.
 *
 * @param path - Repository-relative path, for the findings
 * @param text - The file's contents
 * @returns One finding per line that matched, naming the first marker it hit
 */
export function findMarkers(path: string, text: string): ThirdPartyFinding[] {
  const lines = text.split(/\r?\n/);
  const found = new Map<number, string>();
  for (const [index, line] of lines.entries()) {
    const marker = THIRD_PARTY_MARKERS.find((candidate) => candidate.pattern?.test(line) === true);
    if (marker !== undefined) found.set(index, marker.name);
  }
  const words = licenceWords(lines);
  for (const marker of THIRD_PARTY_MARKERS) {
    if (marker.words === undefined) continue;
    const offset = wordsOffset(marker, words.text);
    if (offset < 0) continue;
    const index = words.lineOf(offset);
    if (!found.has(index)) found.set(index, marker.name);
  }
  return [...found.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, marker]) => ({ path, line: index + 1, marker, text: lines[index]!.trim() }));
}

/** Injectable I/O, so the scan is tested without a repository. */
export interface ScanDeps {
  /** Every git-tracked path, repository-relative. */
  readonly listFiles: () => Promise<readonly string[]>;
  /** A file's text, or `null` for a binary file. */
  readonly readText: (path: string) => Promise<string | null>;
  readonly packages: readonly string[];
  readonly approved: readonly ApprovedThirdParty[];
  /** `THIRD_PARTY_NOTICES.md`, or `null` when the file does not exist. */
  readonly readNotices: () => Promise<string | null>;
}

/**
 * Scans every published file and checks each approval.
 *
 * @param deps - File listing, reading and the approval list
 * @returns The unapproved findings, the approvals that cannot stand, and the file count
 */
export async function scanThirdPartyCode(deps: ScanDeps): Promise<ThirdPartyResult> {
  const files = (await deps.listFiles()).filter((path) => isScanned(path, deps.packages));
  const approvedPaths = new Set(deps.approved.map((entry) => entry.path));
  const matched = new Map<string, string>();
  const findings: ThirdPartyFinding[] = [];
  for (const path of files) {
    const text = await deps.readText(path);
    if (text === null) continue;
    const hits = findMarkers(path, text);
    if (hits.length === 0) continue;
    if (approvedPaths.has(path)) matched.set(path, text);
    else findings.push(...hits);
  }
  const invalidApprovals: string[] = [];
  const notices = deps.approved.length === 0 ? '' : ((await deps.readNotices()) ?? '');
  const noticesHaveHtml = hasHtml(notices);
  if (noticesHaveHtml) {
    invalidApprovals.push(
      'THIRD_PARTY_NOTICES.md contains <, which could start HTML that hides a credit; ' +
        'remove it, and write links as [text](url)',
    );
  }
  for (const entry of deps.approved) {
    const text = matched.get(entry.path);
    const textProblem =
      text === undefined
        ? null
        : (approvalTextProblem(entry, text) ?? mentionsProblem(entry, text));
    if (!PERMISSIVE_LICENCES.includes(entry.licence)) {
      invalidApprovals.push(
        `${entry.path}: ${entry.licence} is not one of the permissive licences an MIT package ` +
          `can carry (${PERMISSIVE_LICENCES.join(', ')})`,
      );
    } else if (!isHttpsUrl(entry.source)) {
      invalidApprovals.push(`${entry.path}: the source must be an https URL`);
    } else if (text === undefined) {
      invalidApprovals.push(
        `${entry.path}: approved, but the file is not scanned or no longer carries a notice; remove the entry`,
      );
    } else if (textProblem !== null) {
      invalidApprovals.push(`${entry.path}: ${textProblem}`);
    } else if (!noticesHaveHtml && !creditsPath(notices, entry.path)) {
      invalidApprovals.push(
        `${entry.path}: approved, but THIRD_PARTY_NOTICES.md does not credit it; ` +
          'add a line that is - `<path>`, alone or followed by whitespace and more text',
      );
    }
  }
  return { findings, invalidApprovals, scanned: files.length };
}

/**
 * Every SPDX tag in a file: the value after each `SPDX-License-Identifier:` on
 * a line, up to the next tag on that line, as {@linkcode tagValues} reads it.
 *
 * @param text - The file's contents
 * @returns Each tag's value, in file order
 */
export function spdxTags(text: string): string[] {
  return tagValues(text, /SPDX-License-Identifier\s*:/gi);
}

/**
 * The value after each match of a tag on each line, up to the next tag on that
 * line. A closing `*` + `/` (any number of asterisks) or `-->` is dropped only
 * when it is the last thing in the value; the gate does not model comments, so
 * any other text after the tag on its line stays in the value. A value that
 * still holds a closer is refused until the text after it is moved off the
 * line; other trailing text is compared as part of the value. Code before the
 * tag is not read.
 *
 * @param text - The file's contents
 * @param tag - A global, case-insensitive pattern for the tag
 * @returns Each value, trimmed, in file order
 */
function tagValues(text: string, tag: RegExp): string[] {
  const values: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const matches = [...line.matchAll(tag)];
    for (const [index, match] of matches.entries()) {
      const value = line
        .slice(match.index + match[0].length, matches[index + 1]?.index)
        .trim()
        .replace(/(?:\*+\/|-->)$/, '');
      values.push(value.trim());
    }
  }
  return values;
}

/**
 * The `@license` values in an approved file that are neither its approved
 * licence nor a permissive id. Any other non-empty value, a product name or a
 * compound expression included, needs a mention: the gate cannot tell what an
 * unreadable value declares, so it does not guess.
 *
 * @param entry - The approval
 * @param text - The approved file's contents
 * @returns Each such value, in file order
 */
function otherLicenceValues(entry: ApprovedThirdParty, text: string): string[] {
  return tagValues(text, /@license\b/gi).filter(
    (value) => value !== '' && value !== entry.licence && !PERMISSIVE_LICENCES.includes(value),
  );
}

/**
 * Whether a tag's value runs on past a comment closer, so text other than the
 * licence shares the tag's line.
 *
 * @param value - A tag's value
 * @returns `true` when a closer is followed by more text
 */
function followedByText(value: string): boolean {
  return /\*+\/|-->/.test(value);
}

/**
 * The refusal for a tag whose line carries more text after its comment.
 *
 * @param kind - The tag
 * @param value - Its value, closer and following text included
 * @returns The problem as a sentence
 */
function crowdedTagProblem(kind: 'SPDX' | '@license', value: string): string {
  return (
    `the ${kind} tag "${value}" shares its line with text after the comment; put the tag ` +
    'on a line of its own, ending the line or its comment'
  );
}

/**
 * Why an approved file's SPDX tags do not declare its approved licence, if they
 * do not. The SPDX tag is the one exact statement of a file's licence, so an
 * approved file must carry one and every tag must name the approval's licence.
 * A `@license` comment is not compared: by convention it marks a notice to
 * keep, and its value is often not a licence id.
 *
 * @param entry - The approval
 * @param text - The approved file's contents
 * @returns The problem as a sentence, or `null` when the tags agree
 */
export function approvalTextProblem(entry: ApprovedThirdParty, text: string): string | null {
  const tags = spdxTags(text);
  if (tags.length === 0) {
    return `the file has no SPDX-License-Identifier tag; add one naming ${entry.licence}`;
  }
  const crowded = tags.find(followedByText);
  if (crowded !== undefined) return crowdedTagProblem('SPDX', crowded);
  const other = tags.find((tag) => tag !== entry.licence);
  return other === undefined
    ? null
    : `the file's SPDX tag says ${other}, but the approval says ${entry.licence}`;
}

/**
 * Why an approved file's copyleft licence names and its approval's `mentions`
 * disagree, if they do: a name the file contains must be listed, and a listed
 * name must still occur.
 *
 * @param entry - The approval
 * @param text - The approved file's contents
 * @returns The problem as a sentence, or `null` when they agree
 */
export function mentionsProblem(entry: ApprovedThirdParty, text: string): string | null {
  const words = licenceWords(text.split(/\r?\n/));
  const mentions = entry.mentions ?? [];
  for (const marker of LICENCE_NAME_MARKERS) {
    const offset = wordsOffset(marker, words.text);
    if (offset >= 0 && !mentions.includes(marker.words!)) {
      return (
        `line ${words.lineOf(offset) + 1} names the ${marker.words!}; list it in the approval's ` +
        'mentions if the file only refers to it, or do not approve the file'
      );
    }
  }
  const ids = otherLicenceValues(entry, text);
  const crowded = ids.find(followedByText);
  if (crowded !== undefined) return crowdedTagProblem('@license', crowded);
  const id = ids.find((value) => !mentions.includes(value));
  if (id !== undefined) {
    return (
      `a @license comment says ${id}; list it in the approval's mentions if the file only ` +
      'refers to it, or do not approve the file'
    );
  }
  const missing = mentions.find(
    (name) =>
      !ids.includes(name) &&
      !LICENCE_NAME_MARKERS.some(
        (marker) => marker.words === name && wordsOffset(marker, words.text) >= 0,
      ),
  );
  return missing === undefined
    ? null
    : `the approval mentions ${missing}, which the file does not name; remove it`;
}

/**
 * Whether the notices file credits a path: a line that is a hyphen, a space and
 * the exact path in single backticks, alone or followed by whitespace. A
 * notices file holding HTML credits nothing (see {@linkcode hasHtml}).
 *
 * @param notices - `THIRD_PARTY_NOTICES.md`
 * @param path - Repository-relative path
 * @returns `true` when such a line names exactly the path
 */
export function creditsPath(notices: string, path: string): boolean {
  if (hasHtml(notices)) return false;
  const credit = `- \`${path}\``;
  return notices
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .some(
      (line) =>
        line === credit || (line.startsWith(credit) && /\s/.test(line[credit.length] ?? '')),
    );
}

/**
 * Whether the notices file could hold HTML: any `<` at all. Markdown HTML, a
 * comment included, always starts with `<`, and HTML can hide a credit, so the
 * gate refuses the character rather than guess what renders.
 *
 * @param notices - `THIRD_PARTY_NOTICES.md`
 * @returns `true` when the file contains `<`
 */
export function hasHtml(notices: string): boolean {
  return notices.includes('<');
}

/**
 * Whether an approval's source is an https URL with a host.
 *
 * @param source - The approval's source
 * @returns `true` for a parseable `https:` URL with a hostname
 */
export function isHttpsUrl(source: string): boolean {
  try {
    const url = new URL(source);
    return url.protocol === 'https:' && url.hostname !== '' && /^https:\/\/[^/\s]/.test(source);
  } catch {
    return false;
  }
}

/** Process seams for {@linkcode main}. */
export interface MainDeps extends ScanDeps {
  readonly log: (line: string) => void;
  readonly error: (line: string) => void;
}

/**
 * Runs the scan and reports it.
 *
 * @param deps - Scan inputs and output streams
 * @returns The process exit code: 0 when clean, 1 otherwise
 */
export async function main(deps: MainDeps): Promise<number> {
  const result = await scanThirdPartyCode(deps);
  if (result.scanned === 0) {
    deps.error('third-party code check scanned no files: no published package file was found.');
    return 1;
  }
  if (result.findings.length === 0 && result.invalidApprovals.length === 0) {
    deps.log(
      `third-party code check passed: ${result.scanned} published file(s) scanned, ` +
        `${deps.approved.length} approved third-party file(s).`,
    );
    return 0;
  }
  for (const finding of result.findings) {
    deps.error(`${finding.path}:${finding.line}: ${finding.marker}: ${finding.text}`);
  }
  for (const problem of result.invalidApprovals) deps.error(problem);
  if (result.findings.length > 0) {
    deps.error(
      "\nThese lines look like another project's copyright or licence text. Either rewrite " +
        'the code in your own words, or keep the original notice, add the file to ' +
        'APPROVED_THIRD_PARTY in scripts/check-third-party-code.ts with its source and SPDX ' +
        'licence, give the file an SPDX-License-Identifier tag naming that licence, and add a line that is - `<path>`, alone or followed by whitespace, to THIRD_PARTY_NOTICES.md at the repository root, a file that may not contain < (create the ' +
        'file if it does not exist). Only permissive licences can be approved, and a ' +
        'copyleft licence name the approved file mentions (a long name, or a short id such as ' +
        'GPL or MPL), and any @license value other than the approved or a permissive licence, ' +
        "must be listed in the approval's mentions. A tag followed on its line by text after a comment closer is refused.",
    );
  }
  return 1;
}

/**
 * Reads a file as text: UTF-16 when it starts with a byte-order mark, UTF-8
 * otherwise, and a file whose text still holds a NUL byte as binary.
 *
 * @param path - Repository-relative path
 * @returns The text, or `null` for a binary file
 */
export async function readTextFile(path: string): Promise<string | null> {
  const bytes = await readFile(path);
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8';
  const text = new TextDecoder(encoding).decode(bytes);
  return text.includes('\u0000') ? null : text;
}

/**
 * Every git-tracked path.
 *
 * @param cwd - The repository to list; the current directory by default
 * @returns Repository-relative paths from `git ls-files`
 */
export async function trackedFiles(cwd = '.'): Promise<readonly string[]> {
  const result = await runProcess('git', ['ls-files', '-z'], { cwd });
  if (result.code !== 0) throw new Error(`git ls-files failed: ${result.stderr}`);
  return result.stdout.split('\u0000').filter((path) => path !== '');
}

/**
 * The repository's top-level directory, so the gate scans the same files from
 * any subfolder.
 *
 * @param cwd - Where to ask git; the current directory by default
 * @returns The absolute path of the working tree's root
 */
export async function repositoryRoot(cwd = '.'): Promise<string> {
  const result = await runProcess('git', ['rev-parse', '--show-toplevel'], { cwd });
  if (result.code !== 0) throw new Error(`git rev-parse failed: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * The production wiring, as a value so it can be asserted.
 *
 * @param root - The repository root every path is read against
 * @returns The dependencies `main` runs with outside tests
 */
export function productionDeps(root: string): MainDeps {
  return {
    listFiles: () => trackedFiles(root),
    readText: (path) => readTextFile(join(root, path)),
    packages: PUBLISHED_PACKAGES,
    approved: APPROVED_THIRD_PARTY,
    readNotices: async () => {
      try {
        return await readFile(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
      } catch {
        return null;
      }
    },
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  };
}

if (import.meta.main) {
  await (async () => {
    process.exitCode = await main(productionDeps(await repositoryRoot()));
    return;
  })();
}
