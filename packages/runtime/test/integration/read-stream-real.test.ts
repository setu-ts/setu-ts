/**
 * REAL-filesystem tests for `IFileSystem.readStream`.
 *
 * These deliberately use each adapter's DEFAULT host — `buildNodeHost()` and
 * `buildBunHost()` with no arguments, and the real `Deno` global — rather than
 * an injected fake. That is the entire point: the unit tests inject a host that
 * supplies `createReadStream`, so they pass whether or not the default host can
 * actually produce a stream. Both the Node and Bun adapters shipped a
 * permanently-throwing `readStream` behind exactly that gap — Node because
 * `node:fs/promises` exports no `createReadStream`, and Bun because its default
 * host never exposed one — and no injected-host test could see it.
 *
 * @module
 */
import { tempDir } from '../../../../test/node-helpers.ts';
import * as nodeFs from 'node:fs/promises';

import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { buildNodeHost, createNodeRuntimeServices } from '../../src/adapters/node/node-runtime.ts';
import { buildBunHost, createBunRuntimeServices } from '../../src/adapters/bun/bun-runtime.ts';
import { createDenoRuntimeServices } from '../../src/adapters/deno/deno-runtime.ts';
import type { IFileSystem } from '@setu-ts/common';

/** Deterministic body: 256 bytes, each equal to its own index. */
const BODY = new Uint8Array(256).map((_, i) => i);

const fixtures: string[] = [];
afterEach(async () => {
  for (const directory of fixtures.splice(0)) await nodeFs.rm(directory, { recursive: true });
});

for (const [name, filesystem] of [
  ['Node', () => createNodeRuntimeServices().fs],
  ['Deno', () => createDenoRuntimeServices().fs],
] as const) {
  it.skipIf(name === 'Deno' && typeof Deno === 'undefined')(
    `${name} writeStream publishes chunked bytes and propagates a producer error`,
    async () => {
      const path = await writeFixture();
      const fs: IFileSystem = filesystem()!;
      const data = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(new Uint8Array([3, 1]));
          controller.enqueue(new Uint8Array([4]));
          controller.close();
        },
      });
      await fs.writeStream!(path, data);
      const next = `${path}.published`;
      await fs.rename!(path, next);
      expect([...(await fs.readFile(next))]).toEqual([3, 1, 4]);
      const cause = new Error('file source failed');
      let reads = 0;
      const broken = new ReadableStream<Uint8Array>(
        {
          pull(controller): void {
            if (reads++ === 0) controller.enqueue(new Uint8Array([2]));
            else controller.error(cause);
          },
        },
        { highWaterMark: 0 },
      );
      await expect(fs.writeStream!(path, broken)).rejects.toBe(cause);
      expect(broken.locked).toBe(false);
      // The file exists when the failure settles, so the caller's cleanup
      // cannot race a late open that recreates it.
      await expect(fs.stat(path)).resolves.toMatchObject({ isFile: true });
      // The failed writer has released the file handle, so it can be removed.
      await fs.rm(path);
      await expect(fs.stat(path)).rejects.toThrow();
      // A file that cannot be opened rejects and cancels the body nothing
      // will read.
      let cancelled: unknown;
      const unread = new ReadableStream<Uint8Array>({
        // A hook that never settles must not hold the rejection.
        cancel(reason): Promise<void> {
          cancelled = reason;
          return new Promise<void>(() => {});
        },
      });
      const failure = await fs.writeStream!(`${path}.missing/dir/file`, unread).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(cancelled).toBe(failure);
      expect(unread.locked).toBe(false);
    },
  );
}

// The real Bun writer runs only under Bun, so its checks run in a child; the
// Deno lane has no Bun proof to run.
const bunPresent =
  typeof Deno === 'undefined' && spawnSync('bun', ['--version']).error === undefined;

it.skipIf(!bunPresent)(
  'Bun writeStream truncates an existing file, rejects an open failure and cancels its body',
  () => {
    // Bun would resolve `@setu-ts/*` through each package's `exports` to a
    // built `dist/`, absent on a fresh checkout; the type-check config maps
    // every workspace export to source.
    const result = spawnSync(
      'bun',
      [
        `--tsconfig-override=${fileURLToPath(new URL('../../../../tsconfig.check.json', import.meta.url))}`,
        fileURLToPath(new URL('../fixtures/bun-write-stream.ts', import.meta.url)),
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  },
);

/** Writes {@link BODY} to a fresh temp file and returns its path. */
async function writeFixture(): Promise<string> {
  const directory = await tempDir({ prefix: 'setu-readstream-' });
  fixtures.push(directory);
  const path = `${directory}/body.bin`;
  await nodeFs.writeFile(path, BODY);
  return path;
}

/** Drains a stream into one buffer. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

describe('readStream against the real filesystem — Node default host', () => {
  it('streams a whole file through buildNodeHost() with no injected modules', async () => {
    const path = await writeFixture();
    try {
      const fs = createNodeRuntimeServices(buildNodeHost()).fs;
      expect(fs?.readStream).toBeDefined();

      const bytes = await drain(await fs!.readStream!(path));
      expect(bytes.length).toBe(BODY.length);
      expect(Array.from(bytes.slice(0, 4))).toEqual([0, 1, 2, 3]);
      expect(Array.from(bytes.slice(-2))).toEqual([254, 255]);
    } finally {
      await nodeFs.rm(path);
    }
  });

  it('honours an inclusive byte range through the default host', async () => {
    const path = await writeFixture();
    try {
      const fs = createNodeRuntimeServices(buildNodeHost()).fs;
      const bytes = await drain(await fs!.readStream!(path, { start: 10, end: 19 }));

      // `end` is INCLUSIVE, so 10..19 is 10 bytes.
      expect(bytes.length).toBe(10);
      expect(Array.from(bytes)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    } finally {
      await nodeFs.rm(path);
    }
  });
});

describe('readStream against the real filesystem — Bun default host', () => {
  it('streams a whole file through buildBunHost() with no injected modules', async () => {
    const path = await writeFixture();
    try {
      const fs = createBunRuntimeServices(buildBunHost()).fs;
      expect(fs?.readStream).toBeDefined();

      const bytes = await drain(await fs!.readStream!(path));
      expect(bytes.length).toBe(BODY.length);
      expect(Array.from(bytes.slice(0, 4))).toEqual([0, 1, 2, 3]);
    } finally {
      await nodeFs.rm(path);
    }
  });

  it('honours an inclusive byte range through the default host', async () => {
    const path = await writeFixture();
    try {
      const fs = createBunRuntimeServices(buildBunHost()).fs;
      const bytes = await drain(await fs!.readStream!(path, { start: 200, end: 209 }));

      expect(bytes.length).toBe(10);
      expect(Array.from(bytes)).toEqual([200, 201, 202, 203, 204, 205, 206, 207, 208, 209]);
    } finally {
      await nodeFs.rm(path);
    }
  });
});

describe(
  'readStream against the real filesystem — Deno',
  { skip: typeof Deno === 'undefined' },
  () => {
    it('streams a whole file through the real Deno global', async () => {
      const path = await writeFixture();
      try {
        const fs = createDenoRuntimeServices().fs;
        const bytes = await drain(await fs!.readStream!(path));

        expect(bytes.length).toBe(BODY.length);
        expect(Array.from(bytes.slice(-2))).toEqual([254, 255]);
      } finally {
        await nodeFs.rm(path);
      }
    });

    it('honours an inclusive byte range and terminates at the limit', async () => {
      const path = await writeFixture();
      try {
        const fs = createDenoRuntimeServices().fs;
        const bytes = await drain(await fs!.readStream!(path, { start: 0, end: 3 }));

        expect(bytes.length).toBe(4);
        expect(Array.from(bytes)).toEqual([0, 1, 2, 3]);
      } finally {
        await nodeFs.rm(path);
      }
    });

    it('reads to end of file when only start is given', async () => {
      const path = await writeFixture();
      try {
        const fs = createDenoRuntimeServices().fs;
        const bytes = await drain(await fs!.readStream!(path, { start: 250 }));

        expect(bytes.length).toBe(6);
        expect(Array.from(bytes)).toEqual([250, 251, 252, 253, 254, 255]);
      } finally {
        await nodeFs.rm(path);
      }
    });
  },
);

for (const [name, filesystem] of [
  ['Node', () => createNodeRuntimeServices().fs],
  ['Deno', () => createDenoRuntimeServices().fs],
] as const) {
  it.skipIf((name === 'Deno' && typeof Deno === 'undefined') || process.platform === 'win32')(
    `${name} appendFile creates files, adds bytes, keeps mode 600 and follows symlinks`,
    async () => {
      const path = `${await writeFixture()}.append`;
      const fs = filesystem()!;
      const encode = (text: string) => new TextEncoder().encode(text);
      await fs.appendFile!(path, encode('first\n'));
      expect(await nodeFs.readFile(path, 'utf8')).toBe('first\n');
      await nodeFs.chmod(path, 0o600);
      await fs.appendFile!(path, encode('second\n'));
      const link = `${path}.link`;
      await nodeFs.symlink(path, link);
      await fs.appendFile!(link, encode('third\n'));
      expect((await nodeFs.stat(path)).mode & 0o777).toBe(0o600);
      expect((await nodeFs.lstat(link)).isSymbolicLink()).toBe(true);
      expect(await nodeFs.readFile(path, 'utf8')).toBe('first\nsecond\nthird\n');
    },
  );
}

it.skipIf(!bunPresent || process.platform === 'win32')(
  'Bun appendFile creates files, adds bytes, keeps mode 600 and follows symlinks',
  async () => {
    const path = `${await writeFixture()}.append`;
    const result = spawnSync(
      'bun',
      [
        `--tsconfig-override=${fileURLToPath(new URL('../../../../tsconfig.check.json', import.meta.url))}`,
        fileURLToPath(new URL('../fixtures/bun-append-file.ts', import.meta.url)),
        path,
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  },
);
