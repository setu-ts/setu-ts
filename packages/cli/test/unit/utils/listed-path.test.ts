/**
 * The listed-name walk shared by the E015 barrel scan and the E017 shared
 * scan: the filesystem is only ever asked about names a verified directory
 * lists, so an answer below never depends on whether a path outside the root
 * exists.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type { IFileSystem } from '@setu-ts/common';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../../test/node-helpers.ts';
import {
  MAX_LISTED_DEPTH,
  resolveListedDirectory,
  type ListedCache,
} from '../../../src/utils/listed-path.ts';

const fs = createNodeRuntimeServices().fs!;
// The Node runtime always offers realPath, and the helper requires the caller
// to have verified the root through it before walking.
const realPath = fs.realPath!;

describe('resolveListedDirectory', () => {
  /**
   * Builds `<root>/project/src/shared/real/` with one file inside it, and
   * returns the verified real path of `src/shared/`.
   */
  const sharedRoot = async (prefix: string) => {
    const root = await tempDir({ prefix });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/shared/real`, { recursive: true });
      await nodeFs.writeFile(`${project}/src/shared/real/index.ts`, 'export const a = 1;\n');
      return { root, project, rootReal: await realPath(`${project}/src/shared`) };
    } catch (cause) {
      await nodeFs.rm(root, { recursive: true, force: true });
      throw cause;
    }
  };

  it('enters listed segments and returns the verified final directory with its listing', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-ok-');
    try {
      await nodeFs.mkdir(`${project}/src/shared/real/deep`, { recursive: true });
      await nodeFs.writeFile(`${project}/src/shared/real/deep/file.ts`, '');
      const walk = await resolveListedDirectory(
        fs,
        project,
        'src/shared',
        rootReal,
        realPath,
        'src/shared/real/deep/file.ts',
      );
      expect(walk).toEqual({ kind: 'ok', dir: 'src/shared/real/deep', listed: ['file.ts'] });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('answers a segment no verified directory lists as missing', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-missing-');
    try {
      expect(
        await resolveListedDirectory(
          fs,
          project,
          'src/shared',
          rootReal,
          realPath,
          'src/shared/nope/file.ts',
        ),
      ).toEqual({ kind: 'missing' });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('follows a directory link that stays inside the root', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-inside-link-');
    try {
      await nodeFs.symlink('real', `${project}/src/shared/link`);
      const walk = await resolveListedDirectory(
        fs,
        project,
        'src/shared',
        rootReal,
        realPath,
        'src/shared/link/index.ts',
      );
      expect(walk).toEqual({ kind: 'ok', dir: 'src/shared/link', listed: ['index.ts'] });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a segment linking back at the root itself', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-self-link-');
    try {
      await nodeFs.symlink('.', `${project}/src/shared/self`);
      const walk = await resolveListedDirectory(
        fs,
        project,
        'src/shared',
        rootReal,
        realPath,
        'src/shared/self/real/index.ts',
      );
      expect(walk).toEqual({ kind: 'ok', dir: 'src/shared/self/real', listed: ['index.ts'] });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a directory link that leaves the root without listing what it points at', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-outside-link-');
    try {
      await nodeFs.mkdir(`${root}/outside`, { recursive: true });
      await nodeFs.writeFile(`${root}/outside/file.ts`, '');
      await nodeFs.symlink(`${root}/outside`, `${project}/src/shared/out`);
      const readdir = vi.spyOn(fs, 'readdir');
      const walk = await resolveListedDirectory(
        fs,
        project,
        'src/shared',
        rootReal,
        realPath,
        'src/shared/out/file.ts',
      );
      expect(walk).toEqual({ kind: 'outside' });
      // The answer came from the link's real path alone: the outside directory
      // is never listed, so whether `file.ts` exists there cannot matter.
      expect(readdir.mock.calls.map(([path]) => path)).not.toContain(`${root}/outside`);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a listed name whose real path cannot be resolved', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-dangling-link-');
    try {
      await nodeFs.symlink('../no-such-directory', `${project}/src/shared/dangle`);
      expect(
        await resolveListedDirectory(
          fs,
          project,
          'src/shared',
          rootReal,
          realPath,
          'src/shared/dangle/file.ts',
        ),
      ).toEqual({ kind: 'outside' });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('answers a listed file entered as the final directory as unreadable', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-file-final-');
    try {
      await nodeFs.writeFile(`${project}/src/shared/f.ts`, '');
      expect(
        await resolveListedDirectory(
          fs,
          project,
          'src/shared',
          rootReal,
          realPath,
          'src/shared/f.ts/x.ts',
        ),
      ).toEqual({ kind: 'unreadable' });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('answers a listed file entered two levels deep as unreadable', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-file-middle-');
    try {
      await nodeFs.writeFile(`${project}/src/shared/f.ts`, '');
      expect(
        await resolveListedDirectory(
          fs,
          project,
          'src/shared',
          rootReal,
          realPath,
          'src/shared/f.ts/x/y.ts',
        ),
      ).toEqual({ kind: 'unreadable' });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('lists and verifies a directory once per shared cache', async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-cache-');
    try {
      await nodeFs.mkdir(`${project}/src/shared/real/deep`, { recursive: true });
      await nodeFs.writeFile(`${project}/src/shared/real/deep/a.ts`, '');
      await nodeFs.writeFile(`${project}/src/shared/real/deep/b.ts`, '');
      const readdirCalls: string[] = [];
      const realPathCalls: string[] = [];
      const wrappingFs: IFileSystem = {
        ...fs,
        readdir: (path) => {
          readdirCalls.push(path);
          return fs.readdir(path);
        },
        realPath: (path) => {
          realPathCalls.push(path);
          return fs.realPath!(path);
        },
      };
      const cache: ListedCache = new Map();
      const first = await resolveListedDirectory(
        wrappingFs,
        project,
        'src/shared',
        rootReal,
        wrappingFs.realPath!,
        'src/shared/real/deep/a.ts',
        cache,
      );
      expect(first.kind).toBe('ok');
      expect(first.kind === 'ok' && [...first.listed].sort()).toEqual(['a.ts', 'b.ts']);
      const listedAfterFirst = readdirCalls.length;
      const resolvedAfterFirst = realPathCalls.length;

      const second = await resolveListedDirectory(
        wrappingFs,
        project,
        'src/shared',
        rootReal,
        wrappingFs.realPath!,
        'src/shared/real/deep/b.ts',
        cache,
      );
      expect(second.kind).toBe('ok');
      // Every directory on the way was verified by the first walk: the second
      // resolution lists and resolves nothing again.
      expect(readdirCalls.slice(listedAfterFirst)).toEqual([]);
      expect(realPathCalls.slice(resolvedAfterFirst)).toEqual([]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it(`answers a walk past ${MAX_LISTED_DEPTH} directories as unreadable, and resolves at the limit`, async () => {
    const { root, project, rootReal } = await sharedRoot('listed-path-deep-');
    try {
      const segments = Array.from({ length: MAX_LISTED_DEPTH + 1 }, (_, index) => `d${index + 1}`);
      let directory = `${project}/src/shared`;
      for (const segment of segments) {
        directory = `${directory}/${segment}`;
        await nodeFs.mkdir(directory);
      }
      await nodeFs.writeFile(`${directory}/f.ts`, '');
      const deep = `src/shared/${segments.join('/')}`;
      // Every directory exists and lists its child, so without the bound the
      // walk would resolve: the depth alone refuses it, before any probe.
      const readdir = vi.spyOn(fs, 'readdir');
      expect(
        await resolveListedDirectory(fs, project, 'src/shared', rootReal, realPath, `${deep}/f.ts`),
      ).toEqual({ kind: 'unreadable' });
      expect(readdir).not.toHaveBeenCalled();
      readdir.mockRestore();
      // At the limit the walk enters MAX_LISTED_DEPTH directories; the final
      // name is the caller's, resolved against the returned listing.
      const shallow = `src/shared/${segments.slice(0, MAX_LISTED_DEPTH).join('/')}`;
      expect(
        await resolveListedDirectory(
          fs,
          project,
          'src/shared',
          rootReal,
          realPath,
          `${shallow}/d${MAX_LISTED_DEPTH + 1}`,
        ),
      ).toEqual({
        kind: 'ok',
        dir: shallow,
        listed: [`d${MAX_LISTED_DEPTH + 1}`],
      });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});
