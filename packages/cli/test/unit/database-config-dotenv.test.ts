import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { databaseConfig } from '../../src/commands/add-database.ts';

const run = promisify(execFile);

describe('the generated drizzle.config.ts on Node', () => {
  let dir: string;

  /** The address the config gives, started as drizzle-kit does: with .env already loaded. */
  async function url(files?: readonly string[], shell: Record<string, string> = {}) {
    await writeFile(
      join(dir, 'drizzle.config.ts'),
      databaseConfig('drizzle', 'postgresql', files)!.contents,
    );
    const { stdout } = await run(process.execPath, ['--env-file=.env', 'print.mjs'], {
      cwd: dir,
      env: { PATH: process.env['PATH'], ...shell },
    });
    return stdout.trim();
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'setu-drizzle-config-'));
    const kit = join(dir, 'node_modules', 'drizzle-kit');
    await mkdir(kit, { recursive: true });
    await writeFile(join(kit, 'package.json'), '{"type":"module","exports":"./index.js"}');
    await writeFile(join(kit, 'index.js'), 'export const defineConfig = (config) => config;');
    await writeFile(
      join(dir, 'print.mjs'),
      "import config from './drizzle.config.ts';\nconsole.log(config.dbCredentials.url);\n",
    );
    await writeFile(join(dir, '.env'), 'DATABASE_URL=env\n');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('takes .env.local over .env, and the shell over both', async () => {
    expect(await url()).toBe('env');
    await writeFile(join(dir, '.env.local'), 'DATABASE_URL=local\n');
    expect(await url()).toBe('local');
    expect(await url(undefined, { DATABASE_URL: 'shell' })).toBe('shell');
  });

  it('keeps the shell address with SETU_KEEP_DATABASE_URL, though .env holds the same', async () => {
    await writeFile(join(dir, '.env.local'), 'DATABASE_URL=local\n');
    expect(await url(undefined, { DATABASE_URL: 'env' })).toBe('local');
    const passed = { DATABASE_URL: 'env', SETU_KEEP_DATABASE_URL: '1' };
    expect(await url(undefined, passed)).toBe('env');
  });

  it('takes the file the project names, not a .env beside it', async () => {
    await writeFile(join(dir, 'app.env'), 'DATABASE_URL=named\n');
    expect(await url(['app.env'])).toBe('named');
  });
});
