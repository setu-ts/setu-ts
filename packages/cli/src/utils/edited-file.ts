/**
 * Tells a generated file the developer has edited from one that is still setu's own.
 *
 * The first line carries a checksum of the lines below it. While they match, the CLI may
 * regenerate the file; once they do not, the file is the developer's and stays as it is.
 * The checksum travels with the file, so a clone and a newer CLI read the same answer.
 *
 * @module
 */

import { createHash } from 'node:crypto';

const MARK = '# setu:generated ';

/** A Windows checkout changes the line ends of a file nobody edited. */
const withUnixLineEnds = (text: string): string => text.replaceAll('\r\n', '\n');

const checksum = (body: string): string =>
  createHash('sha256').update(body).digest('hex').slice(0, 16);

/**
 * Puts the checksum line above a generated file's contents.
 *
 * @param contents - The generated contents, in a format whose comments start with `#`
 * @returns The contents to write
 */
export function withEditMark(contents: string): string {
  const body =
    '# Edit this file and it is yours: setu then leaves it alone and prints what to add.\n' +
    `# Delete it and run \`setu sync\` to get setu's version back.\n${contents}`;
  return `${MARK}${checksum(body)}\n${body}`;
}

/**
 * Whether the file on disk is the developer's: its checksum line is missing or no longer matches.
 *
 * @param text - The file's current text
 * @returns `true` when the CLI must leave the file alone
 */
export function isEditedFile(text: string): boolean {
  const [first = '', ...rest] = withUnixLineEnds(text).split('\n');
  return !first.startsWith(MARK) || first.slice(MARK.length) !== checksum(rest.join('\n'));
}

/**
 * The generated lines an edited file does not have, comments left out.
 *
 * @param text - The file's current text
 * @param generated - What the CLI would have written
 * @returns The lines, in the generated order
 */
export function missingGeneratedLines(text: string, generated: string): readonly string[] {
  const present = new Set(text.split('\n').map((line) => line.trim()));
  return generated
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && !present.has(line));
}
