import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { denoBinary } from '../../../../../test/node-helpers.ts';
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

it('names only the file a project keeps its own values in when the URL is missing', () => {
  for (const [files, where] of [
    [['.env'], '.env (.env.example shows it) or in the environment.'],
    [['.env.local', '.env', '.env.test'], '.env (.env.example shows it) or in the environment.'],
    [['.env.test'], 'the environment.'],
  ] as const)
    expect(databaseConfig('drizzle', 'postgresql', files)!.contents, files.join()).toContain(
      `"DATABASE_URL is not set: set it in ${where}"`,
    );
  // A project whose dotenv file the CLI cannot tell gets no example row.
  expect(databaseConfig('drizzle', 'postgresql', ['.env'], 'node', false)!.contents).toContain(
    '"DATABASE_URL is not set: set it in .env or in the environment."',
  );
  for (const [files, example, advice] of [
    [['.env'], true, ': copy .env.example to .env. Prisma'],
    [['config/a.env'], true, ': copy config/a.env.example to config/a.env. Prisma'],
    [['.env'], false, ': set it in .env. Prisma'],
    [['.env.test'], true, '. Prisma'],
  ] as const)
    expect(databaseConfig('prisma', 'postgresql', files, 'node', example)!.contents).toContain(
      `// Unset in a fresh checkout${advice}`,
    );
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

// Deno's process.loadEnvFile replaces a variable that is set, where Node's and Bun's keep it.
it.each([
  ['drizzle', 'node'],
  ['prisma', 'node'],
  ['drizzle', 'deno'],
  ['prisma', 'deno'],
] as const)(
  'lets the shell choose the database in a %s config on %s',
  async (type, runtime) => {
    const dir = await mkdtemp(join(tmpdir(), 'setu-db-shell-'));
    try {
      const config = databaseConfig(type, 'postgresql', ['first.env', 'second.env'], runtime);
      if (config === undefined) throw new Error(`no ${type} config`);
      const file = join(dir, 'tool.config.mts');
      await writeFile(
        file,
        config.contents.replace(
          "import { defineConfig } from 'drizzle-kit';",
          'const defineConfig = (value: unknown) => value;',
        ),
      );
      await writeFile(join(dir, 'first.env'), 'DATABASE_URL=postgresql://first/app\n');
      await writeFile(join(dir, 'second.env'), 'DATABASE_URL=postgresql://second/app\n');
      const script = join(dir, 'read.mts');
      await writeFile(
        script,
        "const { default: c } = await import('./tool.config.mts');\n" +
          'console.log(c.dbCredentials?.url ?? c.datasource?.url);\n',
      );
      const read = (shell: Record<string, string>): string => {
        const env: NodeJS.ProcessEnv = { ...process.env, ...shell };
        if (shell['DATABASE_URL'] === undefined) delete env['DATABASE_URL'];
        const [command, args] =
          runtime === 'deno'
            ? [denoBinary(), ['run', '--no-config', '--no-check', '-A', script]]
            : [process.execPath, [script]];
        const result = spawnSync(command, args, {
          cwd: dir,
          env,
          encoding: 'utf8',
          timeout: 60_000,
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      expect(read({ DATABASE_URL: 'postgresql://shell/app' })).toBe('postgresql://shell/app');
      expect(read({})).toBe('postgresql://first/app');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  120_000,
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
