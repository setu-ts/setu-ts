/**
 * Local provider `stat`/`list`/`getRange`/`copy`/`move` behaviour that the
 * shared table cannot express: hidden temporary files, links that leave
 * the root or loop back to a parent, entries vanishing mid-walk,
 * unsupported file systems, and abandoned range streams.
 *
 * @module
 */
import { chmod, lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { httpStatusHintOf, StorageOperationUnsupportedError } from '@setu-ts/common';
import type { IFileSystem } from '@setu-ts/common';
import { tempDir } from '../../../../test/node-helpers.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';

/** Runs `run` over a fresh real root, removed afterwards. */
async function withRealRoot(
  run: (provider: LocalStorageProvider, root: string, directory: string) => Promise<void>,
): Promise<void> {
  const directory = await tempDir({ prefix: 'setu-local-operations-' });
  const root = `${directory}/root`;
  const runtime = await createNodeRuntimeServices();
  const provider = new LocalStorageProvider(runtime.fs, { rootDir: root });
  await provider.connect();
  try {
    await run(provider, root, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Reads a stream fully into one array. */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  return chunks;
}

/** A fake file system over a flat store, with call counters. */
function makeFakeFs() {
  const store = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/root']);
  const calls = { readFile: 0, writeFile: 0, stat: 0, readdir: 0, rename: 0 };
  const enoent = (path: string): Error =>
    Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  const fs = {
    readFile(path: string) {
      calls.readFile += 1;
      const data = store.get(path);
      return data === undefined ? Promise.reject(enoent(path)) : Promise.resolve(data);
    },
    writeFile(path: string, data: Uint8Array) {
      calls.writeFile += 1;
      store.set(path, data);
      return Promise.resolve();
    },
    stat(path: string) {
      calls.stat += 1;
      if (dirs.has(path)) {
        return Promise.resolve({ isFile: false, isDirectory: true, size: 0 });
      }
      const data = store.get(path);
      if (data === undefined) return Promise.reject(enoent(path));
      return Promise.resolve({
        isFile: true,
        isDirectory: false,
        size: data.length,
        mtime: new Date(0),
      });
    },
    rm(path: string) {
      if (!store.delete(path) && !dirs.has(path)) return Promise.reject(enoent(path));
      return Promise.resolve();
    },
    rename(from: string, to: string) {
      calls.rename += 1;
      const data = store.get(from);
      if (data === undefined) return Promise.reject(enoent(from));
      store.delete(from);
      store.set(to, data);
      return Promise.resolve();
    },
    realPath(path: string): Promise<string> {
      return Promise.resolve(path);
    },
    readdir(path: string) {
      calls.readdir += 1;
      if (!dirs.has(path)) return Promise.reject(enoent(path));
      const prefix = `${path}/`;
      const names = new Set<string>();
      for (const key of [...store.keys(), ...dirs]) {
        if (key.startsWith(prefix) && key.length > prefix.length) {
          const head = key.slice(prefix.length).split('/')[0];
          if (head !== '') names.add(head);
        }
      }
      return Promise.resolve([...names]);
    },
    mkdir(path: string): Promise<void> {
      dirs.add(path);
      return Promise.resolve();
    },
  };
  return { fs: fs as unknown as IFileSystem, store, dirs, calls };
}

describe('local list hides temporary files', () => {
  it('omits .setu-upload-* and .setu-write-probe-* at every level', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('keep.txt', new Uint8Array([1]));
      await provider.put('sub/keep2.txt', new Uint8Array([2]));
      await writeFile(`${root}/.setu-upload-123`, new Uint8Array([9]));
      await writeFile(`${root}/.setu-write-probe-456`, new Uint8Array([9]));
      await writeFile(`${root}/sub/.setu-upload-789`, new Uint8Array([9]));
      const found = await provider.list();
      expect(found.objects.map((object) => object.key)).toEqual(['keep.txt', 'sub/keep2.txt']);
      expect(found.cursor).toBeUndefined();
    });
  });

  it('sorts by UTF-8 byte order over the whole key, not per folder', async () => {
    await withRealRoot(async (provider) => {
      await provider.put('a1', new Uint8Array([1]));
      await provider.put('a/b', new Uint8Array([2]));
      await provider.put('a-b', new Uint8Array([3]));
      const found = await provider.list();
      expect(found.objects.map((object) => object.key)).toEqual(['a-b', 'a/b', 'a1']);
    });
  });
});

describe('local list and links', () => {
  it('skips links that resolve outside the root', async () => {
    await withRealRoot(async (provider, root, directory) => {
      const outside = `${directory}/outside`;
      await mkdir(outside);
      await writeFile(`${outside}/secret`, new Uint8Array([9]));
      await symlink(`${outside}/secret`, `${root}/escape`);
      await mkdir(`${outside}/folder`);
      await writeFile(`${outside}/folder/hidden`, new Uint8Array([9]));
      await symlink(`${outside}/folder`, `${root}/outdir`);
      await provider.put('real.txt', new Uint8Array([1]));
      const found = await provider.list();
      expect(found.objects.map((object) => object.key)).toEqual(['real.txt']);
      await expect(provider.get('escape')).rejects.toThrow('outside the storage root');
    });
  });

  it('lists a folder under its own name and under the names of links to it', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('m/file.txt', new Uint8Array([1]));
      await symlink(`${root}/m`, `${root}/a`);
      await symlink(`${root}/m`, `${root}/z`);
      const found = await provider.list();
      expect(found.objects.map((object) => object.key)).toEqual([
        'a/file.txt',
        'm/file.txt',
        'z/file.txt',
      ]);
      const page = await provider.list({ prefix: 'm/' });
      expect(page.objects.map((object) => object.key)).toEqual(['m/file.txt']);
    });
  });

  it('cannot loop on a link to a parent folder or to itself', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('top.txt', new Uint8Array([1]));
      await provider.put('sub/deep.txt', new Uint8Array([2]));
      await symlink(root, `${root}/sub/up`);
      await symlink(`${root}/sub`, `${root}/sub/self`);
      const found = await provider.list();
      expect(found.objects.map((object) => object.key)).toEqual(['sub/deep.txt', 'top.txt']);
    });
  });
});

describe('local list ignores entries that vanish during the walk', () => {
  it('skips a file that vanishes between the listing and the stat', async () => {
    const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const fs = {
      readFile: () => Promise.reject(enoent()),
      writeFile: () => Promise.resolve(),
      stat: (path: string) =>
        path === '/root/real'
          ? Promise.resolve({ isFile: true, isDirectory: false, size: 1, mtime: new Date(0) })
          : Promise.reject(enoent()),
      rm: () => Promise.resolve(),
      rename: () => Promise.resolve(),
      realPath: (path: string) => Promise.resolve(path),
      readdir: (path: string) =>
        path === '/root' ? Promise.resolve(['ghost', 'real']) : Promise.reject(enoent()),
      mkdir: () => Promise.resolve(),
    } as unknown as IFileSystem;
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const found = await provider.list();
    expect(found.objects.map((object) => object.key)).toEqual(['real']);
  });

  it('skips a folder that vanishes before it is read', async () => {
    const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const fs = {
      readFile: () => Promise.reject(enoent()),
      writeFile: () => Promise.resolve(),
      stat: (path: string) => {
        if (path === '/root/gone')
          return Promise.resolve({ isFile: false, isDirectory: true, size: 0 });
        if (path === '/root/real')
          return Promise.resolve({ isFile: true, isDirectory: false, size: 1 });
        return Promise.reject(enoent());
      },
      rm: () => Promise.resolve(),
      rename: () => Promise.resolve(),
      realPath: (path: string) => Promise.resolve(path),
      readdir: (path: string) => {
        if (path === '/root') return Promise.resolve(['gone', 'real']);
        return Promise.reject(enoent());
      },
      mkdir: () => Promise.resolve(),
    } as unknown as IFileSystem;
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const found = await provider.list();
    expect(found.objects.map((object) => object.key)).toEqual(['real']);
  });
});

describe('local unsupported file systems do no work', () => {
  it('copy and move refuse without rename, leaving the source untouched', async () => {
    const { fs, store, calls } = makeFakeFs();
    const { rename: _rename, ...withoutRename } = fs;
    store.set('/root/source', new Uint8Array([1, 2]));
    const provider = new LocalStorageProvider(withoutRename, { rootDir: '/root' });
    await provider.connect();
    calls.writeFile = 0;
    await expect(provider.copy('source', 'target')).rejects.toMatchObject({
      provider: 'local',
      operation: 'copy',
    });
    await expect(provider.move('source', 'target')).rejects.toMatchObject({
      provider: 'local',
      operation: 'move',
    });
    await expect(provider.copy('source', 'target')).rejects.toBeInstanceOf(
      StorageOperationUnsupportedError,
    );
    expect(calls.writeFile).toBe(0);
    expect(calls.readFile).toBe(0);
    expect([...store.keys()]).toEqual(['/root/source']);
  });

  it('list refuses without readdir, before any stat', async () => {
    const { fs, calls } = makeFakeFs();
    const { readdir: _readdir, ...withoutReaddir } = fs;
    const provider = new LocalStorageProvider(withoutReaddir as unknown as IFileSystem, {
      rootDir: '/root',
    });
    await provider.connect();
    await provider.put('a', new Uint8Array([1]));
    calls.stat = 0;
    await expect(provider.list()).rejects.toMatchObject({
      provider: 'local',
      operation: 'list',
    });
    await expect(provider.list()).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(calls.stat).toBe(0);
  });
});

describe('local getRange releases an abandoned stream', () => {
  it('hands the file system stream over untouched, with the range', async () => {
    const { fs } = makeFakeFs();
    let released = false;
    const seen: { path: string; options?: { start?: number; end?: number } }[] = [];
    const withStream = {
      ...fs,
      readStream: (path: string, options?: { start?: number; end?: number }) => {
        seen.push({ path, ...(options === undefined ? {} : { options }) });
        return Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([3, 4, 5]));
              controller.close();
            },
            cancel() {
              released = true;
            },
          }),
        );
      },
    } as unknown as IFileSystem;
    const provider = new LocalStorageProvider(withStream, { rootDir: '/root' });
    await provider.connect();
    // The fake stat reports no stored file by default; seed one through put.
    await provider.put('data', new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    const stream = await provider.getRange!('data', { start: 2, end: 4 });
    expect(stream).not.toBeNull();
    expect(seen).toEqual([{ path: '/root/data', options: { start: 2, end: 4 } }]);
    await stream!.cancel();
    expect(released).toBe(true);
  });

  it('without readStream, reads once and slices the range', async () => {
    const { fs, store } = makeFakeFs();
    store.set('/root/data', new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const chunks = await readAll((await provider.getRange!('data', { start: 3, end: 5 }))!);
    expect(chunks).toEqual([new Uint8Array([3, 4, 5])]);
  });

  it('answers null for a missing object and 416 at the size', async () => {
    const { fs, store } = makeFakeFs();
    store.set('/root/data', new Uint8Array([1, 2, 3]));
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    expect(await provider.getRange!('missing', { start: 0 })).toBeNull();
    const error = await provider.getRange!('data', { start: 3 }).then(
      () => undefined,
      (raised: unknown) => raised as Error,
    );
    expect(httpStatusHintOf(error)?.status).toBe(416);
    expect(httpStatusHintOf(error)?.title).toBe('Range Not Satisfiable');
  });
});

describe('local stat, copy and move at the provider', () => {
  it('stat guesses the content type from the name and reports no metadata', async () => {
    const { fs, store, dirs } = makeFakeFs();
    store.set('/root/report.pdf', new Uint8Array([1, 2, 3]));
    dirs.add('/root/folder');
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const details = await provider.stat!('report.pdf');
    expect(details).toMatchObject({
      key: 'report.pdf',
      size: 3,
      contentType: 'application/pdf',
      metadata: {},
    });
    expect(details?.lastModified).toBeInstanceOf(Date);
    expect(await provider.stat!('missing')).toBeNull();
    expect(await provider.stat!('folder')).toBeNull();
  });

  it('copy returns false for a missing source or a folder, and creates target folders', async () => {
    const { fs, store, dirs } = makeFakeFs();
    store.set('/root/source', new Uint8Array([7, 8]));
    dirs.add('/root/folder');
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    expect(await provider.copy!('missing', 'target')).toBe(false);
    expect(await provider.copy!('folder', 'target')).toBe(false);
    expect(await provider.copy!('source', 'nested/target')).toBe(true);
    expect(store.get('/root/nested/target')).toEqual(new Uint8Array([7, 8]));
    expect(store.get('/root/source')).toEqual(new Uint8Array([7, 8]));
  });

  it('copy onto itself changes nothing, and reports existence', async () => {
    const { fs, store } = makeFakeFs();
    store.set('/root/same', new Uint8Array([4, 5]));
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    expect(await provider.copy!('same', 'same')).toBe(true);
    expect(await provider.copy!('gone', 'gone')).toBe(false);
    expect(store.get('/root/same')).toEqual(new Uint8Array([4, 5]));
  });

  it('move returns false for a missing source or a folder, and renames', async () => {
    const { fs, store, dirs } = makeFakeFs();
    store.set('/root/from', new Uint8Array([7, 8]));
    dirs.add('/root/folder');
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    expect(await provider.move!('missing', 'to')).toBe(false);
    expect(await provider.move!('folder', 'to')).toBe(false);
    expect(await provider.move!('from', 'nested/to')).toBe(true);
    expect(store.has('/root/from')).toBe(false);
    expect(store.get('/root/nested/to')).toEqual(new Uint8Array([7, 8]));
  });

  it('move onto itself never deletes the object', async () => {
    const { fs, store } = makeFakeFs();
    store.set('/root/same', new Uint8Array([4, 5]));
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    expect(await provider.move!('same', 'same')).toBe(true);
    expect(await provider.move!('gone', 'gone')).toBe(false);
    expect(store.get('/root/same')).toEqual(new Uint8Array([4, 5]));
  });
});

describe('local list reads only what its page needs', () => {
  it('pages every key once, in byte order, whatever the page size', async () => {
    await withRealRoot(async (provider) => {
      const keys = [
        'a-b',
        'a.txt',
        'a/b',
        'a/b0',
        'a/c/d',
        'a0',
        'b',
        '\u{feff}bom',
        '\u{e000}private',
        '\u{1f600}emoji',
      ];
      const encoder = new TextEncoder();
      const inOrder = [...keys].sort((left, right) =>
        Buffer.compare(encoder.encode(left), encoder.encode(right)),
      );
      for (const key of keys) await provider.put(key, new Uint8Array([1]));
      for (const limit of [1, 2, 3, 100]) {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await provider.list({ limit, ...(cursor === undefined ? {} : { cursor }) });
          seen.push(...page.objects.map((object) => object.key));
          cursor = page.cursor;
        } while (cursor !== undefined && seen.length <= keys.length);
        expect(seen).toEqual(inOrder);
      }
    });
  });

  it('looks at no file before the cursor and at one past the page', async () => {
    const { fs, calls } = manyFiles(1_000);
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const first = await provider.list({ limit: 10 });
    expect(calls.stat).toBeLessThanOrEqual(12);
    calls.stat = 0;
    const second = await provider.list({ limit: 10, cursor: first.cursor! });
    expect(second.objects[0]!.key).toBe('f0010');
    expect(calls.stat).toBeLessThanOrEqual(12);
  });

  /** A root holding `count` files, counting each `stat`. */
  function manyFiles(count: number): { fs: IFileSystem; calls: { stat: number } } {
    const names = Array.from({ length: count }, (_, at) => `f${String(at).padStart(4, '0')}`);
    const calls = { stat: 0 };
    const fs = {
      readdir: () => Promise.resolve(names),
      stat: (path: string) => {
        calls.stat += 1;
        return Promise.resolve({
          isFile: path !== '/root',
          isDirectory: path === '/root',
          size: 1,
        });
      },
      realPath: (path: string) => Promise.resolve(path),
      mkdir: () => Promise.resolve(),
      writeFile: () => Promise.resolve(),
      rename: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    } as unknown as IFileSystem;
    return { fs, calls };
  }

  it('skips a link that leads back to itself', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('real', new Uint8Array([1]));
      await symlink(`${root}/loop`, `${root}/loop`);
      expect((await provider.list()).objects.map((object) => object.key)).toEqual(['real']);
    });
  });

  it.skipIf(process.getuid?.() === 0)('rejects on a folder it may not read', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('real', new Uint8Array([1]));
      await mkdir(`${root}/closed`);
      await chmod(`${root}/closed`, 0);
      try {
        await expect(provider.list()).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await chmod(`${root}/closed`, 0o700);
      }
    });
  });
});

describe('local copy and move with a link in the root', () => {
  const one = new Uint8Array([1]);
  const two = new Uint8Array([2]);

  it.each(['put', 'copy', 'move'] as const)(
    '%s replaces a link at the target and keeps the file it names',
    async (method) => {
      await withRealRoot(async (provider, root) => {
        await provider.put('data', one);
        await provider.put('source', two);
        await symlink(`${root}/data`, `${root}/alias`);
        if (method === 'put') await provider.put('alias', two);
        else await provider[method]('source', 'alias');
        expect(await provider.get('data')).toEqual(one);
        expect(await provider.get('alias')).toEqual(two);
        expect((await lstat(`${root}/alias`)).isSymbolicLink()).toBe(false);
      });
    },
  );

  it('moving a link moves the file it leads to', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('data', one);
      await symlink(`${root}/data`, `${root}/alias`);
      expect(await provider.move('alias', 'folder/new')).toBe(true);
      expect(await provider.get('folder/new')).toEqual(one);
      expect(await provider.exists('data')).toBe(false);
      expect(await provider.exists('alias')).toBe(false);
    });
  });

  it('moving a file onto a link to it keeps the bytes', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('data', one);
      await symlink(`${root}/data`, `${root}/alias`);
      expect(await provider.move('data', 'alias')).toBe(true);
      expect(await provider.get('alias')).toEqual(one);
      expect(await provider.exists('data')).toBe(false);
    });
  });

  it('a key that links to the root itself is refused before anything is written', async () => {
    const written: string[] = [];
    const provider = new LocalStorageProvider(
      {
        realPath: (path: string) => Promise.resolve(path === '/up/root/here' ? '/up/root' : path),
        stat: (path: string) =>
          Promise.resolve({
            isFile: path !== '/up/root',
            isDirectory: path === '/up/root',
            size: 1,
          }),
        readFile: () => Promise.resolve(one),
        writeFile: (path: string) => Promise.resolve(void written.push(path)),
        rename: () => Promise.resolve(),
        rm: () => Promise.resolve(),
        mkdir: () => Promise.resolve(),
      } as unknown as IFileSystem,
      { rootDir: '/up/root' },
    );
    await provider.connect();
    // Connecting writes a check of its own.
    written.length = 0;
    await expect(provider.put('here', one)).rejects.toThrow('names a folder');
    await expect(provider.copy('source', 'here')).rejects.toThrow('names a folder');
    expect(written).toEqual([]);
  });

  it('moving a link onto itself through a linked folder keeps the object', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('data', one);
      await symlink(`${root}/data`, `${root}/alias`);
      await symlink('.', `${root}/here`);
      expect(await provider.move('alias', 'here/alias')).toBe(true);
      expect(await provider.get('alias')).toEqual(one);
    });
  });

  it('moving a file between spellings of its name keeps it where case is ignored', async () => {
    const files = new Map<string, Uint8Array>([['/root/report.txt', one]]);
    const onDisk = (path: string): string | undefined =>
      [...files.keys()].find((name) => name.toLowerCase() === path.toLowerCase());
    const found = (path: string): string => {
      const name = onDisk(path);
      if (name === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return name;
    };
    const attempt = <T>(run: () => T): Promise<T> => new Promise((resolve) => resolve(run()));
    const fs = {
      realPath: (path: string) => attempt(() => (path === '/root' ? path : found(path))),
      stat: (path: string) =>
        attempt(() => ({ isFile: found(path) !== '', isDirectory: false, size: 1 })),
      readFile: (path: string) => attempt(() => files.get(found(path))!),
      writeFile: (path: string, data: Uint8Array) => attempt(() => void files.set(path, data)),
      rm: (path: string) => attempt(() => void files.delete(found(path))),
      rename: (from: string, to: string) =>
        attempt(() => {
          const data = files.get(found(from))!;
          files.delete(found(from));
          const name = onDisk(to) ?? to;
          files.set(name, data);
        }),
      mkdir: () => Promise.resolve(),
    } as unknown as IFileSystem;
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    expect(await provider.move('REPORT.TXT', 'Report.txt')).toBe(true);
    expect([...files.values()]).toEqual([one]);
  });

  it.each(['put', 'copy', 'move'] as const)(
    '%s onto a linked folder is refused and keeps what the folder holds',
    async (method) => {
      await withRealRoot(async (provider, root) => {
        await provider.put('folder/file', one);
        await provider.put('source', two);
        await symlink(`${root}/folder`, `${root}/shared`);
        const write =
          method === 'put' ? provider.put('shared', two) : provider[method]('source', 'shared');
        await expect(write).rejects.toThrow('names a folder');
        expect(await provider.get('shared/file')).toEqual(one);
        expect(await provider.get('source')).toEqual(two);
      });
    },
  );

  it('moving a link onto the file it names changes nothing', async () => {
    await withRealRoot(async (provider, root) => {
      await provider.put('data', one);
      await symlink(`${root}/data`, `${root}/alias`);
      expect(await provider.move('alias', 'data')).toBe(true);
      expect(await provider.get('data')).toEqual(one);
    });
  });
});

describe('a source removed while local copy or move runs', () => {
  it('answers false from the call that lost', async () => {
    await withRealRoot(async (provider) => {
      for (let round = 0; round < 20; round += 1) {
        await provider.put('a', new Uint8Array([1]));
        const results = await Promise.all([provider.move('a', 'b'), provider.move('a', 'c')]);
        expect(results.filter(Boolean)).toHaveLength(1);
        await provider.put('a', new Uint8Array([1]));
        const [copied] = await Promise.all([provider.copy('a', 'd'), provider.delete('a')]);
        expect(typeof copied).toBe('boolean');
      }
    });
  });
});
