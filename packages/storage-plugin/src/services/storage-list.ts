/**
 * The `list` checks every backend shares, and the `StorageService` cursor
 * wrapper: one opaque text carrying the provider's own cursor together
 * with the `prefix` it was made for, so a cursor reused under another
 * prefix is refused before any backend call.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import type { ListObjectsOptions } from '@setu-ts/common';
import { InvalidCursorError, withHttpStatusHint } from '@setu-ts/common';

/** The default page size when `list` is called without a `limit`. */
export const DEFAULT_LIST_LIMIT = 1000;

/** The largest page size `list` accepts. */
export const MAX_LIST_LIMIT = 1000;

/**
 * Checks a `list` prefix: plain text, never a non-string and never with a
 * `'.'` or `'..'` path segment. A trailing `'/'` is fine, and the
 * empty-part rule of storage keys does not apply. A leading `'/'` is a
 * local-storage rule and is checked by the local provider.
 *
 * @param prefix - The caller's prefix, when any was given
 * @throws {Error} With a `400` status hint when the prefix is refused
 * @since 0.15.0
 */
export function assertListPrefix(prefix: string | undefined): void {
  if (prefix === undefined) return;
  if (typeof prefix !== 'string') {
    throw withHttpStatusHint(new Error('storage-plugin: a list prefix is not a string'), {
      status: 400,
      title: 'Bad Request',
      detail: 'A list prefix must be a string.',
    });
  }
  if (prefix.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw withHttpStatusHint(
      new Error("storage-plugin: a list prefix has a '.' or '..' path segment"),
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
 * @returns The limit, or {@linkcode DEFAULT_LIST_LIMIT}
 * @throws {RangeError} When the limit is not a whole number from 1 to 1000
 * @since 0.15.0
 */
export function resolveListLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIST_LIMIT;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_LIST_LIMIT
  ) {
    throw new RangeError('storage-plugin: a list limit must be a whole number from 1 to 1000');
  }
  return limit;
}

/**
 * The validated shape of a `list` call before the provider sees it.
 *
 * @since 0.15.0
 */
export interface ValidatedListOptions {
  /** The prefix, when any was given. */
  readonly prefix?: string;
  /** The effective page size. */
  readonly limit: number;
  /** The provider's own cursor, unwrapped from the caller's cursor. */
  readonly cursor?: string;
}

/**
 * Validates a `list` call: the prefix, the limit, and the cursor (an
 * empty string is refused; a wrapped cursor is unwrapped and checked
 * against the asked prefix). Runs before any provider call.
 *
 * @param options - The caller's options, when any were given
 * @returns The validated options
 * @throws {Error} With a `400` status hint for a refused prefix or cursor
 * @throws {RangeError} For a refused limit
 * @since 0.15.0
 */
export function validateListOptions(options: ListObjectsOptions | undefined): ValidatedListOptions {
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('storage-plugin: list options must be an object');
  }
  const prefix = options?.prefix;
  assertListPrefix(prefix);
  const limit = resolveListLimit(options?.limit);
  const cursor = options?.cursor;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor === '') {
      throw new InvalidCursorError('storage-plugin: the list cursor is not valid for this query');
    }
    return {
      ...(prefix === undefined ? {} : { prefix }),
      limit,
      cursor: unwrapStorageCursor(cursor, prefix),
    };
  }
  return { ...(prefix === undefined ? {} : { prefix }), limit };
}

/**
 * Wraps a provider's own cursor with the `prefix` it was made for, in one
 * opaque base64url text over a small JSON object.
 *
 * @param prefix - The prefix the page was listed under, when any was given
 * @param providerCursor - The provider's own cursor for the next page
 * @returns The opaque cursor to hand back to the caller
 * @since 0.15.0
 */
export function wrapStorageCursor(prefix: string | undefined, providerCursor: string): string {
  const payload = JSON.stringify({ v: 1, prefix: prefix ?? '', cursor: providerCursor });
  let binary = '';
  for (const byte of new TextEncoder().encode(payload)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * Unwraps a caller-supplied cursor and returns the provider's own cursor.
 * A malformed, changed, or other-prefix cursor is refused with a `400`
 * hint that never repeats the cursor.
 *
 * @param wrapped - The caller's opaque cursor
 * @param prefix - The prefix asked for on this call
 * @returns The provider's own cursor
 * @throws {InvalidCursorError} When the cursor is not valid for this prefix
 * @since 0.15.0
 */
export function unwrapStorageCursor(wrapped: string, prefix: string | undefined): string {
  let parsed: unknown;
  try {
    const padded = wrapped.replaceAll('-', '+').replaceAll('_', '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new InvalidCursorError('storage-plugin: the list cursor is not valid for this query');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new InvalidCursorError('storage-plugin: the list cursor is not valid for this query');
  }
  const {
    v,
    prefix: carriedPrefix,
    cursor,
  } = parsed as {
    v?: unknown;
    prefix?: unknown;
    cursor?: unknown;
  };
  if (
    v !== 1 ||
    typeof carriedPrefix !== 'string' ||
    typeof cursor !== 'string' ||
    cursor === '' ||
    carriedPrefix !== (prefix ?? '')
  ) {
    throw new InvalidCursorError('storage-plugin: the list cursor is not valid for this query');
  }
  return cursor;
}
