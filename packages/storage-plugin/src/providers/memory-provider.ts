/**
 * MemoryProvider — zero-dependency in-memory storage using a Map.
 *
 * @module
 */
import { optionChecks, withHttpStatusHint } from '@setu-ts/common';
import type {
  ByteRange,
  ListObjectsOptions,
  ListObjectsResult,
  PutObjectOptions,
  StorageObjectDetails,
} from '@setu-ts/common';
import { collectUploadStream } from './upload-stream.ts';
import {
  assertStorableContentType,
  assertStreamOptions,
  readSignedExpiry,
} from './upload-options.ts';
import { assertDownloadName } from '../services/download-name.ts';
import { resolveRangeEnd } from '../services/storage-range.ts';
import { resolveListLimit } from '../services/storage-list.ts';
import type { StorageProvider } from '../interfaces/index.ts';

/** One stored object: bytes, attributes and modification time. */
interface MemoryEntry {
  readonly data: Uint8Array;
  readonly contentType?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly lastModified: number;
}

/**
 * In-memory storage provider backed by `Map<string, Uint8Array>`.
 *
 * `getSignedUrl` returns a deterministic synthetic URL
 * `memory://<encoded-key>?expires=<epoch>` — non-functional off-process.
 *
 * @since 0.1.0
 */
export class MemoryProvider implements StorageProvider {
  /** @since 0.14.0 */
  readonly providerType = 'memory' as const;
  readonly #store = new Map<string, MemoryEntry>();
  readonly #now: () => number;
  #connected = false;

  /**
   * @param now - Wall-clock source (epoch ms). Injected by `createProvider`
   *   as `runtime.now()`; the runtime service is the only sanctioned clock
   *   outside `packages/runtime`. Defaults to `() => 0` for direct construction
   *   where the synthetic signed-URL expiry is not exercised.
   */
  constructor(now: () => number = () => 0) {
    this.#now = optionChecks('storage-plugin').required.func('now', now);
  }

  /** Connect is a no-op for the memory provider. */
  connect(): Promise<void> {
    this.#connected = true;
    return Promise.resolve();
  }

  /** Disconnect is a no-op for the memory provider. */
  disconnect(): Promise<void> {
    this.#connected = false;
    return Promise.resolve();
  }

  /** Reports readiness (memory is always ready once connected). */
  isReady(): boolean {
    return this.#connected;
  }

  /**
   * M70c: an in-memory store has no backend to be unreachable, so it is always
   * reachable (M47).
   *
   * @returns `true`
   * @since 0.1.0
   */
  isHealthy(): Promise<boolean> {
    return Promise.resolve(true);
  }

  /**
   * Stores an object in memory.
   *
   * The bytes are COPIED, and `get` hands a copy back, so changing the array
   * after `put` does not change the stored file, and changing it after `get`
   * does not change the store: a caller that keeps writing into its buffer
   * must not rewrite a file it already stored.
   *
   * Content type and metadata are kept beside the bytes, and a modification
   * time is taken from the injected clock, so {@linkcode stat} can report
   * them; `putStream` keeps them too, through this method.
   *
   * @param path - Object path/key
   * @param data - Object bytes
   * @param options - Object attributes to record with the bytes
   */
  put(path: string, data: Uint8Array, options?: PutObjectOptions): Promise<void> {
    try {
      assertStorableContentType(options?.contentType);
    } catch (error) {
      return Promise.reject(error);
    }
    this.#store.set(path, {
      // Not `slice()`: on a Node `Buffer` that shares the caller's memory.
      data: new Uint8Array(data),
      ...(options?.contentType === undefined ? {} : { contentType: options.contentType }),
      metadata: options?.metadata === undefined ? {} : { ...options.metadata },
      lastModified: this.#now(),
    });
    return Promise.resolve();
  }

  /**
   * Retrieves an object from memory; `null` when absent.
   *
   * The returned array is a COPY: changing it must not change the stored
   * file, as {@linkcode put} documents.
   *
   * @param path - Object path/key
   * @returns The object bytes, or `null`
   */
  get(path: string): Promise<Uint8Array | null> {
    const entry = this.#store.get(path);
    return Promise.resolve(entry === undefined ? null : entry.data.slice());
  }

  /**
   * Deletes an object from memory.
   *
   * @param path - Object path/key
   * @returns `true` if an object was deleted
   */
  delete(path: string): Promise<boolean> {
    return Promise.resolve(this.#store.delete(path));
  }

  /**
   * Reports whether an object exists in memory.
   *
   * @param path - Object path/key
   * @returns `true` if present
   */
  exists(path: string): Promise<boolean> {
    return Promise.resolve(this.#store.has(path));
  }

  /**
   * Returns a synthetic memory:// URL with expiry query parameter.
   *
   * @param path - Object path/key
   * @param options - Expiry in seconds
   * @returns The synthetic signed URL
   * @throws {RangeError} (as a rejection) When `expiresIn` is not a whole number of at least 1
   */
  // eslint-disable-next-line require-await -- a refused expiry must REJECT, not throw synchronously
  async getSignedUrl(
    path: string,
    options: { expiresIn: number; downloadName?: string },
  ): Promise<string> {
    const expiresIn = readSignedExpiry(options);
    if (options.downloadName !== undefined) assertDownloadName(options.downloadName);
    const encoded = encodeURIComponent(path);
    const expires = Math.floor(this.#now() / 1000) + expiresIn;
    return (
      `memory://${encoded}?expires=${expires}` +
      (options.downloadName === undefined
        ? ''
        : `&download=${encodeURIComponent(options.downloadName)}`)
    );
  }

  /** Buffers the stream because memory storage itself is a byte store. @since 0.14.0 */
  async putStream(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: PutObjectOptions,
  ): Promise<void> {
    assertStreamOptions(options);
    const bytes = await collectUploadStream(body);
    await this.put(path, bytes, options);
  }

  /**
   * Reports an object's details, or `null` when absent. Metadata names
   * are in lower case, and `metadata` is `{}` when the object has none.
   *
   * @since 0.15.0
   */
  stat(path: string): Promise<StorageObjectDetails | null> {
    const entry = this.#store.get(path);
    if (entry === undefined) return Promise.resolve(null);
    const metadata = Object.fromEntries(
      Object.entries(entry.metadata).map(([name, value]) => [name.toLowerCase(), value]),
    );
    return Promise.resolve({
      key: path,
      size: entry.data.length,
      lastModified: new Date(entry.lastModified),
      ...(entry.contentType === undefined ? {} : { contentType: entry.contentType }),
      metadata,
    });
  }

  /**
   * Lists objects whose key starts with the prefix, in UTF-8 byte order.
   * The cursor names the last key of the previous page, encoded with a
   * `memory:` marker; a malformed one rejects with a `400` hint.
   *
   * @since 0.15.0
   */
  // eslint-disable-next-line require-await -- a malformed cursor must REJECT, not throw synchronously
  async list(options?: ListObjectsOptions): Promise<ListObjectsResult> {
    const limit = resolveListLimit(options?.limit);
    const prefix = options?.prefix ?? '';
    const after = options?.cursor === undefined ? undefined : decodeMemoryCursor(options.cursor);
    const keys = [...this.#store.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort(compareUtf8Bytes);
    const remaining =
      after === undefined ? keys : keys.filter((key) => compareUtf8Bytes(key, after) > 0);
    const page = remaining.slice(0, limit);
    const result: ListObjectsResult = {
      objects: page.map((key) => {
        const entry = this.#store.get(key)!;
        return { key, size: entry.data.length, lastModified: new Date(entry.lastModified) };
      }),
    };
    if (remaining.length > page.length) {
      return Promise.resolve({ ...result, cursor: encodeMemoryCursor(page[page.length - 1]!) });
    }
    return Promise.resolve(result);
  }

  /**
   * Streams a copy of the given byte range, or `null` when absent. An
   * `end` past the object is cut; a `start` at or past the size rejects
   * with a `416` hint.
   *
   * @since 0.15.0
   */
  // eslint-disable-next-line require-await -- an unsatisfiable range must REJECT, not throw synchronously
  async getRange(path: string, range: ByteRange): Promise<ReadableStream<Uint8Array> | null> {
    const entry = this.#store.get(path);
    if (entry === undefined) return Promise.resolve(null);
    const end = resolveRangeEnd(range, entry.data.length);
    const slice = entry.data.slice(range.start, end + 1);
    return Promise.resolve(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
      }),
    );
  }

  /**
   * Copies an object, keeping its attributes and replacing the target.
   * Returns `false` when the source is absent; copying onto itself
   * returns whether it exists and changes nothing.
   *
   * @since 0.15.0
   */
  copy(from: string, to: string): Promise<boolean> {
    if (from === to) return Promise.resolve(this.#store.has(from));
    const entry = this.#store.get(from);
    if (entry === undefined) return Promise.resolve(false);
    this.#store.set(to, {
      data: entry.data.slice(),
      ...(entry.contentType === undefined ? {} : { contentType: entry.contentType }),
      metadata: { ...entry.metadata },
      lastModified: this.#now(),
    });
    return Promise.resolve(true);
  }

  /**
   * Moves an object, removing the source. Returns `false` when the
   * source is absent; moving onto itself returns whether it exists and
   * never deletes it.
   *
   * @since 0.15.0
   */
  move(from: string, to: string): Promise<boolean> {
    if (from === to) return Promise.resolve(this.#store.has(from));
    const entry = this.#store.get(from);
    if (entry === undefined) return Promise.resolve(false);
    this.#store.delete(from);
    this.#store.set(to, entry);
    return Promise.resolve(true);
  }

  // No native getStream — service falls back to buffered wrapping.
}

/** Compares two keys in UTF-8 byte order. */
function compareUtf8Bytes(left: string, right: string): number {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const shared = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < shared; index += 1) {
    if (leftBytes[index] !== rightBytes[index]) return leftBytes[index]! - rightBytes[index]!;
  }
  return leftBytes.length - rightBytes.length;
}

/** Encodes the last key of a page as this provider's own cursor. */
function encodeMemoryCursor(lastKey: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(lastKey)) binary += String.fromCharCode(byte);
  return `memory:${btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}`;
}

/** Decodes a cursor {@linkcode encodeMemoryCursor} made, or refuses it. */
function decodeMemoryCursor(cursor: string): string {
  const refuse = (): Error =>
    withHttpStatusHint(new Error('storage-plugin: the list cursor is not valid'), {
      status: 400,
      title: 'Bad Request',
      detail: 'The pagination cursor is not valid for this query.',
    });
  if (!cursor.startsWith('memory:')) throw refuse();
  const encoded = cursor.slice('memory:'.length);
  if (encoded === '' || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw refuse();
  try {
    const padded = encoded.replaceAll('-', '+').replaceAll('_', '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const key = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
      Uint8Array.from(binary, (character) => character.charCodeAt(0)),
    );
    if (key === '') throw refuse();
    return key;
  } catch (error) {
    // The refusal above is already the right error; anything else from the
    // decode (a bad base64 tail, undecodable bytes) is the same refusal.
    if (error instanceof Error && error.message.startsWith('storage-plugin:')) throw error;
    throw refuse();
  }
}
