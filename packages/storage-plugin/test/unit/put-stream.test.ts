/** Stream-upload service and in-memory round-trip tests. */
import { Writable } from 'node:stream';
import { readdir, rm, symlink } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createApplication } from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import type { IStorage } from '@setu-ts/common';
import { tempDir } from '../../../../test/node-helpers.ts';
import { StoragePlugin } from '../../src/plugin/storage-plugin.ts';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import { AzureBlobProvider } from '../../src/providers/azure-provider.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';
import { S3Provider } from '../../src/providers/s3-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { idleUploadBody, UploadSourceStallError } from '../../src/providers/upload-stream.ts';
import type { IS3Backend } from '../../src/interfaces/index.ts';

function stream(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller): void {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe('StorageService.putStream', () => {
  it('refuses local uploads without the runtime stream capability before reading the body', async () => {
    const backend = new LocalStorageProvider(undefined);
    const pull = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
    await expect(new StorageService(backend).putStream('key', body)).rejects.toMatchObject({
      provider: 'local',
      operation: 'putStream',
    });
    expect(pull).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
  });

  it('round trips a multi-chunk local upload and preserves the old file when a replacement fails', async () => {
    const root = await tempDir({ prefix: 'setu-local-put-stream-' });
    const app = createApplication({
      plugins: [RuntimePlugin(), StoragePlugin({ provider: 'local', options: { rootDir: root } })],
    });
    try {
      await app.start();
      const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
      expect(storage.putStream).toBeDefined();
      await storage.putStream!(
        'nested/object',
        stream(new Uint8Array([1, 2]), new Uint8Array([3])),
      );
      expect([...(await storage.get('nested/object'))]).toEqual([1, 2, 3]);
      const failure = new Error('local producer failed');
      let reads = 0;
      const broken = new ReadableStream<Uint8Array>(
        {
          pull(controller): void {
            if (reads++ === 0) controller.enqueue(new Uint8Array([9]));
            else controller.error(failure);
          },
        },
        { highWaterMark: 0 },
      );
      await expect(storage.putStream!('nested/object', broken)).rejects.toBe(failure);
      expect([...(await storage.get('nested/object'))]).toEqual([1, 2, 3]);
      expect(await readdir(`${root}/nested`)).toEqual(['object']);
      // A key with a backslash is stored like `put`, `get`, `stat` and `copy`
      // store it: one provider treats one key one way.
      await storage.putStream!('nested\\escape', stream(new Uint8Array([4])));
      expect([...(await storage.get('nested\\escape'))]).toEqual([4]);
      // A folder linking back inside the root is resolved, as `put` resolves it.
      await symlink(root, `${root}/nested/link`, 'dir');
      await storage.putStream!('nested/link/alias', stream(new Uint8Array([7])));
      expect([...(await storage.get('alias'))]).toEqual([7]);
    } finally {
      await app.stop();
      await rm(root, { recursive: true });
    }
  });

  it('refuses a key under a folder linking outside the root before creating any folder', async () => {
    const root = await tempDir({ prefix: 'setu-local-put-stream-root-' });
    const outside = await tempDir({ prefix: 'setu-local-put-stream-outside-' });
    const app = createApplication({
      plugins: [RuntimePlugin(), StoragePlugin({ provider: 'local', options: { rootDir: root } })],
    });
    try {
      await app.start();
      const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
      await symlink(outside, `${root}/out`, 'dir');
      const body = stream(new Uint8Array([1]));
      await expect(storage.putStream!('out/new/deeper/file', body)).rejects.toThrow(
        'Path traversal attempt blocked',
      );
      expect(body.locked).toBe(false);
      // `put` shares the resolver: the same key is refused there too.
      await expect(storage.put('out/new/file', new Uint8Array([1]))).rejects.toThrow(
        'Path traversal attempt blocked',
      );
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await app.stop();
      await rm(root, { recursive: true });
      await rm(outside, { recursive: true });
    }
  });

  it('cancels the body when local storage cannot create its folder or file, and not on a refusal', async () => {
    const refused = new Error('EACCES: permission denied');
    for (const failing of ['mkdir', 'writeStream'] as const) {
      // A filesystem whose open fails before it takes the body, and that
      // does not release the body itself.
      const fs = {
        mkdir: () => (failing === 'mkdir' ? Promise.reject(refused) : Promise.resolve()),
        writeStream: () =>
          failing === 'writeStream' ? Promise.reject(refused) : Promise.resolve(),
        rename: () => Promise.resolve(),
        rm: () => Promise.resolve(),
      } as unknown as import('@setu-ts/common').IFileSystem;
      const backend = new LocalStorageProvider(fs, { rootDir: '/root' });
      // A cancel hook that never settles must not hold the refusal.
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const body = new ReadableStream<Uint8Array>({ cancel });
      await expect(backend.putStream('dir/key', body)).rejects.toBe(refused);
      expect(cancel, failing).toHaveBeenCalledWith(refused);
      expect(body.locked).toBe(false);
    }
    // A refusal before writing starts leaves the body to the caller.
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    await expect(new LocalStorageProvider(undefined).putStream('key', body)).rejects.toMatchObject({
      operation: 'putStream',
    });
    expect(cancel).not.toHaveBeenCalled();
  });

  it('checks the key before reading a provider stream', async () => {
    const storage = new StorageService(new MemoryProvider(() => 0));
    await expect(storage.putStream('../escape', stream(new Uint8Array([1])))).rejects.toThrow();
  });

  it('round trips a multi-chunk memory upload', async () => {
    const storage = new StorageService(new MemoryProvider(() => 0));
    await storage.putStream('nested/object', stream(new Uint8Array([1, 2]), new Uint8Array([3])));
    await expect(storage.get('nested/object')).resolves.toEqual(new Uint8Array([1, 2, 3]));
  });

  it('does not store an object after a failed source read', async () => {
    const storage = new StorageService(new MemoryProvider());
    const error = new Error('producer failed');
    const body = new ReadableStream<Uint8Array>({ start: (c) => c.error(error) });
    await expect(storage.putStream('key', body)).rejects.toBe(error);
    await expect(storage.exists('key')).resolves.toBe(false);
    expect(body.locked).toBe(false);
  });

  it('refuses explicit null options before reading the body', async () => {
    const storage = new StorageService(new MemoryProvider());
    const body = stream(new Uint8Array([1]));
    for (const options of [null, { contentType: null }, { metadata: null }]) {
      await expect(
        storage.putStream(
          'key',
          body,
          options as unknown as import('@setu-ts/common').PutObjectOptions,
        ),
      ).rejects.toThrow(TypeError);
    }
    expect(body.locked).toBe(false);
  });
});

describe('Azure putStream block staging', () => {
  const blockBytes = 4 * 1024 * 1024;

  async function azure(blob: object, requestTimeoutMs = 1000): Promise<AzureBlobProvider> {
    const provider = new AzureBlobProvider({
      containerName: 'c',
      requestTimeoutMs,
      client: { getContainerClient: () => ({ getBlockBlobClient: () => blob }) },
    });
    await provider.connect();
    return provider;
  }

  it('stages ordered fixed-size blocks with unique fixed-length IDs and commits metadata once', async () => {
    const firstBytes: number[] = [];
    const stageBlock = vi.fn((_id: string, bytes: Uint8Array, _length: number) => {
      firstBytes.push(bytes[0]!);
      return Promise.resolve({});
    });
    const commitBlockList = vi.fn(() => Promise.resolve({}));
    const provider = await azure({ stageBlock, commitBlockList });
    await provider.putStream(
      'key',
      stream(new Uint8Array(blockBytes - 1).fill(1), new Uint8Array(blockBytes + 3).fill(2)),
      { contentType: 'image/png', metadata: { label: 'sample' } },
    );
    const calls = stageBlock.mock.calls;
    const ids = calls.map(([id]) => id);
    expect(new Set(ids).size).toBe(3);
    expect(new Set(ids.map((id) => atob(id).length)).size).toBe(1);
    expect(calls.map(([, bytes, length]) => [bytes.byteLength, length])).toEqual([
      [blockBytes, blockBytes],
      [blockBytes, blockBytes],
      [2, 2],
    ]);
    expect(firstBytes).toEqual([1, 2, 2]);
    expect(commitBlockList).toHaveBeenCalledExactlyOnceWith(ids, {
      abortSignal: expect.any(AbortSignal),
      blobHTTPHeaders: { blobContentType: 'image/png' },
      metadata: { label: 'sample' },
    });
    await provider.putStream('empty', stream());
    expect(commitBlockList).toHaveBeenLastCalledWith([], { abortSignal: expect.any(AbortSignal) });
    expect(stageBlock).toHaveBeenCalledTimes(3);
  });

  it('never commits if staging rejects', async () => {
    const cause = new Error('stage failed');
    const stageBlock = vi.fn().mockRejectedValue(cause);
    const commitBlockList = vi.fn();
    const provider = await azure({ stageBlock, commitBlockList });
    await expect(provider.putStream('key', stream(new Uint8Array([1])))).rejects.toMatchObject({
      cause,
    });
    expect(commitBlockList).not.toHaveBeenCalled();
  });

  it('cancels a source which stalls after staging a block and never commits it', async () => {
    const cancel = vi.fn().mockRejectedValue(new Error('source cleanup failed'));
    const stageBlock = vi.fn().mockResolvedValue({});
    const commitBlockList = vi.fn();
    const provider = await azure({ stageBlock, commitBlockList }, 30);
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new Uint8Array(blockBytes));
      },
      cancel,
    });
    await expect(provider.putStream('key', body)).rejects.toBeInstanceOf(UploadSourceStallError);
    expect(stageBlock).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(commitBlockList).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
  });

  it.each(['stageBlock', 'commitBlockList'])(
    'refuses a facade without %s before consuming the body',
    async (missing) => {
      const backendCall = vi.fn();
      const provider = await azure({
        [missing === 'stageBlock' ? 'commitBlockList' : 'stageBlock']: backendCall,
      });
      const pull = vi.fn();
      const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
      await expect(provider.putStream('key', body)).rejects.toMatchObject({
        provider: 'azure',
        operation: 'putStream',
      });
      expect(backendCall).not.toHaveBeenCalled();
      expect(pull).not.toHaveBeenCalled();
    },
  );
});

it('fails, never ends, a pending read when the backend stops before consuming it', async () => {
  const pulled = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>(
    { pull: () => pulled.resolve() },
    { highWaterMark: 0 },
  );
  const upload = idleUploadBody(body, { timeoutMs: 0 }, 's3');
  const reader = upload.stream.getReader();
  const pending = reader.read();
  await pulled.promise;
  const reason = new Error('backend gave up');
  upload.stop(reason);
  // An end of stream here would let a backend commit what it read so far.
  await expect(pending).rejects.toBe(reason);
  expect(body.locked).toBe(false);
  reader.releaseLock();
});

describe('GCS putStream', () => {
  it('streams into a resumable writable with metadata and permits a steady source beyond the deadline', async () => {
    vi.useFakeTimers();
    try {
      const bytes: number[] = [];
      const createWriteStream = vi.fn(
        () =>
          new Writable({
            write(chunk: Uint8Array, _encoding, done): void {
              bytes.push(...chunk);
              done();
            },
          }),
      );
      const file = () => ({ createWriteStream });
      const backend = new GcsProvider({
        bucket: 'b',
        client: { bucket: () => ({ file }) },
        requestTimeoutMs: 100,
      });
      await backend.connect();
      let count = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller): Promise<void> {
            await new Promise<void>((resolve) => setTimeout(resolve, 40));
            count += 1;
            controller.enqueue(new Uint8Array([count]));
            if (count === 4) controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const upload = new StorageService(backend).putStream('key', body, {
        contentType: 'image/png',
        metadata: { label: 'sample' },
      });
      await vi.advanceTimersByTimeAsync(81);
      expect(bytes).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(100);
      await upload;
      expect(bytes).toEqual([1, 2, 3, 4]);
      expect(createWriteStream).toHaveBeenCalledWith(
        {
          resumable: true,
          contentType: 'image/png',
          metadata: { metadata: { label: 'sample' } },
        },
        expect.any(AbortSignal),
      );
      expect(body.locked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a stalled producer and destroys the SDK stream with a write deadline', async () => {
    const cancel = vi.fn();
    const sink = new Writable({
      write(_chunk, _encoding, done): void {
        done();
      },
    });
    const backend = new GcsProvider({
      bucket: 'b',
      requestTimeoutMs: 20,
      client: { bucket: () => ({ file: () => ({ createWriteStream: () => sink }) }) },
    });
    await backend.connect();
    const body = new ReadableStream<Uint8Array>({ cancel });
    // The producer, not the backend, stalled: a named 408, never a backend 504.
    await expect(backend.putStream('key', body)).rejects.toBeInstanceOf(UploadSourceStallError);
    expect(cancel).toHaveBeenCalledOnce();
    expect(sink.destroyed).toBe(true);
    expect(body.locked).toBe(false);
  });

  it('refuses an injected file without a writable before locking the body', async () => {
    const backend = new GcsProvider({
      bucket: 'b',
      client: { bucket: () => ({ file: () => ({}) }) },
    });
    await backend.connect();
    const body = stream(new Uint8Array([1]));
    await expect(backend.putStream('key', body)).rejects.toMatchObject({
      provider: 'gcs',
      operation: 'putStream',
    });
    expect(body.locked).toBe(false);
  });
});

describe('S3 putStream optional peer', () => {
  it('refuses streaming on an injected B2 backend before reading the body', async () => {
    const put = vi.fn(() => Promise.resolve());
    const client: IS3Backend = {
      put,
      get: () => Promise.resolve(null),
      delete: () => Promise.resolve(false),
      head: () => Promise.resolve(false),
      getSignedUrl: () => Promise.resolve(''),
      getStream: () => Promise.resolve(null),
    };
    const body = stream(new Uint8Array([1]));
    const backend = new S3Provider({ bucket: 'b', client }, { name: 'b2' });
    await backend.connect();
    await expect(backend.putStream('key', body)).rejects.toMatchObject({
      provider: 'b2',
      operation: 'putStream',
    });
    expect(put).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
  });

  it('hands the real S3 client and untouched chunk boundaries to Upload and aborts failures', async () => {
    const abort = vi.fn(() => Promise.resolve());
    const seen: Uint8Array[] = [];
    const failure = new Error('multipart rejected');
    const accept = vi.fn();
    class FakeUpload {
      constructor(
        private readonly setup: {
          client: unknown;
          params: { Body: ReadableStream<Uint8Array> };
          leavePartsOnError: boolean;
        },
      ) {
        accept(setup);
      }
      abort = abort;
      on(): this {
        return this;
      }
      async done(): Promise<void> {
        for await (const chunk of this.setup.params.Body) seen.push(chunk);
        throw failure;
      }
    }
    vi.doMock('@aws-sdk/lib-storage', () => ({ Upload: FakeUpload }));
    try {
      const backend = new S3Provider({ bucket: 'b' }, { name: 'b2' });
      await backend.connect();
      const body = stream(new Uint8Array([1, 2]), new Uint8Array([3]));
      await expect(
        backend.putStream('key', body, {
          contentType: 'image/png',
          metadata: { label: 'sample' },
        }),
      ).rejects.toMatchObject({ cause: failure });
      expect(accept).toHaveBeenCalledWith(
        expect.objectContaining({
          // The provider's shared client, wrapped per upload to record its id.
          client: expect.objectContaining({
            send: expect.any(Function),
            config: expect.any(Object),
          }),
          leavePartsOnError: false,
          params: expect.objectContaining({
            Bucket: 'b',
            Key: 'key',
            ContentType: 'image/png',
            Metadata: { label: 'sample' },
          }),
        }),
      );
      expect(seen).toEqual([new Uint8Array([1, 2]), new Uint8Array([3])]);
      expect(abort).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    } finally {
      vi.doUnmock('@aws-sdk/lib-storage');
    }
  });

  it('reports a failed lib-storage import before locking the body', async () => {
    const cause = new Error('cannot load upload helper');
    vi.doMock('@aws-sdk/lib-storage', () => {
      throw cause;
    });
    try {
      const backend = new S3Provider({ bucket: 'b' });
      await backend.connect();
      let cancelled: unknown;
      // Nothing will read the body, so it is released, without waiting on a
      // cancel hook that never settles.
      const body = new ReadableStream<Uint8Array>({
        cancel(reason): Promise<void> {
          cancelled = reason;
          return new Promise<void>(() => {});
        },
      });
      const failure = await backend.putStream('key', body).catch((error: unknown) => error);
      expect(failure).toMatchObject({ name: 'OptionalDependencyUnavailableError' });
      expect(cancelled).toBe(failure);
      expect(body.locked).toBe(false);
    } finally {
      vi.doUnmock('@aws-sdk/lib-storage');
    }
  });
});
