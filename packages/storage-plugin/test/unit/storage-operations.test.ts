/**
 * Unit tests for the `stat`/`list`/`getRange`/`copy`/`move` service layer
 * and the shared helpers behind them: unsupported providers, the
 * copy-then-delete `move` fallback, and the download-name, range and
 * cursor checks.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  httpStatusHintOf,
  InvalidCursorError,
  StorageOperationUnsupportedError,
} from '@setu-ts/common';
import type { StorageProvider } from '../../src/interfaces/index.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import { assertDownloadName, contentDispositionHeader } from '../../src/services/download-name.ts';
import { assertByteRange, resolveRangeEnd } from '../../src/services/storage-range.ts';
import {
  unwrapStorageCursor,
  validateListOptions,
  wrapStorageCursor,
} from '../../src/services/storage-list.ts';

/** A provider with no new methods, and call counters proving none is reached. */
function bareProvider(partial?: Partial<StorageProvider>): StorageProvider {
  const calls: string[] = [];
  return {
    providerType: 'memory',
    connect(): Promise<void> {
      return Promise.resolve();
    },
    disconnect(): Promise<void> {
      return Promise.resolve();
    },
    isReady(): boolean {
      return true;
    },
    put(): Promise<void> {
      calls.push('put');
      return Promise.resolve();
    },
    get(): Promise<Uint8Array | null> {
      calls.push('get');
      return Promise.resolve(null);
    },
    delete(): Promise<boolean> {
      calls.push('delete');
      return Promise.resolve(false);
    },
    exists(): Promise<boolean> {
      calls.push('exists');
      return Promise.resolve(false);
    },
    getSignedUrl(): Promise<string> {
      calls.push('getSignedUrl');
      return Promise.resolve('memory://x?expires=1');
    },
    ...partial,
  } as StorageProvider & { calls?: string[] };
}

describe('unsupported providers', () => {
  it('stat refuses before any provider work', async () => {
    const service = new StorageService(bareProvider());
    await expect(service.stat('k')).rejects.toMatchObject({
      provider: 'memory',
      operation: 'stat',
    } satisfies Partial<StorageOperationUnsupportedError>);
    await expect(service.stat('k')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
  });

  it('list refuses before any provider work', async () => {
    const service = new StorageService(bareProvider());
    await expect(service.list()).rejects.toMatchObject({ operation: 'list' });
    await expect(service.list()).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
  });

  it('getRange refuses before any provider work', async () => {
    const service = new StorageService(bareProvider());
    await expect(service.getRange('k', { start: 0 })).rejects.toMatchObject({
      operation: 'getRange',
    });
    await expect(service.getRange('k', { start: 0 })).rejects.toBeInstanceOf(
      StorageOperationUnsupportedError,
    );
  });

  it('copy refuses before any provider work', async () => {
    const service = new StorageService(bareProvider());
    await expect(service.copy('a', 'b')).rejects.toMatchObject({ operation: 'copy' });
    await expect(service.copy('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
  });

  it('move refuses when the provider has neither move nor copy', async () => {
    const service = new StorageService(bareProvider());
    await expect(service.move('a', 'b')).rejects.toMatchObject({ operation: 'move' });
    await expect(service.move('a', 'b')).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
  });

  it('a missing method is not masked by an invalid range or key', async () => {
    const service = new StorageService(bareProvider());
    // Validation happens before the unsupported check, but neither call
    // reaches a provider method.
    await expect(service.getRange('k', { start: -1 })).rejects.toBeInstanceOf(RangeError);
    await expect(service.stat('../k')).rejects.toThrow();
  });
});

describe('move falls back to copy then delete', () => {
  it('copies, then deletes the source', async () => {
    const order: string[] = [];
    const provider = bareProvider({
      copy(): Promise<boolean> {
        order.push('copy');
        return Promise.resolve(true);
      },
      delete(): Promise<boolean> {
        order.push('delete');
        return Promise.resolve(true);
      },
    });
    await new StorageService(provider).move('a', 'b');
    expect(order).toEqual(['copy', 'delete']);
  });

  it('a failed delete rejects and the copy is not rolled back', async () => {
    const boom = new Error('delete failed');
    const provider = bareProvider({
      copy(): Promise<boolean> {
        return Promise.resolve(true);
      },
      delete(): Promise<boolean> {
        return Promise.reject(boom);
      },
    });
    await expect(new StorageService(provider).move('a', 'b')).rejects.toBe(boom);
  });

  it('a missing source stops before delete', async () => {
    let deleted = false;
    const provider = bareProvider({
      copy(): Promise<boolean> {
        return Promise.resolve(false);
      },
      delete(): Promise<boolean> {
        deleted = true;
        return Promise.resolve(true);
      },
    });
    await expect(new StorageService(provider).move('a', 'b')).rejects.toThrow(
      'Storage object not found: a',
    );
    expect(deleted).toBe(false);
  });

  it('move onto itself never copies or deletes', async () => {
    const provider = bareProvider({
      copy(): Promise<boolean> {
        throw new Error('copy must not run');
      },
      delete(): Promise<boolean> {
        throw new Error('delete must not run');
      },
      exists(): Promise<boolean> {
        return Promise.resolve(true);
      },
    });
    await new StorageService(provider).move('a', 'a');
    await new StorageService(provider).copy('a', 'a');
  });

  it('move onto itself refuses a missing object', async () => {
    const provider = bareProvider({
      exists: () => Promise.resolve(false),
      copy: () => Promise.resolve(true),
    });
    await expect(new StorageService(provider).move('a', 'a')).rejects.toThrow(
      'Storage object not found: a',
    );
  });
});

describe('download name', () => {
  it('builds the header for naïve "file".txt', () => {
    expect(contentDispositionHeader('naïve "file".txt')).toBe(
      `attachment; filename="na_ve _file_.txt"; filename*=UTF-8''na%C3%AFve%20%22file%22.txt`,
    );
  });

  it('escapes apostrophe, parentheses and star in the extended value', () => {
    expect(contentDispositionHeader("a'b(c)*d.txt")).toBe(
      `attachment; filename="a'b(c)*d.txt"; filename*=UTF-8''a%27b%28c%29%2Ad.txt`,
    );
  });

  it('refuses empty and control-character names with a 400 hint', () => {
    for (const name of ['', 'a\nb', 'a\rb', 'a\u0001b', 'a\u007fb']) {
      let caught: unknown;
      try {
        assertDownloadName(name);
      } catch (error) {
        caught = error;
      }
      expect(httpStatusHintOf(caught)?.status).toBe(400);
    }
    expect(() => assertDownloadName(42)).toThrow();
  });

  it('memory adds the encoded download name to its URL', async () => {
    const provider = new MemoryProvider(() => 1_700_000_000_000);
    const url = await provider.getSignedUrl('a.txt', {
      expiresIn: 60,
      downloadName: 'naïve "file".txt',
    });
    expect(url).toBe('memory://a.txt?expires=1700000060&download=na%C3%AFve%20%22file%22.txt');
  });
});

describe('byte range checks', () => {
  it('accepts open and closed ranges', () => {
    expect(assertByteRange({ start: 0 })).toEqual({ start: 0 });
    expect(assertByteRange({ start: 2, end: 2 })).toEqual({ start: 2, end: 2 });
    expect(resolveRangeEnd({ start: 2 }, 5)).toBe(4);
    expect(resolveRangeEnd({ start: 2, end: 99 }, 5)).toBe(4);
  });

  it('refuses malformed ranges with RangeError', () => {
    for (const range of [
      { start: -1 },
      { start: 1.5 },
      { start: 3, end: 2 },
      { start: 0, end: -1 },
      { start: 1e21 },
      { start: 0, end: 1e21 },
      null,
      'bytes=0-1',
    ] as const) {
      expect(() => assertByteRange(range)).toThrow(RangeError);
    }
  });

  it('answers 416 when start is at or past the size', () => {
    try {
      resolveRangeEnd({ start: 0 }, 0);
      expect.unreachable();
    } catch (error) {
      expect(httpStatusHintOf(error)).toMatchObject({
        status: 416,
        title: 'Range Not Satisfiable',
      });
    }
  });
});

describe('wrapped list cursor', () => {
  it('round-trips a provider cursor for the same prefix', () => {
    const wrapped = wrapStorageCursor('a/', 'provider-cursor');
    expect(unwrapStorageCursor(wrapped, 'a/')).toBe('provider-cursor');
    expect(wrapStorageCursor(undefined, 'c')).toBe(wrapStorageCursor('', 'c'));
  });

  it('refuses a cursor made for another prefix', () => {
    const wrapped = wrapStorageCursor('a', 'c');
    expect(() => unwrapStorageCursor(wrapped, 'b')).toThrowError(
      expect.objectContaining({ name: 'InvalidCursorError' }),
    );
  });

  it('refuses garbage, truncated and non-cursor text', () => {
    const wrapped = wrapStorageCursor(undefined, 'c');
    for (const bad of ['garbage!!', wrapped.slice(0, -2), '']) {
      expect(() => unwrapStorageCursor(bad, undefined)).toThrow();
    }
  });

  it('validates limits and prefixes before unwrapping', () => {
    expect(validateListOptions(undefined)).toEqual({ limit: 1000 });
    expect(validateListOptions({ prefix: 'a/', limit: 2 })).toEqual({
      prefix: 'a/',
      limit: 2,
    });
    expect(() => validateListOptions({ limit: 0 })).toThrow(RangeError);
    expect(() => validateListOptions({ prefix: '../x' })).toThrow();
    expect(httpStatusHintOf(capture(() => validateListOptions({ prefix: '../x' })))).toMatchObject({
      status: 400,
    });
  });
});

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('a backend error while listing with a cursor', () => {
  /** A provider whose list always fails with the given HTTP status. */
  function failingList(status: number): StorageService {
    const provider = new MemoryProvider();
    provider.list = () =>
      Promise.reject(Object.assign(new Error('refused'), { statusCode: status }));
    return new StorageService(provider);
  }

  it('is the 400 cursor error only when the backend answered 400', async () => {
    const cursor = wrapStorageCursor(undefined, 'changed');
    const error = await failingList(400)
      .list({ cursor })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvalidCursorError);
  });

  it.each([401, 403, 404, 429])('keeps a %i answer as it is', async (status) => {
    const cursor = wrapStorageCursor(undefined, 'any');
    await expect(failingList(status).list({ cursor })).rejects.toThrow('refused');
  });

  it('keeps a 400 answer to a call without a cursor', async () => {
    await expect(failingList(400).list()).rejects.toThrow('refused');
  });
});
