/**
 * The stored form of a response, and of the index of its `Vary` variants.
 *
 * Whatever a store returns is checked completely before it is used: another program, an older
 * release or a damaged entry gives a miss, never an error.
 *
 * @module
 * @internal
 */
import type { StoredHeader } from '@setu-ts/common/response-cache';
import type { CachedResponsePayload } from '../interfaces/index.ts';

/** A stored response with its body decoded. */
export interface StoredResponse {
  /** The entry as stored. */
  readonly payload: CachedResponsePayload;
  /** The decoded body. */
  readonly body: Uint8Array | string | null;
}

/** The names a response varies on, stored at its key in place of the response. */
export interface VariantIndex {
  /** Marks the shape. */
  readonly variants: 1;
  /** The `Vary` names, lowercased and sorted. */
  readonly names: readonly string[];
  /** Random; part of every variant's key. */
  readonly generation: string;
  /** When the last variant under this index ends at the latest, wall clock in milliseconds. */
  readonly expiresAt: number;
}

/**
 * The stored form of a body.
 *
 * @param body - The response body
 * @returns The two body fields of a {@linkcode CachedResponsePayload}
 */
export function encodeBody(
  body: Uint8Array | string | null,
): Pick<CachedResponsePayload, 'body' | 'bodyEncoding'> {
  return body instanceof Uint8Array
    ? { body: btoa(toBinaryString(body)), bodyEncoding: 'base64' }
    : { body };
}

/**
 * Reads a stored response.
 *
 * @param stored - What the store returned
 * @param now - The wall clock, in milliseconds
 * @returns The response, or `undefined` for anything that is not a complete, unexpired one
 */
export function readResponse(stored: unknown, now: number): StoredResponse | undefined {
  if (!isPayload(stored) || now >= stored.expiresAt) return undefined;
  try {
    // Refuses a name or value that could not be sent.
    new Headers(stored.headers.map(([name, value]): [string, string] => [name, value]));
    const body =
      stored.bodyEncoding === 'base64' && stored.body !== null
        ? fromBinaryString(atob(stored.body))
        : stored.body;
    return { payload: stored, body };
  } catch {
    return undefined;
  }
}

/**
 * Reads a stored variant index.
 *
 * @param stored - What the store returned
 * @returns The index, or `undefined` for anything else
 */
export function readIndex(stored: unknown): VariantIndex | undefined {
  if (!isRecord(stored)) return undefined;
  const { variants, names, generation, expiresAt } = stored;
  return variants === 1 &&
    Array.isArray(names) &&
    names.length > 0 &&
    names.every(isHeaderName) &&
    typeof generation === 'string' &&
    Number.isFinite(expiresAt)
    ? (stored as unknown as VariantIndex)
    : undefined;
}

function isPayload(stored: unknown): stored is CachedResponsePayload {
  if (!isRecord(stored)) return false;
  const { status, headers, body, bodyEncoding, storedAt, expiresAt, age } = stored;
  return (
    Number.isInteger(status) &&
    (status as number) >= 200 &&
    (status as number) <= 599 &&
    Array.isArray(headers) &&
    headers.every(isStoredHeader) &&
    (body === null || typeof body === 'string') &&
    (bodyEncoding === undefined || bodyEncoding === 'base64') &&
    [storedAt, expiresAt, age].every(Number.isFinite) &&
    [stored.vary, stored.cacheControl].every((v) => v === null || typeof v === 'string')
  );
}

function isStoredHeader(entry: unknown): entry is StoredHeader {
  return (
    Array.isArray(entry) &&
    entry.length === 3 &&
    typeof entry[0] === 'string' &&
    typeof entry[1] === 'string' &&
    (entry[2] === 'set' || entry[2] === 'add')
  );
}

/** Whether a value can be read from a request's headers (an RFC 9110 token). */
function isHeaderName(name: unknown): boolean {
  return typeof name === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Bytes as a string of one character each, the input `btoa` takes. */
function toBinaryString(bytes: Uint8Array): string {
  const chunks: string[] = [];
  // A bounded number of arguments per call.
  for (let at = 0; at < bytes.length; at += 8_192) {
    chunks.push(String.fromCharCode(...bytes.subarray(at, at + 8_192)));
  }
  return chunks.join('');
}

function fromBinaryString(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}
