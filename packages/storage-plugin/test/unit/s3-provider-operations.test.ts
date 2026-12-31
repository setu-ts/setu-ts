/* eslint-disable require-await */
/**
 * S3/B2 `stat`, `list`, `getRange`, `copy` and `move` over fakes: the
 * adapted facade against a fake SDK module, and `S3Provider` against an
 * injected backend. The real MinIO table lives in
 * `test/integration/storage-conformance-s3.test.ts`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  httpStatusHintOf,
  InvalidCursorError,
  StorageOperationUnsupportedError,
  withHttpStatusHint,
} from '@setu-ts/common';
import type {
  ByteRange,
  ListObjectsOptions,
  ListObjectsResult,
  StorageObjectDetails,
} from '@setu-ts/common';
import type { IS3Backend } from '../../src/interfaces/index.ts';
import {
  adaptAwsS3Module,
  S3Provider,
  type AwsStorageSdkModule,
} from '../../src/providers/s3-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';

interface RecordedSend {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly signal: AbortSignal | undefined;
}

interface StoredEntry {
  readonly data: Uint8Array;
  readonly contentType?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly lastModified: Date;
}

/** A fake SDK module backed by a store, recording every `send`. */
function buildFakeSdkModule(): {
  mod: AwsStorageSdkModule;
  sends: RecordedSend[];
  presigned: Array<{ input: Record<string, unknown>; expiresIn: number | undefined }>;
} {
  const store = new Map<string, StoredEntry>();
  const sends: RecordedSend[] = [];
  const presigned: Array<{ input: Record<string, unknown>; expiresIn: number | undefined }> = [];

  const makeCommand = (name: string) => {
    const Command = class {
      readonly input: Record<string, unknown>;
      constructor(input: Record<string, unknown>) {
        this.input = input;
      }
    };
    Object.defineProperty(Command, 'name', { value: name });
    return Command;
  };

  const notFound = (): Error => {
    const error = new Error('The specified key does not exist.');
    error.name = 'NoSuchKey';
    return error;
  };

  const mod = {
    s3: {
      S3Client: class {
        send(
          cmd: { input: Record<string, unknown> },
          options?: { abortSignal?: AbortSignal },
        ): Promise<unknown> {
          const name = cmd.constructor.name;
          const input = cmd.input;
          sends.push({ name, input, signal: options?.abortSignal });
          if (name === 'PutObjectCommand') {
            store.set(input['Key'] as string, {
              data: input['Body'] as Uint8Array,
              ...(input['ContentType'] === undefined
                ? {}
                : { contentType: input['ContentType'] as string }),
              metadata: (input['Metadata'] as Record<string, string> | undefined) ?? {},
              lastModified: new Date(1_700_000_000_000),
            });
            return Promise.resolve({});
          }
          if (name === 'HeadObjectCommand') {
            const entry = store.get(input['Key'] as string);
            if (entry === undefined) return Promise.reject(notFound());
            return Promise.resolve({
              ContentLength: entry.data.length,
              LastModified: entry.lastModified,
              ...(entry.contentType === undefined ? {} : { ContentType: entry.contentType }),
              Metadata: entry.metadata,
            });
          }
          if (name === 'GetObjectCommand') {
            const entry = store.get(input['Key'] as string);
            if (entry === undefined) return Promise.reject(notFound());
            const range = input['Range'] as string | undefined;
            if (range !== undefined) {
              const match = /^bytes=(\d+)-(\d*)$/.exec(range);
              if (match === null) throw new Error(`bad Range ${range}`);
              const start = Number(match[1]);
              if (start >= entry.data.length) {
                const error = new Error('The requested range is not satisfiable');
                error.name = 'InvalidRange';
                (error as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 416 };
                return Promise.reject(error);
              }
              const end =
                match[2] === ''
                  ? entry.data.length - 1
                  : Math.min(Number(match[2]), entry.data.length - 1);
              return Promise.resolve({ Body: entry.data.slice(start, end + 1) });
            }
            return Promise.resolve({ Body: entry.data });
          }
          if (name === 'ListObjectsV2Command') {
            const prefix = (input['Prefix'] as string | undefined) ?? '';
            const maxKeys = (input['MaxKeys'] as number | undefined) ?? 1000;
            const token = input['ContinuationToken'] as string | undefined;
            let after = '';
            if (token !== undefined) {
              try {
                after = atob(token);
              } catch {
                const error = new Error('The continuation token provided is incorrect');
                error.name = 'InvalidArgument';
                (error as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 400 };
                return Promise.reject(error);
              }
            }
            const keys = [...store.keys()]
              .filter((key) => key.startsWith(prefix) && key > after)
              .sort();
            const page = keys.slice(0, maxKeys);
            const truncated = keys.length > page.length;
            return Promise.resolve({
              IsTruncated: truncated,
              Contents: page.map((key) => ({
                Key: key,
                Size: store.get(key)!.data.length,
                LastModified: store.get(key)!.lastModified,
              })),
              ...(truncated ? { NextContinuationToken: btoa(page[page.length - 1]!) } : {}),
            });
          }
          if (name === 'CopyObjectCommand') {
            const source = input['CopySource'] as string;
            const slash = source.indexOf('/');
            const key = decodeURIComponent(source.slice(slash + 1));
            const entry = store.get(key);
            if (entry === undefined) return Promise.reject(notFound());
            store.set(input['Key'] as string, entry);
            return Promise.resolve({});
          }
          return Promise.resolve({});
        }
      },
      PutObjectCommand: makeCommand('PutObjectCommand'),
      GetObjectCommand: makeCommand('GetObjectCommand'),
      DeleteObjectCommand: makeCommand('DeleteObjectCommand'),
      HeadObjectCommand: makeCommand('HeadObjectCommand'),
      ListObjectsV2Command: makeCommand('ListObjectsV2Command'),
      CopyObjectCommand: makeCommand('CopyObjectCommand'),
    },
    presigner: {
      getSignedUrl(
        _client: unknown,
        cmd: { input: Record<string, unknown> },
        options?: Record<string, unknown>,
      ): Promise<string> {
        presigned.push({
          input: cmd.input,
          expiresIn: options?.['expiresIn'] as number | undefined,
        });
        return Promise.resolve(`https://presigned.example/${cmd.input['Key'] as string}`);
      },
    },
  } as unknown as AwsStorageSdkModule;
  return { mod, sends, presigned };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) chunks.push(value);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

describe('adaptAwsS3Module — new operations', () => {
  it('stat reads HeadObject fields and lower-cases metadata', async () => {
    const { mod } = buildFakeSdkModule();
    const facade = adaptAwsS3Module(mod, { bucket: 'b' });
    await facade.put('k', new Uint8Array([1, 2]), {
      contentType: 'text/plain',
      metadata: { Note: 'kept', Author: 'ada' },
    });
    const details = await facade.stat!('k');
    expect(details).toEqual({
      key: 'k',
      size: 2,
      lastModified: new Date(1_700_000_000_000),
      contentType: 'text/plain',
      metadata: { note: 'kept', author: 'ada' },
    });
    expect(await facade.stat!('missing')).toBeNull();
  });

  it('list pages with Prefix, MaxKeys and ContinuationToken', async () => {
    const { mod, sends } = buildFakeSdkModule();
    const facade = adaptAwsS3Module(mod, { bucket: 'b' });
    for (const key of ['k1', 'k2', 'k3']) await facade.put(key, new Uint8Array([1]));
    const first = await facade.list!({ prefix: 'k', limit: 2 });
    expect(first.objects.map((object) => object.key)).toEqual(['k1', 'k2']);
    expect(first.cursor).toBeDefined();
    const second = await facade.list!({ prefix: 'k', limit: 2, cursor: first.cursor! });
    expect(second.objects.map((object) => object.key)).toEqual(['k3']);
    expect(second.cursor).toBeUndefined();
    const lists = sends.filter((send) => send.name === 'ListObjectsV2Command');
    expect(lists[0]?.input).toMatchObject({ Bucket: 'b', Prefix: 'k', MaxKeys: 2 });
    expect(lists[1]?.input).toMatchObject({ ContinuationToken: first.cursor });
  });

  it('getRange sends a Range header and maps a 416', async () => {
    const { mod, sends } = buildFakeSdkModule();
    const facade = adaptAwsS3Module(mod, { bucket: 'b' });
    await facade.put('data', new Uint8Array([0, 1, 2, 3]));
    expect(await readAll((await facade.getRange!('data', { start: 1, end: 2 }))!)).toEqual(
      new Uint8Array([1, 2]),
    );
    expect(await readAll((await facade.getRange!('data', { start: 3 }))!)).toEqual(
      new Uint8Array([3]),
    );
    expect(sends.at(-1)?.input).toMatchObject({ Range: 'bytes=3-' });
    await expect(facade.getRange!('data', { start: 4 })).rejects.toMatchObject({
      name: 'Error',
    });
    try {
      await facade.getRange!('data', { start: 4 });
      throw new Error('expected a 416');
    } catch (error) {
      expect(httpStatusHintOf(error as Error)?.status).toBe(416);
      expect(httpStatusHintOf(error as Error)?.title).toBe('Range Not Satisfiable');
    }
    expect(await facade.getRange!('missing', { start: 0 })).toBeNull();
  });

  it('copy builds the encoded CopySource and reports a missing source', async () => {
    const { mod, sends } = buildFakeSdkModule();
    const facade = adaptAwsS3Module(mod, { bucket: 'bkt' });
    const source = 'd/ä b+c%&#"\'.txt';
    await facade.put(source, new Uint8Array([9, 8]));
    expect(await facade.copy!(source, 'dest')).toBe(true);
    const copies = sends.filter((send) => send.name === 'CopyObjectCommand');
    expect(copies).toHaveLength(1);
    expect(copies[0]?.input).toMatchObject({
      Bucket: 'bkt',
      Key: 'dest',
      CopySource: "bkt/d/%C3%A4%20b%2Bc%25%26%23%22'.txt",
    });
    expect(await facade.get('dest')).toEqual(new Uint8Array([9, 8]));
    expect(await facade.copy!('missing', 'dest')).toBe(false);
  });

  it('copy onto itself checks presence and sends no CopyObject', async () => {
    const { mod, sends } = buildFakeSdkModule();
    const facade = adaptAwsS3Module(mod, { bucket: 'b' });
    await facade.put('same', new Uint8Array([1]));
    expect(await facade.copy!('same', 'same')).toBe(true);
    expect(await facade.copy!('absent', 'absent')).toBe(false);
    expect(sends.filter((send) => send.name === 'CopyObjectCommand')).toHaveLength(0);
  });

  it('getSignedUrl sets the exact ResponseContentDisposition for a download name', async () => {
    const { mod, presigned } = buildFakeSdkModule();
    const facade = adaptAwsS3Module(mod, { bucket: 'b' });
    await facade.getSignedUrl('file', 60, 'naïve "file".txt');
    expect(presigned).toHaveLength(1);
    expect(presigned[0]?.input).toMatchObject({
      ResponseContentDisposition: `attachment; filename="na_ve _file_.txt"; filename*=UTF-8''na%C3%AFve%20%22file%22.txt`,
    });
    expect(presigned[0]?.expiresIn).toBe(60);
  });

  it('passes a caller signal to the SDK and bounds calls without one', async () => {
    const { mod, sends } = buildFakeSdkModule();
    const facade = adaptAwsS3Module(mod, { bucket: 'b' });
    await facade.put('k', new Uint8Array([1, 2, 3]));
    const controller = new AbortController();
    await facade.stat!('k', controller.signal);
    await facade.list!({ limit: 10 }, controller.signal);
    await facade.getRange!('k', { start: 0 }, controller.signal);
    await facade.copy!('k', 'copy', controller.signal);
    const signalled = sends.filter((send) => send.signal === controller.signal);
    expect(signalled.map((send) => send.name)).toEqual([
      'HeadObjectCommand',
      'ListObjectsV2Command',
      'GetObjectCommand',
      'CopyObjectCommand',
    ]);
    sends.length = 0;
    await facade.stat!('k');
    expect(sends[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});

interface BackendCalls {
  put: number;
  get: number;
  delete: number;
  head: number;
  getSignedUrl: number;
  getStream: number;
  signals: Array<AbortSignal | undefined>;
}

/** A backend with only the required members, counting every call. */
function baseBackend(): { backend: IS3Backend; calls: BackendCalls } {
  const calls: BackendCalls = {
    put: 0,
    get: 0,
    delete: 0,
    head: 0,
    getSignedUrl: 0,
    getStream: 0,
    signals: [],
  };
  const backend: IS3Backend = {
    put: async () => {
      calls.put += 1;
    },
    get: async () => {
      calls.get += 1;
      return null;
    },
    delete: async () => {
      calls.delete += 1;
      return true;
    },
    head: async () => {
      calls.head += 1;
      return true;
    },
    getSignedUrl: async () => {
      calls.getSignedUrl += 1;
      return 'https://x';
    },
    getStream: async () => {
      calls.getStream += 1;
      return null;
    },
  };
  return { backend, calls };
}

describe('S3Provider with an own backend missing a new member', () => {
  it('stat, list, getRange, copy and move refuse without any backend call', async () => {
    const { backend, calls } = baseBackend();
    const provider = new S3Provider({ bucket: 'b', client: backend });
    await provider.connect();
    await expect(provider.stat('k')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    await expect(provider.list()).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    await expect(provider.getRange('k', { start: 0 })).rejects.toBeInstanceOf(
      StorageOperationUnsupportedError,
    );
    await expect(provider.copy('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    await expect(provider.move('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(calls).toMatchObject({
      put: 0,
      get: 0,
      delete: 0,
      head: 0,
      getSignedUrl: 0,
      getStream: 0,
    });
  });
});

describe('S3Provider delegating to an own backend', () => {
  function fullBackend(): {
    backend: IS3Backend;
    seen: {
      stat: Array<AbortSignal | undefined>;
      list: Array<{ options: ListObjectsOptions | undefined; signal: AbortSignal | undefined }>;
      getRange: Array<{ range: ByteRange; signal: AbortSignal | undefined }>;
      copy: Array<{ from: string; to: string; signal: AbortSignal | undefined }>;
      delete: Array<AbortSignal | undefined>;
      signed: Array<{ downloadName: string | undefined }>;
    };
  } {
    const seen = {
      stat: [] as Array<AbortSignal | undefined>,
      list: [] as Array<{
        options: ListObjectsOptions | undefined;
        signal: AbortSignal | undefined;
      }>,
      getRange: [] as Array<{ range: ByteRange; signal: AbortSignal | undefined }>,
      copy: [] as Array<{ from: string; to: string; signal: AbortSignal | undefined }>,
      delete: [] as Array<AbortSignal | undefined>,
      signed: [] as Array<{ downloadName: string | undefined }>,
    };
    const backend: IS3Backend = {
      put: async () => {},
      get: async () => null,
      delete: async (_path, signal) => {
        seen.delete.push(signal);
        return true;
      },
      head: async () => true,
      getSignedUrl: async (_path, _expiresIn, downloadName) => {
        seen.signed.push({ downloadName });
        return 'https://x';
      },
      getStream: async () => null,
      stat: async (_path, signal) => {
        seen.stat.push(signal);
        const details: StorageObjectDetails = { key: 'k', size: 2, metadata: {} };
        return details;
      },
      list: async (options, signal) => {
        seen.list.push({ options, signal });
        const result: ListObjectsResult = { objects: [{ key: 'k', size: 2 }] };
        return result;
      },
      getRange: async (_path, range, signal) => {
        seen.getRange.push({ range, signal });
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([7]));
            controller.close();
          },
        });
      },
      copy: async (from, to, signal) => {
        seen.copy.push({ from, to, signal });
        return true;
      },
    };
    return { backend, seen };
  }

  it('hands each new call a signal and forwards downloadName', async () => {
    const { backend, seen } = fullBackend();
    const provider = new S3Provider({ bucket: 'b', client: backend });
    await provider.connect();
    expect((await provider.stat('k'))?.size).toBe(2);
    expect((await provider.list({ prefix: 'k', limit: 5 }))?.objects).toEqual([
      { key: 'k', size: 2 },
    ]);
    expect(await readAll((await provider.getRange('k', { start: 0 }))!)).toEqual(
      new Uint8Array([7]),
    );
    expect(await provider.copy('a', 'b')).toBe(true);
    expect(await provider.move('a', 'b')).toBe(true);
    expect(
      await provider.getSignedUrl('k', { expiresIn: 60, downloadName: 'naïve "file".txt' }),
    ).toBe('https://x');
    for (const signal of [
      ...seen.stat,
      ...seen.list.map((entry) => entry.signal),
      ...seen.getRange.map((entry) => entry.signal),
      ...seen.copy.map((entry) => entry.signal),
      ...seen.delete,
    ]) {
      expect(signal).toBeInstanceOf(AbortSignal);
    }
    expect(seen.list[0]?.options).toEqual({ limit: 5, prefix: 'k' });
    expect(seen.copy).toHaveLength(2);
    expect(seen.delete).toHaveLength(1);
    expect(seen.signed).toEqual([{ downloadName: 'naïve "file".txt' }]);
  });

  it('move copies then deletes; a missing source copies to false', async () => {
    const { backend, seen } = fullBackend();
    const provider = new S3Provider({ bucket: 'b', client: backend });
    await provider.connect();
    expect(await provider.move('a', 'b')).toBe(true);
    expect(seen.copy).toHaveLength(1);
    expect(seen.delete).toHaveLength(1);
    const missing: IS3Backend = {
      ...backend,
      copy: async () => false,
    };
    const other = new S3Provider({ bucket: 'b', client: missing });
    await other.connect();
    expect(await other.move('a', 'b')).toBe(false);
  });

  it('refuses a bad download name before calling the backend', async () => {
    const { backend, seen } = fullBackend();
    const provider = new S3Provider({ bucket: 'b', client: backend });
    await provider.connect();
    const error = await provider
      .getSignedUrl('k', { expiresIn: 60, downloadName: 'a\nb' })
      .catch((caught: unknown) => caught as Error);
    expect(httpStatusHintOf(error)?.status).toBe(400);
    expect(seen.signed).toEqual([]);
  });

  it('a backend 500 classifies stat as unavailable and copy as outcome-unknown', async () => {
    const failing = (status: number): Error => {
      const error = new Error('boom');
      (error as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: status };
      return error;
    };
    const backend: IS3Backend = {
      put: async () => {},
      get: async () => null,
      delete: async () => true,
      head: async () => true,
      getSignedUrl: async () => 'https://x',
      getStream: async () => null,
      stat: async () => {
        throw failing(500);
      },
      copy: async () => {
        throw failing(500);
      },
    };
    const provider = new S3Provider({ bucket: 'b', client: backend });
    await provider.connect();
    await expect(provider.stat('k')).rejects.toBeInstanceOf(BackendUnavailableError);
    await expect(provider.copy('a', 'b')).rejects.toBeInstanceOf(BackendOutcomeUnknownError);
  });
});

describe('S3Provider getRange 416', () => {
  it('surfaces the backend 416 hint instead of a masked fault', async () => {
    const backend: IS3Backend = {
      put: async () => {},
      get: async () => null,
      delete: async () => true,
      head: async () => true,
      getSignedUrl: async () => 'https://x',
      getStream: async () => null,
      getRange: async () => {
        throw withHttpStatusHint(
          new Error('storage-plugin: the requested byte range is not satisfiable'),
          {
            status: 416,
            title: 'Range Not Satisfiable',
            detail: 'The requested byte range is not satisfiable.',
          },
        );
      },
    };
    const provider = new S3Provider({ bucket: 'b', client: backend });
    await provider.connect();
    const error = await provider
      .getRange('k', { start: 0 })
      .catch((caught: unknown) => caught as Error);
    expect(httpStatusHintOf(error)?.status).toBe(416);
    expect(httpStatusHintOf(error)?.title).toBe('Range Not Satisfiable');
  });
});

describe('S3Provider bounds on the new calls', () => {
  it('an expired bound rejects reads as 503 and copy/move as 504', async () => {
    const hang = <T>(): Promise<T> => new Promise<T>(() => {});
    const backend: IS3Backend = {
      put: async () => {},
      get: async () => null,
      delete: async () => true,
      head: async () => true,
      getSignedUrl: async () => 'https://x',
      getStream: async () => null,
      stat: hang,
      list: hang,
      getRange: hang,
      copy: hang,
    };
    const provider = new S3Provider({ bucket: 'b', client: backend, requestTimeoutMs: 50 });
    await provider.connect();
    await expect(provider.stat('k')).rejects.toBeInstanceOf(BackendUnavailableError);
    await expect(provider.list()).rejects.toBeInstanceOf(BackendUnavailableError);
    await expect(provider.getRange('k', { start: 0 })).rejects.toBeInstanceOf(
      BackendUnavailableError,
    );
    await expect(provider.copy('a', 'b')).rejects.toBeInstanceOf(BackendOutcomeUnknownError);
    await expect(provider.move('a', 'b')).rejects.toBeInstanceOf(BackendOutcomeUnknownError);
  });
});

describe('a cursor whose inner value was changed', () => {
  /** Re-encodes a wrapped cursor with a different inner provider cursor. */
  function retamper(wrapped: string, inner: string): string {
    const padded = wrapped.replaceAll('-', '+').replaceAll('_', '/');
    const parsed = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)), (character) =>
          character.charCodeAt(0),
        ),
      ),
    ) as { v: number; prefix: string };
    let binary = '';
    for (const byte of new TextEncoder().encode(JSON.stringify({ ...parsed, cursor: inner }))) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }

  it('reaches the backend, which answers 400 like MinIO, and the caller gets a 400 cursor error', async () => {
    const received: Array<string | undefined> = [];
    const backend: IS3Backend = {
      put: async () => {},
      get: async () => null,
      delete: async () => true,
      head: async () => true,
      getSignedUrl: async () => 'https://x',
      getStream: async () => null,
      list: async (options) => {
        received.push(options?.cursor);
        if (options?.cursor === 'tampered-token') {
          // What MinIO answers for a bad ContinuationToken (measured).
          const error = new Error('The continuation token provided is incorrect');
          error.name = 'InvalidArgument';
          (error as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 400 };
          throw error;
        }
        return { objects: [{ key: 'k1', size: 1 }], cursor: 'real-token' };
      },
    };
    const provider = new S3Provider({ bucket: 'b', client: backend });
    await provider.connect();
    const storage = new StorageService(provider);
    const first = await storage.list!({ limit: 1 });
    expect(first.cursor).toBeDefined();
    const tampered = retamper(first.cursor!, 'tampered-token');
    let error: Error;
    try {
      await storage.list!({ limit: 1, cursor: tampered });
      throw new Error('expected the tampered cursor to be refused');
    } catch (caught) {
      error = caught as Error;
    }
    expect(error).toBeInstanceOf(InvalidCursorError);
    expect(httpStatusHintOf(error)?.status).toBe(400);
    expect(error.message).not.toContain('tampered-token');
    expect(httpStatusHintOf(error)?.detail).not.toContain('tampered-token');
    expect(received).toEqual([undefined, 'tampered-token']);
  });
});
