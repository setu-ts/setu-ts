/** The no-progress bound over a streamed upload, and the providers that race it. */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackendOutcomeUnknownError } from '@setu-ts/common';
import { StorageDeadlineError } from '../../src/providers/fault.ts';
import { createUploadWatchdog } from '../../src/providers/upload-stream.ts';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import { S3Provider } from '../../src/providers/s3-provider.ts';
import type { IS3Backend } from '../../src/interfaces/index.ts';

const MiB = 1024 * 1024;

afterEach(() => {
  vi.useRealTimers();
});

describe('createUploadWatchdog', () => {
  it('expires after the bound with no progress, with the write-bound error', async () => {
    vi.useFakeTimers();
    const watchdog = createUploadWatchdog({ timeoutMs: 100 }, 's3');
    const outcome = watchdog.expired.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const error = await outcome;
    expect(error).toBeInstanceOf(StorageDeadlineError);
    expect((error as Error).message).toBe('storage-plugin (s3): put did not answer within 100 ms');
    // Progress and stop after expiry are inert.
    watchdog.progress();
    watchdog.stop();
  });

  it('restarts on every progress so only a silent gap expires it', async () => {
    vi.useFakeTimers();
    const watchdog = createUploadWatchdog({ timeoutMs: 100 }, 'gcs');
    let expired = false;
    watchdog.expired.catch(() => {
      expired = true;
    });
    for (let step = 0; step < 5; step += 1) {
      await vi.advanceTimersByTimeAsync(90);
      watchdog.progress();
    }
    expect(expired).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(expired).toBe(true);
  });

  it('never expires once stopped, and is inert with a zero bound', async () => {
    vi.useFakeTimers();
    const stopped = createUploadWatchdog({ timeoutMs: 100 }, 's3');
    const unbounded = createUploadWatchdog({ timeoutMs: 0 }, 's3');
    let settled = false;
    for (const watchdog of [stopped, unbounded]) {
      watchdog.expired.catch(() => {
        settled = true;
      });
    }
    stopped.stop();
    stopped.stop();
    unbounded.progress();
    unbounded.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
  });

  it('runs on the timer surface the deadline names', () => {
    const setTimer = vi.fn(() => 7);
    const clearTimer = vi.fn();
    const watchdog = createUploadWatchdog(
      { timeoutMs: 50, timing: { setTimer, clearTimer } },
      'azure',
    );
    watchdog.progress();
    watchdog.stop();
    expect(setTimer).toHaveBeenCalledTimes(2);
    expect(setTimer).toHaveBeenLastCalledWith(expect.any(Function), 50);
    expect(clearTimer).toHaveBeenCalledTimes(2);
  });
});

/** An S3-shaped HTTP server whose answers a test scripts per request. */
async function s3Server(
  answer: (request: IncomingMessage, response: ServerResponse, body: Buffer) => void,
): Promise<{ server: Server; endpoint: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      seen.push(`${request.method} ${request.url}`);
      answer(request, response, Buffer.concat(chunks));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, endpoint: `http://127.0.0.1:${port}`, seen };
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Answers the multipart calls `Upload` makes, after `delayMs`, unless `stall` holds one. */
function multipartAnswer(
  delayMs: number,
  stall: (request: IncomingMessage) => boolean = () => false,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    if (stall(request)) return;
    const url = new URL(request.url!, 'http://local');
    setTimeout(() => {
      if (request.method === 'POST' && url.searchParams.has('uploads')) {
        response.setHeader('content-type', 'application/xml');
        response.end(
          '<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>key</Key><UploadId>u1</UploadId></InitiateMultipartUploadResult>',
        );
      } else if (request.method === 'PUT' && url.searchParams.has('partNumber')) {
        response.setHeader('etag', `"part-${url.searchParams.get('partNumber')}"`);
        response.end();
      } else if (request.method === 'POST' && url.searchParams.has('uploadId')) {
        response.setHeader('content-type', 'application/xml');
        response.end(
          '<CompleteMultipartUploadResult><Bucket>b</Bucket><Key>key</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>',
        );
      } else if (request.method === 'DELETE') {
        response.statusCode = 204;
        response.end();
      } else {
        response.setHeader('etag', '"single"');
        response.end();
      }
    }, delayMs);
  };
}

function provider(endpoint: string, requestTimeoutMs: number): S3Provider {
  return new S3Provider({
    bucket: 'b',
    endpoint,
    region: 'us-east-1',
    accessKeyId: 'test',
    secretAccessKey: 'test',
    requestTimeoutMs,
  });
}

/** A body of `count` chunks of `size` bytes, one every `everyMs`. */
function paced(count: number, size: number, everyMs: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        if (everyMs > 0) await new Promise((resolve) => setTimeout(resolve, everyMs));
        controller.enqueue(new Uint8Array(size).fill(sent));
        sent += 1;
        if (sent === count) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}

describe('S3 putStream through the real Upload', () => {
  it('aborts a part the backend never answers once the bound passes with no progress', async () => {
    const { Upload } = await import('@aws-sdk/lib-storage');
    const abort = vi.spyOn(Upload.prototype, 'abort');
    const { server, endpoint, seen } = await s3Server(
      multipartAnswer(0, (request) => request.url!.includes('partNumber=2')),
    );
    try {
      const started = performance.now();
      const s3 = provider(endpoint, 300);
      await s3.connect();
      const failure = await s3.putStream('key', paced(6, MiB, 0)).catch((error: unknown) => error);
      const elapsed = performance.now() - started;
      expect(failure).toBeInstanceOf(BackendOutcomeUnknownError);
      expect((failure as Error).cause).toBeInstanceOf(StorageDeadlineError);
      expect(elapsed).toBeLessThan(5_000);
      expect(abort).toHaveBeenCalled();
      expect(seen.some((line) => line.startsWith('PUT') && line.includes('partNumber=2'))).toBe(
        true,
      );
    } finally {
      abort.mockRestore();
      await closeServer(server);
    }
  });

  it('completes a steady upload whose total time exceeds the bound', async () => {
    const { server, endpoint, seen } = await s3Server(multipartAnswer(100));
    try {
      const started = performance.now();
      // Seven 1 MiB chunks, one every 100 ms, and every answer 100 ms late:
      // well over the 300 ms bound in total, never 300 ms without progress.
      const s3 = provider(endpoint, 300);
      await s3.connect();
      await s3.putStream('key', paced(7, MiB, 100));
      expect(performance.now() - started).toBeGreaterThan(300);
      expect(seen.filter((line) => line.includes('partNumber='))).toHaveLength(2);
      expect(seen.at(-1)).toMatch(/^POST .*uploadId=u1/);
    } finally {
      await closeServer(server);
    }
  });
});

describe('S3 disconnect during a streamed upload', () => {
  it('still sends the multipart abort through the destroyed shared client when the bound expires', async () => {
    const partTwo = Promise.withResolvers<void>();
    const { server, endpoint, seen } = await s3Server(
      multipartAnswer(0, (request) => {
        if (!request.url!.includes('partNumber=2')) return false;
        partTwo.resolve();
        return true;
      }),
    );
    try {
      const s3 = provider(endpoint, 300);
      await s3.connect();
      const upload = s3.putStream('key', paced(12, MiB, 0)).catch((error: unknown) => error);
      await partTwo.promise;
      // Destroys the upload and signing clients while the upload holds one.
      await s3.disconnect();
      const failure = await upload;
      expect(failure).toBeInstanceOf(BackendOutcomeUnknownError);
      expect((failure as Error).cause).toBeInstanceOf(StorageDeadlineError);
      // The destroyed client still sends the abort: no parts are left.
      await expect
        .poll(() => seen.some((line) => line.startsWith('DELETE') && line.includes('uploadId=u1')))
        .toBe(true);
    } finally {
      await closeServer(server);
    }
  });
});

describe('S3 putStream through an injected backend', () => {
  it('ends an injected upload that never settles after the bound', async () => {
    vi.useFakeTimers();
    const client: IS3Backend = {
      put: () => Promise.resolve(),
      get: () => Promise.resolve(null),
      delete: () => Promise.resolve(false),
      head: () => Promise.resolve(false),
      getSignedUrl: () => Promise.resolve(''),
      getStream: () => Promise.resolve(null),
      putStream: () => new Promise<void>(() => {}),
    };
    const backend = new S3Provider({ bucket: 'b', client, requestTimeoutMs: 100 });
    await backend.connect();
    const outcome = backend.putStream('key', paced(1, 1, 0)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const failure = await outcome;
    expect(failure).toBeInstanceOf(BackendOutcomeUnknownError);
    expect((failure as Error).cause).toBeInstanceOf(StorageDeadlineError);
  });
});

describe('GCS putStream backend stalls', () => {
  async function gcs(sink: Writable, requestTimeoutMs: number): Promise<GcsProvider> {
    const backend = new GcsProvider({
      bucket: 'b',
      requestTimeoutMs,
      client: { bucket: () => ({ file: () => ({ createWriteStream: () => sink }) }) },
    });
    await backend.connect();
    return backend;
  }

  it('destroys a write stream that stops accepting bytes after the bound', async () => {
    vi.useFakeTimers();
    const sink = new Writable({
      write(): void {
        // Never calls back: the resumable request stalled.
      },
    });
    const backend = await gcs(sink, 100);
    const body = paced(3, 4, 0);
    const outcome = backend.putStream('key', body).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const failure = await outcome;
    expect(failure).toBeInstanceOf(BackendOutcomeUnknownError);
    expect((failure as Error).cause).toBeInstanceOf(StorageDeadlineError);
    expect(sink.destroyed).toBe(true);
    expect(body.locked).toBe(false);
  });

  it('completes when each write is slow but the whole upload exceeds the bound', async () => {
    vi.useFakeTimers();
    const bytes: number[] = [];
    const sink = new Writable({
      write(chunk: Uint8Array, _encoding, done): void {
        setTimeout(() => {
          bytes.push(...chunk);
          done();
        }, 60);
      },
    });
    const backend = await gcs(sink, 100);
    const upload = backend.putStream('key', paced(4, 1, 0));
    await vi.advanceTimersByTimeAsync(400);
    await upload;
    expect(bytes).toEqual([0, 1, 2, 3]);
  });

  it('counts the SDK progress event as progress', async () => {
    vi.useFakeTimers();
    let finish: (() => void) | undefined;
    const sink = new Writable({
      write(_chunk, _encoding, done): void {
        done();
      },
      final(done): void {
        finish = done;
      },
    });
    const backend = await gcs(sink, 100);
    let settled = false;
    const upload = backend.putStream('key', paced(1, 1, 0)).finally(() => {
      settled = true;
    });
    for (let step = 0; step < 4; step += 1) {
      await vi.advanceTimersByTimeAsync(80);
      sink.emit('progress', { bytesWritten: step });
    }
    expect(settled).toBe(false);
    finish!();
    await upload;
  });
});
