/**
 * Tests for the package manager a project's files name: the `packageManager`
 * field, then the lockfiles, then the workspace markers — each folder asked
 * nearest first, walking up to the repository root.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { detectPackageManager, installCommand } from '../../../src/utils/package-manager.ts';

const detect = (files: Readonly<Record<string, string>>, dir: string) =>
  detectPackageManager(createFakeFs(files), dir);

describe('detectPackageManager', () => {
  describe('the lockfiles', () => {
    for (const [lockfile, manager] of [
      ['pnpm-lock.yaml', 'pnpm'],
      ['yarn.lock', 'yarn'],
      ['bun.lock', 'bun'],
      ['bun.lockb', 'bun'],
      ['package-lock.json', 'npm'],
    ] as const) {
      it(`names ${manager} for a folder carrying ${lockfile}`, async () => {
        expect(await detect({ [`/app/${lockfile}`]: '' }, '/app')).toBe(manager);
      });
    }

    it('prefers npm-shrinkwrap.json over Bun runtime fallback, including the install command', async () => {
      const files = { '/app/npm-shrinkwrap.json': '' };
      const manager = await detect(files, '/app');
      expect(manager).toBe('npm');
      expect(installCommand('bun', manager)).toBe('npm install');
    });

    it('asks the lockfiles in order, the first one present answering', async () => {
      expect(
        await detect({ '/app/pnpm-lock.yaml': '', '/app/package-lock.json': '' }, '/app'),
      ).toBe('pnpm');
      expect(await detect({ '/app/yarn.lock': '', '/app/bun.lock': '' }, '/app')).toBe('yarn');
      expect(await detect({ '/app/bun.lockb': '', '/app/package-lock.json': '' }, '/app')).toBe(
        'bun',
      );
    });
  });

  describe('the packageManager field', () => {
    it('names the manager before the @ and ignores the version', async () => {
      expect(await detect({ '/app/package.json': '{"packageManager":"pnpm@9.1.0"}' }, '/app')).toBe(
        'pnpm',
      );
      expect(await detect({ '/app/package.json': '{"packageManager":"npm"}' }, '/app')).toBe('npm');
    });

    it('beats a lockfile in the same folder', async () => {
      expect(
        await detect(
          { '/app/package.json': '{"packageManager":"yarn@4.1.0"}', '/app/pnpm-lock.yaml': '' },
          '/app',
        ),
      ).toBe('yarn');
    });

    it('beats a lockfile above the project', async () => {
      expect(
        await detect(
          {
            '/work/mono/packages/svc/package.json': '{"packageManager":"yarn@4.1.0"}',
            '/work/mono/pnpm-lock.yaml': '',
          },
          '/work/mono/packages/svc',
        ),
      ).toBe('yarn');
    });

    it('ignores a name it does not manage, and falls through to the lockfile', async () => {
      expect(
        await detect(
          { '/app/package.json': '{"packageManager":"deno@2"}', '/app/yarn.lock': '' },
          '/app',
        ),
      ).toBe('yarn');
      expect(
        await detect({ '/app/package.json': '{"packageManager":"deno@2"}' }, '/app'),
      ).toBeUndefined();
    });

    it('ignores a field that is not a string', async () => {
      expect(
        await detect(
          { '/app/package.json': '{"packageManager":42}', '/app/yarn.lock': '' },
          '/app',
        ),
      ).toBe('yarn');
    });
  });

  describe('the workspace markers', () => {
    it('names pnpm for a folder carrying only pnpm-workspace.yaml', async () => {
      expect(
        await detect(
          { '/work/mono/pnpm-workspace.yaml': '', '/work/mono/packages/svc/package.json': '{}' },
          '/work/mono/packages/svc',
        ),
      ).toBe('pnpm');
    });

    it('names yarn for a folder carrying only .yarnrc.yml', async () => {
      expect(
        await detect(
          { '/work/mono/.yarnrc.yml': '', '/work/mono/packages/svc/package.json': '{}' },
          '/work/mono/packages/svc',
        ),
      ).toBe('yarn');
    });

    it('asks the markers after the lockfiles, in their own order', async () => {
      expect(
        await detect(
          { '/app/yarn.lock': '', '/app/.yarnrc.yml': '', '/app/pnpm-workspace.yaml': '' },
          '/app',
        ),
      ).toBe('yarn');
      expect(await detect({ '/app/.yarnrc.yml': '', '/app/pnpm-workspace.yaml': '' }, '/app')).toBe(
        'pnpm',
      );
    });
  });

  describe('the walk up to the repository root', () => {
    it('lets the member answer before the root', async () => {
      expect(
        await detect(
          { '/app/apps/api/package-lock.json': '', '/app/pnpm-lock.yaml': '' },
          '/app/apps/api',
        ),
      ).toBe('npm');
    });

    it('asks the root when the project names nothing', async () => {
      expect(
        await detect(
          { '/app/apps/api/package.json': '{"name":"api"}', '/app/yarn.lock': '' },
          '/app/apps/api',
        ),
      ).toBe('yarn');
    });

    it('answers a project of a pnpm monorepo that is not a Setu workspace', async () => {
      expect(
        await detect(
          {
            '/work/mono/pnpm-workspace.yaml': '',
            '/work/mono/pnpm-lock.yaml': '',
            '/work/mono/packages/svc/package.json': '{}',
          },
          '/work/mono/packages/svc',
        ),
      ).toBe('pnpm');
    });

    it('answers a Setu workspace member from the root lockfile', async () => {
      expect(
        await detect(
          {
            '/ws/setu.workspace.json':
              '{"version":1,"basePort":3000,"runtime":"node","transport":"http","members":[{"name":"api","port":3000}]}',
            '/ws/pnpm-lock.yaml': '',
            '/ws/apps/api/package.json': '{}',
          },
          '/ws/apps/api',
        ),
      ).toBe('pnpm');
    });

    it('stops the walk at a .git folder, above which no lockfile is seen', async () => {
      expect(
        await detect(
          {
            '/work/repo/apps/svc/package.json': '{}',
            '/work/repo/.git/HEAD': 'ref: refs/heads/main\n',
            '/work/pnpm-lock.yaml': '',
          },
          '/work/repo/apps/svc',
        ),
      ).toBeUndefined();
    });

    it('stops the walk at a .git file too', async () => {
      expect(
        await detect(
          {
            '/work/repo/package.json': '{}',
            '/work/repo/.git': 'gitdir: /elsewhere/worktrees/repo\n',
            '/work/pnpm-lock.yaml': '',
          },
          '/work/repo',
        ),
      ).toBeUndefined();
    });

    it('keeps answering inside the repository when the root carries the lock', async () => {
      expect(
        await detect(
          { '/work/repo/.git/HEAD': 'ref: refs/heads/main\n', '/work/repo/pnpm-lock.yaml': '' },
          '/work/repo/apps/svc',
        ),
      ).toBe('pnpm');
    });
  });

  describe('a manifest that cannot answer', () => {
    it('skips a malformed package.json and still reads the folder lockfiles', async () => {
      expect(await detect({ '/app/package.json': '{not json', '/app/yarn.lock': '' }, '/app')).toBe(
        'yarn',
      );
    });

    it('skips a package.json that is not a record', async () => {
      expect(await detect({ '/app/package.json': '[]', '/app/yarn.lock': '' }, '/app')).toBe(
        'yarn',
      );
      expect(await detect({ '/app/package.json': '42', '/app/yarn.lock': '' }, '/app')).toBe(
        'yarn',
      );
      expect(await detect({ '/app/package.json': 'null', '/app/yarn.lock': '' }, '/app')).toBe(
        'yarn',
      );
    });

    it('walks past a project that answers nothing for the root', async () => {
      expect(
        await detect(
          { '/app/apps/api/package.json': '{broken', '/app/pnpm-lock.yaml': '' },
          '/app/apps/api',
        ),
      ).toBe('pnpm');
    });
  });

  it('answers undefined when no folder up to the root names a manager', async () => {
    expect(await detect({ '/app/package.json': '{"name":"app"}' }, '/app')).toBeUndefined();
    expect(await detect({}, '/app/apps/api')).toBeUndefined();
  });
});
