/**
 * The CLI guide is one overview page and a topic page per area. A test that pins
 * a guide claim reads them as one document, so a claim keeps its check whichever
 * page holds it.
 *
 * @module
 */
import { readdir, readFile } from 'node:fs/promises';

/** The name tests use for the whole guide in place of one page. */
export const CLI_GUIDE = 'docs/cli*.md';

const ROOT = new URL('../../../../', import.meta.url);

/**
 * Every page of the CLI guide, read from `docs/` rather than listed, so a page
 * added later is read too: `cli.md` first, then each `cli-<topic>.md` by name.
 *
 * @returns Repository-relative paths, overview first
 */
async function cliGuidePages(): Promise<readonly string[]> {
  const topics = (await readdir(new URL('docs/', ROOT)))
    .filter((name) => /^cli-[a-z0-9-]+\.md$/.test(name))
    .sort();
  return ['docs/cli.md', ...topics.map((name) => `docs/${name}`)];
}

/**
 * Reads every page of the CLI guide, joined by blank lines.
 *
 * @returns The guide's text, overview first
 */
async function readCliGuide(): Promise<string> {
  const pages = await Promise.all(
    (await cliGuidePages()).map((page) => readFile(new URL(page, ROOT), 'utf8')),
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
