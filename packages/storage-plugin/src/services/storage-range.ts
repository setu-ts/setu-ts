/**
 * The `ByteRange` check every `getRange` call passes, and the `416` error
 * for a range an object cannot satisfy.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import type { ByteRange } from '@setu-ts/common';
import { withHttpStatusHint } from '@setu-ts/common';

/**
 * Checks a range: `start` a whole number of at least 0 and `end`, when
 * present, a whole number of at least `start`.
 *
 * @param range - The caller's range, read as unknown
 * @returns The range, unchanged
 * @throws {RangeError} When the shape is not a valid range
 * @since 0.15.0
 */
export function assertByteRange(range: unknown): ByteRange {
  if (typeof range !== 'object' || range === null) {
    throw new RangeError('storage-plugin: a byte range must be an object');
  }
  const { start, end } = range as { start?: unknown; end?: unknown };
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0) {
    throw new RangeError('storage-plugin: a byte range start must be a whole number of at least 0');
  }
  if (end !== undefined && (typeof end !== 'number' || !Number.isSafeInteger(end) || end < start)) {
    throw new RangeError(
      'storage-plugin: a byte range end must be a whole number of at least the start',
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
export function rangeNotSatisfiableError(): Error {
  return withHttpStatusHint(
    new Error('storage-plugin: the requested byte range is not satisfiable'),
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
 * @param range - A range already passed through {@linkcode assertByteRange}
 * @param size - The object's size in bytes
 * @returns The effective inclusive end byte
 * @throws {Error} With a `416` status hint when `start` is at or past `size`
 * @since 0.15.0
 */
export function resolveRangeEnd(range: ByteRange, size: number): number {
  if (range.start >= size) throw rangeNotSatisfiableError();
  return range.end === undefined ? size - 1 : Math.min(range.end, size - 1);
}
