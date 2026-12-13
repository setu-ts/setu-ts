/**
 * What a streamed upload reports, and what a backend stores, when the
 * caller's own stream fails or stalls rather than the backend.
 */
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackendOutcomeUnknownError, httpStatusHintOf } from '@setu-ts/common';
import { AzureBlobProvider } from '../../src/providers/azure-provider.ts';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import { S3Provider } from '../../src/providers/s3-provider.ts';
import { StorageDeadlineError } from '../../src/providers/fault.ts';
import {
  createUploadWatchdog,
  idleUploadBody,
  UploadSourceStallError,
} from '../../src/providers/upload-stream.ts';
import type { IS3Backend } from '../../src/interfaces/index.ts';

afterEach(() => {
  vi.useRealTimers();
});

const facade: IS3Backend = {
  put: () => Promise.resolve(),
  get: () => Promise.resolve(null),
  delete: () => Promise.resolve(false),
  head: () => Promise.resolve(false),
  getSignedUrl: () => Promise.resolve(''),
  getStream: () => Promise.resolve(null),
};

/** A body that sends `chunks`, then never sends again. */
function stalling(...chunks: number[][]): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller): Promise<void> | undefined {
        if (next < chunks.length) {
          controller.enqueue(new Uint8Array(chunks[next++]!));
          return undefined;
        }
        return new Promise<void>(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}

/** A body nobody reads, whose cancel hook records its reason and never settles. */
function hangingCancel(): { body: ReadableStream<Uint8Array>; cancelled: () => unknown } {
  let reason: unknown;
  const body = new ReadableStream<Uint8Array>({
    cancel(why): Promise<void> {
      reason = why;
      return new Promise<void>(() => {});
    },
  });
  return { body, cancelled: () => reason };
}

/** A body that sends one chunk and then fails as a disconnected client does. */
function disconnecting(): { body: ReadableStream<Uint8Array>; cause: Error } {
  const cause = Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
  let reads = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (reads++ === 0) controller.enqueue(new Uint8Array([1]));
        else controller.error(cause);
      },
    },
    { highWaterMark: 0 },
  );
  return { body, cause };
}

/** An injected backend that reads the body to its end, then stores it. */
function recordingBackend(delayFirstReadMs = 0): {
  client: IS3Backend;
  stored: Map<string, number[]>;
  readFailure: () => unknown;
} {
  const stored = new Map<string, number[]>();
  let failure: unknown;
  return {
    stored,
    readFailure: () => failure,
    client: {
      ...facade,
      async putStream(path, body): Promise<void> {
        if (delayFirstReadMs > 0) await new Promise((r) => setTimeout(r, delayFirstReadMs));
        const bytes: number[] = [];
        try {
          for await (const chunk of body) bytes.push(...chunk);
        } catch (error) {
          failure = error;
          throw error;
        }
        stored.set(path, bytes);
      },
    },
  };
}

describe('an injected S3 backend after a stall', () => {
  it('reads a failure, never an end of body, so it stores nothing', async () => {
    const { client, stored, readFailure } = recordingBackend();
    const backend = new S3Provider({ bucket: 'b', client, requestTimeoutMs: 50 });
    await backend.connect();
    const failure = await backend
      .putStream('key', stalling([1], [2]))
      .catch((error: unknown) => error);
    // The producer held a demanded chunk: a named source stall, a 408.
    expect(failure).toBeInstanceOf(UploadSourceStallError);
    expect(httpStatusHintOf(failure)).toMatchObject({ status: 408 });
    // Give the backend's own read loop a turn to settle.
    await new Promise((r) => setTimeout(r, 10));
    expect(readFailure()).toBe(failure);
    expect(stored.has('key')).toBe(false);
  });

  it('fails a backend that first reads after the bound instead of handing it an empty body', async () => {
    const { client, stored, readFailure } = recordingBackend(120);
    const backend = new S3Provider({ bucket: 'b', client, requestTimeoutMs: 50 });
    await backend.connect();
    const failure = await backend.putStream('key', stalling([1])).catch((error: unknown) => error);
    // No read was pending: the backend made no progress, a 504.
    expect(failure).toBeInstanceOf(BackendOutcomeUnknownError);
    expect((failure as Error).cause).toBeInstanceOf(StorageDeadlineError);
    await new Promise((r) => setTimeout(r, 150));
    expect(readFailure()).toBeInstanceOf(StorageDeadlineError);
    expect(stored.has('key')).toBe(false);
  });
});

describe('a producer failure on the cloud arms', () => {
  it('S3 through an injected backend rethrows the source error unchanged', async () => {
    const { client } = recordingBackend();
    const backend = new S3Provider({ bucket: 'b', client });
    await backend.connect();
    const { body, cause } = disconnecting();
    await expect(backend.putStream('key', body)).rejects.toBe(cause);
    expect(body.locked).toBe(false);
  });

  it('S3 through the SDK uploader rethrows the source error unchanged', async () => {
    const abort = vi.fn(() => Promise.resolve());
    class FakeUpload {
      constructor(private readonly setup: { params: { Body: ReadableStream<Uint8Array> } }) {}
      abort = abort;
      on(): this {
        return this;
      }
      async done(): Promise<void> {
        for await (const chunk of this.setup.params.Body) void chunk;
      }
    }
    vi.doMock('@aws-sdk/lib-storage', () => ({ Upload: FakeUpload }));
    try {
      const backend = new S3Provider({ bucket: 'b' });
      await backend.connect();
      const { body, cause } = disconnecting();
      await expect(backend.putStream('key', body)).rejects.toBe(cause);
      expect(abort).toHaveBeenCalledOnce();
      await backend.disconnect();
    } finally {
      vi.doUnmock('@aws-sdk/lib-storage');
    }
  });

  it('GCS rethrows the source error unchanged and destroys the write stream', async () => {
    const sink = new Writable({
      write(_chunk, _encoding, done): void {
        done();
      },
    });
    const backend = new GcsProvider({
      bucket: 'b',
      client: { bucket: () => ({ file: () => ({ createWriteStream: () => sink }) }) },
    });
    await backend.connect();
    const { body, cause } = disconnecting();
    await expect(backend.putStream('key', body)).rejects.toBe(cause);
    expect(sink.destroyed).toBe(true);
  });

  it('GCS still classifies a write-stream failure as a backend fault', async () => {
    const refused = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const sink = new Writable({
      write(_chunk, _encoding, done): void {
        done(refused);
      },
    });
    const backend = new GcsProvider({
      bucket: 'b',
      client: { bucket: () => ({ file: () => ({ createWriteStream: () => sink }) }) },
    });
    await backend.connect();
    const failure = await backend.putStream('key', stalling([1])).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BackendOutcomeUnknownError);
    expect((failure as Error).cause).toBe(refused);
  });

  it('GCS classifies a write stream the SDK cannot create', async () => {
    const cause = new Error('cannot create');
    const backend = new GcsProvider({
      bucket: 'b',
      client: {
        bucket: () => ({
          file: () => ({
            createWriteStream: () => {
              throw cause;
            },
          }),
        }),
      },
    });
    await backend.connect();
    const { body, cancelled } = hangingCancel();
    await expect(backend.putStream('key', body)).rejects.toMatchObject({ cause });
    // Nothing will read the body, so it is released, without waiting on a
    // cancel hook that never settles.
    expect(cancelled()).toBe(cause);
    expect(body.locked).toBe(false);
  });

  it('Azure rethrows the source error unchanged and commits nothing', async () => {
    const stageBlock = vi.fn().mockResolvedValue({});
    const commitBlockList = vi.fn();
    const backend = new AzureBlobProvider({
      containerName: 'c',
      client: {
        getContainerClient: () => ({ getBlockBlobClient: () => ({ stageBlock, commitBlockList }) }),
      },
    });
    await backend.connect();
    const { body, cause } = disconnecting();
    await expect(backend.putStream('key', body)).rejects.toBe(cause);
    expect(commitBlockList).not.toHaveBeenCalled();
  });
});

describe('the upload wrapper', () => {
  it('records a stalled read as the source failure, with the watchdog told it was pending', async () => {
    vi.useFakeTimers();
    const watchdog = createUploadWatchdog({ timeoutMs: 1_000 }, 's3');
    const reading = vi.spyOn(watchdog, 'reading');
    const upload = idleUploadBody(stalling(), { timeoutMs: 100 }, 's3', watchdog);
    const reader = upload.stream.getReader();
    const read = reader.read().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const failure = await read;
    expect(failure).toBeInstanceOf(UploadSourceStallError);
    expect(upload.sourceFailure()).toEqual({ error: failure });
    expect(reading.mock.calls).toEqual([[true], [false]]);
    watchdog.stop();
  });

  it('reports a watchdog expiry during a pending read as a source stall', async () => {
    vi.useFakeTimers();
    const watchdog = createUploadWatchdog({ timeoutMs: 100 }, 'gcs');
    const expired = watchdog.expired.catch((error: unknown) => error);
    watchdog.reading(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(await expired).toBeInstanceOf(UploadSourceStallError);
  });

  it('stops without a reason with a named error, and is inert after the body ended', async () => {
    const pulled = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>(
      { pull: () => pulled.resolve() },
      { highWaterMark: 0 },
    );
    const upload = idleUploadBody(body, { timeoutMs: 0 }, 's3');
    const reader = upload.stream.getReader();
    const pending = reader.read();
    await pulled.promise;
    upload.stop();
    await expect(pending).rejects.toThrow('storage-plugin (s3): put: the upload was stopped');
    expect(upload.sourceFailure()).toBeUndefined();
    const ended = idleUploadBody(
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
      { timeoutMs: 0 },
      's3',
    );
    const endReader = ended.stream.getReader();
    await expect(endReader.read()).resolves.toEqual({ done: true, value: undefined });
    ended.stop(new Error('late'));
    await expect(endReader.closed).resolves.toBeUndefined();
  });
});
