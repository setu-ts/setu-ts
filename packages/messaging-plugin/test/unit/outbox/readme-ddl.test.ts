import * as nodeFs from 'node:fs/promises';
/**
 * The documented outbox DDL is the DDL the real suites apply (M107 §3.14).
 *
 * ONE copy of each schema exists, as a fixture in `database-plugin`: the
 * PostgreSQL file is applied by the real PostgreSQL suites and the SQLite/D1
 * file by the D1 test. This asserts the README or one of its
 * `docs/<package>-*.md` guide pages embeds those files VERBATIM, so a column
 * renamed in the record cannot leave a documented template that no longer
 * matches what the relay reads.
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

describe('README outbox DDL', () => {
  it('the messaging-plugin README or its guide pages embed the PostgreSQL fixture verbatim, as one fence', async () => {
    const ddl = (await fixture('outbox-postgres.sql')).trimEnd();
    expect(sqlFences(await readme('messaging-plugin'))).toContain(ddl);
  });

  it('the messaging-plugin README or its guide pages embed the SQLite/D1 fixture verbatim, as one fence', async () => {
    const ddl = (await fixture('outbox-sqlite.sql')).trimEnd();
    expect(sqlFences(await readme('messaging-plugin'))).toContain(ddl);
  });

  it('the database-plugin README or its guide pages embed the PostgreSQL fixture verbatim, as one fence', async () => {
    const ddl = (await fixture('outbox-postgres.sql')).trimEnd();
    expect(sqlFences(await readme('database-plugin'))).toContain(ddl);
  });

  it('the two fixtures carry the same columns (snake_case against field names)', async () => {
    const columns = (ddl: string) =>
      [...ddl.matchAll(/^\s{2}(\w+)\s/gm)].map((m) => m[1]!.replaceAll('_', '').toLowerCase());
    expect(columns(await fixture('outbox-sqlite.sql'))).toEqual(
      columns(await fixture('outbox-postgres.sql')),
    );
  });
});
