/**
 * @module
 *
 * Writes the `## Exports` table into every published package README.
 *
 * Run with `pnpm run docs:exports`. The tables are DERIVED from each package's
 * own barrel through one TypeScript compiler program, so they cannot be wrong by
 * hand; `pnpm run check:docs` fails when a barrel changes and the table does
 * not follow.
 *
 * A rewrite replaces ONLY the section's own lines — the heading, the table(s)
 * and the generated note. Where the section ends is ONE definition
 * shared with the gate's reader (`exportsSectionEnd` in
 * `scripts/package-exports.ts`): the section ends after
 * the generated note's paragraph, so the developer's prose after it —
 * including a `###` subsection or a table — is neither deleted by the writer
 * nor read as claimed exports by the reader. The old rule — replace everything
 * up to the next `##` heading — deleted `packages/websocket-plugin/README.md`'s
 * paragraph.
 */

import { readFile, writeFile } from 'node:fs/promises';
import * as prettier from 'prettier';

/* eslint-disable no-console */
import { PUBLISHED_PACKAGES } from './release-packages.ts';
import {
  collectPackageExports,
  EXPORTS_HEADING,
  exportsSectionEnd,
  renderExportsTable,
} from './package-export-collection.ts';

/**
 * Rewrites one README's `## Exports` section: replaces the section's own lines
 * with `section`, and keeps everything after them byte for byte — the prose a
 * README carries after its table, including a `###` subsection or a table
 * (the section's end is the shared {@linkcode exportsSectionEnd}). A README with no section yet gains one, inserted
 * before the trailing `## Full API` pointer when there is one.
 *
 * @param readme - The README contents
 * @param section - The rendered section ({@linkcode renderExportsTable}'s output)
 * @returns The README with the exports section rewritten
 */
export function rewriteExportsSection(readme: string, section: string): string {
  const existing = readme.indexOf(`\n${EXPORTS_HEADING}\n`);
  if (existing !== -1) {
    // Replace the section's OWN lines only — never the prose after them.
    const end = exportsSectionEnd(readme, existing + 1);
    return `${readme.slice(0, existing + 1)}${section}\n\n${readme.slice(end)}`;
  }
  // Insert before the trailing "Full API" pointer when there is one, so the
  // README reads: what you get, then where the details live.
  const fullApi = readme.indexOf('\n## Full API\n');
  return fullApi === -1
    ? `${readme.trimEnd()}\n\n${section}\n`
    : `${readme.slice(0, fullApi + 1)}${section}\n\n${readme.slice(fullApi + 1)}`;
}

async function main(): Promise<void> {
  const groupsByPackage = await collectPackageExports(PUBLISHED_PACKAGES);

  let written = 0;
  for (const pkgPath of PUBLISHED_PACKAGES) {
    const groups = groupsByPackage.get(pkgPath);
    if (groups === undefined || groups.length === 0) {
      console.error(`No exports resolved for ${pkgPath}`);
      process.exitCode = 1;
      return;
    }

    const readmePath = `${pkgPath}/README.md`;
    const before = await readFile(readmePath, 'utf8');
    const section = renderExportsTable(groups);

    const after = await prettier.format(rewriteExportsSection(before, section), {
      ...(await prettier.resolveConfig(readmePath)),
      filepath: readmePath,
    });
    if (after !== before) {
      await writeFile(readmePath, after);
      written++;
    }
  }

  console.log(
    `Exports tables written: ${written} of ${PUBLISHED_PACKAGES.length} package READMEs.`,
  );
}
if (import.meta.main) await main();
