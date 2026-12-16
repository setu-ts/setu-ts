import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  lstatRegularFile,
  readRegularFile,
  regularFileFlags,
  renameFile,
  withRegularFileReads,
} from '../../../src/utils/node-regular-file.ts';
import { MAX_EXISTING_FILE_BYTES } from '../../../src/utils/file-writer.ts';
import { isMissingPath } from '../../../src/utils/filesystem-errors.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

const exec = promisify(execFile);
let root: string;
beforeAll(async () => {
  const scratch = resolve(process.env['M116_TEST_SCRATCH'] ?? '.tmp');
  await mkdir(scratch, { recursive: true });
  root = await mkdtemp(`${scratch}/m116-bounded-`);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('Node bounded reader', () => {
  it('accepts exactly 1 MiB and refuses 1 MiB + 1', async () => {
    for (const size of [MAX_EXISTING_FILE_BYTES, MAX_EXISTING_FILE_BYTES + 1]) {
      const path = `${root}/${size}`;
      await writeFile(path, new Uint8Array(size).fill(65));
      if (size === MAX_EXISTING_FILE_BYTES) {
        expect(await readRegularFile(path, MAX_EXISTING_FILE_BYTES)).toEqual(
          new Uint8Array(size).fill(65),
        );
      } else {
        await expect(readRegularFile(path, MAX_EXISTING_FILE_BYTES)).rejects.toThrow(
          'expected a regular file at most 1 MiB',
        );
      }
      await rm(path);
    }
  });

  it('accepts short and empty regular files', async () => {
    for (const text of ['', 'hello']) {
      const path = `${root}/short`;
      await writeFile(path, text);
      expect(new TextDecoder().decode(await readRegularFile(path, 10))).toBe(text);
    }
  });

  it('preserves ENOENT and refuses a directory', async () => {
    const missing = await readRegularFile(`${root}/missing`, 10).catch((cause) => cause);
    expect(missing.code).toBe('ENOENT');
    expect(isMissingPath(missing)).toBe(true);
    await expect(readRegularFile(root, 10)).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO promptly',
    async () => {
      const path = `${root}/pipe`;
      await exec('mkfifo', [path]);
      await expect(readRegularFile(path, MAX_EXISTING_FILE_BYTES)).rejects.toThrow(
        'expected a regular file at most 1 MiB',
      );
    },
    1500,
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a symbolic link without reading the target',
    async () => {
      const path = `${root}/device`;
      const probePath = `${root}/handle-probe`;
      await writeFile(probePath, '');
      await symlink(probePath, path);
      const probe = await open(probePath, 'r');
      const prototype = Object.getPrototypeOf(probe) as Pick<FileHandle, 'read'>;
      await probe.close();
      const read = vi.spyOn(prototype, 'read');
      try {
        await expect(readRegularFile(path, MAX_EXISTING_FILE_BYTES)).rejects.toThrow(
          'is a symbolic link; Setu does not read through links',
        );
        expect(read).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
    },
    1500,
  );

  it('uses available platform flags', () => {
    expect(regularFileFlags({ O_RDONLY: 1 })).toBe(1);
    expect(regularFileFlags({ O_RDONLY: 1, O_NONBLOCK: 2, O_NOCTTY: 4 })).toBe(7);
  });

  it('binds every adapter method, including optional methods', async () => {
    const fs = createFakeFs({ '/file': 'value' });
    const receiver = {
      ...fs,
      readFile(path: string) {
        expect(this).toBe(receiver);
        return fs.readFile(path);
      },
      readStream() {
        expect(this).toBe(receiver);
        return Promise.resolve(new ReadableStream<Uint8Array>());
      },
    };
    const wrapped = withRegularFileReads(receiver);
    expect(new TextDecoder().decode(await wrapped.readFile('/file'))).toBe('value');
    await wrapped.writeFile('/other', new Uint8Array());
    expect((await wrapped.stat('/other')).isFile).toBe(true);
    expect(await wrapped.readdir('')).toContain('file');
    await wrapped.mkdir('/dir');
    await wrapped.rm('/other');
    expect(await wrapped.realPath!('/file')).toBe('/file');
    expect(await wrapped.readStream!('/file')).toBeInstanceOf(ReadableStream);
    const { realPath, ...withoutOptionals } = fs;
    expect(realPath).toBeDefined();
    expect(withRegularFileReads(withoutOptionals).realPath).toBeUndefined();
    expect(withRegularFileReads(withoutOptionals).readStream).toBeUndefined();
    expect(wrapped.readRegularFile).toBe(readRegularFile);
  });
});

describe('renameFile and the regular-leaf check', () => {
  it('moves a regular file and leaves nothing at the source', async () => {
    const from = `${root}/movable`;
    const to = `${root}/sub/moved`;
    await mkdir(`${root}/sub`, { recursive: true });
    await writeFile(from, 'moved body');
    await renameFile(from, to);
    await expect(lstat(from)).rejects.toThrow();
    expect(await readFile(to, 'utf8')).toBe('moved body');
  });

  it('refuses an existing destination with EEXIST and replaces nothing', async () => {
    const from = `${root}/incoming`;
    const to = `${root}/kept`;
    await writeFile(from, 'incoming');
    await writeFile(to, 'kept');
    const refusal = await renameFile(from, to).catch((cause: unknown) => cause);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as { code?: string }).code).toBe('EEXIST');
    expect(await readFile(to, 'utf8')).toBe('kept');
    expect(await readFile(from, 'utf8')).toBe('incoming');
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO at the source without opening it',
    { timeout: 1500 },
    async () => {
      const path = `${root}/move-pipe`;
      const target = `${root}/move-target`;
      await exec('mkfifo', [path]);
      await renameFile(path, target).catch(() => undefined);
      await expect(lstat(target)).rejects.toThrow();
      expect((await lstat(path)).isFile()).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a symbolic link at the source without following it',
    { timeout: 1500 },
    async () => {
      const target = `${root}/link-body`;
      const from = `${root}/link`;
      const to = `${root}/link-moved`;
      await writeFile(target, 'body');
      await symlink(target, from);
      await renameFile(from, to).catch(() => undefined);
      await expect(lstat(to)).rejects.toThrow();
      expect((await lstat(from)).isSymbolicLink()).toBe(true);
      expect(await readFile(target, 'utf8')).toBe('body');
    },
  );

  it('checks the leaf by its own metadata, never opening it', async () => {
    const regular = `${root}/leaf-regular`;
    await writeFile(regular, 'x');
    await expect(lstatRegularFile(regular)).resolves.toBeUndefined();
    await expect(lstatRegularFile(`${root}/leaf-missing`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const injected = { lstat: () => Promise.resolve({ isFile: () => false }) };
    await expect(lstatRegularFile(`${root}/leaf-special`, injected)).rejects.toThrow(
      'expected a regular file',
    );
    await expect(
      renameFile(`${root}/leaf-special`, `${root}/leaf-moved`, {
        lstat: injected.lstat,
        rename: () => Promise.reject(new Error('rename must not be reached')),
      }),
    ).rejects.toThrow('expected a regular file to move');
    const refusingDestination = {
      lstat: (path: string) =>
        path === `${root}/leaf-dest`
          ? Promise.reject(
              Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
            )
          : Promise.resolve({ isFile: () => true }),
      rename: () => Promise.reject(new Error('rename must not be reached')),
    };
    await expect(
      renameFile(`${root}/leaf-regular`, `${root}/leaf-dest`, refusingDestination),
    ).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('readRegularFile ENXIO mapping', () => {
  const enxio = Object.assign(new Error('ENXIO: no such device or address'), { code: 'ENXIO' });
  const injectedIo = (lstat: () => Promise<{ isFile: () => boolean }>) =>
    ({
      open: () => Promise.reject(enxio),
      lstat,
    }) as unknown as {
      open: (path: string, flags: number) => Promise<FileHandle>;
      lstat: (path: string) => Promise<{ isFile(): boolean }>;
    };

  it('refuses a special file that answered ENXIO', async () => {
    await expect(
      readRegularFile(
        `${root}/enxio-special`,
        10,
        injectedIo(() => Promise.resolve({ isFile: () => false })),
      ),
    ).rejects.toThrow('expected a regular file at most 1 MiB');
  });

  it('keeps the ENXIO of a regular file', async () => {
    await expect(
      readRegularFile(
        `${root}/enxio-regular`,
        10,
        injectedIo(() => Promise.resolve({ isFile: () => true })),
      ),
    ).rejects.toBe(enxio);
  });

  it('keeps the ENXIO when the leaf metadata cannot be read', async () => {
    await expect(
      readRegularFile(
        `${root}/enxio-unreadable`,
        10,
        injectedIo(() => Promise.reject(new Error('metadata refused'))),
      ),
    ).rejects.toBe(enxio);
  });
});

describe('canWrite and directoryOwnership on the wrapped filesystem', () => {
  it('answers writable, creatable and unwritable paths', { timeout: 1500 }, async () => {
    const wrapped = withRegularFileReads(createFakeFs());
    const writableFile = `${root}/writable.txt`;
    await writeFile(writableFile, 'x');
    expect(await wrapped.canWrite!(writableFile)).toBe(true);
    // A missing file in a writable directory is created, so it is writable.
    expect(await wrapped.canWrite!(`${root}/absent.txt`)).toBe(true);
    const owned = await wrapped.directoryOwnership!(writableFile);
    expect(owned.uid).toBe(process.getuid?.());
    expect(owned.isSymbolicLink).toBe(false);
    expect(owned.isDirectory).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'answers false for a file in an unwritable directory',
    { timeout: 1500 },
    async () => {
      const wrapped = withRegularFileReads(createFakeFs());
      const dir = `${root}/locked-dir`;
      await mkdir(dir);
      await chmod(dir, 0o500);
      try {
        expect(await wrapped.canWrite!(`${dir}/file`)).toBe(false);
      } finally {
        await chmod(dir, 0o700);
      }
    },
  );

  it.skipIf(process.platform === 'win32')('describes a link as a link', async () => {
    const wrapped = withRegularFileReads(createFakeFs());
    const file = `${root}/owned.txt`;
    await writeFile(file, 'x');
    const link = `${root}/owned-link`;
    await symlink(file, link);
    expect((await wrapped.directoryOwnership!(link)).isSymbolicLink).toBe(true);
  });

  it('describes a directory as a directory', async () => {
    const wrapped = withRegularFileReads(createFakeFs());
    expect((await wrapped.directoryOwnership!(root)).isDirectory).toBe(true);
  });
});
