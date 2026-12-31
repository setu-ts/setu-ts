/**
 * The one shared table of storage behaviour cases, run over every backend
 * through `StorageService`. A backend joins by adding one entry to the
 * runner's backend list with its {@linkcode StorageConformanceFeatures};
 * the cases themselves never name a backend.
 *
 * @module
 */
import { expect } from 'vitest';
import type { IStorage, StorageObjectDetails } from '@setu-ts/common';
import { httpStatusHintOf, StorageObjectNotFoundError } from '@setu-ts/common';

/** The documented differences between backends, as data. */
export interface StorageConformanceFeatures {
  /** `stat` reports the content type and metadata given to `put`. */
  readonly keepsAttributes: boolean;
  /** `getSignedUrl` returns a URL instead of refusing. */
  readonly signs: boolean;
  /** Keys with an empty path part (e.g. `a//b`) are accepted. */
  readonly keyWithEmptyPart: boolean;
  /**
   * `list` orders characters outside the basic plane by UTF-16 unit, as
   * measured on Azurite, not by UTF-8 byte.
   */
  readonly ordersByUtf16?: boolean;
}

/** One case in the shared table. */
export type StorageCase = (
  storage: IStorage,
  features: StorageConformanceFeatures,
) => Promise<void>;

/** Encodes a key's bytes for a case. */
function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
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

/** Asserts a rejection is a `404`-hinted not-found. */
async function expectNotFound(promise: Promise<unknown>): Promise<void> {
  const error = await expectHint(promise, 404);
  expect(error).toBeInstanceOf(StorageObjectNotFoundError);
}

/** Asserts a rejection carries the given HTTP status hint. */
async function expectHint(promise: Promise<unknown>, status: number): Promise<Error> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  if (caught === undefined) throw new Error(`expected a rejection with status ${status}`);
  const error = caught as Error;
  if (httpStatusHintOf(error)?.status !== status) {
    throw new Error(
      `expected a ${status} hint, got ${JSON.stringify(httpStatusHintOf(error))} (${error.message})`,
    );
  }
  return error;
}

/** Checks the attributes a case expects when the backend keeps them. */
function expectAttributes(
  details: StorageObjectDetails,
  features: StorageConformanceFeatures,
  contentType: string,
  metadata: Readonly<Record<string, string>>,
): void {
  if (!features.keepsAttributes) return;
  expect(details.contentType).toBe(contentType);
  expect(details.metadata).toEqual(metadata);
}

/** The shared cases, keyed by name. */
export const STORAGE_CASES: Record<string, StorageCase> = {
  async 'stat reports type and metadata'(storage, features) {
    await storage.put('docs/report.pdf', bytes(1, 2, 3), {
      contentType: 'application/pdf',
      metadata: { XCustom: 'value', Author: 'ada' },
    });
    const details = await storage.stat!('docs/report.pdf');
    expect(details.key).toBe('docs/report.pdf');
    expect(details.size).toBe(3);
    expect(details.lastModified).toBeInstanceOf(Date);
    expectAttributes(details, features, 'application/pdf', { xcustom: 'value', author: 'ada' });
  },

  async 'stat of a missing object is 404'(storage) {
    await expectNotFound(storage.stat!('missing'));
  },

  async 'getRange of a missing object is 404'(storage) {
    await expectNotFound(storage.getRange!('missing', { start: 0 }));
  },

  async 'copy of a missing object is 404'(storage) {
    await expectNotFound(storage.copy!('missing', 'target'));
  },

  async 'move of a missing object is 404'(storage) {
    await expectNotFound(storage.move!('missing', 'target'));
  },

  async 'list treats the prefix as plain text'(storage) {
    await storage.put('a1', bytes(1));
    await storage.put('a/b', bytes(2));
    await storage.put('x', bytes(3));
    const found = await storage.list!({ prefix: 'a' });
    expect(found.objects.map((object) => object.key)).toEqual(['a/b', 'a1']);
    expect(found.cursor).toBeUndefined();
    const folder = await storage.list!({ prefix: 'a/' });
    expect(folder.objects.map((object) => object.key)).toEqual(['a/b']);
  },

  async 'list orders by UTF-8 byte order'(storage, features) {
    for (const key of ['\uFFFD', '😀', 'ä', 'a', 'Z']) {
      await storage.put(key, bytes(1));
    }
    const found = await storage.list!();
    expect(found.objects.map((object) => object.key)).toEqual(
      features.ordersByUtf16 === true
        ? ['Z', 'a', 'ä', '😀', '\uFFFD']
        : ['Z', 'a', 'ä', '\uFFFD', '😀'],
    );
  },

  async 'list paging collects every key once'(storage) {
    for (const key of ['k1', 'k2', 'k3', 'k4', 'k5']) await storage.put(key, bytes(1));
    for (const limit of [1, 2]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await storage.list!({
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        });
        expect(page.objects.length).toBeLessThanOrEqual(limit);
        seen.push(...page.objects.map((object) => object.key));
        if (page.cursor === undefined) break;
        cursor = page.cursor;
      }
      expect(seen).toEqual(['k1', 'k2', 'k3', 'k4', 'k5']);
    }
  },

  async 'list with no match is empty'(storage) {
    await storage.put('a', bytes(1));
    const found = await storage.list!({ prefix: 'zzz' });
    expect(found.objects).toEqual([]);
    expect(found.cursor).toBeUndefined();
  },

  async 'list omits a deleted object'(storage) {
    await storage.put('gone', bytes(1));
    await storage.put('kept', bytes(2));
    await storage.delete('gone');
    const found = await storage.list!();
    expect(found.objects.map((object) => object.key)).toEqual(['kept']);
  },

  async 'list refuses bad limits'(storage) {
    for (const limit of [0, 1001, 1.5, -1]) {
      await expect(storage.list!({ limit })).rejects.toBeInstanceOf(RangeError);
    }
  },

  async 'list refuses bad prefixes'(storage) {
    for (const prefix of ['../x', 'a/../b', './a'] as const) {
      await expectHint(storage.list!({ prefix }), 400);
    }
    await expectHint(storage.list!({ prefix: 42 as unknown as string }), 400);
  },

  async 'list refuses a garbage cursor'(storage) {
    await storage.put('a', bytes(1));
    const error = await expectHint(storage.list!({ cursor: 'garbage!!' }), 400);
    expect(error.message).not.toContain('garbage!!');
    expect(httpStatusHintOf(error)?.detail).not.toContain('garbage!!');
  },

  async 'list refuses a truncated cursor'(storage) {
    await storage.put('k1', bytes(1));
    await storage.put('k2', bytes(2));
    const first = await storage.list!({ limit: 1 });
    expect(first.cursor).toBeDefined();
    await expectHint(storage.list!({ limit: 1, cursor: first.cursor!.slice(0, -2) }), 400);
  },

  async 'list refuses a cursor made for another prefix'(storage) {
    await storage.put('a1', bytes(1));
    await storage.put('a2', bytes(2));
    await storage.put('b1', bytes(3));
    const first = await storage.list!({ prefix: 'a', limit: 1 });
    expect(first.cursor).toBeDefined();
    await expectHint(storage.list!({ prefix: 'b', limit: 1, cursor: first.cursor! }), 400);
  },

  async 'list refuses an empty cursor'(storage) {
    await expectHint(storage.list!({ cursor: '' }), 400);
  },

  async 'special-character keys work through every operation'(storage, features) {
    const source = 'd/ä b+c%&#".txt';
    const target = 'e/ä b+c%&#".txt';
    await storage.put(source, bytes(9, 8, 7), {
      contentType: 'text/plain',
      metadata: { note: 'kept' },
    });
    expect(await storage.get(source)).toEqual(bytes(9, 8, 7));
    const details = await storage.stat!(source);
    expect(details.size).toBe(3);
    expectAttributes(details, features, 'text/plain', { note: 'kept' });
    expect(await readAll(await storage.getRange!(source, { start: 1, end: 1 }))).toEqual(bytes(8));
    await storage.copy!(source, target);
    expect(await storage.get(target)).toEqual(bytes(9, 8, 7));
    await storage.move!(target, 'f/plain.txt');
    expect(await storage.exists(target)).toBe(false);
    expect(await storage.get('f/plain.txt')).toEqual(bytes(9, 8, 7));
    const listed = await storage.list!({ prefix: 'd/' });
    expect(listed.objects.map((object) => object.key)).toEqual([source]);
  },

  async 'key with an empty part'(storage, features) {
    if (!features.keyWithEmptyPart) return;
    await storage.put('a//b', bytes(5));
    expect(await storage.get('a//b')).toEqual(bytes(5));
  },

  async 'getRange slices first, middle, last and open-ended ranges'(storage) {
    await storage.put('data', bytes(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
    expect(await readAll(await storage.getRange!('data', { start: 0, end: 0 }))).toEqual(bytes(0));
    expect(await readAll(await storage.getRange!('data', { start: 3, end: 5 }))).toEqual(
      bytes(3, 4, 5),
    );
    expect(await readAll(await storage.getRange!('data', { start: 9, end: 9 }))).toEqual(bytes(9));
    expect(await readAll(await storage.getRange!('data', { start: 8 }))).toEqual(bytes(8, 9));
  },

  async 'getRange cuts an end past the object'(storage) {
    await storage.put('data', bytes(1, 2, 3));
    expect(await readAll(await storage.getRange!('data', { start: 1, end: 99 }))).toEqual(
      bytes(2, 3),
    );
  },

  async 'getRange with start at the size is 416'(storage) {
    await storage.put('data', bytes(1, 2, 3));
    const error = await expectHint(storage.getRange!('data', { start: 3 }), 416);
    expect(httpStatusHintOf(error)?.title).toBe('Range Not Satisfiable');
  },

  async 'getRange of an empty object is 416'(storage) {
    await storage.put('empty', new Uint8Array());
    await expectHint(storage.getRange!('empty', { start: 0 }), 416);
  },

  async 'getRange refuses invalid ranges'(storage) {
    await storage.put('data', bytes(1, 2, 3));
    for (const range of [
      { start: -1 },
      { start: 2, end: 1 },
      { start: 1.5 },
      { start: 0, end: 0.5 },
    ] as const) {
      await expect(storage.getRange!('data', range)).rejects.toBeInstanceOf(RangeError);
    }
  },

  async 'copy keeps attributes and overwrites the target'(storage, features) {
    await storage.put('source', bytes(1, 2), {
      contentType: 'image/png',
      metadata: { kind: 'source' },
    });
    await storage.put('target', bytes(9), {
      contentType: 'text/plain',
      metadata: { kind: 'old' },
    });
    await storage.copy!('source', 'target');
    expect(await storage.get('target')).toEqual(bytes(1, 2));
    expect(await storage.get('source')).toEqual(bytes(1, 2));
    const details = await storage.stat!('target');
    expectAttributes(details, features, 'image/png', { kind: 'source' });
  },

  async 'copy onto itself leaves the object'(storage, features) {
    await storage.put('same', bytes(4, 5), {
      contentType: 'text/plain',
      metadata: { keep: 'yes' },
    });
    await storage.copy!('same', 'same');
    expect(await storage.get('same')).toEqual(bytes(4, 5));
    const details = await storage.stat!('same');
    expectAttributes(details, features, 'text/plain', { keep: 'yes' });
  },

  async 'move onto itself leaves the object'(storage, features) {
    await storage.put('same', bytes(4, 5), {
      contentType: 'text/plain',
      metadata: { keep: 'yes' },
    });
    await storage.move!('same', 'same');
    expect(await storage.get('same')).toEqual(bytes(4, 5));
    const details = await storage.stat!('same');
    expectAttributes(details, features, 'text/plain', { keep: 'yes' });
  },

  async 'move removes the source'(storage, features) {
    await storage.put('from', bytes(7, 8), {
      contentType: 'text/plain',
      metadata: { moved: 'yes' },
    });
    await storage.move!('from', 'to');
    expect(await storage.exists('from')).toBe(false);
    await expectNotFound(storage.get('from'));
    expect(await storage.get('to')).toEqual(bytes(7, 8));
    const details = await storage.stat!('to');
    expectAttributes(details, features, 'text/plain', { moved: 'yes' });
  },

  async 'put then list then get round trip'(storage) {
    const entries: readonly (readonly [string, Uint8Array])[] = [
      ['one', bytes(1)],
      ['two/2', bytes(2, 2)],
      ['three', bytes(3, 3, 3)],
    ];
    for (const [key, data] of entries) await storage.put(key, data);
    const listed = await storage.list!();
    expect(listed.objects.map((object) => object.key)).toEqual(['one', 'three', 'two/2']);
    for (const [key, data] of entries) {
      expect(await storage.get(key)).toEqual(data);
    }
  },

  async 'signed URL accepts a download name'(storage, features) {
    if (!features.signs) return;
    await storage.put('file', bytes(1));
    const url = await storage.getSignedUrl('file', {
      expiresIn: 60,
      downloadName: 'naïve "file".txt',
    });
    expect(url.length).toBeGreaterThan(0);
  },

  async 'signed URL refuses a bad download name'(storage, features) {
    if (!features.signs) return;
    await storage.put('file', bytes(1));
    for (const downloadName of ['', 'a\nb', 'a\rb', 'a\u0001b']) {
      await expectHint(storage.getSignedUrl('file', { expiresIn: 60, downloadName }), 400);
    }
  },
};
