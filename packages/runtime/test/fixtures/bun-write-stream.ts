/**
 * Runs under Bun: the real `writeStream` of the Bun adapter's default host
 * against the real filesystem. Exits 0 when every check holds.
 */
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBunHost, createBunRuntimeServices } from '../../src/adapters/bun/bun-runtime.ts';

const directory = await mkdtemp(join(tmpdir(), 'setu-bun-write-'));
try {
  const fs = createBunRuntimeServices(buildBunHost()).fs!;
  const path = `${directory}/body.bin`;
  // A longer existing file is truncated, not overwritten in place.
  await writeFile(
    path,
    new Uint8Array(256).map((_, i) => i),
  );
  await fs.writeStream!(
    path,
    new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new Uint8Array([3, 1]));
        controller.enqueue(new Uint8Array([4]));
        controller.close();
      },
    }),
  );
  assert.deepEqual([...(await readFile(path))], [3, 1, 4]);

  // A file that cannot be opened rejects (never throws synchronously) and
  // cancels the body nothing will read.
  let cancelled: unknown;
  const unread = new ReadableStream<Uint8Array>({
    // A hook that never settles must not hold the rejection.
    cancel(reason): Promise<void> {
      cancelled = reason;
      return new Promise<void>(() => {});
    },
  });
  let pending: Promise<void> | undefined;
  assert.doesNotThrow(() => {
    pending = fs.writeStream!(`${directory}/missing/dir/file`, unread);
  });
  await assert.rejects(pending!, { code: 'ENOENT' });
  assert.equal((cancelled as { code?: unknown }).code, 'ENOENT');
  assert.equal(unread.locked, false);

  // A producer failure rejects with the producer's own error.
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
  await assert.rejects(fs.writeStream!(path, broken), (error) => error === cause);
  assert.equal(broken.locked, false);
} finally {
  await rm(directory, { recursive: true });
}
