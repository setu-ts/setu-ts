/**
 * A terminal window closed while `setu` waits for an answer, on a real
 * pseudo-terminal: the run ends as a hangup and leaves no lock and no file.
 *
 * @module
 */
import { spawnSync } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../../../test/node-helpers.ts';

const CLOSE_TERMINAL = fileURLToPath(new URL('../fixtures/close-terminal.py', import.meta.url));
const pseudoTerminal =
  process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty']).status === 0;

/** Runs `setu` on a pseudo-terminal that closes when `needle` shows. */
function closeAt(cwd: string, needle: string, args: readonly string[], env = {}): string {
  const tsx = createRequire(import.meta.url).resolve('tsx/esm');
  const { CI: _ci, ...inherited } = process.env;
  const run = spawnSync(
    'python3',
    [
      CLOSE_TERMINAL,
      needle,
      process.execPath,
      '--no-warnings',
      '--import',
      new URL('../../../../scripts/lib/source-register.ts', import.meta.url).href,
      '--import',
      pathToFileURL(tsx).href,
      fileURLToPath(new URL('../../src/bin.ts', import.meta.url)),
      ...args,
    ],
    { cwd, encoding: 'utf8', env: { ...inherited, TERM: 'xterm', ...env } },
  );
  return `${run.stdout}${run.stderr}`;
}

describe('a terminal that closes at a question', { skip: !pseudoTerminal }, () => {
  let root = '';
  afterEach(async () => {
    await nodeFs.rm(root, { recursive: true, force: true });
  });

  for (const [question, needle, args, env] of [
    ['an arrow-key list', '❯', ['new', 'app'], {}],
    ['a typed list', '[', ['new', 'app'], { TERM: 'dumb' }],
    ['the project name', 'Project name?', ['new'], {}],
  ] as const)
    it(`${question} ends the run with 129 and writes nothing`, async () => {
      root = await tempDir({ prefix: 'terminal-close-' });
      const text = closeAt(root, needle, args, env);
      expect(text).toContain('exit 129');
      expect(text).toContain('Cancelled; nothing was written.');
      expect(text).not.toContain('EIO');
      expect(await nodeFs.readdir(root)).toEqual([]);
    }, 60_000);

  it('ends the run with 129 when its errors went to that terminal too', async () => {
    root = await tempDir({ prefix: 'terminal-close-' });
    const text = closeAt(root, '❯', ['new', 'app'], { CLOSE_TERMINAL_ERRORS: 'terminal' });
    expect(text).toContain('exit 129');
    expect(await nodeFs.readdir(root)).toEqual([]);
  }, 60_000);

  it('releases the project lock the command held while it asked', async () => {
    root = await tempDir({ prefix: 'terminal-close-' });
    await nodeFs.writeFile(`${root}/package.json`, '{"name":"app","type":"module"}\n');
    const text = closeAt(root, '❯', ['add', 'database']);
    expect(text).toContain('exit 129');
    expect(text).not.toContain('EIO');
    // Neither the lock nor its folder is left, so a second command is free to run.
    expect(await nodeFs.readdir(root)).toEqual(['package.json']);
  }, 60_000);
});
