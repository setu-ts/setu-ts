/* eslint-disable require-await */
/**
 * Azure `stat`, `list`, `getRange`, `copy` and `move` over fakes: the adapted
 * facade against a fake SDK module, and `AzureBlobProvider` against an
 * injected client. The real emulator table lives in
 * `test/integration/storage-conformance-azure.test.ts`.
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
import type { IAzureBlobClient } from '../../src/interfaces/index.ts';
import {
  adaptAzureModule,
  AzureBlobProvider,
  type AzureSdkModule,
} from '../../src/providers/azure-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';

const UPDATED = new Date('2026-01-02T03:04:05.000Z');

interface StoredEntry {
  data: Uint8Array;
  contentType?: string;
  metadata: Record<string, string>;
  lastModified: Date;
}

interface FakeCalls {
  getProperties: number;
  download: number;
  beginCopyFromURL: number;
  pollUntilDone: number;
  delete: number;
  generateSasUrl: number;
  listBlobsFlat: number;
}

interface FakeClient {
  client: IAzureBlobClient;
  store: Map<string, StoredEntry>;
  calls: FakeCalls;
  signedOptions: Array<Record<string, unknown>>;
  listOptions: Array<Record<string, unknown>>;
  pageOptions: Array<Record<string, unknown>>;
  copyCalls: Array<{ from: string; to: string }>;
  downloadCalls: Array<{ offset?: number | undefined; count?: number | undefined }>;
  /** The status `pollUntilDone` reports; `'success'` unless changed. */
  copyStatus: string;
  /** When true, `pollUntilDone` never settles. */
  hangPoll: boolean;
}

/** A `404 BlobNotFound` answer, as Azurite raises it. */
function notFound(): Error {
  return Object.assign(new Error('The specified blob does not exist.'), {
    statusCode: 404,
    code: 'BlobNotFound',
    details: { errorCode: 'BlobNotFound' },
  });
}

/** Reads a stream fully. */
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

/**
 * An injected client backed by a store. `omit` removes one member from every
 * blob (or, for `listBlobsFlat`, from the container) so the provider's
 * unsupported refusal can be exercised without any call being made.
 */
function buildFakeClient(omit: ReadonlySet<string> = new Set()): FakeClient {
  const store = new Map<string, StoredEntry>();
  const calls: FakeCalls = {
    getProperties: 0,
    download: 0,
    beginCopyFromURL: 0,
    pollUntilDone: 0,
    delete: 0,
    generateSasUrl: 0,
    listBlobsFlat: 0,
  };
  const signedOptions: Array<Record<string, unknown>> = [];
  const listOptions: Array<Record<string, unknown>> = [];
  const pageOptions: Array<Record<string, unknown>> = [];
  const copyCalls: Array<{ from: string; to: string }> = [];
  const downloadCalls: Array<{ offset?: number | undefined; count?: number | undefined }> = [];
  const fake: FakeClient = {
    client: {} as unknown as IAzureBlobClient,
    store,
    calls,
    signedOptions,
    listOptions,
    pageOptions,
    copyCalls,
    downloadCalls,
    copyStatus: 'success',
    hangPoll: false,
  };

  const blobFor = (name: string): Record<string, unknown> => {
    const handle: Record<string, unknown> = {};
    if (!omit.has('url')) handle['url'] = `https://example.test/c/${encodeURIComponent(name)}`;
    if (!omit.has('getProperties')) {
      handle['getProperties'] = async (): Promise<Record<string, unknown>> => {
        calls.getProperties += 1;
        const entry = store.get(name);
        if (entry === undefined) throw notFound();
        return {
          contentLength: entry.data.length,
          lastModified: entry.lastModified,
          ...(entry.contentType === undefined ? {} : { contentType: entry.contentType }),
          metadata: entry.metadata,
        };
      };
    }
    if (!omit.has('download')) {
      handle['download'] = async (
        offset?: number,
        count?: number,
      ): Promise<Record<string, unknown>> => {
        calls.download += 1;
        downloadCalls.push({ offset, count });
        const entry = store.get(name);
        if (entry === undefined) throw notFound();
        const start = offset ?? 0;
        // Azurite answers a start at or past the size with contentLength 0,
        // not a 416.
        if (start >= entry.data.length) {
          return {
            contentLength: 0,
            readableStreamBody: {
              async *[Symbol.asyncIterator]() {},
            },
          };
        }
        const end =
          count === undefined ? entry.data.length : Math.min(start + count, entry.data.length);
        const slice = entry.data.slice(start, end);
        return {
          contentLength: slice.length,
          readableStreamBody: {
            async *[Symbol.asyncIterator]() {
              yield slice;
            },
          },
        };
      };
    }
    if (!omit.has('delete')) {
      handle['delete'] = async (): Promise<void> => {
        calls.delete += 1;
        store.delete(name);
      };
    }
    if (!omit.has('beginCopyFromURL')) {
      handle['beginCopyFromURL'] = async (sourceUrl: string): Promise<unknown> => {
        calls.beginCopyFromURL += 1;
        const source = decodeURIComponent(new URL(sourceUrl).pathname).slice('/c/'.length);
        copyCalls.push({ from: source, to: name });
        const entry = store.get(source);
        if (entry === undefined) throw notFound();
        if (fake.copyStatus === 'success') {
          store.set(name, { ...entry, data: entry.data.slice() });
        }
        return {
          pollUntilDone: async (): Promise<{ copyStatus: string }> => {
            calls.pollUntilDone += 1;
            if (fake.hangPoll) return new Promise<never>(() => {});
            return { copyStatus: fake.copyStatus };
          },
        };
      };
    }
    if (!omit.has('generateSasUrl')) {
      handle['generateSasUrl'] = async (options: Record<string, unknown>): Promise<string> => {
        calls.generateSasUrl += 1;
        signedOptions.push(options);
        return 'https://sas.example/file';
      };
    }
    handle['exists'] = async (): Promise<boolean> => store.has(name);
    return handle;
  };

  const container = (): Record<string, unknown> => {
    const handle: Record<string, unknown> = {
      getBlockBlobClient: (name: string) => blobFor(name),
      exists: async () => true,
    };
    if (!omit.has('listBlobsFlat')) {
      handle['listBlobsFlat'] = (options?: Record<string, unknown>) => {
        calls.listBlobsFlat += 1;
        listOptions.push(options ?? {});
        const prefix = (options?.['prefix'] as string | undefined) ?? '';
        return {
          byPage: (page: Record<string, unknown>) => {
            pageOptions.push(page);
            const maxPageSize = (page['maxPageSize'] as number | undefined) ?? 1000;
            const token = page['continuationToken'] as string | undefined;
            return {
              async *[Symbol.asyncIterator]() {
                if (token === 'tampered-token') {
                  throw Object.assign(new Error('bad continuation token'), { statusCode: 400 });
                }
                const keys = [...store.keys()]
                  .filter((key) => key.startsWith(prefix) && (token === undefined || key >= token))
                  .sort();
                const pageKeys = keys.slice(0, maxPageSize);
                yield {
                  segment: {
                    blobItems: pageKeys.map((key) => {
                      const entry = store.get(key)!;
                      return {
                        name: key,
                        properties: {
                          contentLength: entry.data.length,
                          lastModified: entry.lastModified,
                        },
                      };
                    }),
                  },
                  continuationToken: keys.length > pageKeys.length ? keys[pageKeys.length] : '',
                };
              },
            };
          },
        };
      };
    }
    return handle;
  };

  fake.client = { getContainerClient: () => container() } as unknown as IAzureBlobClient;
  return fake;
}

function providerOver(fake: FakeClient, requestTimeoutMs?: number): AzureBlobProvider {
  return new AzureBlobProvider(
    {
      containerName: 'c',
      client: fake.client,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    },
    () => 1_700_000_000_000,
  );
}

function seed(fake: FakeClient, key: string, data: Uint8Array, extra?: Partial<StoredEntry>): void {
  fake.store.set(key, { data, metadata: {}, lastModified: UPDATED, ...extra });
}

describe('AzureBlobProvider — new operations over an injected client', () => {
  it('stat reads size, lastModified, content type and lower-cased metadata; missing is null', async () => {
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

  it('stat without a getProperties member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['getProperties']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.stat('k')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls.getProperties).toBe(0);
    expect(fake.calls.download).toBe(0);
  });

  it('list pages with prefix, maxPageSize and continuationToken', async () => {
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
    expect(fake.listOptions[0]).toMatchObject({ prefix: 'k' });
    expect(fake.pageOptions[0]).toEqual({ maxPageSize: 2 });
    expect(fake.pageOptions[1]).toEqual({ maxPageSize: 2, continuationToken: 'k3' });
    expect(first.objects[0]).toEqual({ key: 'k1', size: 1, lastModified: UPDATED });
  });

  it('list refuses an empty cursor and a bad prefix before any call', async () => {
    const fake = buildFakeClient();
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.list({ cursor: '' })).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(provider.list({ prefix: '../x' })).rejects.toMatchObject({ name: 'Error' });
    expect(fake.calls.listBlobsFlat).toBe(0);
  });

  it('list without a listBlobsFlat member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['listBlobsFlat']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.list()).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls.listBlobsFlat).toBe(0);
  });

  it('getRange passes offset and count on, and reports missing as null', async () => {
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
    expect(fake.downloadCalls).toEqual([
      { offset: 1, count: 2 },
      { offset: 3, count: undefined },
    ]);
    await expect(provider.getRange('missing', { start: 0 })).resolves.toBeNull();
  });

  it('a range answer with contentLength 0 is a 416, and invalid ranges are RangeErrors', async () => {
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

  it('getRange without a download member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['download']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.getRange('k', { start: 0 })).rejects.toBeInstanceOf(
      StorageOperationUnsupportedError,
    );
    expect(fake.calls.download).toBe(0);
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
    expect(fake.calls.beginCopyFromURL).toBe(0);
  });

  it('copy without a beginCopyFromURL member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['beginCopyFromURL']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.copy('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls.beginCopyFromURL).toBe(0);
  });

  it('copy without a source url is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['url']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.copy('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls.beginCopyFromURL).toBe(0);
  });

  it('a copy that ends with another status than success rejects', async () => {
    const fake = buildFakeClient();
    seed(fake, 'source', new Uint8Array([1]));
    fake.copyStatus = 'pending';
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.copy('source', 'target')).rejects.toThrow(/ended with status pending/);
    expect(fake.calls.pollUntilDone).toBe(1);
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
      getContainerClient: () => {
        const container = fake.client.getContainerClient('c') as {
          getBlockBlobClient: (n: string) => Record<string, unknown>;
        };
        return {
          getBlockBlobClient: (name: string) => {
            const handle = container.getBlockBlobClient(name);
            handle['delete'] = async () => {
              throw new Error('delete failed');
            };
            return handle;
          },
        };
      },
    } as unknown as IAzureBlobClient;
    const provider = new AzureBlobProvider({ containerName: 'c', client });
    await provider.connect();
    await expect(provider.move('from', 'to')).rejects.toThrow(
      'storage-plugin (azure): move failed: delete failed',
    );
    expect(fake.store.has('from')).toBe(true);
    expect(fake.store.has('to')).toBe(true);
  });

  it('move without a beginCopyFromURL member is unsupported and makes no call', async () => {
    const fake = buildFakeClient(new Set(['beginCopyFromURL']));
    const provider = providerOver(fake);
    await provider.connect();
    await expect(provider.move('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
    expect(fake.calls.beginCopyFromURL).toBe(0);
    expect(fake.calls.delete).toBe(0);
  });

  it('getSignedUrl sends the exact contentDisposition for a download name', async () => {
    const fake = buildFakeClient();
    const provider = providerOver(fake);
    await provider.connect();
    await provider.getSignedUrl('file', { expiresIn: 60, downloadName: 'naïve "file".txt' });
    expect(fake.signedOptions).toHaveLength(1);
    expect(fake.signedOptions[0]).toMatchObject({
      permissions: 'r',
      contentDisposition: `attachment; filename="na_ve _file_.txt"; filename*=UTF-8''na%C3%AFve%20%22file%22.txt`,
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
    expect(fake.calls.generateSasUrl).toBe(0);
  });

  it('an abandoned getRange stream releases its source', async () => {
    let destroys = 0;
    let returned = 0;
    const client = {
      getContainerClient: () => ({
        getBlockBlobClient: () => ({
          url: 'https://example.test/c/data',
          download: async () => {
            async function* source(): AsyncGenerator<Uint8Array> {
              try {
                yield new Uint8Array([1]);
                yield new Uint8Array([2]);
              } finally {
                returned += 1;
              }
            }
            return {
              contentLength: 2,
              readableStreamBody: Object.assign(source(), {
                destroy(): void {
                  destroys += 1;
                },
              }),
            };
          },
        }),
      }),
    } as unknown as IAzureBlobClient;
    const provider = new AzureBlobProvider({ containerName: 'c', client });
    await provider.connect();
    const stream = (await provider.getRange('data', { start: 0 }))!;
    const reader = stream.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    expect(destroys).toBe(1);
    expect(returned).toBe(1);
  });

  it('the bound rejects reads as 503 and copy/move as 504, including the copy waiting', async () => {
    const hang = <T>(): Promise<T> => new Promise<T>(() => {});
    const client = {
      getContainerClient: () => ({
        getBlockBlobClient: () => ({
          url: 'https://example.test/c/k',
          getProperties: hang,
          download: hang,
          beginCopyFromURL: async () => ({ pollUntilDone: hang }),
          delete: async () => {},
          exists: async () => true,
        }),
        listBlobsFlat: () => ({
          byPage: () => ({
            async *[Symbol.asyncIterator]() {
              await hang();
              yield { segment: { blobItems: [] }, continuationToken: '' };
            },
          }),
        }),
      }),
    } as unknown as IAzureBlobClient;
    const provider = new AzureBlobProvider({ containerName: 'c', client, requestTimeoutMs: 50 });
    await provider.connect();
    await expect(provider.stat('k')).rejects.toBeInstanceOf(BackendUnavailableError);
    await expect(provider.list()).rejects.toBeInstanceOf(BackendUnavailableError);
    await expect(provider.getRange('k', { start: 0 })).rejects.toBeInstanceOf(
      BackendUnavailableError,
    );
    await expect(provider.copy('a', 'b')).rejects.toBeInstanceOf(BackendOutcomeUnknownError);
    await expect(provider.move('a', 'b')).rejects.toBeInstanceOf(BackendOutcomeUnknownError);
  });

  it('the bound rejects a copy whose pollUntilDone never settles as 504', async () => {
    const fake = buildFakeClient();
    seed(fake, 'source', new Uint8Array([1]));
    fake.hangPoll = true;
    const provider = providerOver(fake, 50);
    await provider.connect();
    await expect(provider.copy('source', 'target')).rejects.toBeInstanceOf(
      BackendOutcomeUnknownError,
    );
    expect(fake.calls.pollUntilDone).toBe(1);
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
    expect(fake.pageOptions.map((page) => page['continuationToken'])).toEqual([
      undefined,
      'tampered-token',
    ]);
  });
});

describe('adaptAzureModule — new operations', () => {
  function buildFakeSdk(): {
    mod: AzureSdkModule;
    listed: Array<Record<string, unknown>>;
    copiedFrom: Array<string>;
    signedOptions: Array<Record<string, unknown>>;
  } {
    const listed: Array<Record<string, unknown>> = [];
    const copiedFrom: Array<string> = [];
    const signedOptions: Array<Record<string, unknown>> = [];
    class FakeServiceClient {
      constructor(_url: string) {}
      static fromConnectionString(): FakeServiceClient {
        return new FakeServiceClient('');
      }
      getContainerClient(name: string) {
        return {
          getBlockBlobClient(blobName: string) {
            return {
              url: `https://example.test/${name}/${blobName}`,
              getProperties: async () => ({
                contentLength: 2,
                lastModified: UPDATED,
                contentType: 'text/plain',
                metadata: { Note: 'kept' },
              }),
              beginCopyFromURL: async (sourceUrl: string) => {
                copiedFrom.push(sourceUrl);
                return {
                  pollUntilDone: async () => ({ copyStatus: 'success' }),
                };
              },
              generateSasUrl: async (options: Record<string, unknown>) => {
                signedOptions.push(options);
                return 'https://sas.example/file';
              },
            };
          },
          listBlobsFlat: (options?: Record<string, unknown>) => {
            listed.push(options ?? {});
            return {
              byPage: (page: Record<string, unknown>) => ({
                async *[Symbol.asyncIterator]() {
                  yield {
                    segment: {
                      blobItems: [
                        { name: 'k1', properties: { contentLength: 1, lastModified: UPDATED } },
                      ],
                    },
                    continuationToken: page['continuationToken'] === 'k2' ? '' : 'k2',
                  };
                },
              }),
            };
          },
        };
      }
    }
    const mod = {
      BlobServiceClient: FakeServiceClient,
      StorageSharedKeyCredential: class {
        constructor(
          public accountName: string,
          public accountKey: string,
        ) {}
      },
    } as unknown as AzureSdkModule;
    return { mod, listed, copiedFrom, signedOptions };
  }

  it('exposes getProperties, listBlobsFlat and beginCopyFromURL on the facade', async () => {
    const { mod, listed, copiedFrom, signedOptions } = buildFakeSdk();
    const facade = adaptAzureModule(mod, {
      containerName: 'c',
      accountName: 'a',
      accountKey: 'k',
    });
    const container = facade.getContainerClient('c') as {
      getBlockBlobClient: (n: string) => {
        url?: string;
        getProperties: () => Promise<Record<string, unknown>>;
        beginCopyFromURL: (
          url: string,
        ) => Promise<{ pollUntilDone: () => Promise<{ copyStatus: string }> }>;
        generateSasUrl: (o: Record<string, unknown>) => Promise<string>;
      };
      listBlobsFlat: (o?: Record<string, unknown>) => {
        byPage: (p: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>;
      };
    };
    const blob = container.getBlockBlobClient('k');
    expect(blob.url).toBe('https://example.test/c/k');
    await expect(blob.getProperties()).resolves.toMatchObject({ contentLength: 2 });
    const poller = await blob.beginCopyFromURL('https://example.test/c/source');
    await expect(poller.pollUntilDone()).resolves.toEqual({ copyStatus: 'success' });
    expect(copiedFrom).toEqual(['https://example.test/c/source']);
    await blob.generateSasUrl({ permissions: 'r', expiresOn: new Date(), contentDisposition: 'x' });
    expect(signedOptions[0]).toMatchObject({ contentDisposition: 'x' });
    const pager = container.listBlobsFlat({ prefix: 'k' });
    const pages: Array<Record<string, unknown>> = [];
    for await (const page of pager.byPage({ maxPageSize: 1 })) {
      pages.push(page as Record<string, unknown>);
      break;
    }
    expect(listed[0]).toMatchObject({ prefix: 'k' });
    expect(pages[0]).toMatchObject({
      segment: { blobItems: [{ name: 'k1' }] },
      continuationToken: 'k2',
    });
  });
});
