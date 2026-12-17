/**
 * The agent-runs README's "Tables" section must describe the real schema.
 *
 * V13-31: the section holds the PostgreSQL DDL a reader provisions, copied
 * from the example the framework actually exercises
 * (`apps/durable-agent/schema.sql`). Without this check the copy is prose that
 * nothing pins: a column added to the store entities (the way `leaseVersion`
 * and the tool-timeout columns were) silently leaves the documented DDL, and a
 * reader provisions a table the store then refuses to serve. The four
 * `CREATE TABLE` statements are compared table by table, column names included,
 * so removing a column from either side fails too.
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const README = 'packages/agent-runs-plugin/README.md';
const SCHEMA = 'apps/durable-agent/schema.sql';

/** The four agent-run tables; the example's own app tables are out of scope. */
const TABLES = [
  'agent_runs',
  'agent_run_entries',
  'agent_run_chunks',
  'agent_run_approvals',
] as const;

/** Reads the one ```sql fence in a document (the DDL section's). */
function readSqlFence(markdown: string): string {
  const fences = [...markdown.matchAll(/^```sql\n([\s\S]*?)^```$/gm)].map((match) => match[1]);
  expect(fences.length).toBe(1);
  return fences[0] as string;
}

/**
 * The column names of one `CREATE TABLE`, in declared order. Each column
 * definition sits on its own line, so the leading word of a line is the name;
 * a line that no longer starts with an identifier fails loudly instead of
 * comparing two empty lists.
 */
function createTableColumns(sql: string, table: string): readonly string[] {
  const statement = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([^;]*?)\\);`).exec(sql);
  expect(statement, `no CREATE TABLE for ${table}`).not.toBeNull();
  const lines = (statement?.[1] ?? '').split('\n');
  const columns: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    expect(/^\w+(\s|$)/.test(trimmed), `unparsed column line in ${table}: ${trimmed}`).toBe(true);
    columns.push(trimmed.split(/\s+/)[0] as string);
  }
  return columns;
}

describe('agent-runs README Tables DDL matches apps/durable-agent/schema.sql (V13-31)', () => {
  it('carries one sql fence with all four tables and the same columns, table by table', async () => {
    const fence = readSqlFence(await readFile(README, 'utf8'));
    const schema = await readFile(SCHEMA, 'utf8');

    for (const table of TABLES) {
      const documented = createTableColumns(fence, table);
      expect(
        documented.length,
        `${table} has no parsed columns in the README fence`,
      ).toBeGreaterThan(0);
      expect(createTableColumns(schema, table)).toEqual(documented);
    }
  });

  it('fails when a column is removed from either side', async () => {
    const fence = readSqlFence(await readFile(README, 'utf8'));
    const schema = await readFile(SCHEMA, 'utf8');
    // Mutation control: dropping one documented column must break the equality,
    // so the check above cannot pass vacuously over an identical parse.
    const shorter = fence.replace(/^\s*error\s+text,\n/m, '');
    expect(shorter).not.toBe(fence);
    expect(createTableColumns(schema, 'agent_runs')).not.toEqual(
      createTableColumns(shorter, 'agent_runs'),
    );
  });
});
