/**
 * The limits every adapter honours, chosen as the tightest backend's so a
 * call behaves the same everywhere (plan §3.2, §3.5, §3.6, §3.10).
 *
 * @module
 */
import { describeValueKind } from '@setu-ts/common';

/** Largest declared vector length; an adapter may support fewer. */
export const MAX_DIMENSIONS = 4096;
/** Filterable fields per collection (Vectorize allows 10 metadata indexes). */
export const MAX_FILTERABLE_FIELDS = 10;
/** Stored fields per collection. @since 0.15.0 */
export const MAX_STORED_FIELDS = 20;
/** Matches per query (Vectorize's limit when metadata is returned). */
export const MAX_TOP_K = 50;
/** Records per `upsert` or backend write slice (pgvector's bind-parameter budget). */
export const MAX_RECORDS_PER_CALL = 500;
/** Records in one whole-source replacement. @since 0.13.0 */
export const MAX_RECORDS_PER_REPLACE = 5_000;
/** Ids per `delete`. */
export const MAX_IDS_PER_CALL = 1000;
/** UTF-8 bytes in a scope (Vectorize's namespace limit). */
export const MAX_SCOPE_BYTES = 64;
/** UTF-8 bytes in a record or source id. */
export const MAX_ID_BYTES = 256;
/** UTF-8 bytes in a record's content (inside Vectorize's 10 KiB metadata cap). */
export const MAX_CONTENT_BYTES = 8192;
/**
 * The largest finite float32. pgvector, Qdrant and Vectorize store float32, so a
 * larger component would become infinite in the backend.
 */
export const MAX_FLOAT32 = 3.4028234663852886e38;
/** UTF-8 bytes in a string metadata or filter value (Vectorize indexes only the first 64). */
export const MAX_STRING_VALUE_BYTES = 64;
/** UTF-8 bytes in a string value of a stored metadata field. @since 0.15.0 */
export const MAX_STORED_STRING_BYTES = 2048;
/**
 * Allowance of a `minScore` comparison: a computed cosine similarity is rounded, so an identical
 * vector can score a little under 1.
 */
export const SCORE_ROUNDING = 1e-6;
/** Values in one `in` clause. */
export const MAX_IN_VALUES = 100;
/** Nesting depth of `and` clauses. */
export const MAX_FILTER_DEPTH = 4;
/** Clauses in one filter, counting every node. */
export const MAX_FILTER_CLAUSES = 32;

const encoder = new TextEncoder();

/**
 * The UTF-8 byte length of a string.
 *
 * @param value - The string
 * @returns Its encoded length
 */
export function utf8Bytes(value: string): number {
  return encoder.encode(value).length;
}

/**
 * Whether a value is a non-empty, well-formed string of at most `max` UTF-8 bytes.
 *
 * @param value - The value to check
 * @param max - The byte limit
 * @returns True when it qualifies
 */
export function isBoundedString(value: unknown, max: number): value is string {
  // A string is never fewer UTF-8 bytes than UTF-16 code units, so an
  // over-long one is refused before it is encoded.
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    value.isWellFormed() &&
    utf8Bytes(value) <= max
  );
}

/** Code units of a caller-supplied name quoted in a refusal (the log carries the message). */
const MAX_SHOWN_NAME = 64;

/**
 * A caller-supplied name as a refusal may quote it: a string cut to 64 code
 * units and made well-formed, or `<type>` for anything else, so a hostile
 * value can neither flood the log nor throw from its own `toString`.
 *
 * @param value - The caller's field name, operator, key or collection
 * @returns Text safe to interpolate into an error message
 */
export function shownName(value: unknown): string {
  if (typeof value !== 'string') return `<${value === null ? 'null' : typeof value}>`;
  const cut = value.length > MAX_SHOWN_NAME ? `${value.slice(0, MAX_SHOWN_NAME)}…` : value;
  return cut.toWellFormed();
}

/**
 * Whether a value is a string containing U+0000.
 *
 * @param value - The value to check
 * @returns True when it is a string containing U+0000
 */
export function hasNul(value: unknown): value is string {
  return typeof value === 'string' && value.includes('\u0000');
}

/**
 * A string with every U+0000 removed.
 *
 * @param value - The string
 * @returns The string without U+0000 characters
 */
export function stripNul(value: string): string {
  return value.split('\u0000').join('');
}

/** Names what was received where a list was expected: a list shows its length. */
export function listKind(value: unknown): string {
  return Array.isArray(value) ? `a list of ${value.length}` : describeValueKind(value);
}

/**
 * Copies a list of at most `max` entries, or returns `undefined` for anything
 * else. The length is read once and entries by index, so the copy holds what
 * was counted, whatever iterator the list has.
 */
export function readList(value: unknown, max: number): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const { length } = value;
  if (length > max) return undefined;
  const copy: unknown[] = [];
  for (let index = 0; index < length; index += 1) copy.push(value[index]);
  return copy;
}
