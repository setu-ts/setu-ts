/**
 * `setu add agent-runs` writes one example run, registers it below the database,
 * and gives Drizzle on PostgreSQL the tables the runs are stored in.
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { agentRunTablesFile } from '../../src/templates/agent-runs-module.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const CALL = 'AgentRunsPlugin(agentRuns())';
const TABLES = 'src/database/agent-run-tables.ts';
const SCHEMA = 'src/database/schema.ts';
const EXPORT_LINE = "export * from './agent-run-tables.ts';\n";

/** A scaffolded project and a runner inside it. */
async function project(...options: readonly string[]) {
  const fs = createFakeFs();
  const out: string[] = [];
  const err: string[] = [];
  const run = (argv: readonly string[], cwd = '/work/svc') => {
    out.length = 0;
    err.length = 0;
    return runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    });
  };
  expect(await run(['new', 'svc', '--yes', ...options], '/work'), err.join('\n')).toBe(0);
  return {
    out,
    err,
    run,
    has: async (path: string) =>
      await fs.stat(`/work/svc/${path}`).then(
        () => true,
        () => false,
      ),
    read: (path: string) => fs.read(`/work/svc/${path}`),
    write: (path: string, text: string) =>
      fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text)),
  };
}

describe('setu add agent-runs', () => {
  it.each([
    [undefined, 'node'],
    ['rest', 'bun'],
    ['full-stack', 'node'],
    ['full-stack', 'deno'],
  ])('writes nothing in a %s project on %s without a database', async (template, runtime) => {
    const h = await project(...(template ? ['--template', template] : []), '--runtime', runtime);
    const manifest = runtime === 'deno' ? 'deno.json' : 'package.json';
    const before = h.read(manifest);
    expect(await h.run(['add', 'agent-runs'])).toBe(1);
    expect(h.err.join('\n')).toContain('run setu add database first');
    expect(h.read(manifest)).toBe(before);
    expect(await h.has('src/agent-runs.ts')).toBe(false);
  });

  it.each([
    ['rest', 'node'],
    ['rest', 'deno'],
    ['microservice', 'bun'],
    ['full-stack', 'node'],
  ])('registers the run below the database in a %s project on %s', async (template, runtime) => {
    const h = await project('--template', template, '--runtime', runtime);
    expect(await h.run(['add', 'database']), h.err.join('\n')).toBe(0);
    expect(await h.run(['add', 'agent-runs']), h.err.join('\n')).toBe(0);
    const config = h.read('setu.config.ts');
    expect(config).toContain(CALL);
    expect(config).toContain("import { agentRuns } from './src/agent-runs.ts';");
    expect(config.indexOf(CALL)).toBeGreaterThan(config.indexOf("type: 'memory'"));
    expect(h.read('src/agent-runs.ts')).toContain('Choose a model for the assistant run');
    expect(h.read(runtime === 'deno' ? 'deno.json' : 'package.json')).toMatch(
      /"ai": "(?:npm:ai@)?\^7\.0\.159"/,
    );
    expect(h.out.join('\n')).toContain('packages/agent-runs-plugin/#tables');
    expect(await h.has(TABLES)).toBe(false);
  });

  it('keeps an edited definition and the registration on a second run', async () => {
    const h = await project('--runtime', 'node');
    expect(await h.run(['add', 'database', 'agent-runs']), h.err.join('\n')).toBe(0);
    await h.write('src/agent-runs.ts', '// mine\n');
    const config = h.read('setu.config.ts');
    expect(await h.run(['add', 'agent-runs'])).toBe(0);
    expect(h.read('src/agent-runs.ts')).toBe('// mine\n');
    expect(h.read('setu.config.ts')).toBe(config);
    expect(h.out).toContain('left src/agent-runs.ts unchanged: already present.');
  });

  it('writes the tables for Drizzle on PostgreSQL and registers both plugins', async () => {
    const h = await project('--runtime', 'node');
    expect(
      await h.run(['add', 'database', 'agent-runs', '--type', 'drizzle']),
      h.err.join('\n'),
    ).toBe(0);
    const tables = h.read(TABLES);
    expect(tables.match(/ pgTable\(/g)).toHaveLength(4);
    expect(tables.match(/\bindex\(/g)).toHaveLength(7);
    // The database add wrote the schema module, and the runs' tables join it
    // through the schema's own re-export.
    expect(h.read(SCHEMA)).toContain(EXPORT_LINE);
    const config = h.read('setu.config.ts');
    expect(config).toContain(CALL);
    expect(config).toContain("import { agentRuns } from './src/agent-runs.ts';");
    expect(config).toContain("DatabasePlugin({ type: 'drizzle', options: databaseOptions() })");
    const out = h.out.join('\n');
    expect(out).toContain(`setu.config.ts now registers ${CALL}.`);
    expect(out).not.toContain('Register it after DatabasePlugin');
    // The generated client module exists, so its map is where the tables join.
    expect(out).toContain(
      'add ...schema.AGENT_RUN_TABLES to drizzleTables in src/database/client.ts',
    );
  });

  it('adds the export to a schema the project has, once', async () => {
    const h = await project('--runtime', 'node');
    expect(await h.run(['add', 'database', '--type', 'drizzle'])).toBe(0);
    await h.write(SCHEMA, 'export const mine = 1;');
    expect(await h.run(['add', 'agent-runs']), h.err.join('\n')).toBe(0);
    expect(h.read(SCHEMA)).toBe(`export const mine = 1;\n${EXPORT_LINE}`);
    await h.write(TABLES, '// mine\n');
    expect(await h.run(['add', 'agent-runs'])).toBe(0);
    expect(h.read(SCHEMA)).toBe(`export const mine = 1;\n${EXPORT_LINE}`);
    expect(h.read(TABLES)).toBe('// mine\n');
    expect(h.out).toContain(`left ${TABLES} unchanged: already present.`);
  });

  it('names the tables for a schema drizzle.config.ts keeps elsewhere', async () => {
    const h = await project('--runtime', 'node');
    // Seeded before the add: a kept config that names another schema writes
    // nothing of the database files, so there is no schema to append to.
    await h.write(
      'drizzle.config.ts',
      [
        "import { defineConfig } from 'drizzle-kit';",
        'export default defineConfig({',
        "  dialect: 'postgresql',",
        "  schema: './src/db/tables.ts',",
        "  out: './drizzle',",
        '});',
        '',
      ].join('\n'),
    );
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.join('\n')).toBe(0);
    expect(await h.has(SCHEMA)).toBe(false);
    expect(await h.has('src/database/client.ts')).toBe(false);
    expect(await h.run(['add', 'agent-runs']), h.err.join('\n')).toBe(0);
    expect(await h.has(SCHEMA)).toBe(false);
    expect(await h.has(TABLES)).toBe(true);
    expect(h.out.join('\n')).toContain('drizzle.config.ts names a schema of its own');
  });

  it.each([
    [undefined, ['--type', 'drizzle', '--dialect', 'postgresql']],
    ['rest', ['--type', 'memory']],
    ['full-stack', ['--type', 'memory']],
  ])('plans in a dry run what a %s project then gets, in either order', async (template, flags) => {
    const h = await project(...(template ? ['--template', template] : []), '--runtime', 'node');
    const command = ['add', 'agent-runs', 'database', ...flags];
    expect(await h.run([...command, '--dry-run']), h.err.join('\n')).toBe(0);
    const files = (verb: RegExp) =>
      h.out.flatMap((line) => {
        const path = verb.exec(line)?.[1];
        return path === undefined ? [] : [path];
      });
    const planned = files(/^would (?:create|update) (.+)$/);
    const printed = h.out.filter((line) => /^ {2}(?:Register|Runs need|On a database)/.test(line));
    expect(planned).toContain('/work/svc/src/agent-runs.ts');
    expect(await h.has('src/agent-runs.ts')).toBe(false);
    expect(await h.run(command), h.err.join('\n')).toBe(0);
    expect(files(/^(?:created|updated) (.+)$/)).toEqual(planned);
    expect(h.out.filter((line) => /^ {2}(?:Register|Runs need|On a database)/.test(line))).toEqual(
      printed,
    );
    if (template === undefined) expect(h.read(SCHEMA)).toContain(EXPORT_LINE);
    else expect(h.read('setu.config.ts')).toContain(CALL);
  });

  it('links to the tables for SQLite', async () => {
    const h = await project('--runtime', 'node');
    expect(
      await h.run(['add', 'database', 'agent-runs', '--type', 'drizzle', '--dialect', 'sqlite']),
    ).toBe(0);
    expect(await h.has(TABLES)).toBe(false);
    expect(h.out.join('\n')).toContain('packages/agent-runs-plugin/#tables');
  });

  it('turns the timer off on Workers and prints the registration', async () => {
    const h = await project('--runtime', 'cloudflare-workers');
    expect(await h.run(['add', 'database', 'agent-runs']), h.err.join('\n')).toBe(0);
    expect(h.read('src/agent-runs.ts')).toContain('sweepIntervalMs: 0,');
    expect(h.read('setu.config.ts')).not.toContain(CALL);
  });

  it('writes the tables the durable-agent example uses', async () => {
    const example = await readFile(
      new URL(
        '../../../../apps/durable-agent/src/modules/support/support.tables.ts',
        import.meta.url,
      ),
      'utf8',
    );
    const shapes = (text: string) =>
      text.match(/export const agentRun\w* = pgTable\([\s\S]*?\n\);/g) ?? [];
    expect(shapes(example)).toHaveLength(4);
    expect(shapes(agentRunTablesFile().contents)).toEqual(shapes(example));
  });
});
