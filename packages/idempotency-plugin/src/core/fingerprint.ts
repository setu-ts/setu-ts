/**
 * Fingerprinting: an HTTP request fingerprint over raw bytes, an ingress
 * fingerprint over canonical JSON, and the hand-written canonical-JSON walker
 * (plan §3.6, §3.7, §3.20).
 *
 * @module
 */
import type {
  ICsrfTokenAccess,
  IdempotencyFingerprintSource,
  IngressContext,
  IngressIdempotencyFingerprintSource,
  IRequestContext,
} from '@setu-ts/common';
import { CSRF_TOKEN_ACCESS_STATE_KEY, describeValueKind, formEncodingOf } from '@setu-ts/common';
import { MAX_CANONICAL_DEPTH } from '../constants.ts';
import { readRequestForm } from './form.ts';
import { deriveHash, lengthPrefixed, sha256Hex } from './hash.ts';

const decoder = new TextDecoder();
/** Keeps a byte order mark, which only the start of a body drops. */
const pairDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

/**
 * Thrown by {@linkcode canonicalJson} when a value cannot be serialised
 * deterministically. Mapped by the ingress behaviour to a
 * `fingerprint-unavailable` refusal (§3.7).
 *
 * @since 0.9.0
 */
export class CanonicalJsonError extends Error {
  override readonly name = 'CanonicalJsonError';

  /**
   * @param message - A message naming the type and the path, never the value
   */
  constructor(message: string) {
    super(message);
  }
}

/**
 * Serialises `value` to a deterministic JSON string.
 *
 * Object keys are sorted by code unit; `undefined` object entries are skipped
 * and `undefined` array elements become `null`; non-finite numbers become
 * `null`; `Date`s become their ISO string. Anything else at any depth — a
 * `Map`, `Set`, function, symbol, bigint, typed array or class instance — is
 * refused with {@linkcode CanonicalJsonError}, as is a cycle or a value deeper
 * than 64 levels.
 *
 * @param value - The value to serialise
 * @returns The canonical JSON string
 * @throws {CanonicalJsonError} If the value cannot be canonicalised
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return '';
  return walk(value, '$', new Set<object>(), 0);
}

/** Recursive walker. `ancestors` detects cycles; `depth` bounds nesting. */
function walk(value: unknown, path: string, ancestors: Set<object>, depth: number): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new CanonicalJsonError(`${path}: deeper than ${MAX_CANONICAL_DEPTH}`);
  }
  if (value === null) return 'null';

  const type = typeof value;
  if (type === 'boolean' || type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  }
  if (type !== 'object') {
    throw new CanonicalJsonError(`${path}: ${type} is not canonicalisable`);
  }

  const object = value as object;
  if (ancestors.has(object)) throw new CanonicalJsonError(`${path}: cycle`);
  ancestors.add(object);
  try {
    if (object instanceof Date) {
      if (Number.isNaN(object.getTime())) {
        throw new CanonicalJsonError(`${path}: invalid Date`);
      }
      return JSON.stringify(object.toISOString());
    }
    if (Array.isArray(object)) {
      const parts = object.map((element, index) =>
        element === undefined ? 'null' : walk(element, `${path}[${index}]`, ancestors, depth + 1),
      );
      return `[${parts.join(',')}]`;
    }
    if (isPlainObject(object)) {
      const record = object as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      const parts: string[] = [];
      for (const key of keys) {
        const entry = record[key];
        if (entry === undefined) continue;
        parts.push(`${JSON.stringify(key)}:${walk(entry, `${path}.${key}`, ancestors, depth + 1)}`);
      }
      return `{${parts.join(',')}}`;
    }
    throw new CanonicalJsonError(`${path}: ${typeNameOf(object)} is not canonicalisable`);
  } finally {
    ancestors.delete(object);
  }
}

/** True for `{}`-literal objects and `Object.create(null)` objects. */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/** The found type's name, for the refusal message. */
function typeNameOf(value: object): string {
  const ctor = (value as { readonly constructor?: { readonly name?: string } }).constructor;
  const name = ctor?.name;
  return typeof name === 'string' && name.length > 0 ? name : 'object';
}

/** A function source's answer. Blank text is text: an empty body is as valid as any other. */
function answeredText(answer: unknown): string {
  if (typeof answer === 'string') return answer;
  throw new TypeError(
    `idempotency-plugin: 'fingerprint' must return text; received ${describeValueKind(answer)}.`,
  );
}

/**
 * Fingerprints an HTTP request.
 *
 * For `'request'`, hashes the length-prefixed `method`, `path`, raw query and
 * lower-cased `content-type`, then the raw body bytes. For a function source,
 * re-hashes its result.
 *
 * @param subtle - The runtime's `SubtleCrypto`
 * @param ctx - The request context
 * @param source - The resolved fingerprint source
 * @returns 64 lower-case hex characters
 * @throws {TypeError} When a function source answers with anything but text
 */
export async function requestFingerprint(
  subtle: SubtleCrypto,
  ctx: IRequestContext,
  source: IdempotencyFingerprintSource,
): Promise<string> {
  if (typeof source === 'function') {
    return deriveHash(subtle, [answeredText(await source(ctx))]);
  }
  const rawContentType = ctx.request.headers.get('content-type');
  const encoding = formEncodingOf(rawContentType);
  const fieldName = publishedFormField(ctx);
  if (encoding === 'multipart') {
    return multipartFingerprint(subtle, ctx, rawContentType, fieldName);
  }
  const body = await ctx.request.bytes();
  if (encoding === 'urlencoded' && fieldName !== undefined) {
    return legacyFingerprint(subtle, ctx, withoutFormField(body, fieldName), rawContentType);
  }
  return legacyFingerprint(subtle, ctx, body, rawContentType);
}

/** The form-token field name published on this request, if any. */
function publishedFormField(ctx: IRequestContext): string | undefined {
  const value: unknown = ctx.state.get(CSRF_TOKEN_ACCESS_STATE_KEY);
  if (typeof value !== 'object' || value === null) return undefined;
  const access = value as Partial<ICsrfTokenAccess>;
  return typeof access.fieldName === 'string' ? access.fieldName : undefined;
}

/** Hashes the request prelude followed by raw body bytes. */
function legacyFingerprint(
  subtle: SubtleCrypto,
  ctx: IRequestContext,
  body: Uint8Array,
  rawContentType: string | null,
): Promise<string> {
  const contentType = (rawContentType ?? '').toLowerCase();
  return sha256Hex(
    subtle,
    lengthPrefixed([ctx.request.method, ctx.request.path, queryOf(ctx.request.url), contentType]),
    body,
  );
}

/** Fingerprints a multipart form by its ordered fields and files. */
async function multipartFingerprint(
  subtle: SubtleCrypto,
  ctx: IRequestContext,
  rawContentType: string | null,
  fieldName: string | undefined,
): Promise<string> {
  const form = await readRequestForm(ctx, rawContentType);
  const entries = [...form.entries()];
  if (entries.length === 0) {
    return legacyFingerprint(subtle, ctx, await ctx.request.bytes(), rawContentType);
  }
  const entryHashes: string[] = [];
  for (const [name, value] of entries) {
    if (typeof value === 'string') {
      if (fieldName !== undefined && name === fieldName) continue;
      entryHashes.push(await sha256Hex(subtle, lengthPrefixed(['field', name, value])));
    } else {
      entryHashes.push(
        await sha256Hex(
          subtle,
          lengthPrefixed(['file', name, value.filename, value.mimeType]),
          value.data,
        ),
      );
    }
  }
  // The leading marker keeps this format apart from the raw-body one, which
  // starts with the method.
  return deriveHash(subtle, [
    'form-entries',
    ctx.request.method,
    ctx.request.path,
    queryOf(ctx.request.url),
    ...entryHashes,
  ]);
}

const AMPERSAND = 0x26;
const EQUALS = 0x3d;

/** The index of the `&` that ends the pair starting at `start`, or the length. */
function endOfPair(bytes: Uint8Array, start: number): number {
  const index = bytes.indexOf(AMPERSAND, start);
  return index === -1 ? bytes.length : index;
}

/**
 * Copies form bytes without the values: `&a=1&b` becomes `&a=&b=`. A name sent
 * without `=` gets one, which means the same and is much faster to parse in
 * large numbers on Node.
 */
function namesOnly(bytes: Uint8Array): Uint8Array {
  const names = new Uint8Array(bytes.length * 2);
  let length = 0;
  for (let start = 0; start < bytes.length;) {
    const end = endOfPair(bytes, start);
    for (let index = start; index < end && bytes[index] !== EQUALS; index++) {
      names[length++] = bytes[index]!;
    }
    if (end > start) names[length++] = EQUALS;
    if (end < bytes.length) names[length++] = AMPERSAND;
    start = end + 1;
  }
  return names.subarray(0, length);
}

/**
 * Removes every urlencoded pair whose decoded name is `fieldName`, and returns
 * the body itself when there is none. Names are decoded once for the whole
 * body, so many small pairs stay cheap.
 *
 * @param bytes - The raw form body
 * @param fieldName - The decoded field name
 * @returns The remaining pairs, as they were sent
 * @internal
 */
export function withoutFormField(bytes: Uint8Array, fieldName: string): Uint8Array {
  const name = fieldName.toWellFormed();
  const firstEnd = endOfPair(bytes, 0);
  // Only the start of the body may lose a byte order mark or a leading '?'.
  const firstPair = bytes.subarray(0, firstEnd);
  const equals = firstPair.indexOf(EQUALS);
  const first = decoder.decode(equals === -1 ? firstPair : firstPair.subarray(0, equals + 1));
  const dropFirst = new URLSearchParams(first).has(name);
  // The rest starts with '&', or is empty.
  const rest = new URLSearchParams(pairDecoder.decode(namesOnly(bytes.subarray(firstEnd))));
  if (!dropFirst && !rest.has(name)) return bytes;

  // Every pair after the first that is not empty has one entry in `rest`.
  const names = rest.keys();
  const kept = new Uint8Array(bytes.length);
  let length = 0;
  let separate = false;
  for (let start = 0; start <= bytes.length;) {
    const end = endOfPair(bytes, start);
    const drop = start === 0 ? dropFirst : end > start && names.next().value === name;
    if (!drop) {
      if (separate) kept[length++] = AMPERSAND;
      for (let index = start; index < end; index++) kept[length++] = bytes[index]!;
      separate = true;
    }
    start = end + 1;
  }
  return kept.subarray(0, length);
}

/**
 * Fingerprints an ingress work item.
 *
 * For `'payload'`, serialises the queue `{ name, data }` (never `attempts`) or
 * the message payload with {@linkcode canonicalJson} and hashes it. For a
 * function source, re-hashes its result.
 *
 * @param subtle - The runtime's `SubtleCrypto`
 * @param ctx - The work envelope
 * @param source - The resolved fingerprint source
 * @returns 64 lower-case hex characters
 * @throws {CanonicalJsonError} When `'payload'` cannot be canonicalised
 * @throws {TypeError} When a function source answers with anything but text
 */
export async function payloadFingerprint(
  subtle: SubtleCrypto,
  ctx: IngressContext,
  source: IngressIdempotencyFingerprintSource,
): Promise<string> {
  if (typeof source === 'function') {
    return deriveHash(subtle, [answeredText(await source(ctx))]);
  }
  const value = ctx.kind === 'queue' ? queueFields(ctx.payload) : ctx.payload;
  return deriveHash(subtle, [canonicalJson(value)]);
}

/**
 * The raw query substring of `url`: from the first `?` (inclusive) to the end,
 * or `''` when there is none. Never parsed, never re-ordered.
 *
 * @param url - The request URL
 * @returns The raw query fragment, including the `?`
 */
export function queryOf(url: string): string {
  const index = url.indexOf('?');
  return index === -1 ? '' : url.slice(index);
}

/** `{ name, data }` of a queue job payload, or the payload unchanged. */
function queueFields(payload: unknown): unknown {
  if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    return { name: record.name, data: record.data };
  }
  return payload;
}
