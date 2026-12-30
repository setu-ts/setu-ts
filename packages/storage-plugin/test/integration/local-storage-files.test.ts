/**
 * The local provider's file rules, against a REAL file system through
 * `runtime.fs`: keys with an empty part are refused before anything is
 * written (and a refused `putStream` leaves the body untouched), a folder or
 * a path through a file is no stored file, and downloads stream.
 *
 * @module
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { httpStatusHintOf } from '@setu-ts/common';
import type { IFileSystem, IRuntimeServices } from '@setu-ts/common';
import { tempDir } from '../../../../test/node-helpers.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';

const EMPTY_PART_DETAIL = "A key in local storage may not start or end with '/' or contain '//'.";

/** One chunk of known bytes as a fresh stream. */
function bodyOf(bytes: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bytes));
      controller.close();
    },
  });
}

/** Collects a stream into its chunks and its bytes. */
async function drained(
  stream: ReadableStream<Uint8Array>,
): Promise<{ chunks: Uint8Array[]; bytes: Uint8Array }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { chunks, bytes };
}

/** Connects a provider over a fresh real root, and tidies up afterwards. */
async function withProvider(
  run: (provider: LocalStorageProvider, runtime: IRuntimeServices, root: string) => Promise<void>,
): Promise<void> {
  const directory = await tempDir({ prefix: 'setu-local-files-' });
  const root = `${directory}/root`;
  const runtime = await createNodeRuntimeServices();
  const provider = new LocalStorageProvider(runtime.fs, { rootDir: root });
  await provider.connect();
  try {
    await run(provider, runtime, root);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Every key-taking operation of the provider. */
const OPERATIONS: readonly (readonly [
  name: string,
  run: (provider: LocalStorageProvider, key: string) => Promise<unknown>,
])[] = [
  ['put', (p, key) => p.put(key, new Uint8Array([1]))],
  ['putStream', (p, key) => p.putStream(key, bodyOf('bytes'))],
  ['get', (p, key) => p.get(key)],
  ['getStream', (p, key) => p.getStream(key)],
  ['delete', (p, key) => p.delete(key)],
  ['exists', (p, key) => p.exists(key)],
];

describe('local keys with an empty part are refused', () => {
  const REFUSED = ['a/', '/a', 'a//b', '/a/'] as const;

  for (const [name, run] of OPERATIONS) {
    it.each(REFUSED)(`${name} refuses '%s' with a 400 hint and writes nothing`, async (key) => {
      await withProvider(async (provider, _runtime, root) => {
        let raised: unknown;
        try {
          await run(provider, key);
        } catch (error) {
          raised = error;
        }
        expect(raised).toBeInstanceOf(Error);
        const hint = httpStatusHintOf(raised);
        expect(hint?.status).toBe(400);
        expect(hint?.detail).toBe(EMPTY_PART_DETAIL);
        // The refusal names no key: caller input, and refusals are logged.
        expect((raised as Error).message).not.toContain(key);
        // Nothing was written: the root is still empty.
        expect(await readdir(root)).toEqual([]);
      });
    });
  }

  it('a refused putStream leaves the body unlocked and unconsumed', async () => {
    await withProvider(async (provider) => {
      const body = bodyOf('still-readable');
      await expect(provider.putStream('a//b', body)).rejects.toBeInstanceOf(Error);
      // The caller's bytes are still there, readable from the start.
      const reader = body.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(new TextDecoder().decode(first.value)).toBe('still-readable');
    });
  });

  it('keys with real parts are accepted, through the provider and the service', async () => {
    await withProvider(async (provider, _runtime, root) => {
      const accepted = ['a/b', 'a.b', 'a b', 'ä/ö'] as const;
      for (const key of accepted) {
        await provider.put(key, new TextEncoder().encode(`of ${key}`));
        expect(await provider.exists(key)).toBe(true);
        expect(new TextDecoder().decode((await provider.get(key))!)).toBe(`of ${key}`);
        const { bytes } = await drained((await provider.getStream(key))!);
        expect(new TextDecoder().decode(bytes)).toBe(`of ${key}`);
        expect(await provider.delete(key)).toBe(true);
        expect(await provider.delete(key)).toBe(false);
      }
      // Only the empty parent folders the accepted keys created remain; no
      // file was left behind by the deletes.
      for (const entry of await readdir(root)) {
        expect((await stat(`${root}/${entry}`)).isDirectory()).toBe(true);
      }
      // The service refuses its own key rule and hands every usable one
      // through to this provider unchanged.
      const service = new StorageService(provider);
      await service.put('ä/ö', new TextEncoder().encode('umlauts'));
      expect(new TextDecoder().decode(await service.get('ä/ö'))).toBe('umlauts');
    });
  });
});

describe('a folder is not a stored file', () => {
  /**
   * Lays out a folder `dir/` (a bare one: a file stored inside it, then
   * removed) and a file `doc`.
   */
  async function seed(provider: LocalStorageProvider): Promise<void> {
    await provider.put('dir/inner', new Uint8Array([1]));
    await provider.delete('dir/inner');
    await provider.put('doc', new TextEncoder().encode('a file'));
  }

  /** The three shapes of "no stored file here". */
  const ABSENT_CASES = [
    ['folder', 'dir'],
    ['through-a-file', 'doc/none'],
    ['missing', 'gone'],
  ] as const;

  for (const [name, key] of ABSENT_CASES) {
    it(`get answers null for a ${name}`, async () => {
      await withProvider(async (provider) => {
        await seed(provider);
        expect(await provider.get(key)).toBeNull();
      });
    });

    it(`getStream answers null for a ${name}`, async () => {
      await withProvider(async (provider) => {
        await seed(provider);
        expect(await provider.getStream(key)).toBeNull();
      });
    });

    it(`exists answers false for a ${name}`, async () => {
      await withProvider(async (provider) => {
        await seed(provider);
        expect(await provider.exists(key)).toBe(false);
      });
    });

    it(`delete answers false for a ${name} and leaves it in place`, async () => {
      // What the delete aimed at is witnessed by what survives it: the
      // folder itself, the file the key ran through, or nothing for a key
      // that was never there.
      const witness: Record<(typeof ABSENT_CASES)[number][0], string | undefined> = {
        folder: 'dir',
        'through-a-file': 'doc',
        missing: undefined,
      };
      await withProvider(async (provider, runtime, root) => {
        await seed(provider);
        expect(await provider.delete(key)).toBe(false);
        const witnessKey = witness[name];
        expect(await readdir(root, { recursive: true })).toEqual(
          expect.arrayContaining(witnessKey === undefined ? [] : [witnessKey]),
        );
        if (witnessKey === undefined) {
          expect([...(await readdir(root))].sort()).toEqual(['dir', 'doc']);
        } else {
          const found = await runtime.fs!.stat(`${root}/${witnessKey}`);
          expect(found.isFile).toBe(witnessKey === 'doc');
          expect(found.isDirectory).toBe(witnessKey === 'dir');
        }
      });
    });
  }

  it('a permission failure still rejects', async () => {
    // A real chmod cannot be relied on in every environment (a root process
    // ignores it), so the fault is produced by the file-system seam itself,
    // the same way the runtime's own failures surface: a read, stat and
    // remove that all answer EACCES.
    const denied = (): Error => Object.assign(new Error('EACCES: locked'), { code: 'EACCES' });
    const fs = {
      readFile: () => Promise.reject(denied()),
      stat: () => Promise.reject(denied()),
      rm: () => Promise.reject(denied()),
      mkdir: () => Promise.resolve(),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
    } as unknown as IFileSystem;
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' }, () => 'node');
    await provider.connect();
    await expect(provider.get('locked')).rejects.toThrow('EACCES');
    await expect(provider.getStream('locked')).rejects.toThrow('EACCES');
    await expect(provider.exists('locked')).rejects.toThrow('EACCES');
    await expect(provider.delete('locked')).rejects.toThrow('EACCES');
  });
});

describe('local downloads are streamed', () => {
  it('a file larger than one chunk arrives in more than one chunk, byte-equal', async () => {
    await withProvider(async (provider, runtime, root) => {
      // A quarter of a megabyte: well above the 64 KiB chunk the node read
      // stream produces.
      const payload = new Uint8Array(256 * 1024);
      for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
      await provider.put('big.bin', payload);
      const { chunks, bytes } = await drained((await provider.getStream('big.bin'))!);
      expect(chunks.length).toBeGreaterThan(1);
      expect(bytes).toEqual(payload);
      void runtime;
      void root;
    });
  });

  it('a file system without readStream degrades to one buffered chunk', async () => {
    const files = new Map<string, Uint8Array>();
    const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const fs = {
      readFile: (path: string) => {
        const data = files.get(path);
        return data === undefined ? Promise.reject(enoent()) : Promise.resolve(data);
      },
      writeFile: (path: string, data: Uint8Array) => {
        files.set(path, data);
        return Promise.resolve();
      },
      stat: (path: string) =>
        files.has(path)
          ? Promise.resolve({ isFile: true, isDirectory: false, size: files.get(path)!.length })
          : Promise.reject(enoent()),
      rm: (path: string) => {
        if (!files.delete(path)) return Promise.reject(enoent());
        return Promise.resolve();
      },
      rename: (from: string, to: string) => {
        const data = files.get(from);
        if (data === undefined) return Promise.reject(enoent());
        files.delete(from);
        files.set(to, data);
        return Promise.resolve();
      },
      mkdir: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      // NO readStream: the fallback path.
    } as unknown as IFileSystem;
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' }, () => 'node');
    await provider.connect();
    const payload = new Uint8Array(80_000);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 253;
    await provider.put('big.bin', payload);
    const { chunks, bytes } = await drained((await provider.getStream('big.bin'))!);
    expect(chunks.length).toBe(1);
    expect(bytes).toEqual(payload);
    // The same null answers as with a native stream.
    expect(await provider.getStream('gone')).toBeNull();
  });

  it('a missing-file read never pays a stat; a directory read pays exactly one', async () => {
    // A file entry holds its bytes; the one directory entry is the marker
    // 'dir'. readFile answers a file's bytes, EISDIR for the directory and
    // ENOENT for nothing — the three shapes a real read produces.
    const files = new Map<string, Uint8Array | 'dir'>([['/root/dir', 'dir']]);
    let stats = 0;
    const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const isdir = (): Error => Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
    const fs = {
      readFile: (path: string) => {
        const entry = files.get(path);
        if (entry === undefined) return Promise.reject(enoent());
        if (entry === 'dir') return Promise.reject(isdir());
        return Promise.resolve(entry);
      },
      stat: (path: string) => {
        stats++;
        const entry = files.get(path);
        if (entry === undefined) return Promise.reject(enoent());
        return Promise.resolve({
          isFile: entry !== 'dir',
          isDirectory: entry === 'dir',
          size: entry === 'dir' ? 0 : entry.length,
        });
      },
      writeFile: (path: string, data: Uint8Array) => {
        files.set(path, data);
        return Promise.resolve();
      },
      rm: (path: string) => {
        if (!files.delete(path)) return Promise.reject(enoent());
        return Promise.resolve();
      },
      rename: (from: string, to: string) => {
        const entry = files.get(from);
        if (entry === undefined) return Promise.reject(enoent());
        files.set(to, entry);
        files.delete(from);
        return Promise.resolve();
      },
      mkdir: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
    } as unknown as IFileSystem;
    const provider = new LocalStorageProvider(fs, { rootDir: '/root' }, () => 'node');
    await provider.connect();
    // Success: the bytes are read, and no stat was needed.
    await provider.put('ok', new Uint8Array([1]));
    expect(await provider.get('ok')).toEqual(new Uint8Array([1]));
    expect(stats).toBe(0);
    // Missing: the read's ENOENT alone answers null — still no stat.
    expect(await provider.get('gone')).toBeNull();
    expect(stats).toBe(0);
    // A directory: the read fails with EISDIR, and ONE stat answers null.
    expect(await provider.get('dir')).toBeNull();
    expect(stats).toBe(1);
  });
});
