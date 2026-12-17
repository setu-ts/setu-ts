/**
 * Follows the `Repair:` pointer a real `setu check` run printed to the file on
 * disk, so a test proves the path and its anchor open the finding's section.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect } from 'vitest';

/**
 * The GitHub-style slug of a Markdown heading's text: lowercased, characters
 * other than letters, digits, spaces, `_` and `-` dropped, spaces as `-`.
 * Written out here rather than imported, so the CLI's own anchor function is
 * checked against an independent spelling.
 */
function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replaceAll(' ', '-');
}

/**
 * Asserts the first `Repair:` line in a run's output (bare, or after a member's
 * `<name>: ` prefix) names a file that exists
 * relative to `projectDir`, and that the file holds a `### <id>` heading whose
 * slug equals the pointer's anchor.
 *
 * @param output - What the run printed
 * @param projectDir - The directory the path is relative to (the project, or the member)
 * @param id - The finding id the pointer belongs to
 * @returns The printed path, with its anchor
 */
export async function expectRepairResolves(
  output: string,
  projectDir: string,
  id: string,
): Promise<string> {
  // A workspace run prefixes each line with `<member>: `.
  const match = /^(?:[\w.-]+: )?\s+Repair: (\S+)$/m.exec(output);
  expect(match, output).not.toBeNull();
  const pointer = match?.[1] ?? '';
  const hash = pointer.indexOf('#');
  expect(hash, pointer).toBeGreaterThan(0);
  const file = resolve(projectDir, pointer.slice(0, hash));
  const anchor = pointer.slice(hash + 1);
  const text = await nodeFs.readFile(file, 'utf8');
  const headings = text
    .split('\n')
    .filter((entry) => entry.startsWith('### '))
    .map((entry) => entry.slice(4).trim());
  expect(headings).toContain(id);
  const matching = headings.filter((heading) => headingSlug(heading) === anchor);
  expect(matching, `${file}#${anchor}`).toEqual([id]);
  return pointer;
}
