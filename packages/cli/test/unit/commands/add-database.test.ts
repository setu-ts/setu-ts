import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { databaseConfig, otherSchemaToolRefusal } from '../../../src/commands/add-database.ts';

it('detects a db: script that names the schema tool as a whole word, however it is wrapped', async () => {
  const cases = [
    ['drizzle', '', false],
    // Accepted false positive: the refusal names the script, so it is loud and fixable.
    ['drizzle', 'echo prisma', true],
    ['drizzle', 'prisma generate', true],
    ['drizzle', 'npx prisma generate', true],
    ['drizzle', 'npx --yes prisma@7 generate', true],
    ['drizzle', 'npx -y prisma generate', true],
    ['drizzle', 'bunx prisma generate', true],
    ['drizzle', 'deno run -A npm:prisma generate', true],
    ['drizzle', 'deno run -A npm:prisma@7 generate', true],
    [
      'prisma',
      'deno run --allow-env --allow-read --allow-sys --allow-net npm:drizzle-kit@0.31 migrate',
      true,
    ],
    ['drizzle', 'FOO=1 prisma generate', true],
    ['prisma', 'pnpm exec drizzle-kit generate', true],
    ['prisma', 'pnpm dlx drizzle-kit generate', true],
    ['prisma', 'pnpm drizzle-kit generate', true],
    ['prisma', 'yarn dlx drizzle-kit generate', true],
    ['prisma', 'yarn exec drizzle-kit generate', true],
    ['prisma', 'yarn drizzle-kit generate', true],
    ['prisma', 'npm exec -- drizzle-kit generate', true],
    ['prisma', 'npm exec drizzle-kit generate', true],
    ['prisma', 'bunx drizzle-kit migrate', true],
    ['drizzle', 'tsc && prisma generate', true],
    ['prisma', 'echo done; drizzle-kit generate', true],
    ['drizzle', 'node scripts/prisma.js', false],
    ['drizzle', 'dotenv -e .env -- prisma migrate dev', true],
    ['drizzle', 'cross-env NODE_ENV=test prisma generate', true],
    ['drizzle', 'env FOO=1 prisma generate', true],
    ['drizzle', 'bun prisma generate', true],
    ['drizzle', 'pnpm --filter api exec prisma generate', true],
    ['drizzle', 'pnpm -C apps/api exec prisma generate', true],
    ['drizzle', 'yarn workspace api prisma generate', true],
    ['drizzle', 'tsc & prisma generate', true],
    ['drizzle', 'tsc\nprisma generate', true],
    ['drizzle', 'time prisma generate', true],
    ['prisma', 'npx drizzle-kit@0.31 generate', true],
    ['drizzle', 'dotenv -e .env -- prisma generate', true],
    ['drizzle', 'cross-env A=1 prisma generate', true],
    ['drizzle', 'bun run prisma generate', true],
    ['drizzle', 'bun x prisma generate', true],
    ['drizzle', 'pnpm run prisma generate', true],
    ['drizzle', 'env A="b c" prisma generate', true],
    ['drizzle', 'npx -p foo echo prisma', true],
    ['drizzle', 'echo "prisma generate"', false],
    ['drizzle', 'npx @prisma/cli generate', false],
  ] as const;
  for (const [type, command, expected] of cases) {
    const fs = createFakeFs({
      '/app/package.json': JSON.stringify({ scripts: { 'db:probe': command } }),
    });
    const refusal = await otherSchemaToolRefusal(fs, '/app', type);
    expect(refusal !== undefined, command).toBe(expected);
  }
});

it('returns no generated database config for an unsupported tool arm', () => {
  expect(databaseConfig('memory', 'postgresql')).toBeUndefined();
});

it.each(['optionalDependencies', 'peerDependencies'] as const)(
  'refuses Prisma pinned only in %s',
  async (field) => {
    const fs = createFakeFs({
      '/app/package.json': JSON.stringify({ [field]: { prisma: '^7.0.0' } }),
    });
    const refusal = await otherSchemaToolRefusal(fs, '/app', 'drizzle');
    expect(refusal).toContain(`${field} prisma`);
  },
);

it('loads each generated config without DATABASE_URL, and names it when drizzle-kit reads the URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'setu-db-config-'));
  try {
    for (const type of ['drizzle', 'prisma'] as const) {
      const config = databaseConfig(type, 'postgresql');
      if (config === undefined) throw new Error(`no ${type} config`);
      // The drizzle-kit import is replaced so the config loads without the package.
      const source = config.contents.replace(
        "import { defineConfig } from 'drizzle-kit';",
        'const defineConfig = (value: unknown) => value;',
      );
      const file = join(dir, `${type}.config.mts`);
      await writeFile(file, source);
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env['DATABASE_URL'];
      const script = `const { default: c } = await import(${JSON.stringify(pathToFileURL(file).href)});
let error; try { c.dbCredentials?.url; } catch (cause) { error = cause.message; }
console.log(JSON.stringify({ dialect: c.dialect, datasource: c.datasource, error }));`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dir,
        env,
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      const loaded = JSON.parse(result.stdout) as {
        dialect?: string;
        datasource?: { url?: string };
        error?: string;
      };
      // Prisma names a missing URL itself; drizzle-kit names only its option.
      expect(loaded).toEqual(
        type === 'drizzle'
          ? {
              dialect: 'postgresql',
              error:
                'DATABASE_URL is not set: set it in .env (.env.example shows it) or in the environment.',
            }
          : { datasource: {} },
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
