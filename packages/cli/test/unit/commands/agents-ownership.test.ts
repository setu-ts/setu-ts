import { describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import type { ICliFileSystem } from '../../../src/utils/file-writer.ts';
import { assertAgentWorkspaceOwnership } from '../../../src/utils/agent-workspace-ownership.ts';
import { createFakeFs, createRecorder } from '../../fixtures/fake-fs.ts';

const workspace = {
  version: 1,
  basePort: 3000,
  runtime: 'node',
  transport: 'http',
  members: [
    { name: 'a', port: 3000 },
    { name: 'b', port: 3001 },
  ],
};
const manifest = JSON.stringify(workspace);
const owned = { uid: 123, isSymbolicLink: false, isDirectory: true };
type Ownership = typeof owned;

function harness(
  overrides: Record<string, Partial<Ownership> | Error> = {},
  seam = true,
  uid = true,
) {
  const fs = createFakeFs({
    '/work/setu.workspace.json': manifest,
    '/work/apps/a/package.json': '{}',
    '/work/apps/b/package.json': '{}',
  });
  const seen: string[] = [];
  const capable: ICliFileSystem = {
    ...fs,
    ...(uid ? { invokingUid: 123 } : {}),
    ...(seam
      ? {
          directoryOwnership: (path: string) => {
            seen.push(path);
            const override = overrides[path];
            return override instanceof Error
              ? Promise.reject(override)
              : Promise.resolve({ ...owned, ...override });
          },
        }
      : {}),
  };
  const error = createRecorder();
  return {
    fs,
    seen,
    error,
    run: (dir = '/work/apps/a', ...flags: string[]) =>
      runCli(['agents', '--dir', dir, ...flags], {
        fs: capable,
        cwd: '/work/apps/a',
        now: () => 0,
        log: () => {},
        error: error.sink,
      }),
  };
}

describe('agents workspace ownership', () => {
  it('V10-27 gives only the replacement remedy and never resolves the link target', async () => {
    let lookedUp = false;
    const fs: ICliFileSystem = {
      ...createFakeFs(),
      invokingUid: 123,
      directoryOwnership: () => Promise.resolve({ ...owned, isSymbolicLink: true }),
      realPath: () => {
        lookedUp = true;
        return Promise.resolve('/elsewhere');
      },
    };
    await expect(assertAgentWorkspaceOwnership(fs, ['/work/link'])).rejects.toEqual(
      new Error('/work/link: symlink; replace the link with the directory it points at'),
    );
    expect(lookedUp).toBe(false);
  });
  it('adopts an owned chain, checking every parent to / before the lock and again under it', async () => {
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.fs.projectWrites).toEqual([
      '/work/AGENTS.md',
      '/work/apps/a/AGENTS.md',
      '/work/apps/b/AGENTS.md',
    ]);
    expect(new Set(h.seen)).toEqual(
      new Set(['/work', '/', '/work/apps', '/work/apps/a', '/work/apps/b']),
    );
    expect(h.seen.length).toBe(10);
  });

  it.each([
    ['/work/apps/b', { uid: 456 }, 'not owned by you', 'run `setu agents` in a workspace you own'],
    [
      '/work/apps/b',
      { isSymbolicLink: true },
      'symlink',
      'replace the link with the directory it points at',
    ],
    [
      '/work/apps/b',
      { isDirectory: false },
      'not a directory',
      'fix the workspace layout so every member path is a directory',
    ],
    ['/', { uid: 456 }, 'not owned by you', 'run `setu agents` in a workspace you own'],
  ] as const)(
    'refuses %s (%j), writes nothing and exits 1',
    async (path, override, reason, remedy) => {
      const h = harness({ [path]: override });
      expect(await h.run()).toBe(1);
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.fs.projectMkdirs).toEqual([]);
      expect(h.error.lines).toEqual([`${path}: ${reason}; ${remedy}`]);
      // A symlink is not about ownership, so its remedy must not send the
      // developer to "a workspace you own" — they are already in it.
      if (reason === 'symlink') expect(h.error.text()).not.toContain('workspace you own');
    },
  );

  it('trusts owned directories whatever their permission bits (the git model)', async () => {
    // The seam reports no mode at all: only owner and symlink-ness decide.
    const h = harness();
    expect(await h.run()).toBe(0);
    expect(h.fs.projectWrites).toContain('/work/AGENTS.md');
  });

  it('skips the chain check for --check but keeps it for --dry-run', async () => {
    const check = harness({ '/work/apps/b': { uid: 456 } });
    expect(await check.run('/work/apps/a', '--check')).toBe(1);
    expect(check.seen).toEqual([]);
    expect(
      check.error.lines.every((line) => line.endsWith('missing or stale setu agents section')),
    ).toBe(true);
    const dry = harness({ '/work/apps/b': { uid: 456 } });
    expect(await dry.run('/work/apps/a', '--dry-run')).toBe(1);
    expect(dry.error.lines).toEqual([
      '/work/apps/b: not owned by you; run `setu agents` in a workspace you own',
    ]);
  });

  it('allows root-owned ancestors such as /tmp', async () => {
    const h = harness({ '/work': { uid: 0 }, '/': { uid: 0 } });
    expect(await h.run()).toBe(0);
  });

  it.each([
    [false, true],
    [true, false],
  ])('skips without seam=%s or uid=%s', async (seam, uid) => {
    const h = harness({ '/work/apps/b': { uid: 456 } }, seam, uid);
    expect(await h.run()).toBe(0);
    expect(h.seen).toEqual([]);
  });

  it('refuses a foreign-owned member from the direct workspace root', async () => {
    const h = harness({ '/work/apps/b': { uid: 456 } });
    expect(await h.run('/work')).toBe(1);
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.projectMkdirs).toEqual([]);
    expect(h.seen).toContain('/work/apps/b');
    expect(h.error.lines).toEqual([
      '/work/apps/b: not owned by you; run `setu agents` in a workspace you own',
    ]);
  });

  it('writes every brief from an owned direct workspace root', async () => {
    const h = harness();
    expect(await h.run('/work')).toBe(0);
    expect(h.seen).toContain('/work/apps/b');
    expect(h.fs.projectWrites).toEqual([
      '/work/AGENTS.md',
      '/work/apps/a/AGENTS.md',
      '/work/apps/b/AGENTS.md',
    ]);
  });

  it.each([false, true])(
    'checks a missing member via its nearest existing ancestor (foreign=%s)',
    async (foreign) => {
      const h = harness({
        '/work/apps/b': Object.assign(new Error('missing b'), { code: 'ENOENT' }),
        '/work/apps': foreign ? { uid: 456 } : {},
      });
      await h.fs.writeFile(
        '/work/setu.workspace.json',
        new TextEncoder().encode(
          JSON.stringify({ ...workspace, members: [{ name: 'b', port: 3001 }] }),
        ),
      );
      await h.fs.rm('/work/apps/b/package.json');
      const writesBefore = [...h.fs.projectWrites];
      expect(await h.run('/work')).toBe(1);
      expect(h.fs.projectWrites).toEqual(writesBefore);
      expect(h.fs.projectMkdirs).toEqual([]);
      if (foreign) {
        expect(h.error.lines).toEqual([
          '/work/apps: not owned by you; run `setu agents` in a workspace you own',
        ]);
      } else {
        // Once before the lock is taken, and once under it.
        const checked = ['/work', '/', '/work/apps/b', '/work/apps'];
        expect(h.seen).toEqual([...checked, ...checked]);
        expect(h.error.lines).toEqual(['/work/apps/b: not a project']);
        expect(h.error.lines.join('\n')).not.toMatch(
          /cannot check directory ownership|workspace you own|ENOENT/,
        );
      }
    },
  );

  it('passes ownership through multiple missing directories, then refuses the missing project', async () => {
    const h = harness({
      '/work/apps/a': Object.assign(new Error('missing a'), { code: 'ENOENT' }),
      '/work/apps/b': Object.assign(new Error('missing b'), { code: 'ENOENT' }),
      '/work/apps': Object.assign(new Error('missing apps'), { code: 'ENOENT' }),
    });
    await h.fs.rm('/work/apps/a/package.json');
    await h.fs.rm('/work/apps/b/package.json');
    expect(await h.run('/work')).toBe(1);
    const checked = ['/work', '/', '/work/apps/a', '/work/apps', '/work/apps/b', '/work/apps'];
    expect(h.seen).toEqual([...checked, ...checked]);
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.projectMkdirs).toEqual([]);
    expect(h.error.lines).toEqual(['/work/apps/a: not a project']);
    expect(h.error.lines.join('\n')).not.toMatch(
      /cannot check directory ownership|workspace you own|ENOENT/,
    );
  });

  it.each(['/work/apps/missing', '/work/apps/missing/nested'])(
    'allows ownership validation alone for %s through its existing ancestor',
    async (path) => {
      const seen: string[] = [];
      const fs: ICliFileSystem = {
        ...createFakeFs(),
        invokingUid: 123,
        directoryOwnership: (directory) => {
          seen.push(directory);
          if (directory === '/work/apps/missing' || directory === path)
            return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
          return Promise.resolve(owned);
        },
      };
      await expect(assertAgentWorkspaceOwnership(fs, [path])).resolves.toBeUndefined();
      expect(seen).toContain('/work/apps');
      expect(seen.at(-1)).toBe('/');
    },
  );

  it('refuses when even the filesystem root is missing from the seam', async () => {
    const h = harness({ '/': Object.assign(new Error('missing root'), { code: 'ENOENT' }) });
    expect(await h.run('/work')).toBe(1);
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.error.lines).toEqual([
      '/: cannot check directory ownership; run `setu agents` in a workspace you own',
    ]);
  });

  it('escapes a refused directory name into one terminal line', async () => {
    const root = '/work\n\u001b[31m';
    const fs: ICliFileSystem = {
      ...createFakeFs({ [`${root}/setu.workspace.json`]: manifest }),
      invokingUid: 123,
      directoryOwnership: () => Promise.resolve({ ...owned, uid: 456 }),
    };
    const error = createRecorder();
    expect(
      await runCli(['agents'], {
        fs,
        cwd: `${root}/apps/a`,
        now: () => 0,
        log: () => {},
        error: error.sink,
      }),
    ).toBe(1);
    expect(error.lines).toEqual([
      '/work\\u000a\\u001b[31m: not owned by you; run `setu agents` in a workspace you own',
    ]);
  });

  it('reports another seam error as an escaped refusal', async () => {
    const root = '/work\n\u001b[31m';
    const base = createFakeFs({ [`${root}/setu.workspace.json`]: manifest });
    const fs: ICliFileSystem = {
      ...base,
      invokingUid: 123,
      directoryOwnership: () =>
        Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })),
    };
    const error = createRecorder();
    expect(
      await runCli(['agents'], {
        fs,
        cwd: root,
        now: () => 0,
        log: () => {},
        error: error.sink,
      }),
    ).toBe(1);
    expect(base.projectWrites).toEqual([]);
    expect(base.mkdirs).toEqual([]);
    expect(error.lines).toEqual([
      '/work\\u000a\\u001b[31m: cannot check directory ownership; run `setu agents` in a workspace you own',
    ]);
  });

  it('does not check ownership for a standalone project', async () => {
    const base = createFakeFs({ '/project/package.json': '{}' });
    const seen: string[] = [];
    const fs: ICliFileSystem = {
      ...base,
      invokingUid: 123,
      directoryOwnership: (path) => {
        seen.push(path);
        return Promise.resolve({ ...owned, uid: 456 });
      },
    };
    expect(
      await runCli(['agents'], {
        fs,
        cwd: '/project',
        now: () => 0,
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    expect(seen).toEqual([]);
    expect(base.projectWrites).toEqual(['/project/AGENTS.md']);
  });
});
