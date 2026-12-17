/**
 * The CLI guide is one overview page and a topic page per area. A test that pins
 * a guide claim reads them as one document, so a claim keeps its check whichever
 * page holds it.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';

/** Every page of the CLI guide, overview first, relative to the repository root. */
export const CLI_GUIDE_PAGES: readonly string[] = [
  'docs/cli.md',
  'docs/cli-scaffolding.md',
  'docs/cli-generate.md',
  'docs/cli-add.md',
  'docs/cli-workspaces.md',
  'docs/cli-check.md',
  'docs/cli-build.md',
  'docs/cli-agents.md',
];

/** The name tests use for the whole guide in place of one page. */
export const CLI_GUIDE = 'docs/cli*.md';

const ROOT = new URL('../../../../', import.meta.url);

/**
 * Reads every page of the CLI guide, joined by blank lines.
 *
 * @returns The guide's text, overview first
 */
export async function readCliGuide(): Promise<string> {
  const pages = await Promise.all(
    CLI_GUIDE_PAGES.map((page) => readFile(new URL(page, ROOT), 'utf8')),
  );
  return pages.join('\n\n');
}

/**
 * Reads one repository document, or the whole CLI guide for {@linkcode CLI_GUIDE}.
 *
 * @param path - A repository-relative path, or {@linkcode CLI_GUIDE}
 * @returns The document's text
 */
export async function readRepoDocument(path: string): Promise<string> {
  return path === CLI_GUIDE ? await readCliGuide() : await readFile(new URL(path, ROOT), 'utf8');
}
