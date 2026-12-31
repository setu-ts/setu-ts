/* eslint-disable require-await */
/**
 * GCS `stat`, `list`, `getRange`, `copy` and `move` over fakes: the adapted
 * facade against a fake SDK module, and `GcsProvider` against an injected
 * client. The real emulator table lives in
 * `test/integration/storage-conformance-gcs.test.ts`.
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
} from '@setu-ts/common';
import type { IGcsClient } from '../../src/interfaces/index.ts';
import {
  adaptGcsModule,
  GcsProvider,
  type GcsSdkModule,
} from '../../src/providers/gcs-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';

const UPDATED = new Date('2026-01-02T03:04:05.000Z');

interface StoredEntry {
  data: Uint8Array;
  contentType?: string;
  metadata: Record<string, string>;
  updated: Date;
}

interface FakeCalls {
  getMetadata: number;
  getFiles: number;
  createReadStream: number;
  copy: number;
  delete: number;
  getSignedUrl: number;
}

interface FakeClient {
  client: IGcsClient;
  store: Map<string, StoredEntry>;
  calls: FakeCalls;
  signedConfigs: Array<Record<string, unknown>>;
  getFilesQueries: Array<Record<string, unknown>>;
  readOptions: Array<unknown>;
  copyCalls: Array<{ from: string; to: string }>;
}

/**
 * An injected facade backed by a store. `omit` removes one member from
 * every file (or, for `getFiles`, from the bucket) so the provider's
 * unsupported refusal can be exercised without any call being made.
 */
function buildFakeClient(omit: ReadonlySet<string> = new Set()): FakeClient {
  const store = new Map<string, StoredEntry>();
  const calls: FakeCalls = {
    getMetadata: 0,
    getFiles: 0,
    createReadStream: 0,
    copy: 0,
    delete: 0,
    getSignedUrl: 0,
  };
  const signedConfigs: Array<Record<string, unknown>> = [];
  const getFilesQueries: Array<Record<string, unknown>> = [];
  const readOptions: Array<unknown> = [];
  const copyCalls: Array<{ from: string; to: string }> = [];
  const notFound = (): Error => Object.assign(new Error('Not Found'), { code: 404 });

  const fileFor = (name: string): Record<string, unknown> => {
    const handle: Record<string, unknown> = { name };
    if (!omit.has('getMetadata')) {
      handle['getMetadata'] = async (): Promise<[Record<string, unknown>]> => {
        calls.getMetadata += 1;
        const entry = store.get(name);
        if (entry === undefined) throw notFound();
        return [
          {
            size: String(entry.data.length),
            updated: entry.updated.toISOString(),
            ...(entry.contentType === undefined ? {} : { contentType: entry.contentType }),
            metadata: entry.metadata,
          },
        ];
      };
    }
    if (!omit.has('createReadStream')) {
      handle['createReadStream'] = (options?: { start?: number; end?: number }) => {
        calls.createReadStream += 1;
        readOptions.push(options);
        const entry = store.get(name);
        if (entry === undefined) throw notFound();
        const start = options?.start ?? 0;
        if (start >= entry.data.length) {
          throw Object.assign(new Error('InvalidRange'), { code: 416 });
        }
        const end =
          options?.end === undefined
            ? entry.data.length - 1
            : Math.min(options.end, entry.data.length - 1);
        const slice = entry.data.slice(start, end + 1);
        return {
          async *[Symbol.asyncIterator]() {
            yield slice;
          },
        };
      };
    }
    if (!omit.has('copy')) {
      handle['copy'] = async (destination: { name: string }): Promise<unknown> => {
        calls.copy += 1;
        copyCalls.push({ from: name, to: destination.name });
        const entry = store.get(name);
        if (entry === undefined) throw notFound();
        store.set(destination.name, { ...entry, data: entry.data.slice() });
        return undefined;
      };
    }
    if (!omit.has('delete')) {
      handle['delete'] = async (): Promise<boolean> => {
        calls.delete += 1;
        return store.delete(name);
      };
    }
    if (!omit.has('getSignedUrl')) {
      handle['getSignedUrl'] = async (config: Record<string, unknown>): Promise<[string]> => {
        calls.getSignedUrl += 1;
        signedConfigs.push(config);
        return ['https://signed.example/file'];
      };
    }
    return handle;
  };

  const bucket = (): Record<string, unknown> => {
    const handle: Record<string, unknown> = { file: (name: string) => fileFor(name) };
    if (!omit.has('getFiles')) {
      handle['getFiles'] = async (query: Record<string, unknown>): Promise<unknown> => {
        calls.getFiles += 1;
        getFilesQueries.push(query);
        if (query['pageToken'] === 'tampered-token') {
          throw Object.assign(new Error('bad page token'), { code: 400 });
        }
        const prefix = (query['prefix'] as string | undefined) ?? '';
        const maxResults = (query['maxResults'] as number | undefined) ?? 1000;
        const token = query['pageToken'] as string | undefined;
        // The emulator's pageToken names the next key to start from.
        const keys = [...store.keys()]
          .filter((key) => key.startsWith(prefix) && (token === undefined || key >= token))
          .sort();
        const page = keys.slice(0, maxResults);
        const files = page.map((key) => {
          const entry = store.get(key)!;
          return {
            name: key,
            metadata: { size: String(entry.data.length), updated: entry.updated.toISOString() },
          };
        });
        return [files, keys.length > page.length ? { pageToken: keys[page.length] } : null];
      };
    }
    return handle;
  };

  return {
    client: { bucket: () => bucket() } as unknown as IGcsClient,
    store,
    calls,
    signedConfigs,
    getFilesQueries,
    readOptions,
    copyCalls,
  };
}

function providerOver(fake: FakeClient, requestTimeoutMs?: number): GcsProvider {
  return new GcsProvider(
    {
      bucket: 'b',
      client: fake.client,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    },
    () => 1_700_000_000_000,
  );
}

function seed(fake: FakeClient, key: string, data: Uint8Array, extra?: Partial<StoredEntry>): void {
  fake.store.set(key, { data, metadata: {}, updated: UPDATED, ...extra });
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

describe('adaptGcsModule — new operations', () => {
  function buildFakeSdk(): {
    mod: GcsSdkModule;
    readOptions: Array<unknown>;
    copied: Array<unknown>;
    getFilesQueries: Array<Record<string, unknown>>;
    signedConfigs: Array<Record<string, unknown>>;
  } {
    const readOptions: Array<unknown> = [];
    const copied: Array<unknown> = [];
    const getFilesQueries: Array<Record<string, unknown>> = [];
    const signedConfigs: Array<Record<string, unknown>> = [];
    const mod = {
      Storage: class {
        bucket() {
          return {
            file(name: string) {
              return {
                name,
                getMetadata(cb: (err: Error | null, meta?: Record<string, unknown>) => void) {
                  cb(null, {
                    size: '2',
                    updated: UPDATED.toISOString(),
                    contentType: 'text/plain',
                    metadata: { Note: 'kept' },
                  });
                },
                createReadStream(options?: unknown) {
                  readOptions.push(options);
                  return {
                    async *[Symbol.asyncIterator]() {
                      yield new Uint8Array([1, 2]);
                    },
                  };
                },
                copy(destination: unknown, cb: (err: Error | null) => void) {
                  copied.push(destination);
                  cb(null);
                },
                getSignedUrl(
                  config: Record<string, unknown>,
                  cb: (err: Error | null, url?: string) => void,
                ) {
                  signedConfigs.push(config);
                  cb(null, 'https://signed.example/file');
                },
              };
            },
            getFiles(query: Record<string, unknown>) {
              getFilesQueries.push(query);
              return Promise.resolve([
                [{ name: 'k1', metadata: { size: '1', updated: UPDATED.toISOString() } }],
                { pageToken: 'k2' },
              ]);
            },
          };
        }
      },
    } as unknown as GcsSdkModule;
    return { mod, readOptions, copied, getFilesQueries, signedConfigs };
  }

  it('createReadStream passes its options on', () => {
    const { mod, readOptions } = buildFakeSdk();
    const facade = adaptGcsModule(mod, { bucket: 'b' });
    const file = (
      facade.bucket() as { file: (n: string) => { createReadStream: (o?: unknown) => unknown } }
    ).file('k');
    file.createReadStream({ start: 1, end: 2 });
    file.createReadStream();
    expect(readOptions).toEqual([{ start: 1, end: 2 }, undefined]);
  });

  it('copy hands the SDK a file of this bucket, whatever the key looks like', async () => {
    const { mod, copied } = buildFakeSdk();
    const facade = adaptGcsModule(mod, { bucket: 'b' });
    const bucket = facade.bucket() as {
      file: (n: string) => { copy: (d: unknown) => Promise<unknown> };
    };
    await bucket.file('source').copy(bucket.file('gs://other/dest'));
    // The SDK reads a TEXT destination that starts with `gs://` as an address.
    expect(copied).toEqual([expect.objectContaining({ name: 'gs://other/dest' })]);
  });

  it('getFiles passes the query through and maps listed files', async () => {
    const { mod, getFilesQueries } = buildFakeSdk();
    const facade = adaptGcsModule(mod, { bucket: 'b' });
    const [files, nextQuery] = await (
      facade.bucket() as { getFiles: (q: Record<string, unknown>) => Promise<[unknown[], unknown]> }
    ).getFiles({ prefix: 'k', maxResults: 2, autoPaginate: false });
    expect(getFilesQueries).toEqual([{ prefix: 'k', maxResults: 2, autoPaginate: false }]);
    expect(files).toEqual([
      { name: 'k1', metadata: { size: '1', updated: UPDATED.toISOString() } },
    ]);
    expect(nextQuery).toEqual({ pageToken: 'k2' });
  });

  it('getSignedUrl passes responseDisposition through', async () => {
    const { mod, signedConfigs } = buildFakeSdk();
    const facade = adaptGcsModule(mod, { bucket: 'b' });
    const file = (
      facade.bucket() as {
        file: (n: string) => { getSignedUrl: (c: Record<string, unknown>) => Promise<[string]> };
      }
    ).file('k');
    await file.getSignedUrl({
      action: 'read',
      expires: 1,
      responseDisposition: 'attachment; filename="x.txt"',
    });
    expect(signedConfigs).toEqual([
      { action: 'read', expires: 1, responseDisposition: 'attachment; filename="x.txt"' },
    ]);
  });
});

describe('GcsProvider — new operations over an injected client', () => {
  it('stat reads size, updated, content type and lower-cased metadata; missing is null', async () => {
    const fake = buildFakeClient();
    seed(fake, 'k', new Uint8Array([1, 2]), {
      contentType: 'application/pdf',
      metadata: { XCustom: 'value', Author: 'ada' },
    });
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.stat('k')).resolves.toEqual({
      key: 'k',
      size: 2,
      lastModified: UPDATED,
      contentType: 'application/pdf',
      metadata: { xcustom: 'value', author: 'ada' },
    });
    await expect(provider.stat('missing')).resolves.toBeNull();
  });

  it('stat without a getMetadata member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['getMetadata']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.stat('k')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls).toEqual({
      getMetadata: 0,
      getFiles: 0,
      createReadStream: 0,
      copy: 0,
      delete: 0,
      getSignedUrl: 0,
    });
  });

  it('list pages with prefix, maxResults and pageToken, without auto-pagination', async () => {
    const fake = buildFakeClient();
    for (const key of ['k1', 'k2', 'k3']) seed(fake, key, new Uint8Array([1]));
    const provider = providerOver(fake);
    await provider.connect();
    const first = await provider.list({ prefix: 'k', limit: 2 });
    expect(first.objects.map((object) => object.key)).toEqual(['k1', 'k2']);
    expect(first.cursor).toBe('k3');
    const second = await provider.list({
      prefix: 'k',
      limit: 2,
      ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
    });
    expect(second.objects.map((object) => object.key)).toEqual(['k3']);
    expect(second.cursor).toBeUndefined();
    expect(fake.getFilesQueries[0]).toEqual({ prefix: 'k', maxResults: 2, autoPaginate: false });
    expect(fake.getFilesQueries[1]).toEqual({
      prefix: 'k',
      maxResults: 2,
      pageToken: 'k3',
      autoPaginate: false,
    });
    expect(first.objects[0]).toEqual({ key: 'k1', size: 1, lastModified: UPDATED });
  });

  it('list refuses an empty cursor and a bad prefix before any call', async () => {
    const fake = buildFakeClient();
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.list({ cursor: '' })).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(provider.list({ prefix: '../x' })).rejects.toMatchObject({ name: 'Error' });
    expect(fake.calls.getFiles).toBe(0);
  });

  it('list without a getFiles member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['getFiles']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.list()).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls.getFiles).toBe(0);
    expect(fake.calls.getMetadata).toBe(0);
  });

  it('getRange passes start/end on, cuts nothing itself, and reports missing as null', async () => {
    const fake = buildFakeClient();
    seed(fake, 'data', new Uint8Array([0, 1, 2, 3, 4]));
    const provider = providerOver(fake);
    await provider.connect();
    expect(await readAll((await provider.getRange('data', { start: 1, end: 2 }))!)).toEqual(
      new Uint8Array([1, 2]),
    );
    expect(await readAll((await provider.getRange('data', { start: 3 }))!)).toEqual(
      new Uint8Array([3, 4]),
    );
    expect(fake.readOptions).toEqual([{ start: 1, end: 2 }, { start: 3 }]);
    await expect(provider.getRange('missing', { start: 0 })).resolves.toBeNull();
  });

  it('getRange with a start at the size is a 416, and invalid ranges are RangeErrors', async () => {
    const fake = buildFakeClient();
    seed(fake, 'data', new Uint8Array([1, 2, 3]));
    const provider = providerOver(fake);
    await provider.connect();
    const error = await provider
      .getRange('data', { start: 3 })
      .catch((caught: unknown) => caught as Error);
    expect(httpStatusHintOf(error)?.status).toBe(416);
    expect(httpStatusHintOf(error)?.title).toBe('Range Not Satisfiable');
    await expect(provider.getRange('data', { start: -1 })).rejects.toBeInstanceOf(RangeError);
    await expect(provider.getRange('data', { start: 2, end: 1 })).rejects.toBeInstanceOf(
      RangeError,
    );
  });

  it('a 416 arriving with the first chunk is a 416, not a backend fault', async () => {
    const client = {
      bucket: () => ({
        file: () => ({
          createReadStream: () => ({
            [Symbol.asyncIterator]: () => ({
              next: () => Promise.reject(Object.assign(new Error('InvalidRange'), { code: 416 })),
            }),
          }),
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client });
    await provider.connect();
    const error = await provider
      .getRange('data', { start: 9 })
      .catch((caught: unknown) => caught as Error);
    expect(httpStatusHintOf(error)?.status).toBe(416);
  });

  it('getRange without a createReadStream member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['createReadStream']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.getRange('k', { start: 0 })).rejects.toBeInstanceOf(
      StorageOperationUnsupportedError,
    );
    expect(fake.calls.createReadStream).toBe(0);
  });

  it('copy keeps attributes and replaces the target; missing is false', async () => {
    const fake = buildFakeClient();
    seed(fake, 'source', new Uint8Array([1, 2]), {
      contentType: 'image/png',
      metadata: { kind: 'source' },
    });
    seed(fake, 'target', new Uint8Array([9]), { contentType: 'text/plain' });
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.copy('source', 'target')).resolves.toBe(true);
    expect(fake.store.get('target')).toMatchObject({
      data: new Uint8Array([1, 2]),
      contentType: 'image/png',
      metadata: { kind: 'source' },
    });
    await expect(provider.copy('missing', 'target')).resolves.toBe(false);
  });

  it('copy onto itself checks existence and copies nothing', async () => {
    const fake = buildFakeClient();
    seed(fake, 'same', new Uint8Array([4, 5]));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.copy('same', 'same')).resolves.toBe(true);
    await expect(provider.copy('absent', 'absent')).resolves.toBe(false);
    expect(fake.calls.copy).toBe(0);
  });

  it('copy without a copy member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['copy']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.copy('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls.copy).toBe(0);
    expect(fake.calls.getMetadata).toBe(0);
  });

  it('move copies then deletes; missing is false; onto itself never deletes', async () => {
    const fake = buildFakeClient();
    seed(fake, 'from', new Uint8Array([7, 8]), { contentType: 'text/plain' });
    seed(fake, 'same', new Uint8Array([4, 5]));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.move('from', 'to')).resolves.toBe(true);
    expect(fake.store.has('from')).toBe(false);
    expect(fake.store.get('to')).toMatchObject({
      data: new Uint8Array([7, 8]),
      contentType: 'text/plain',
    });
    await expect(provider.move('missing', 'to')).resolves.toBe(false);
    const deletesBefore = fake.calls.delete;
    await expect(provider.move('same', 'same')).resolves.toBe(true);
    expect(fake.calls.delete).toBe(deletesBefore);
    expect(fake.store.has('same')).toBe(true);
  });

  it('a failed delete in move rejects and both objects exist', async () => {
    const fake = buildFakeClient();
    seed(fake, 'from', new Uint8Array([1]));
    const client = {
      bucket: () => ({
        file: (name: string) => {
          const handle = (
            fake.client.bucket() as { file: (n: string) => Record<string, unknown> }
          ).file(name);
          handle['delete'] = async () => {
            throw new Error('delete failed');
          };
          return handle;
        },
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client });
    await provider.connect();
    await expect(provider.move('from', 'to')).rejects.toThrow(
      'storage-plugin (gcs): move failed: delete failed',
    );
    expect(fake.store.has('from')).toBe(true);
    expect(fake.store.has('to')).toBe(true);
  });

  it('move without a copy member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['copy']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.move('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls.copy).toBe(0);
    expect(fake.calls.delete).toBe(0);
  });

  it('getSignedUrl sends the exact responseDisposition for a download name', async () => {
    const fake = buildFakeClient();
    const provider = providerOver(fake);
    await provider.connect();
    await provider.getSignedUrl('file', { expiresIn: 60, downloadName: 'naïve "file".txt' });
    expect(fake.signedConfigs).toHaveLength(1);
    expect(fake.signedConfigs[0]).toMatchObject({
      action: 'read',
      responseDisposition: `attachment; filename="na_ve _file_.txt"; filename*=UTF-8''na%C3%AFve%20%22file%22.txt`,
    });
  });

  it('getSignedUrl refuses a control character in a download name before calling', async () => {
    const fake = buildFakeClient();
    const provider = providerOver(fake);
    await provider.connect();
    const error = await provider
      .getSignedUrl('file', { expiresIn: 60, downloadName: 'a\nb' })
      .catch((caught: unknown) => caught as Error);
    expect(httpStatusHintOf(error)?.status).toBe(400);
    expect(fake.calls.getSignedUrl).toBe(0);
  });

  it('an abandoned getRange stream releases its source', async () => {
    let destroys = 0;
    let returned = 0;
    const client = {
      bucket: () => ({
        file: () => ({
          createReadStream: () => {
            async function* source(): AsyncGenerator<Uint8Array> {
              try {
                yield new Uint8Array([1]);
                yield new Uint8Array([2]);
              } finally {
                returned += 1;
              }
            }
            return Object.assign(source(), {
              destroy(): void {
                destroys += 1;
              },
            });
          },
        }),
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client });
    await provider.connect();
    const stream = (await provider.getRange('data', { start: 0 }))!;
    const reader = stream.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    expect(destroys).toBe(1);
    expect(returned).toBe(1);
  });

  it('the bound rejects reads as 503 and copy/move as 504', async () => {
    const hang = <T>(): Promise<T> => new Promise<T>(() => {});
    const client = {
      bucket: () => ({
        file: () => ({
          getMetadata: hang,
          getFiles: hang,
          copy: hang,
          delete: hang,
          createReadStream: () => ({
            [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
          }),
        }),
        getFiles: hang,
      }),
    } as unknown as IGcsClient;
    const provider = new GcsProvider({ bucket: 'b', client, requestTimeoutMs: 50 });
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

  it('reaches the backend, which answers 400, and the caller gets a 400 cursor error', async () => {
    const fake = buildFakeClient();
    seed(fake, 'k1', new Uint8Array([1]));
    seed(fake, 'k2', new Uint8Array([2]));
    const provider = providerOver(fake);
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
    expect(fake.getFilesQueries.map((query) => query['pageToken'])).toEqual([
      undefined,
      'tampered-token',
    ]);
  });
});
