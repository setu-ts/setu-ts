/**

 * Tests for {@linkcode LocalStorageProvider}.
 *
 * @module
 */
import { lstat, mkdir, readdir, rm, symlink } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { httpStatusHintOf } from '@setu-ts/common';
import { tempDir } from '../../../../test/node-helpers.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';

describe('LocalStorageProvider', () => {
  it('replaces a dangling file symlink and leaves its target absent', async () => {
    const directory = await tempDir({ prefix: 'setu-local-put-' });
    const root = `${directory}/root`;
    const path = `${root}/object`;
    const outside = `${directory}/outside`;
    const runtime = await createNodeRuntimeServices();
    const provider = new LocalStorageProvider(runtime.fs, { rootDir: root });
    try {
      await mkdir(outside);
      await provider.connect();
      await symlink(`${outside}/missing`, path);
      const data = new Uint8Array([1, 2, 3]);
      await provider.put('object', data);
      expect(await readdir(outside)).toEqual([]);
      expect((await lstat(path)).isFile()).toBe(true);
      expect(new Uint8Array((await provider.get('object'))!)).toEqual(data);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses buffered writes when the filesystem cannot rename', async () => {
    const { fs, store } = makeFakeFs();
    const withoutRename = { ...fs };
    delete withoutRename.rename;
    const provider = new LocalStorageProvider(withoutRename, { rootDir: '/root' });
    await expect(provider.put('object', new Uint8Array([1]))).rejects.toMatchObject({
      provider: 'local',
      operation: 'put',
    });
    expect(store.size).toBe(0);
  });

  it.each([false, true])(
    'preserves the rename error when cleanup failure is %s',
    async (failCleanup) => {
      const { fs, store } = makeFakeFs();
      const failure = new Error('rename failed');
      const provider = new LocalStorageProvider(
        {
          ...fs,
          rename: () => Promise.reject(failure),
          rm: (file) => {
            if (failCleanup) return Promise.reject(new Error('cleanup failed'));
            return fs.rm(file);
          },
        },
        { rootDir: '/root' },
      );
      const key = '/root/object';
      const original = new Uint8Array([1]);
      store.set(key, original);
      await expect(provider.put('object', new Uint8Array([2]))).rejects.toBe(failure);
      expect(store.get(key)).toBe(original);
      expect(store.size).toBe(failCleanup ? 2 : 1);
    },
  );

  function makeFakeFs(options?: { readonly writable?: boolean }) {
    const store = new Map<string, Uint8Array>();
    /** Directories `mkdir` has created — a real fs reports these to `stat`. */
    const dirs = new Set<string>();
    const writable = options?.writable ?? true;

    return {
      fs: {
        readFile(path: string) {
          const data = store.get(path);
          if (data === undefined)
            throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
          return Promise.resolve(data);
        },
        writeFile(path: string, data: Uint8Array) {
          // A real file system refuses the write, not the stat, when the
          // process lacks write permission — modelling it any other way would
          // hide X8-9 rather than reproduce it.
          if (!writable) {
            return Promise.reject(
              new Error(`PermissionDenied: Requires write access to "${path}"`),
            );
          }
          store.set(path, data);
          return Promise.resolve();
        },
        stat(path: string) {
          // Directories exist independently of any file stored under them, so
          // `stat('/root')` must succeed once the root has been created. The
          // previous fake reported ENOENT for every directory, which is not
          // how a file system behaves. `isFile`/`isDirectory` are what a real
          // stat reports and what exists/delete/getStream read.
          if (dirs.has(path)) {
            return { isFile: false, isDirectory: true, size: 0 };
          }
          if (!store.has(path))
            throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
          return {
            isFile: true,
            isDirectory: false,
            size: store.get(path)!.length,
          };
        },
        rm(path: string) {
          if (!store.has(path))
            throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
          store.delete(path);
          return Promise.resolve();
        },
        rename(from: string, to: string): Promise<void> {
          const data = store.get(from);
          if (data === undefined)
            throw Object.assign(new Error(`ENOENT: ${from}`), { code: 'ENOENT' });
          store.delete(from);
          store.set(to, data);
          return Promise.resolve();
        },
        realPath(p: string): Promise<string> {
          return Promise.resolve(p);
        },
        readdir(_path: string): Promise<readonly string[]> {
          return Promise.resolve([]);
        },
        mkdir(path: string, _options?: { readonly recursive?: boolean }): Promise<void> {
          if (!writable) {
            return Promise.reject(
              new Error(`PermissionDenied: Requires write access to "${path}"`),
            );
          }
          dirs.add(path);
          return Promise.resolve();
        },
      } as unknown as import('@setu-ts/common').IFileSystem,
      store,
      dirs,
    };
  }

  it('connect rejects when runtime.fs is absent', async () => {
    // A rejection rather than a synchronous throw, so a caller using `.catch()`
    // on this `Promise`-typed method reaches it (the M52b/M52c defect class).
    const provider = new LocalStorageProvider(undefined, {});
    await expect(provider.connect()).rejects.toThrow(
      'LocalStorageProvider requires runtime.fs which is not available on this runtime',
    );
  });

  it('connect succeeds when fs is present', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, {});
    await provider.connect();
    expect(provider.isReady()).toBe(true);
  });

  it('put → get round-trip over fake fs', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const data = new Uint8Array([1, 2, 3]);
    await provider.put('sub/file.bin', data);
    const result = await provider.get('sub/file.bin');
    expect(result).toEqual(data);
  });

  it('get returns null for missing file', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const result = await provider.get('nonexistent');
    expect(result).toBeNull();
  });

  it('delete returns true when file exists', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    await provider.put('del-me', new Uint8Array([1]));
    const result = await provider.delete('del-me');
    expect(result).toBe(true);
  });

  it('delete returns false when file is missing', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const result = await provider.delete('missing');
    expect(result).toBe(false);
  });

  it('exists returns true for present file', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    await provider.put('ex', new Uint8Array([1]));
    expect(await provider.exists('ex')).toBe(true);
  });

  it('exists returns false for missing file', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    expect(await provider.exists('nope')).toBe(false);
  });

  // `threwSync` is for legibility, not discrimination: a bare `await
  // expect(...).rejects` also fails on a synchronous throw, but as an
  // uncaught error rather than an assertion. Capturing it makes the report
  // name the property under test. See assert-connected-rejects.test.ts.
  it('getSignedUrl rejects with the documented message, never a sync throw', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    let threwSync = false;
    let promise: Promise<string> | undefined;
    try {
      promise = provider.getSignedUrl('key', { expiresIn: 60 });
    } catch {
      threwSync = true;
    }
    expect(threwSync).toBe(false);
    await expect(promise).rejects.toThrow(
      'LocalStorageProvider does not support signed URLs; use the s3, gcs, or azure provider',
    );
  });

  it('a key with a .. segment is refused, not joined past it', async () => {
    // Changed: `..` used to be SKIPPED by the lexical join, so the write
    // landed inside the root under a shortened key. The provider now refuses
    // the shared service rule's key first, so the join never sees one.
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const error = await provider.put('../escape', new Uint8Array([99])).then(
      () => undefined,
      (raised: unknown) => raised as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("storage-plugin: a key has a '.' or '..' path segment");
    // Refused keys are caller input: neither message nor detail repeats one.
    expect((error as Error).message).not.toContain('escape');
    // Every key-taking operation refuses the same key, reads included.
    await expect(provider.get('../escape')).rejects.toThrow("a key has a '.' or '..' path segment");
    await expect(provider.exists('../escape')).rejects.toThrow(
      "a key has a '.' or '..' path segment",
    );
  });

  it('a key with a NUL character is refused with 400 before any write', async () => {
    const { fs, store } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    for (const operation of [
      () => provider.put('a\0b', new Uint8Array([1])),
      () => provider.get('a\0b'),
      () => provider.exists('a\0b'),
    ]) {
      const error = await operation().then(
        () => undefined,
        (raised: unknown) => raised as Error,
      );
      expect(httpStatusHintOf(error)?.status).toBe(400);
      expect(error!.message).not.toContain('\0');
    }
    expect(store.size).toBe(0);
  });

  it('a key with a part past the 255-byte name limit is refused with 400', async () => {
    const { fs, store } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    const limit = 'x'.repeat(255);
    // A part of exactly the limit is storable.
    await provider.put(limit, new Uint8Array([1]));
    expect(await provider.exists(limit)).toBe(true);
    for (const key of ['x'.repeat(256), `part/${'x'.repeat(256)}`]) {
      const error = await provider.put(key, new Uint8Array([1])).then(
        () => undefined,
        (raised: unknown) => raised as Error,
      );
      expect(httpStatusHintOf(error)?.status).toBe(400);
      expect(error!.message).not.toContain(key);
      await expect(provider.get(key)).rejects.toMatchObject({});
      expect(store.has(`/root/${key}`)).toBe(false);
    }
  });

  it('put → get with rootDir="./" uses relative path', async () => {
    const { fs, store } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: './storage' });
    await provider.connect();
    await provider.put('rel.bin', new Uint8Array([1, 2]));
    expect(await provider.get('rel.bin')).toEqual(new Uint8Array([1, 2]));
    // Verify the file was stored at the joined path
    expect(store.has('./storage/rel.bin')).toBe(true);
  });

  it('resolvePath skips .. parts but keeps valid nested path', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/safe' });
    await provider.connect();
    await provider.put('deep/nested/path/file.dat', new Uint8Array([42]));
    const result = await provider.get('deep/nested/path/file.dat');
    expect(result).toEqual(new Uint8Array([42]));
  });

  it('get returns null when readFile throws', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    // File never put — readFile will throw ENOENT
    const result = await provider.get('never-existed.bin');
    expect(result).toBeNull();
  });

  it('disconnect is no-op', async () => {
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    await provider.disconnect();
    // disconnect is async no-op — should not throw
  });

  it('put uses lexical joinPath when realPath is absent', async () => {
    const store = new Map<string, Uint8Array>();
    const fakeFs = {
      readFile(path: string) {
        const data = store.get(path);
        if (data === undefined)
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
        return Promise.resolve(data);
      },
      writeFile(path: string, data: Uint8Array) {
        store.set(path, data);
        return Promise.resolve();
      },
      stat(path: string) {
        if (!store.has(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
        return {
          size: store.get(path)!.length,
        } as unknown as import('@setu-ts/common').StatResult;
      },
      rm(path: string) {
        if (!store.has(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
        store.delete(path);
        return Promise.resolve();
      },
      rename(from: string, to: string) {
        store.set(to, store.get(from)!);
        store.delete(from);
        return Promise.resolve();
      },
      // No realPath method — forces lexical containment.
      readdir(_path: string): Promise<readonly string[]> {
        return Promise.resolve([]);
      },
      mkdir(_path: string, _options?: { readonly recursive?: boolean }): Promise<void> {
        return Promise.resolve();
      },
    } as unknown as import('@setu-ts/common').IFileSystem;
    const provider = new LocalStorageProvider(fakeFs, { rootDir: '/safe-root' });
    await provider.connect();
    await provider.put('joined/path.bin', new Uint8Array([55]));
    expect(await provider.get('joined/path.bin')).toEqual(new Uint8Array([55]));
    expect(store.has('/safe-root/joined/path.bin')).toBe(true);
  });

  it('put refuses a key that starts with .., writing nothing', async () => {
    // Changed with the key refusal: the join used to drop the '..' part and
    // store under the shortened name; the key is refused before any write.
    const { fs, store } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    await expect(provider.put('../escape.bin', new Uint8Array([88]))).rejects.toThrow(
      "a key has a '.' or '..' path segment",
    );
    expect(store.size).toBe(0);
  });

  it('a key with an inner .. segment is refused', async () => {
    // Changed with the key refusal: 'a/b/../c/d/file.bin' used to collapse to
    // 'a/b/c/d/file.bin' through the join; every path segment rule is checked
    // before any operation now.
    const { fs } = makeFakeFs();
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' });
    await provider.connect();
    await expect(provider.put('a/b/../c/d/file.bin', new Uint8Array([33]))).rejects.toThrow(
      "a key has a '.' or '..' path segment",
    );
    expect(await provider.get('a/b/c/d/file.bin')).toBeNull();
  });

  it('put throws when resolved path escapes root via realPath check', async () => {
    const { fs } = makeFakeFs();
    // Override realPath to resolve a real root where the joined path would escape.
    const realPathCalls: string[] = [];
    const trackingFs = {
      ...fs,
      realPath: (p: string) => {
        realPathCalls.push(p);
        if (p.includes('escape-real')) {
          return Promise.resolve('/outside/root');
        }
        return Promise.resolve(p);
      },
    };
    const provider = new LocalStorageProvider(
      trackingFs as unknown as import('@setu-ts/common').IFileSystem,
      { rootDir: '/safe-root' },
    );
    await provider.connect();
    // B1 fix: path-escape now throws instead of silently succeeding.
    const refusal = await provider.put('sub/escape-real.bin', new Uint8Array([11])).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe(
      'Path traversal attempt blocked: the key resolves outside the storage root',
    );
    // The refused key is caller input: the message never repeats it.
    expect((refusal as Error).message).not.toContain('escape-real');
    expect(realPathCalls.length).toBeGreaterThan(0);
  });

  it('put creates parent directories for nested keys', async () => {
    const { fs } = makeFakeFs();
    const mkdirPaths: string[] = [];
    const mkdirFs = {
      ...fs,
      mkdir(path: string, _options?: { recursive?: boolean }) {
        mkdirPaths.push(path);
        // Simulate directory creation by populating the store with a marker.
        return Promise.resolve();
      },
    };
    const provider = new LocalStorageProvider(
      mkdirFs as unknown as import('@setu-ts/common').IFileSystem,
      {
        rootDir: '/root',
      },
    );
    await provider.connect();
    // Nested key should trigger mkdir for parent dir.
    await provider.put('a/b/c/file.bin', new Uint8Array([42]));
    // Verify mkdir was called for the parent directory.
    expect(mkdirPaths).toContain('/root/a/b/c');
    // get should succeed after mkdir and writeFile.
    const data = await provider.get('a/b/c/file.bin');
    expect(data).toEqual(new Uint8Array([42]));
  });

  it('resolvePath falls back to lexical join when realPath IO throws', async () => {
    const { fs } = makeFakeFs();
    const throwFs = {
      ...fs,
      realPath() {
        return Promise.reject(new Error('realPath not supported'));
      },
    };
    const provider = new LocalStorageProvider(
      throwFs as unknown as import('@setu-ts/common').IFileSystem,
      { rootDir: '/root' },
    );
    await provider.connect();
    // Should fall through to lexical path without throwing.
    await provider.put('normal.bin', new Uint8Array([99]));
    const data = await provider.get('normal.bin');
    expect(data).toEqual(new Uint8Array([99]));
  });
  it('reports scalar write refusals and refuses reads without a filesystem', async () => {
    const { fs } = makeFakeFs();
    fs.writeFile = () => Promise.reject('read only');
    await expect(new LocalStorageProvider(fs, { rootDir: '/root' }).connect()).rejects.toThrow(
      'read only',
    );
    await expect(new LocalStorageProvider(undefined, {}).get('file.bin')).rejects.toThrow(
      'not connected',
    );
  });
  it('joins a key to the root lexically when realPath is absent', async () => {
    const { fs, store } = makeFakeFs();
    const { realPath: _realPath, ...lexicalFs } = fs;
    const provider = new LocalStorageProvider(lexicalFs, { rootDir: '/data' });
    await provider.connect();
    await provider.put('file.bin', new Uint8Array([7]));
    expect(await provider.get('file.bin')).toEqual(new Uint8Array([7]));
    expect([...store.keys()]).toEqual(['/data/file.bin']);
  });
});
