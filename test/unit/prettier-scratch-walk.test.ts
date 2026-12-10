/**
 * Prettier's legacy CLI lists every file under `.` with fast-glob before it applies `.gitignore`
 * or `.prettierignore`; only a negated CLI pattern prunes a directory from that listing. A large
 * `.tmp/local-ci` once exhausted its heap during `fmt:check`. An unreadable directory under `.tmp`
 * makes a walk observable: listing it fails with EACCES, so the control proves the probe sees a
 * walk and the root scripts prove they never start one.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { run } from '../../scripts/lib/run.ts';
import { tempDir } from '../node-helpers.ts';

const root = resolve(import.meta.dirname, '../..');
const prettier = resolve(root, 'node_modules/.bin/prettier');
const LOCKED = ['.tmp/locked', 'nested/.tmp/locked'];
/** Root ignores directory permissions, so an unreadable directory proves nothing there. */
const asRoot = process.getuid?.() === 0;

/** The Prettier arguments of a root script, without the `pnpm exec prettier` prefix or a chain. */
function prettierArgs(script: string): string[] {
  const command = script.split(' && ')[0]!;
  const words = command.split(' ').map((word) => word.replace(/^'(.*)'$/, '$1'));
  return words.slice(words.indexOf('prettier') + 1);
}

describe('Prettier and local scratch', () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const project of roots.splice(0)) {
      for (const locked of LOCKED) await chmod(resolve(project, locked), 0o755).catch(() => {});
      await rm(project, { recursive: true, force: true });
    }
  });

  async function project(): Promise<string> {
    const directory = await tempDir({ prefix: 'prettier-walk-' });
    roots.push(directory);
    await writeFile(resolve(directory, '.gitignore'), '.tmp/\n');
    await writeFile(resolve(directory, 'a.ts'), 'export const a = 1;\n');
    // The root's scratch and a nested one, as a worktree under `.claude/worktrees/` carries.
    for (const locked of LOCKED) {
      await mkdir(resolve(directory, locked), { recursive: true });
      await chmod(resolve(directory, locked), 0o000);
    }
    return directory;
  }

  it('extracts the Prettier arguments of each root formatting script', () => {
    expect(
      prettierArgs("pnpm exec prettier --check . '!**/.tmp' && deno fmt --check x.ts"),
    ).toEqual(['--check', '.', '!**/.tmp']);
  });

  it.skipIf(asRoot)(
    'walks a gitignored .tmp without the negated pattern (positive control)',
    async () => {
      const cwd = await project();
      const result = await run(prettier, ['--check', '.'], { cwd, timeoutMs: 60_000 });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('EACCES');
      expect(result.stderr).toContain('.tmp/locked');
      // A root-only pattern still walks the nested scratch.
      const rootOnly = await run(prettier, ['--check', '.', '!.tmp'], { cwd, timeoutMs: 60_000 });
      expect(rootOnly.code).not.toBe(0);
      expect(rootOnly.stderr).toContain('nested/.tmp/locked');
    },
  );

  it.skipIf(asRoot)('never lists any .tmp under any root formatting script', async () => {
    const scripts = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
      .scripts as Record<string, string>;
    for (const name of ['fmt:check', 'format:check']) {
      const cwd = await project();
      const result = await run(prettier, prettierArgs(scripts[name]!), { cwd, timeoutMs: 60_000 });
      expect(result.stderr, name).not.toContain('EACCES');
      expect(result.code, name).toBe(0);
    }
    // The writing scripts carry the same exclusion; running them would rewrite the fixture.
    for (const name of ['fmt', 'format'])
      expect(prettierArgs(scripts[name]!).slice(1), name).toEqual(['.', '!**/.tmp']);
  });
});
