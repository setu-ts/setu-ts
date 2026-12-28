import { execFile } from 'node:child_process';
import { chmod, lstat, readFile, rename, rm, stat, symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { NODE_SOURCE_ARGS, tempDir } from '../../../../test/node-helpers.ts';
import { FileAuditStorage } from '../../src/index.ts';
import type { StoredAuditEntry } from '../../src/index.ts';

const fs = createNodeRuntimeServices().fs!;
const directories: string[] = [];
const entry: StoredAuditEntry = {
  id: 'first',
  timestamp: 1,
  action: 'read',
  resource: 'record',
  result: 'success',
};

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function trail(): Promise<string> {
  const directory = await tempDir({ prefix: 'audit-native-append-' });
  directories.push(directory);
  return `${directory}/trail.jsonl`;
}

it.skipIf(process.platform === 'win32')('keeps mode 600 and follows a symbolic link', async () => {
  const path = await trail();
  const target = new FileAuditStorage({ fs, path });
  await target.append(entry);
  await chmod(path, 0o600);
  const link = `${path}.link`;
  await symlink(path, link);
  const linked = new FileAuditStorage({ fs, path: link });
  await linked.append({ ...entry, id: 'linked' });
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await target.query()).map(({ id }) => id)).toEqual(['first', 'linked']);
});

it('creates a new trail when the previous file is moved away', async () => {
  const path = await trail();
  const storage = new FileAuditStorage({ fs, path });
  await storage.append(entry);
  await rename(path, `${path}.old`);
  await expect(storage.query()).resolves.toEqual([]);
  const next = { ...entry, id: 'next' };
  await storage.append(next);
  expect(await storage.query()).toEqual([next]);
  expect(await readFile(`${path}.old`, 'utf8')).toBe(JSON.stringify(entry) + '\n');
});

async function expectFourHundred(path: string): Promise<void> {
  const raw = await readFile(path, 'utf8');
  const lines = raw.split('\n');
  expect(lines.pop()).toBe('');
  expect(lines).toHaveLength(400);
  expect(new Set(lines.map((line) => (JSON.parse(line) as StoredAuditEntry).id))).toEqual(
    new Set(
      ['left', 'right'].flatMap((prefix) =>
        Array.from({ length: 200 }, (_, index) => `${prefix}-${index}`),
      ),
    ),
  );
}

it('appends 400 readable entries from two stores writing concurrently', async () => {
  const path = await trail();
  const left = new FileAuditStorage({ fs, path });
  const right = new FileAuditStorage({ fs, path });
  await Promise.all(
    (
      [
        ['left', left],
        ['right', right],
      ] as const
    ).flatMap(([prefix, store]) =>
      Array.from({ length: 200 }, (_, index) =>
        store.append({
          ...entry,
          id: `${prefix}-${index}`,
        }),
      ),
    ),
  );
  await expectFourHundred(path);
});

it('appends 400 readable entries from two Node processes', async () => {
  const path = await trail();
  const child = fileURLToPath(new URL('../fixtures/file-audit-child.ts', import.meta.url));
  const run = promisify(execFile);
  await Promise.all(
    ['left', 'right'].map((prefix) =>
      run(process.execPath, [...NODE_SOURCE_ARGS, child, path, prefix], { timeout: 15_000 }),
    ),
  );
  await expectFourHundred(path);
}, 20_000);
