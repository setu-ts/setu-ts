/**
 * `setu` whose output nobody reads to the end, as in `setu adopt | head -1`, on a real
 * child process: the command finishes its work and keeps its exit code.
 *
 * @module
 */
import { spawn } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../../test/node-helpers.ts';

type Output = 'stdout' | 'stderr';
interface Closing {
  readonly streams: readonly Output[];
  /** Before the first line, or once it has arrived. */
  readonly when: 'at once' | 'after a line';
}

/** Runs `setu` without a terminal, closing the given ends of its output. */
function setu(
  cwd: string,
  args: readonly string[],
  closing?: Closing,
  onLine?: (stop: () => void) => void,
): Promise<{ readonly code: number | null; readonly stderr: string }> {
  const tsx = createRequire(import.meta.url).resolve('tsx/esm');
  const child = spawn(
    process.execPath,
    [
      '--no-warnings',
      '--import',
      new URL('../../../../scripts/lib/source-register.ts', import.meta.url).href,
      '--import',
      pathToFileURL(tsx).href,
      fileURLToPath(new URL('../../src/bin.ts', import.meta.url)),
      ...args,
    ],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdout.resume();
  for (const stream of closing?.streams ?? [])
    if (closing?.when === 'at once') child[stream].destroy();
    else child[stream].once('data', () => child[stream].destroy());
  child.stdout.once('data', () => onLine?.(() => child.kill('SIGINT')));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stderr }));
  });
}

/** Every path below a folder, with each file's contents. */
async function treeOf(dir: string): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  for (const entry of await nodeFs.readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    tree[path.slice(dir.length)] = entry.isDirectory()
      ? 'a folder'
      : await nodeFs.readFile(path, 'utf8');
  }
  return tree;
}

describe('output that closes early', () => {
  let root = '';
  let copies = 0;
  beforeAll(async () => {
    root = await tempDir({ prefix: 'closed-output-' });
    expect((await setu(root, ['new', 'shop'])).code).toBe(0);
  }, 60_000);
  afterAll(async () => {
    await nodeFs.rm(root, { recursive: true, force: true });
  });
  const project = async (): Promise<string> => {
    // The folder's name reaches the files, so each copy keeps it.
    const dir = join(root, `copy-${copies++}`, 'shop');
    await nodeFs.cp(join(root, 'shop'), dir, { recursive: true });
    return dir;
  };

  const CLOSINGS: readonly Closing[] = [
    { streams: ['stdout'], when: 'at once' },
    { streams: ['stdout'], when: 'after a line' },
    { streams: ['stderr'], when: 'at once' },
    { streams: ['stdout', 'stderr'], when: 'at once' },
  ];

  it('leaves the project a normal run leaves, and no lock', async () => {
    const normal = await project();
    expect(await setu(normal, ['adopt'])).toEqual({ code: 0, stderr: '' });
    const expected = await treeOf(normal);
    expect(Object.keys(expected)).toContain('/apps/shop/setu.config.ts');
    expect(Object.keys(expected).filter((path) => path.includes('.setu-ts'))).toEqual([]);
    for (const closing of CLOSINGS) {
      const dir = await project();
      const run = await setu(dir, ['adopt'], closing);
      expect(run, JSON.stringify(closing)).toEqual({ code: 0, stderr: '' });
      expect(await treeOf(dir), JSON.stringify(closing)).toEqual(expected);
    }
  }, 120_000);

  it('keeps the exit code of a refusal', async () => {
    const dir = await project();
    for (const closing of [undefined, ...CLOSINGS])
      expect((await setu(dir, ['adopt', 'shop'], closing)).code, JSON.stringify(closing)).toBe(2);
  }, 120_000);

  it.skipIf(process.platform === 'win32')(
    'still rolls back when it is interrupted',
    async () => {
      const before = await treeOf(join(root, 'shop'));
      let code: number | null = 0;
      let dir = '';
      // On a loaded machine the signal can arrive after the last write; that run is
      // a finished one, so it is tried again.
      for (let attempt = 0; attempt < 5 && code === 0; attempt++) {
        dir = await project();
        ({ code } = await setu(dir, ['adopt'], CLOSINGS[1], (stop) => stop()));
      }
      expect(code).toBe(130);
      expect(await treeOf(dir)).toEqual(before);
    },
    120_000,
  );
});
