/**
 * The schema-tool commands `setu add database` prints in a Deno project, run as printed with
 * the real tools: nothing installs a tool there, so a bare `drizzle-kit generate` finds none.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { denoBinary, run, tempDir } from '../../../../test/node-helpers.ts';
import { runCli } from '../../src/cli.ts';
import { nodeRuntime } from '../../src/main.ts';

describe('the schema tools of a Deno project', () => {
  let dir = '';
  afterEach(async () => {
    await nodeFs.rm(dir, { recursive: true, force: true });
  });

  /** Adds the database to a new project, and returns what its printed commands do. */
  async function project(flags: readonly string[], schemaPath: string, schema: string) {
    dir = await tempDir({ prefix: 'deno-schema-tools-' });
    await nodeFs.writeFile(join(dir, 'deno.json'), '{ "nodeModulesDir": "auto", "imports": {} }\n');
    const printed: string[] = [];
    const errors: string[] = [];
    const { fs, now } = nodeRuntime();
    const code = await runCli(['add', 'database', ...flags], {
      fs: fs!,
      now,
      cwd: dir,
      log: (line) => printed.push(line),
      error: (line) => errors.push(line),
    });
    expect(code, errors.join('\n')).toBe(0);
    // The framework's own packages may not be published at this version yet.
    const manifest = JSON.parse(await nodeFs.readFile(join(dir, 'deno.json'), 'utf8')) as {
      imports: Record<string, string>;
    };
    for (const name of Object.keys(manifest.imports))
      if (name.includes('@setu-ts/')) delete manifest.imports[name];
    await nodeFs.writeFile(join(dir, 'deno.json'), JSON.stringify(manifest));
    await nodeFs.mkdir(join(dir, schemaPath, '..'), { recursive: true });
    await nodeFs.writeFile(join(dir, schemaPath), schema);
    // The shell's DATABASE_URL must win over this one. Nothing listens on port 2, so a tool that
    // read the file after all cannot reach a database that happens to run on this machine.
    await nodeFs.writeFile(
      join(dir, '.env'),
      'DATABASE_URL=postgresql://file:file@127.0.0.1:2/file\n',
    );

    /** Runs one printed line, with no terminal to grant a permission on. */
    const paste = async (line: string, url: string): Promise<{ code: number; text: string }> => {
      const [command, ...args] = line.trim().split(' ');
      expect(command, line).toBe('deno');
      const result = await run(denoBinary(), {
        args,
        cwd: dir,
        stdin: 'null',
        signal: AbortSignal.timeout(120_000),
        env: { DATABASE_URL: url, NO_COLOR: '1' },
      });
      const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
      return { code: result.code, text: decode(result.stdout) + decode(result.stderr) };
    };
    const install = await paste(
      printed.find((line) => line.startsWith('  deno add '))!,
      '',
    );
    expect(install.code, install.text).toBe(0);
    const scripts = Object.fromEntries(
      printed.filter((line) => line.startsWith('db:')).map((line) => line.split(': ', 2)),
    ) as Record<string, string>;
    return { paste, scripts };
  }

  it('writes a Drizzle migration and applies it to a SQLite file', async () => {
    const { paste, scripts } = await project(
      ['--type', 'drizzle', '--dialect', 'sqlite'],
      'src/database/schema.ts',
      "import { integer, sqliteTable } from 'drizzle-orm/sqlite-core';\n" +
        "export const users = sqliteTable('users', { id: integer('id').primaryKey() });\n",
    );
    expect(Object.keys(scripts)).toEqual(['db:generate', 'db:migrate', 'db:migrate:test']);
    for (const line of Object.values(scripts)) {
      const result = await paste(line, 'file:./local.db');
      expect(result.code, result.text).toBe(0);
    }
    const written = await nodeFs.readdir(join(dir, 'drizzle'));
    expect(written.filter((name) => name.endsWith('.sql'))).toHaveLength(1);
    const database = new DatabaseSync(join(dir, 'local.db'), { readOnly: true });
    try {
      const tables = database.prepare("select name from sqlite_master where name = 'users'").all();
      expect(tables).toHaveLength(1);
    } finally {
      database.close();
    }
  }, 300_000);

  it('generates the Prisma client, and reads the database URL for a migration', async () => {
    const { paste, scripts } = await project(
      ['--type', 'prisma'],
      'prisma/schema.prisma',
      'generator client {\n  provider = "prisma-client"\n  output = "../src/generated"\n}\n' +
        'datasource db {\n  provider = "postgresql"\n}\nmodel User {\n  id Int @id\n}\n',
    );
    expect(Object.keys(scripts)).toEqual([
      'db:generate',
      'db:migrate',
      'db:deploy',
      'db:migrate:test',
    ]);
    // Nothing listens on port 1 either, so reaching for it is as far as a migration gets.
    const url = 'postgresql://user:pass@127.0.0.1:1/app';
    const generated = await paste(scripts['db:generate']!, url);
    expect(generated.code, generated.text).toBe(0);
    expect(await nodeFs.readdir(join(dir, 'src/generated'))).toContain('client.ts');
    const deployed = await paste(scripts['db:deploy']!, url);
    expect(deployed.text).toContain('P1001');
    expect(deployed.text).toContain('127.0.0.1:1`');
  }, 300_000);
});
