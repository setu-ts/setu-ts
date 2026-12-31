/**
 * The R2 binding members {@linkcode R2Storage} needs beyond the committed
 * {@linkcode IR2Bucket} facade — `head` with its attributes, `get` with a
 * byte range, `list`, and a `put` that takes a stream — plus the small
 * checks every new operation shares: the list prefix, limit and cursor,
 * and the byte range.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import type { ByteRange, ListObjectsOptions } from '@setu-ts/common';
import {
  InvalidCursorError,
  StorageOperationUnsupportedError,
  withHttpStatusHint,
} from '@setu-ts/common';

/** The HTTP metadata an R2 object carries, in R2's own spelling. */
export interface R2HttpMetadata {
  /** The content type recorded on the object. */
  readonly contentType?: string;
  /** The content language recorded on the object. */
  readonly contentLanguage?: string;
  /** The content disposition recorded on the object. */
  readonly contentDisposition?: string;
  /** The content encoding recorded on the object. */
  readonly contentEncoding?: string;
  /** The cache control recorded on the object. */
  readonly cacheControl?: string;
  /** The cache expiry recorded on the object. */
  readonly cacheExpiry?: Date;
}

/** An object as `head` reports it: attributes, without a body. */
export interface R2HeadObject {
  /** The object key, as stored. */
  readonly key: string;
  /** The object size in bytes. */
  readonly size: number;
  /** The object's entity tag. */
  readonly etag: string;
  /** When the object was last modified, when the backend reports it. */
  readonly uploaded?: Date;
  /** The HTTP metadata recorded on the object, when any. */
  readonly httpMetadata?: R2HttpMetadata;
  /** The user metadata recorded on the object, when any. */
  readonly customMetadata?: Readonly<Record<string, string>>;
  /** The storage class of the object, when the backend reports one. */
  readonly storageClass?: string;
}

/** An object as `get` returns it: attributes and a body. */
export interface R2GetObject extends R2HeadObject {
  /** The object body as a stream. */
  readonly body: ReadableStream<Uint8Array>;
  /**
   * Reads the whole body into memory.
   *
   * @returns The object bytes
   */
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** One object as `list` names it. */
export interface R2ListObject {
  /** The object key, as stored. */
  readonly key: string;
  /** The object size in bytes. */
  readonly size: number;
  /** When the object was last modified, when the backend reports it. */
  readonly uploaded?: Date;
}

/** One page of `list`, in the binding's own terms. */
export interface R2ListResult {
  /** The page's objects. */
  readonly objects: readonly R2ListObject[];
  /** `true` when more objects follow this page. */
  readonly truncated: boolean;
  /** The binding's own continuation cursor, present when `truncated`. */
  readonly cursor?: string;
}

/** Options for the binding's `list`. */
export interface R2ListOptions {
  /** Only keys starting with this prefix. */
  readonly prefix?: string;
  /** Maximum objects in one page. */
  readonly limit?: number;
  /** Only keys after this one, in key order. */
  readonly startAfter?: string;
}

/** Options for the binding's `get`: a byte range, in offset and length. */
export interface R2GetOptions {
  /** The byte range to read: first byte, and how many bytes from it. */
  readonly range?: { readonly offset: number; readonly length?: number };
}

/** Options for the `put` a copy makes: the source's attributes, verbatim. */
export interface R2CopyPutOptions {
  /** The source object's whole HTTP metadata. */
  readonly httpMetadata?: R2HttpMetadata;
  /** The source object's whole user metadata. */
  readonly customMetadata?: Readonly<Record<string, string>>;
  /** The source object's storage class, when it has one. */
  readonly storageClass?: string;
}

/**
 * The R2 bucket members the new storage operations call. A real `R2Bucket`
 * satisfies this structurally; a binding missing a member is refused with
 * {@linkcode StorageOperationUnsupportedError} before any call is made.
 */
export interface R2OperationsBucket {
  /**
   * Reads object metadata without transferring the body.
   *
   * @param key - The object key
   * @returns The metadata, or `null` when the object does not exist
   */
  head(key: string): Promise<R2HeadObject | null>;
  /**
   * Reads an object, optionally only a byte range of it.
   *
   * @param key - The object key
   * @param options - The byte range to read, when any
   * @returns The object with its body, or `null` when it does not exist
   */
  get(key: string, options?: R2GetOptions): Promise<R2GetObject | null>;
  /**
   * Writes an object from bytes or a stream.
   *
   * @param key - The object key
   * @param value - The object bytes, or a stream of them
   * @param options - The attributes to record with the bytes
   * @returns The stored object's metadata, when the binding reports it
   */
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView,
    options?: R2CopyPutOptions,
  ): Promise<unknown>;
  /**
   * Removes an object. Succeeds whether or not it existed.
   *
   * @param key - The object key
   */
  delete(key: string): Promise<void>;
  /**
   * Lists objects, one page at a time.
   *
   * @param options - Prefix, page size, and the key to start after
   * @returns One page, and whether more objects follow
   */
  list(options?: R2ListOptions): Promise<R2ListResult>;
}

/** The default page size when `list` is called without a `limit`. */
export const R2_DEFAULT_LIST_LIMIT = 1000;

/** The largest page size `list` accepts. */
export const R2_MAX_LIST_LIMIT = 1000;

/**
 * Returns the bucket as the operations binding, or refuses when a needed
 * member is not a function. Runs before any call, so a bucket missing a
 * member is never asked for anything at all.
 *
 * @param bucket - The binding as given
 * @param methods - The members the operation needs
 * @param operation - The storage operation being attempted
 * @returns The bucket, typed for the operations
 * @throws {StorageOperationUnsupportedError} When a needed member is absent
 * @since 0.15.0
 */
export function requireR2Operations(
  bucket: unknown,
  methods: readonly string[],
  operation: string,
): R2OperationsBucket {
  if (
    typeof bucket !== 'object' ||
    bucket === null ||
    methods.some((method) => typeof (bucket as Record<string, unknown>)[method] !== 'function')
  ) {
    throw new StorageOperationUnsupportedError('r2', operation);
  }
  return bucket as R2OperationsBucket;
}

/**
 * Checks a `list` prefix: plain text, never a non-string and never with a
 * `'.'` or `'..'` path segment. A trailing `'/'` is fine, and the
 * empty-part rule of storage keys does not apply.
 *
 * @param prefix - The caller's prefix, when any was given
 * @throws {Error} With a `400` status hint when the prefix is refused
 * @since 0.15.0
 */
export function assertR2ListPrefix(prefix: unknown): void {
  if (prefix === undefined) return;
  if (typeof prefix !== 'string') {
    throw withHttpStatusHint(new Error('cloudflare-plugin: a list prefix is not a string'), {
      status: 400,
      title: 'Bad Request',
      detail: 'A list prefix must be a string.',
    });
  }
  if (prefix.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw withHttpStatusHint(
      new Error("cloudflare-plugin: a list prefix has a '.' or '..' path segment"),
      {
        status: 400,
        title: 'Bad Request',
        detail: "A list prefix may not contain a '.' or '..' path segment.",
      },
    );
  }
}

/**
 * Checks a `list` limit and returns the effective page size.
 *
 * @param limit - The caller's limit, when any was given
 * @returns The limit, or {@linkcode R2_DEFAULT_LIST_LIMIT}
 * @throws {RangeError} When the limit is not a whole number from 1 to 1000
 * @since 0.15.0
 */
export function resolveR2ListLimit(limit: unknown): number {
  if (limit === undefined) return R2_DEFAULT_LIST_LIMIT;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > R2_MAX_LIST_LIMIT
  ) {
    throw new RangeError('cloudflare-plugin: a list limit must be a whole number from 1 to 1000');
  }
  return limit;
}

/** The validated shape of a `list` call before the binding sees it. */
export interface ValidatedR2ListOptions {
  /** The asked prefix, when any was given. */
  readonly prefix?: string;
  /** The effective page size. */
  readonly limit: number;
  /** The last key of the previous page, unwrapped from the caller's cursor. */
  readonly startAfter?: string;
}

/**
 * Validates a `list` call: the prefix, the limit, and the cursor (an
 * empty string is refused; a cursor is checked against the asked prefix).
 * Runs before any binding call.
 *
 * @param options - The caller's options, when any were given
 * @returns The validated options
 * @throws {Error} With a `400` status hint for a refused prefix or cursor
 * @throws {RangeError} For a refused limit
 * @since 0.15.0
 */
export function validateR2ListOptions(
  options: ListObjectsOptions | undefined,
): ValidatedR2ListOptions {
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('cloudflare-plugin: list options must be an object');
  }
  const prefix = options?.prefix;
  assertR2ListPrefix(prefix);
  const limit = resolveR2ListLimit(options?.limit);
  const cursor = options?.cursor;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor === '') {
      throw new InvalidCursorError(
        'cloudflare-plugin: the list cursor is not valid for this query',
      );
    }
    return {
      ...(prefix === undefined ? {} : { prefix }),
      limit,
      startAfter: decodeR2ListCursor(cursor, prefix),
    };
  }
  return { ...(prefix === undefined ? {} : { prefix }), limit };
}

/**
 * Encodes a page's last key into one opaque base64url text over a small
 * JSON object carrying a version, the prefix the page was listed under,
 * and the key. The configured key prefix is never in it: the key is the
 * caller-visible one.
 *
 * @param prefix - The prefix the page was listed under, when any was given
 * @param lastKey - The last key of the page, without the configured prefix
 * @returns The opaque cursor to hand back to the caller
 * @since 0.15.0
 */
export function encodeR2ListCursor(prefix: string | undefined, lastKey: string): string {
  const payload = JSON.stringify({ v: 1, prefix: prefix ?? '', key: lastKey });
  let binary = '';
  for (const byte of new TextEncoder().encode(payload)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * Decodes a caller-supplied cursor and returns the last key it carries.
 * A malformed, changed, or other-prefix cursor is refused with a `400`
 * hint that never repeats the cursor. A cursor is accepted only when it
 * re-encodes to itself, so any change to its text — even one that still
 * decodes to a well-shaped payload — is refused.
 *
 * @param wrapped - The caller's opaque cursor
 * @param prefix - The prefix asked for on this call
 * @returns The last key of the previous page, without the configured prefix
 * @throws {InvalidCursorError} When the cursor is not valid for this prefix
 * @since 0.15.0
 */
export function decodeR2ListCursor(wrapped: string, prefix: string | undefined): string {
  let parsed: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(wrapped)) throw new Error('not base64url');
    const padded = wrapped.replaceAll('-', '+').replaceAll('_', '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new InvalidCursorError('cloudflare-plugin: the list cursor is not valid for this query');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new InvalidCursorError('cloudflare-plugin: the list cursor is not valid for this query');
  }
  const {
    v,
    prefix: carriedPrefix,
    key,
  } = parsed as {
    v?: unknown;
    prefix?: unknown;
    key?: unknown;
  };
  if (
    v !== 1 ||
    typeof carriedPrefix !== 'string' ||
    typeof key !== 'string' ||
    key === '' ||
    carriedPrefix !== (prefix ?? '') ||
    !key.startsWith(prefix ?? '')
  ) {
    throw new InvalidCursorError('cloudflare-plugin: the list cursor is not valid for this query');
  }
  if (encodeR2ListCursor(carriedPrefix, key) !== wrapped) {
    throw new InvalidCursorError('cloudflare-plugin: the list cursor is not valid for this query');
  }
  return key;
}

/**
 * Checks a range: `start` a whole number of at least 0 and `end`, when
 * present, a whole number of at least `start`.
 *
 * @param range - The caller's range, read as unknown
 * @returns The range, unchanged
 * @throws {RangeError} When the shape is not a valid range
 * @since 0.15.0
 */
export function assertR2ByteRange(range: unknown): ByteRange {
  if (typeof range !== 'object' || range === null) {
    throw new RangeError('cloudflare-plugin: a byte range must be an object');
  }
  const { start, end } = range as { start?: unknown; end?: unknown };
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0) {
    throw new RangeError(
      'cloudflare-plugin: a byte range start must be a whole number of at least 0',
    );
  }
  if (end !== undefined && (typeof end !== 'number' || !Number.isSafeInteger(end) || end < start)) {
    throw new RangeError(
      'cloudflare-plugin: a byte range end must be a whole number of at least the start',
    );
  }
  return range as ByteRange;
}

/**
 * The error a range an object cannot satisfy rejects with: a `start` at or
 * past the object's size, so an empty object always answers `416`.
 *
 * @returns An `Error` carrying a `416` status hint
 * @since 0.15.0
 */
export function r2RangeNotSatisfiableError(): Error {
  return withHttpStatusHint(
    new Error('cloudflare-plugin: the requested byte range is not satisfiable'),
    {
      status: 416,
      title: 'Range Not Satisfiable',
      detail: 'The requested byte range is not satisfiable.',
    },
  );
}

/**
 * Resolves a checked range against an object's size: a `start` at or past
 * the size is unsatisfiable, and an open or overshooting `end` is cut to
 * the object's last byte.
 *
 * @param range - A range already passed through {@linkcode assertR2ByteRange}
 * @param size - The object's size in bytes
 * @returns The effective inclusive end byte
 * @throws {Error} With a `416` status hint when `start` is at or past `size`
 * @since 0.15.0
 */
export function resolveR2RangeEnd(range: ByteRange, size: number): number {
  if (range.start >= size) throw r2RangeNotSatisfiableError();
  return range.end === undefined ? size - 1 : Math.min(range.end, size - 1);
}
