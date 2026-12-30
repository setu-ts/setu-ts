/**
 * `R2Storage`'s `stat`, `list`, `getRange`, `copy` and `move` against a
 * fake operations bucket: the binding members each method needs, the
 * configured prefix never leaking, the cursor rules, and a copy whose
 * `put` fails.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  httpStatusHintOf,
  InvalidCursorError,
  StorageObjectNotFoundError,
  StorageOperationUnsupportedError,
} from '@setu-ts/common';
import type { IR2Bucket } from '../../../src/bindings/facades.ts';
import type {
  R2GetOptions,
  R2HttpMetadata,
  R2ListOptions,
  R2ListResult,
} from '../../../src/storage/r2-operations.ts';
import { R2Storage } from '../../../src/storage/r2-storage.ts';
import { readAll } from '../../fakes.ts';

const UPLOADED = new Date(1_700_000_000_000);

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly httpMetadata?: R2HttpMetadata;
  readonly customMetadata?: Readonly<Record<string, string>>;
  readonly storageClass?: string;
}

function attributes(stored: StoredObject) {
  return {
    ...(stored.httpMetadata === undefined ? {} : { httpMetadata: stored.httpMetadata }),
    ...(stored.customMetadata === undefined ? {} : { customMetadata: stored.customMetadata }),
    ...(stored.storageClass === undefined ? {} : { storageClass: stored.storageClass }),
  };
}

function bodyOf(bytes: Uint8Array, onCancel: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
    cancel() {
      onCancel();
    },
  });
}

/** A bucket carrying every operations member, recording what it is asked. */
class OperationsBucket {
  readonly store = new Map<string, StoredObject>();
  readonly calls: string[] = [];
  readonly puts: { readonly key: string; readonly options: unknown }[] = [];
  readonly deletes: string[] = [];
  readonly listCalls: R2ListOptions[] = [];
  readonly getCalls: { readonly key: string; readonly options?: R2GetOptions }[] = [];
  failPutWith: Error | undefined;
  cancelledBodies = 0;

  seed(key: string, bytes: Uint8Array, extra: Omit<StoredObject, 'bytes'> = {}): void {
    this.store.set(key, { bytes, ...extra });
  }

  head(key: string) {
    this.calls.push('head');
    const stored = this.store.get(key);
    if (stored === undefined) return Promise.resolve(null);
    return Promise.resolve({
      key,
      size: stored.bytes.length,
      etag: `etag-${key}`,
      uploaded: UPLOADED,
      ...attributes(stored),
    });
  }

  get(key: string, options?: R2GetOptions) {
    this.calls.push('get');
    this.getCalls.push({ key, ...(options === undefined ? {} : { options }) });
    const stored = this.store.get(key);
    if (stored === undefined) return Promise.resolve(null);
    const bytes =
      options?.range === undefined
        ? stored.bytes
        : stored.bytes.subarray(
            options.range.offset,
            options.range.length === undefined
              ? undefined
              : options.range.offset + options.range.length,
          );
    return Promise.resolve({
      key,
      size: bytes.length,
      etag: `etag-${key}`,
      uploaded: UPLOADED,
      ...attributes(stored),
      body: bodyOf(bytes, () => {
        this.cancelledBodies += 1;
      }),
    });
  }

  async put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView,
    options?: {
      readonly httpMetadata?: R2HttpMetadata;
      readonly customMetadata?: Readonly<Record<string, string>>;
      readonly storageClass?: string;
    },
  ): Promise<unknown> {
    this.calls.push('put');
    this.puts.push({ key, options });
    if (this.failPutWith !== undefined) throw this.failPutWith;
    const bytes =
      value instanceof ReadableStream
        ? await readAll(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    this.store.set(key, {
      bytes,
      ...(options?.httpMetadata === undefined ? {} : { httpMetadata: options.httpMetadata }),
      ...(options?.customMetadata === undefined ? {} : { customMetadata: options.customMetadata }),
      ...(options?.storageClass === undefined ? {} : { storageClass: options.storageClass }),
    });
    return { key, size: bytes.length, etag: `etag-${key}` };
  }

  delete(key: string): Promise<void> {
    this.calls.push('delete');
    this.deletes.push(key);
    this.store.delete(key);
    return Promise.resolve();
  }

  list(options?: R2ListOptions): Promise<R2ListResult> {
    this.calls.push('list');
    this.listCalls.push(options ?? {});
    const remaining = [...this.store.keys()]
      .sort()
      .filter(
        (key) =>
          (options?.prefix === undefined || key.startsWith(options.prefix)) &&
          (options?.startAfter === undefined || key > options.startAfter),
      );
    const page = remaining.slice(0, options?.limit ?? 1000);
    return Promise.resolve({
      objects: page.map((key) => ({
        key,
        size: this.store.get(key)!.bytes.length,
        uploaded: UPLOADED,
      })),
      truncated: remaining.length > page.length,
    });
  }
}

function storage(bucket: OperationsBucket, prefix?: string): R2Storage {
  return new R2Storage(
    bucket as unknown as IR2Bucket,
    prefix === undefined ? undefined : { prefix },
  );
}

describe('R2Storage operations — missing binding members', () => {
  const cases: readonly {
    readonly method: string;
    readonly missing: string;
    readonly call: (storage: R2Storage) => Promise<unknown>;
  }[] = [
    { method: 'stat', missing: 'head', call: (s) => s.stat('a') },
    { method: 'list', missing: 'list', call: (s) => s.list() },
    { method: 'getRange', missing: 'head', call: (s) => s.getRange('a', { start: 0 }) },
    { method: 'getRange', missing: 'get', call: (s) => s.getRange('a', { start: 0 }) },
    { method: 'copy', missing: 'get', call: (s) => s.copy('a', 'b') },
    { method: 'copy', missing: 'put', call: (s) => s.copy('a', 'b') },
    { method: 'move', missing: 'get', call: (s) => s.move('a', 'b') },
    { method: 'move', missing: 'put', call: (s) => s.move('a', 'b') },
    { method: 'move', missing: 'delete', call: (s) => s.move('a', 'b') },
  ];

  for (const { method, missing, call } of cases) {
    it(`${method} refuses a bucket without ${missing}, before any call`, async () => {
      const spies = {
        head: vi.fn(),
        get: vi.fn(),
        put: vi.fn(),
        delete: vi.fn(),
        list: vi.fn(),
      };
      const bucket = Object.fromEntries(
        Object.entries(spies).filter(([name]) => name !== missing),
      ) as unknown as IR2Bucket;
      const error: unknown = await call(new R2Storage(bucket)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StorageOperationUnsupportedError);
      expect(error).toMatchObject({ provider: 'r2', operation: method });
      for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
    });
  }
});

describe('R2Storage.stat', () => {
  it('reports uploaded, content type and lower-cased metadata', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('docs/report.pdf', new Uint8Array([1, 2, 3]), {
      httpMetadata: { contentType: 'application/pdf' },
      customMetadata: { XCustom: 'value', Author: 'ada' },
    });
    const details = await storage(bucket).stat('docs/report.pdf');
    expect(details).toEqual({
      key: 'docs/report.pdf',
      size: 3,
      lastModified: UPLOADED,
      contentType: 'application/pdf',
      metadata: { xcustom: 'value', author: 'ada' },
    });
  });

  it('is a 404 not-found for a missing object', async () => {
    await expect(storage(new OperationsBucket()).stat('missing')).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
  });
});

describe('R2Storage.list', () => {
  it('applies the configured prefix and never shows it, in keys or cursor', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('case/a1', new Uint8Array([1]));
    bucket.seed('case/a2', new Uint8Array([2]));
    bucket.seed('case/b1', new Uint8Array([3]));
    const storageWithPrefix = storage(bucket, 'case/');

    const first = await storageWithPrefix.list({ prefix: 'a', limit: 1 });
    expect(first.objects.map((object) => object.key)).toEqual(['a1']);
    expect(bucket.listCalls[0]).toEqual({ prefix: 'case/a', limit: 1 });
    expect(first.cursor).toBeDefined();
    expect(first.cursor).not.toContain('case/');
    const payload = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(
          atob(first.cursor!.replaceAll('-', '+').replaceAll('_', '/')),
          (character) => character.charCodeAt(0),
        ),
      ),
    ) as { prefix: string; key: string };
    expect(payload).toEqual({ v: 1, prefix: 'a', key: 'a1' });

    const second = await storageWithPrefix.list({ prefix: 'a', limit: 1, cursor: first.cursor! });
    expect(second.objects.map((object) => object.key)).toEqual(['a2']);
    expect(bucket.listCalls[1]).toEqual({ prefix: 'case/a', limit: 1, startAfter: 'case/a1' });
    expect(second.cursor).toBeUndefined();
  });

  it('refuses a changed cursor', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('a1', new Uint8Array([1]));
    bucket.seed('a2', new Uint8Array([2]));
    const { cursor } = await storage(bucket).list({ limit: 1 });
    const changed = `${cursor!.slice(0, 4)}${cursor![4] === 'A' ? 'B' : 'A'}${cursor!.slice(5)}`;
    const error: unknown = await storage(bucket)
      .list({ limit: 1, cursor: changed })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidCursorError);
    expect(httpStatusHintOf(error)?.status).toBe(400);
    expect(error).not.toBeInstanceOf(StorageObjectNotFoundError);
  });

  it('refuses a truncated cursor and a cursor made for another prefix', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('a1', new Uint8Array([1]));
    bucket.seed('a2', new Uint8Array([2]));
    const { cursor } = await storage(bucket).list({ prefix: 'a', limit: 1 });
    await expect(
      storage(bucket).list({ prefix: 'a', limit: 1, cursor: cursor!.slice(0, -2) }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      storage(bucket).list({ prefix: 'b', limit: 1, cursor: cursor! }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('refuses bad prefixes, bad limits and an empty cursor', async () => {
    const storageWithoutBucket = storage(new OperationsBucket());
    await expect(storageWithoutBucket.list({ prefix: '../x' })).rejects.toMatchObject({
      name: 'Error',
    });
    expect(
      httpStatusHintOf(await storageWithoutBucket.list({ prefix: '../x' }).catch((e: unknown) => e))
        ?.status,
    ).toBe(400);
    await expect(storageWithoutBucket.list({ limit: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(storageWithoutBucket.list({ limit: 1001 })).rejects.toBeInstanceOf(RangeError);
    await expect(storageWithoutBucket.list({ cursor: '' })).rejects.toBeInstanceOf(
      InvalidCursorError,
    );
  });
});

describe('R2Storage.getRange', () => {
  it('hands over exactly the ranged bytes', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('data', new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    expect(await readAll(await storage(bucket).getRange('data', { start: 3, end: 5 }))).toEqual(
      new Uint8Array([3, 4, 5]),
    );
    expect(await readAll(await storage(bucket).getRange('data', { start: 8 }))).toEqual(
      new Uint8Array([8, 9]),
    );
    expect(bucket.getCalls.at(-1)?.options).toEqual({ range: { offset: 8, length: 2 } });
  });

  it('is 416 when start is at the size, a RangeError for a bad range, 404 when missing', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('data', new Uint8Array([1, 2, 3]));
    const error: unknown = await storage(bucket)
      .getRange('data', { start: 3 })
      .catch((e: unknown) => e);
    expect(httpStatusHintOf(error)?.status).toBe(416);
    expect(httpStatusHintOf(error)?.title).toBe('Range Not Satisfiable');
    await expect(storage(bucket).getRange('data', { start: -1 })).rejects.toBeInstanceOf(
      RangeError,
    );
    await expect(storage(bucket).getRange('data', { start: 2, end: 1 })).rejects.toBeInstanceOf(
      RangeError,
    );
    await expect(storage(bucket).getRange('missing', { start: 0 })).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
  });
});

describe('R2Storage.copy and move', () => {
  it('keeps the whole httpMetadata, customMetadata and storageClass', async () => {
    const bucket = new OperationsBucket();
    const httpMetadata: R2HttpMetadata = {
      contentType: 'image/png',
      contentLanguage: 'en',
      contentDisposition: 'inline',
      contentEncoding: 'identity',
      cacheControl: 'max-age=60',
      cacheExpiry: new Date(1_800_000_000_000),
    };
    bucket.seed('source', new Uint8Array([1, 2]), {
      httpMetadata,
      customMetadata: { kind: 'source' },
      storageClass: 'InfrequentAccess',
    });
    await storage(bucket).copy('source', 'target');
    expect(bucket.puts).toEqual([
      {
        key: 'target',
        options: {
          httpMetadata,
          customMetadata: { kind: 'source' },
          storageClass: 'InfrequentAccess',
        },
      },
    ]);
    expect(bucket.store.get('target')?.bytes).toEqual(new Uint8Array([1, 2]));
    const details = await storage(bucket).stat('target');
    expect(details.contentType).toBe('image/png');
    expect(details.metadata).toEqual({ kind: 'source' });
  });

  it('cancels the body and rejects with the put error when the put fails', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('source', new Uint8Array([1, 2]));
    const failure = new Error('put exploded');
    bucket.failPutWith = failure;
    await expect(storage(bucket).copy('source', 'target')).rejects.toBe(failure);
    expect(bucket.cancelledBodies).toBe(1);
    expect(bucket.store.has('target')).toBe(false);
  });

  it('copy onto itself checks existence and changes nothing', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('same', new Uint8Array([4, 5]));
    await storage(bucket).copy('same', 'same');
    expect(bucket.puts).toEqual([]);
    expect(bucket.store.get('same')?.bytes).toEqual(new Uint8Array([4, 5]));
    await expect(storage(bucket).copy('missing', 'missing')).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
  });

  it('move removes the source and leaves it when moving onto itself', async () => {
    const bucket = new OperationsBucket();
    bucket.seed('from', new Uint8Array([7, 8]), { httpMetadata: { contentType: 'text/plain' } });
    await storage(bucket).move('from', 'to');
    expect(bucket.deletes).toEqual(['from']);
    expect(bucket.store.has('from')).toBe(false);
    expect(bucket.store.get('to')?.bytes).toEqual(new Uint8Array([7, 8]));

    bucket.seed('same', new Uint8Array([4, 5]));
    await storage(bucket).move('same', 'same');
    expect(bucket.deletes).toEqual(['from']);
    expect(bucket.store.get('same')?.bytes).toEqual(new Uint8Array([4, 5]));
  });
});

describe('R2 answers that leave fields out', () => {
  const storage = (bucket: object): R2Storage => new R2Storage(bucket as IR2Bucket);

  it('gives details and a listing without a time or type', async () => {
    const sparse = storage({
      head: () => Promise.resolve({ key: 'a', size: 1 }),
      list: () => Promise.resolve({ objects: [{ key: 'a', size: 1 }], truncated: false }),
    });
    expect(await sparse.stat('a')).toEqual({ key: 'a', size: 1, metadata: {} });
    expect(await sparse.list()).toEqual({ objects: [{ key: 'a', size: 1 }] });
  });

  it('an object removed between the two calls of a partial read is a 404', async () => {
    const removed = storage({
      head: () => Promise.resolve({ key: 'a', size: 3 }),
      get: () => Promise.resolve(null),
    });
    await expect(removed.getRange('a', { start: 0 })).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
  });
});
