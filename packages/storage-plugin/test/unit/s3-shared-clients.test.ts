/**
 * The SDK clients `S3Provider` builds for streamed uploads and upload signing:
 * built once per connection, reused, destroyed on disconnect, and only used
 * while connected.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S3Client } from '@aws-sdk/client-s3';
import { S3Provider, withUploadSignal } from '../../src/providers/s3-provider.ts';
import type { IS3Backend } from '../../src/interfaces/index.ts';

const options = {
  bucket: 'b',
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:1',
  accessKeyId: 'test-access',
  secretAccessKey: 'test-secret',
};

const facade: IS3Backend = {
  put: () => Promise.resolve(),
  get: () => Promise.resolve(null),
  delete: () => Promise.resolve(false),
  head: () => Promise.resolve(false),
  getSignedUrl: () => Promise.resolve(''),
  getStream: () => Promise.resolve(null),
  putStream: () => Promise.resolve(),
  getSignedUploadUrl: () => Promise.resolve({ url: 'https://s3.test', method: 'PUT', headers: {} }),
};

function body(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller): void {
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('@aws-sdk/lib-storage');
  vi.doUnmock('@aws-sdk/client-s3');
});

describe('S3Provider upload and signing clients', () => {
  it.each([
    ['the SDK', options],
    ['an injected backend', { bucket: 'b', client: facade }],
  ] as const)(
    'refuses putStream and getSignedUploadUrl through %s before connect and after disconnect',
    async (_label, setup) => {
      const backend = new S3Provider(setup);
      const fresh = body();
      await expect(backend.putStream('key', fresh)).rejects.toThrow('not connected');
      expect(fresh.locked).toBe(false);
      await expect(backend.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toThrow(
        'not connected',
      );
      await backend.connect();
      await backend.disconnect();
      await expect(backend.putStream('key', body())).rejects.toThrow('not connected');
      await expect(backend.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toThrow(
        'not connected',
      );
    },
  );

  it('builds each client once, reuses it across calls and destroys both on disconnect', async () => {
    // The real uploader sends a one-part body as one PutObject; the client
    // that sends it is the one recorded.
    const senders: unknown[] = [];
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(function (this: S3Client) {
      senders.push(this);
      return Promise.resolve({}) as never;
    });
    const destroy = vi.spyOn(S3Client.prototype, 'destroy');
    const backend = new S3Provider(options);
    await backend.connect();
    await Promise.all([backend.putStream('a', body()), backend.putStream('b', body())]);
    const first = await backend.getSignedUploadUrl('a', { expiresIn: 60 });
    const second = await backend.getSignedUploadUrl('b', { expiresIn: 60 });
    expect(new URL(first.url).searchParams.get('X-Amz-Credential')).toBe(
      new URL(second.url).searchParams.get('X-Amz-Credential'),
    );
    expect(senders).toHaveLength(2);
    expect(senders[0]).toBe(senders[1]);
    expect(destroy).not.toHaveBeenCalled();
    await backend.disconnect();
    // The upload client and the signing client.
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(destroy.mock.contexts).toContain(senders[0]);
    await backend.connect();
    await backend.putStream('c', body());
    expect(senders[2]).not.toBe(senders[0]);
    await backend.disconnect();
  });

  it('sends this upload its own multipart abort through the shared client', async () => {
    const sent: unknown[] = [];
    vi.spyOn(S3Client.prototype, 'send').mockImplementation((command: unknown) => {
      sent.push(command);
      return Promise.resolve(sent.length === 1 ? { UploadId: 'u9' } : undefined) as never;
    });
    const failure = new Error('part refused');
    class FakeUpload {
      constructor(private readonly setup: { client: { send(c: unknown): Promise<unknown> } }) {}
      on(): this {
        return this;
      }
      async done(): Promise<void> {
        await this.setup.client.send({ create: true });
        await this.setup.client.send({ part: 1 });
        throw failure;
      }
      abort(): Promise<void> {
        return Promise.resolve();
      }
    }
    vi.doMock('@aws-sdk/lib-storage', () => ({ Upload: FakeUpload }));
    const backend = new S3Provider(options);
    await backend.connect();
    await expect(backend.putStream('key', body())).rejects.toMatchObject({ cause: failure });
    const abort = sent.at(-1) as { constructor: { name: string }; input: unknown };
    expect(sent).toHaveLength(3);
    expect(abort.constructor.name).toBe('AbortMultipartUploadCommand');
    expect(abort.input).toEqual({ Bucket: 'b', Key: 'key', UploadId: 'u9' });
    await backend.disconnect();
  });

  it('cancels a stalled one-part PutObject when the upload fails', async () => {
    // The real uploader sends a one-part body as one PutObject, passing no
    // signal of its own; this send stalls until its signal aborts.
    const signals: (AbortSignal | undefined)[] = [];
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(((
      _command: unknown,
      sendOptions?: { abortSignal?: AbortSignal },
    ) => {
      const signal = sendOptions?.abortSignal;
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('request aborted')));
      });
    }) as never);
    const backend = new S3Provider({ ...options, requestTimeoutMs: 50 });
    await backend.connect();
    await expect(backend.putStream('key', body())).rejects.toBeDefined();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    await backend.disconnect();
  });

  it("keeps the helper's own signal beside the upload's", () => {
    const upload = new AbortController();
    const part = new AbortController();
    const merged = withUploadSignal({ abortSignal: part.signal, other: 1 }, upload.signal);
    expect(merged).toMatchObject({ other: 1 });
    expect(merged.abortSignal.aborted).toBe(false);
    part.abort();
    expect(merged.abortSignal.aborted).toBe(true);

    const alone = withUploadSignal(undefined, upload.signal);
    expect(alone.abortSignal).toBe(upload.signal);
    const fromUpload = withUploadSignal(
      { abortSignal: new AbortController().signal },
      upload.signal,
    );
    upload.abort();
    expect(fromUpload.abortSignal.aborted).toBe(true);
  });

  it('loads the SDK again after a failed load, and a disconnect during one destroys nothing', async () => {
    const backend = new S3Provider(options);
    await backend.connect();
    const cause = new Error('cannot load client');
    vi.doMock('@aws-sdk/client-s3', () => {
      throw cause;
    });
    await expect(backend.getSignedUploadUrl('key', { expiresIn: 60 })).rejects.toMatchObject({
      name: 'OptionalDependencyUnavailableError',
    });
    let cancelled: unknown;
    const unread = new ReadableStream<Uint8Array>({
      cancel(reason): Promise<void> {
        cancelled = reason;
        return new Promise<void>(() => {});
      },
    });
    const pending = backend.putStream('key', unread).catch((error: unknown) => error);
    await backend.disconnect();
    const failure = await pending;
    expect(failure).toMatchObject({ name: 'OptionalDependencyUnavailableError' });
    // The client load failed before the body was taken: it is released.
    expect(cancelled).toBe(failure);
    vi.doUnmock('@aws-sdk/client-s3');
    await backend.connect();
    await expect(backend.getSignedUploadUrl('key', { expiresIn: 60 })).resolves.toMatchObject({
      method: 'PUT',
    });
    await backend.disconnect();
  });
});
