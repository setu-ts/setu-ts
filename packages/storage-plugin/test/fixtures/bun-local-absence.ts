import { strict as assert } from 'node:assert';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBunRuntimeServices } from '../../../runtime/src/adapters/bun/bun-runtime.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';

const root = await mkdtemp(join(tmpdir(), 'bun-local-'));
try {
  const runtime = createBunRuntimeServices();
  const provider = new LocalStorageProvider(runtime.fs, { rootDir: root }, () =>
    runtime.platform(),
  );
  await provider.connect();
  assert.equal(await provider.get('absent'), null);
  assert.equal(await provider.exists('absent'), false);
  assert.equal(await provider.delete('absent'), false);
  for (const method of ['readFile', 'stat', 'rm'] as const) {
    await assert.rejects(runtime.fs![method](`${root}/absent`), { code: 'ENOENT' });
  }
  await provider.putStream(
    'file',
    new ReadableStream({
      start(controller): void {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3]));
        controller.close();
      },
    }),
  );
  assert.deepEqual([...(await provider.get('file'))!], [1, 2, 3]);
  const failure = new Error('Bun stream source failed');
  await assert.rejects(
    provider.putStream(
      'file',
      new ReadableStream({
        start: (controller) => controller.error(failure),
      }),
    ),
    (error: unknown) => error === failure,
  );
  assert.deepEqual([...(await provider.get('file'))!], [1, 2, 3]);
  assert.deepEqual(await readdir(root), ['file']);
  await provider.disconnect();
} finally {
  await rm(root, { recursive: true, force: true });
}
