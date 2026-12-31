/**
 * Range request handling for static file serving.
 *
 * @module
 */

import { optionChecks } from '../checks.ts';

const checks = optionChecks('common');

/**
 * Options for range request handling.
 *
 * @since 0.14.0
 */
export type RangeOptions = {
  /** The file size */
  size: number;
  /** The Range header value */
  rangeHeader?: string | undefined;
  /** The If-Range header value */
  ifRange?: string | undefined;
  /** The current ETag */
  etag?: string | undefined;
};

/**
 * Parsed range specification.
 *
 * @since 0.14.0
 */
export type ParsedRange = {
  /** Start byte (inclusive) */
  start: number;
  /** End byte (inclusive) */
  end: number;
};

/**
 * Parses a Range header value into a ParsedRange.
 *
 * Supports single-byte-range forms: `bytes=start-end`, `bytes=start-`, and `bytes=-suffix`.
 * Multi-range headers (containing commas) return null so callers can fall through to a full 200.
 *
 * @param rangeHeader - The Range header value
 * @param size - The total file size
 * @returns The parsed range, or null if invalid or multi-range
 * @since 0.14.0
 */
export function parseRange(rangeHeader: string, size: number): ParsedRange | null {
  const length = checks.required.number('size', size, {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    integer: true,
  });
  // Multi-range headers contain a comma and are ignored per RFC 9110 §7.1.6
  if (rangeHeader.includes(',')) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match) {
    return null;
  }

  const [, startStr, endStr] = match;

  if (startStr === '' && endStr === '') {
    return null;
  }

  if (startStr === '') {
    // Suffix range: bytes=-500
    const suffixLength = parseInt(endStr, 10);
    if (isNaN(suffixLength) || suffixLength === 0) {
      return null;
    }
    // An empty representation cannot satisfy any suffix range; without this the
    // result would be `{ start: 0, end: -1 }` and emit `Content-Range: bytes 0--1/0`.
    if (length === 0) {
      return null;
    }
    const start = Math.max(0, length - suffixLength);
    return { start, end: length - 1 };
  }

  const start = parseInt(startStr, 10);
  if (isNaN(start) || start >= length) {
    return null;
  }

  if (endStr === '') {
    // Open-ended range: bytes=500-
    return { start, end: length - 1 };
  }

  const end = parseInt(endStr, 10);
  if (isNaN(end) || end < start) {
    return null;
  }

  // Clamp explicit end beyond EOF when start is satisfiable
  const clampedEnd = Math.min(end, length - 1);
  return { start, end: clampedEnd };
}

/**
 * Checks whether a Range header is syntactically valid but unsatisfiable
 * (e.g. start >= size). Returns false for multi-range headers (which contain
 * commas) and for malformed headers — callers should fall through to a full
 * 200 response in those cases.
 *
 * @param rangeHeader - The raw Range header value
 * @param size - The file size
 * @returns True if the range is unsatisfiable, false otherwise
 * @since 0.14.0
 */
export function isRangeUnsatisfiable(rangeHeader: string, size: number): boolean {
  // Multi-range headers contain a comma and are ignored (serve 200).
  if (rangeHeader.includes(',')) {
    return false;
  }
  const parsed = parseRange(rangeHeader, size);
  // parseRange returns null for both unsatisfiable AND malformed ranges.
  // We only treat it as unsatisfiable when the header matches the single-range
  // pattern but the offsets are out of bounds.
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match) {
    return false;
  }
  // Neither offset is not a range at all.
  if (match[1] === '' && match[2] === '') return false;
  // An end before the start is an invalid range (RFC 9110 §14.1.1), so it is ignored too.
  if (match[1] !== '' && match[2] !== '' && Number(match[2]) < Number(match[1])) return false;
  return parsed === null;
}

/**
 * Checks if a range request should be honored.
 *
 * `If-Range` per RFC 9110 §13.1.5:
 * - Absent: honour the range.
 * - An entity tag: honour the range only when it is strong and exactly
 *   equals the current ETag, which must be strong too. A weak tag never does.
 * - An HTTP-date: never honoured. A `Last-Modified` date is a strong
 *   validator only when the file cannot have changed twice within that
 *   second, which a file server cannot know, so the full file is sent.
 *
 * @param options - Range options
 * @returns True if the range should be honored
 * @since 0.14.0
 */
export function shouldHonourRange(options: RangeOptions): boolean {
  const { rangeHeader, ifRange, etag } = options;

  if (!rangeHeader) {
    return false;
  }
  if (!ifRange) {
    return true;
  }
  const condition = ifRange.trim();
  return (
    condition.startsWith('"') && etag !== undefined && !etag.startsWith('W/') && condition === etag
  );
}

/**
 * Formats the Content-Range header for a range response.
 *
 * @param range - The parsed range
 * @param size - The total file size
 * @returns The Content-Range header value
 * @since 0.14.0
 */
export function formatContentRange(range: ParsedRange, size: number): string {
  return `bytes ${range.start}-${range.end}/${size}`;
}
