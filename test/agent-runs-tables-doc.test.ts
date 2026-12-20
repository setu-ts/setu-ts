/**
 * The agent-runs README's "Tables" section must describe the real schema.
 *
 * V13-31: the section holds the PostgreSQL DDL a reader provisions, copied
 * from the example the framework actually exercises
 * (`apps/durable-agent/schema.sql`). Without this check the copy is prose that
 * nothing pins: a column added to the example's schema (the way `leaseVersion`
 * and the tool-timeout columns were) silently leaves the documented DDL. The
 * four `CREATE TABLE` statements are compared whole, table by table, with
 * whitespace normalized, so a changed type, constraint, default or key fails
 * as a removed column does. It pins the README to the example's schema, not
 * to the store entities.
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
 * One `CREATE TABLE` statement's body with whitespace collapsed, so the README's
 * formatting may differ from the schema file's while every word must match.
 */
function createTableBody(sql: string, table: string): string {
  const statement = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([^;]*?)\\);`).exec(sql);
  expect(statement, `no CREATE TABLE for ${table}`).not.toBeNull();
  return (statement?.[1] ?? '').replace(/\s+/g, ' ').trim();
}

describe('agent-runs README Tables DDL matches apps/durable-agent/schema.sql (V13-31)', () => {
  it('carries one sql fence with all four tables, each statement identical to the schema', async () => {
    const fence = readSqlFence(await readFile(README, 'utf8'));
    const schema = await readFile(SCHEMA, 'utf8');

    for (const table of TABLES) {
      const documented = createTableBody(fence, table);
      expect(documented, `${table} has an empty body in the README fence`).not.toBe('');
      expect(createTableBody(schema, table)).toBe(documented);
    }
  });

  it.each([
    ['a removed column', (sql: string) => sql.replace(/^\s*error\s+text,\n/m, '')],
    ['a changed type', (sql: string) => sql.replace(/^(\s*error\s+)text,/m, '$1varchar(64),')],
  ])('fails on %s', async (_label, mutate) => {
    const fence = readSqlFence(await readFile(README, 'utf8'));
    const schema = await readFile(SCHEMA, 'utf8');
    // Mutation control: a mutated fence must break the equality, so the check
    // above cannot pass vacuously.
    const mutated = mutate(fence);
    expect(mutated).not.toBe(fence);
    expect(createTableBody(schema, 'agent_runs')).not.toBe(createTableBody(mutated, 'agent_runs'));
  });
});
