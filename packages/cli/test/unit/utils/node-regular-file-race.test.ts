import { Buffer } from 'node:buffer';
import { link, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../../../test/node-helpers.ts';
import { writeFiles } from '../../../src/utils/file-writer.ts';
import {
  createNewFile,
  tempNameFor,
  withRegularFileReads,
  writeRegularFile,
} from '../../../src/utils/node-regular-file.ts';

const hooks = vi.hoisted(() => ({
  opened: undefined as ((path: string, handle: FileHandle) => void | Promise<void>) | undefined,
  link: undefined as ((existing: string, target: string) => Promise<void> | undefined) | undefined,
  unlink: undefined as ((path: string) => Promise<void> | undefined) | undefined,
  beforeOpen: undefined as ((path: string) => Promise<void> | undefined) | undefined,
}));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    link: async (existing: string, target: string) =>
      (await hooks.link?.(existing, target)) ?? (await real.link(existing, target)),
    unlink: async (path: string) => (await hooks.unlink?.(path)) ?? (await real.unlink(path)),
    open: async (...args: Parameters<typeof real.open>) => {
      await hooks.beforeOpen?.(String(args[0]));
      const handle = await real.open(...args);
      await hooks.opened?.(String(args[0]), handle);
      return handle;
    },
  };
});

let root: string;
beforeEach(async () => {
  root = await tempDir({ prefix: 'm116-race-' });
});
afterEach(async () => {
  hooks.opened = undefined;
  hooks.link = undefined;
  hooks.unlink = undefined;
  hooks.beforeOpen = undefined;
  expect((await readdir(root)).filter((name) => name.includes('.setu-'))).toEqual([]);
  await rm(root, { recursive: true, force: true });
});
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe.skipIf(process.platform === 'win32')('real-inode hard-link races', () => {
  it('snapshot close failure precedes mutation and writeFiles does not try to undo the untouched target', async () => {
    const target = `${root}/AGENTS.md`;
    await writeFile(target, 'prior brief');
    const cause = new Error('snapshot close failed');
    const opened: string[] = [];
    hooks.opened = (path, handle) => {
      opened.push(path);
      if (path !== target) return;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        throw cause;
      };
    };
    const fs = withRegularFileReads(createNodeRuntimeServices().fs!);
    const write = vi.fn(writeRegularFile);
    const remove = vi.fn(fs.rm);
    await expect(
      writeFiles(
        { ...fs, writeRegularFile: write, rm: remove },
        [{ path: target, contents: 'replacement' }],
        { root },
      ),
    ).rejects.toBe(cause);
    expect(write).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    expect(opened).toEqual([target]);
    expect(await readFile(target, 'utf8')).toBe('prior brief');
  });

  it('R4-2 never writes the victim when its target link is unlinked between open and fstat', async () => {
    const victim = `${root}/victim`;
    const target = `${root}/AGENTS.md`;
    await writeFile(victim, 'victim original');
    await link(victim, target);
    hooks.opened = async (path) => {
      if (path === target) await rm(target);
    };
    expect(await writeRegularFile(target, bytes('ATTACKER'), 1024)).toEqual({
      before: bytes('victim original'),
    });
    expect(await readFile(victim, 'utf8')).toBe('victim original');
    expect(await readFile(target, 'utf8')).toBe('ATTACKER');
  });

  it('replaces a hard-linked name planted after snapshot read without writing through it', async () => {
    const victim = `${root}/victim`;
    const target = `${root}/AGENTS.md`;
    await writeFile(victim, 'victim original');
    await writeFile(target, 'prior brief');
    hooks.opened = (path, handle) => {
      if (path !== target) return;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await rm(target);
        await link(victim, target);
      };
    };
    expect(await writeRegularFile(target, bytes('ATTACKER'), 1024)).toEqual({
      before: bytes('prior brief'),
    });
    expect(await readFile(victim, 'utf8')).toBe('victim original');
    expect(await readFile(target, 'utf8')).toBe('ATTACKER');
  });

  it('removes its real temp after rename fails', async () => {
    const target = `${root}/AGENTS.md`;
    hooks.opened = async (path) => {
      if (path.includes('.setu-')) await mkdir(target);
    };
    await expect(writeRegularFile(target, bytes('brief'), 1024)).rejects.toMatchObject({
      name: 'RegularFileWriteError',
      before: undefined,
    });
    expect(await readdir(target)).toEqual([]);
  });

  it('the hook uses real filesystem handles', async () => {
    const handle = await open(`${root}/control`, 'w');
    await handle.close();
    expect(await readdir(root)).toEqual(['control']);
  });
});

describe.skipIf(process.platform === 'win32')('createNewFile without hard links', () => {
  const refuse = (code: string) => (): Promise<void> =>
    Promise.reject(Object.assign(new Error(`${code}: link`), { code }));

  it('creates the file in place with O_EXCL when link is unsupported', async () => {
    for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) {
      const target = `${root}/${code}.json`;
      hooks.link = refuse(code);
      expect(await createNewFile(target, bytes('made'))).toBe(true);
      expect(await readFile(target, 'utf8')).toBe('made');
    }
  });

  it('still refuses an existing file on the fallback, leaving it untouched', async () => {
    const target = `${root}/kept.json`;
    await writeFile(target, 'theirs');
    // link is unsupported, so the O_EXCL fallback is what meets the existing file.
    hooks.link = refuse('EPERM');
    expect(await createNewFile(target, bytes('mine'))).toBe(false);
    expect(await readFile(target, 'utf8')).toBe('theirs');
  });

  it('propagates any other link failure and removes the temp', async () => {
    hooks.link = refuse('EIO');
    await expect(createNewFile(`${root}/io.json`, bytes('x'))).rejects.toThrow('EIO: link');
    await expect(readFile(`${root}/io.json`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves a temp name it could not open alone (EEXIST: not its file)', async () => {
    const target = `${root}/owned.json`;
    let planted: string | undefined;
    hooks.beforeOpen = async (path) => {
      if (!path.includes('.setu-') || planted !== undefined) return;
      // Another writer holds this exact temp name; the exclusive open fails.
      planted = path;
      await writeFile(path, 'theirs');
      throw Object.assign(new Error('EEXIST: open'), { code: 'EEXIST' });
    };
    await expect(createNewFile(target, bytes('mine'))).rejects.toThrow('EEXIST: open');
    expect(await readFile(planted!, 'utf8')).toBe('theirs');
    await rm(planted!);
  });

  it('names a partial file the fallback could not remove', async () => {
    const target = `${root}/stuck.json`;
    hooks.link = refuse('EPERM');
    hooks.opened = (path, handle) => {
      if (path !== target) return;
      handle.write = (() =>
        Promise.reject(Object.assign(new Error('ENOSPC: write'), { code: 'ENOSPC' }))) as never;
    };
    hooks.unlink = (path) =>
      path === target
        ? Promise.reject(Object.assign(new Error('EACCES: unlink'), { code: 'EACCES' }))
        : undefined;
    const error = await createNewFile(target, bytes('made')).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    expect(error?.message).toContain('the partial file could not be removed');
    expect(error?.message).toContain(target);
    expect((error?.cause as AggregateError).errors.map((e: Error) => e.message)).toEqual([
      'ENOSPC: write',
      'EACCES: unlink',
    ]);
    hooks.unlink = undefined;
    await rm(target);
  });

  it('reports only the write error when the partial file is already gone', async () => {
    const target = `${root}/gone.json`;
    hooks.link = refuse('EPERM');
    hooks.opened = (path, handle) => {
      if (path !== target) return;
      handle.write = (() =>
        Promise.reject(Object.assign(new Error('ENOSPC: write'), { code: 'ENOSPC' }))) as never;
    };
    hooks.unlink = (path) =>
      path === target
        ? Promise.reject(Object.assign(new Error('ENOENT: unlink'), { code: 'ENOENT' }))
        : undefined;
    await expect(createNewFile(target, bytes('made'))).rejects.toThrow(/^ENOSPC: write$/);
    hooks.unlink = undefined;
    await rm(target, { force: true });
  });

  it('retries a temp cleanup that fails once after the link', async () => {
    const target = `${root}/brief.json`;
    let failures = 1;
    hooks.unlink = (path) => {
      if (!path.includes('.setu-') || failures === 0) return undefined;
      failures--;
      return Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
    };
    expect(await createNewFile(target, bytes('made'))).toBe(true);
    expect(failures).toBe(0);
    // afterEach finds no temp: the retry removed it.
  });

  it('removes the target when the fallback write fails', async () => {
    const target = `${root}/partial.json`;
    hooks.link = refuse('EPERM');
    hooks.opened = (path, handle) => {
      if (path !== target) return;
      handle.write = (() =>
        Promise.reject(Object.assign(new Error('ENOSPC: write'), { code: 'ENOSPC' }))) as never;
    };
    await expect(createNewFile(target, bytes('made'))).rejects.toThrow('ENOSPC: write');
    await expect(readFile(target, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('propagates a fallback open failure other than EEXIST', async () => {
    const target = `${root}/denied.json`;
    hooks.link = refuse('EPERM');
    hooks.opened = async (path, handle) => {
      if (path !== target) return;
      await handle.close();
      await rm(target);
      throw Object.assign(new Error('EIO: open'), { code: 'EIO' });
    };
    await expect(createNewFile(target, bytes('made'))).rejects.toThrow('EIO: open');
    await expect(readFile(target, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('still throws the link failure when the temp cleanup also fails', async () => {
    hooks.link = refuse('EIO');
    hooks.unlink = (path) =>
      path.includes('.setu-')
        ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }))
        : undefined;
    await expect(createNewFile(`${root}/io2.json`, bytes('x'))).rejects.toThrow('EIO: link');
    hooks.unlink = undefined;
    for (const name of (await readdir(root)).filter((n) => n.includes('.setu-'))) {
      await rm(`${root}/${name}`);
    }
  });

  it('answers created when only the temp cleanup fails after the link', async () => {
    const target = `${root}/held.json`;
    hooks.unlink = (path) =>
      path.includes('.setu-')
        ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }))
        : undefined;
    expect(await createNewFile(target, bytes('made'))).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('made');
    hooks.unlink = undefined;
    // afterEach checks for stray temps: remove the one the scanner "held".
    for (const name of (await readdir(root)).filter((n) => n.includes('.setu-'))) {
      await rm(`${root}/${name}`);
    }
  });
});

describe('temp names', () => {
  const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

  it('keeps at most 64 bytes of the target name, cut between code points', () => {
    const long = nameOf(tempNameFor(`/d/${'a'.repeat(250)}`));
    expect(long).toMatch(new RegExp(`^\\.${'a'.repeat(64)}\\.setu-[a-f0-9]{32}\\.tmp$`));
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255);
    // 'é' is two bytes: 'x' and 31 of them make 63 bytes; a 32nd would make 65.
    const wide = nameOf(tempNameFor(`/d/x${'é'.repeat(40)}`));
    expect(wide.startsWith(`.x${'é'.repeat(31)}.setu-`)).toBe(true);
    // An astral character (4 bytes, two UTF-16 units) is never split.
    const astral = nameOf(tempNameFor(`/d/${'😀'.repeat(20)}`));
    expect(astral.startsWith(`.${'😀'.repeat(16)}.setu-`)).toBe(true);
    expect(nameOf(tempNameFor('/d/short.json'))).toMatch(/^\.short\.json\.setu-[a-f0-9]{32}\.tmp$/);
  });

  it.skipIf(process.platform === 'win32')(
    'creates and replaces a file whose own name is near the 255-byte limit',
    async () => {
      const target = `${root}/${'n'.repeat(250)}.json`;
      expect(await createNewFile(target, bytes('first'))).toBe(true);
      expect(await readFile(target, 'utf8')).toBe('first');
      await writeRegularFile(target, bytes('second'), 1024);
      expect(await readFile(target, 'utf8')).toBe('second');
    },
  );
});
