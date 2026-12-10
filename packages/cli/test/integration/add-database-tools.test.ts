/**
 * The generated schema-tool configs under the real tools: each command line in the shared
 * table is run with the installed `drizzle-kit` and `prisma` and `DATABASE_URL` unset, so the
 * tools are shown to run every offline command and to refuse each one that connects with the
 * tool's own error.
 * Skipped unless drizzle-kit, drizzle-orm, prisma and @prisma/client are all installed in the
 * workspace.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { databaseConfig } from '../../src/commands/add-database.ts';
import { COMMAND_LINES } from '../fixtures/database-command-lines.ts';

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Where each package the configs and schemas load is installed in this workspace. */
const INSTALLED: Readonly<Record<string, string>> = {
  'drizzle-kit': join(PACKAGES, 'cli/node_modules/drizzle-kit'),
  'drizzle-orm': join(PACKAGES, 'database-plugin/node_modules/drizzle-orm'),
  prisma: join(PACKAGES, 'database-plugin/node_modules/prisma'),
  '@prisma/client': join(PACKAGES, 'database-plugin/node_modules/@prisma/client'),
};

const BINARIES = {
  drizzle: 'drizzle-kit/bin.cjs',
  prisma: 'prisma/build/index.js',
} as const;

/** How each tool refuses a command that needs the database URL it was not given. */
const REFUSALS = {
  drizzle: /Please provide required params|connection "url"/,
  prisma: /The datasource\.url property is required in your Prisma config file when using prisma/,
} as const;

const missing = Object.values(INSTALLED).some((path) => !existsSync(path));

it.skipIf(missing)(
  'each installed tool runs offline commands without DATABASE_URL and refuses connecting ones',
  { timeout: 300_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'setu-db-tools-'));
    try {
      await mkdir(join(dir, 'node_modules/@prisma'), { recursive: true });
      for (const [name, path] of Object.entries(INSTALLED))
        await symlink(path, join(dir, 'node_modules', name), 'dir');
      await writeFile(join(dir, 'package.json'), '{"name":"probe","type":"module","private":true}');
      await mkdir(join(dir, 'prisma'));
      await writeFile(
        join(dir, 'prisma/schema.prisma'),
        'generator client {\n  provider = "prisma-client"\n  output   = "../src/generated/prisma"\n}\n' +
          'datasource db {\n  provider = "postgresql"\n}\nmodel User {\n  id Int @id\n}\n',
      );
      await mkdir(join(dir, 'src/database'), { recursive: true });
      await writeFile(
        join(dir, 'src/database/schema.ts'),
        "import { integer, pgTable } from 'drizzle-orm/pg-core';\n" +
          "export const users = pgTable('users', { id: integer('id').primaryKey() });\n",
      );
      for (const type of ['drizzle', 'prisma'] as const) {
        const config = databaseConfig(type, 'postgresql');
        if (config === undefined) throw new Error(`no ${type} config`);
        await writeFile(join(dir, config.path), config.contents);
      }
      // CHECKPOINT_DISABLE stops Prisma's update-check request.
      const env: NodeJS.ProcessEnv = { ...process.env, CHECKPOINT_DISABLE: '1' };
      delete env['DATABASE_URL'];
      for (const [type, line, expected] of COMMAND_LINES) {
        const result = spawnSync(
          process.execPath,
          [join(dir, 'node_modules', BINARIES[type]), ...line.split(' ')],
          { cwd: dir, env, encoding: 'utf8', timeout: 60_000 },
        );
        const output = `${result.stdout}${result.stderr}`;
        expect(result.error, `${type} ${line}`).toBeUndefined();
        if (expected === true) {
          expect(result.status, `${type} ${line}: ${output}`).toBe(0);
          expect(output, `${type} ${line}`).not.toMatch(REFUSALS[type]);
        } else {
          expect(result.status, `${type} ${line}: ${output}`).not.toBe(0);
          expect(output, `${type} ${line}`).toMatch(REFUSALS[type]);
          expect(output, `${type} ${line}`).toContain(expected);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
