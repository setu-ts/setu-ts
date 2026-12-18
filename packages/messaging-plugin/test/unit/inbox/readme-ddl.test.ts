import * as nodeFs from 'node:fs/promises';
/**
 * The documented inbox DDL is the DDL the real suites apply (M108 §3.14): ONE
 * copy of each schema exists, as a fixture in `database-plugin`, and the
 * README or one of its `docs/<package>-*.md` guide pages embeds it VERBATIM,
 * so a column renamed in the record cannot leave a template that no longer
 * matches what the bridge writes.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

const fixture = (name: string): Promise<string> =>
  nodeFs.readFile(
    new URL(`../../../../database-plugin/test/fixtures/${name}`, import.meta.url),
    'utf8',
  );

/**
 * A package's README together with its topic pages on the website
 * (`docs/<database|messaging>-*.md`), where the longer sections live.
 */
async function readme(pkg: string): Promise<string> {
  const docs = new URL('../../../../../docs/', import.meta.url);
  const prefix = `${pkg.replace(/-plugin$/, '')}-`;
  const pages = (await nodeFs.readdir(docs)).filter(
    (name) => name.startsWith(prefix) && name.endsWith('.md'),
  );
  const texts = await Promise.all([
    nodeFs.readFile(new URL(`../../../../${pkg}/README.md`, import.meta.url), 'utf8'),
    ...pages.map((name) => nodeFs.readFile(new URL(name, docs), 'utf8')),
  ]);
  return texts.join('\n\n');
}

/** The fenced SQL blocks of a Markdown document, trailing newline normalized. */
function sqlFences(markdown: string): string[] {
  return [...markdown.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!.trimEnd());
}

describe('README inbox DDL', () => {
  for (const file of ['inbox-postgres.sql', 'inbox-sqlite.sql']) {
    it(`the messaging-plugin README or its guide pages embed ${file} verbatim, as one fence`, async () => {
      expect(sqlFences(await readme('messaging-plugin'))).toContain(
        (await fixture(file)).trimEnd(),
      );
    });
  }

  it('the database-plugin README or its guide pages embed the PostgreSQL fixture verbatim', async () => {
    expect(sqlFences(await readme('database-plugin'))).toContain(
      (await fixture('inbox-postgres.sql')).trimEnd(),
    );
  });

  it('the two fixtures carry the same columns, and the record fields', async () => {
    const columns = (ddl: string) =>
      [...ddl.matchAll(/^\s{2}(\w+)\s/gm)].map((m) => m[1]!.replaceAll('_', '').toLowerCase());
    const postgres = columns(await fixture('inbox-postgres.sql'));
    expect(columns(await fixture('inbox-sqlite.sql'))).toEqual(postgres);
    expect(postgres).toEqual([
      'id',
      'kind',
      'consumer',
      'topic',
      'envelopeid',
      'status',
      'attempts',
      'updatedat',
      'lasterror',
      'envelope',
    ]);
  });
});
