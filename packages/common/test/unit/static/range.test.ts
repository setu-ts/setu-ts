import { describe, expect, it } from 'vitest';
import {
  formatContentRange,
  isRangeUnsatisfiable,
  parseRange,
  shouldHonourRange,
} from '../../../src/static/range.ts';

describe('parseRange', () => {
  it('should parse bytes=0-99', () => {
    const result = parseRange('bytes=0-99', 1000);
    expect(result).toEqual({ start: 0, end: 99 });
  });

  it('should parse bytes=500-', () => {
    const result = parseRange('bytes=500-', 1000);
    expect(result).toEqual({ start: 500, end: 999 });
  });

  it('should parse bytes=-500', () => {
    const result = parseRange('bytes=-500', 1000);
    expect(result).toEqual({ start: 500, end: 999 });
  });

  it('should return null for invalid range', () => {
    const result = parseRange('bytes=2000-3000', 1000);
    expect(result).toBeNull();
  });

  it('should return null for empty range', () => {
    const result = parseRange('bytes=-', 1000);
    expect(result).toBeNull();
  });

  it('should return null for suffix range of zero', () => {
    const result = parseRange('bytes=-0', 1000);
    expect(result).toBeNull();
  });

  it('should return null for non-numeric start', () => {
    const result = parseRange('bytes=abc-', 1000);
    expect(result).toBeNull();
  });

  it('should return null for non-numeric end', () => {
    const result = parseRange('bytes=0-abc', 1000);
    expect(result).toBeNull();
  });

  it('should return null when end is less than start', () => {
    const result = parseRange('bytes=500-100', 1000);
    expect(result).toBeNull();
  });

  it('should clamp end beyond EOF when start is satisfiable', () => {
    const result = parseRange('bytes=0-2000', 1000);
    expect(result).toEqual({ start: 0, end: 999 });
  });

  it('should return null when start equals size', () => {
    const result = parseRange('bytes=1000-2000', 1000);
    expect(result).toBeNull();
  });
});

describe('shouldHonourRange', () => {
  it('should return true when range is present', () => {
    const result = shouldHonourRange({
      size: 1000,
      rangeHeader: 'bytes=0-99',
    });
    expect(result).toBe(true);
  });

  it('should return false when range is absent', () => {
    const result = shouldHonourRange({
      size: 1000,
    });
    expect(result).toBe(false);
  });

  it('should return false when If-Range does not match ETag', () => {
    const result = shouldHonourRange({
      size: 1000,
      rangeHeader: 'bytes=0-99',
      ifRange: 'W/"different"',
      etag: 'W/"100"',
    });
    expect(result).toBe(false);
  });

  it('should return true when If-Range matches ETag (strong)', () => {
    const result = shouldHonourRange({
      size: 1000,
      rangeHeader: 'bytes=0-99',
      ifRange: '"100"',
      etag: '"100"',
    });
    expect(result).toBe(true);
  });

  it('should return true when If-Range is absent', () => {
    const result = shouldHonourRange({
      size: 1000,
      rangeHeader: 'bytes=0-99',
    });
    expect(result).toBe(true);
  });

  it('should ignore the Range when If-Range is sent but there is no validator', () => {
    // RFC 9110 §13.1.5: nothing can match, so the condition is false.
    const result = shouldHonourRange({
      size: 1000,
      rangeHeader: 'bytes=0-99',
      ifRange: '"anything"',
    });
    expect(result).toBe(false);
    // Without If-Range the Range is still honoured.
    expect(shouldHonourRange({ size: 1000, rangeHeader: 'bytes=0-99' })).toBe(true);
  });

  it('should reject weak If-Range tags (RFC 7233)', () => {
    const result = shouldHonourRange({
      size: 1000,
      rangeHeader: 'bytes=0-99',
      ifRange: 'W/"100"',
      etag: 'W/"100"',
    });
    // Weak tag in If-Range must NOT authorize partial content
    expect(result).toBe(false);
  });

  it('should refuse a strong If-Range tag against a weak ETag (strong comparison)', () => {
    const result = shouldHonourRange({
      size: 1000,
      rangeHeader: 'bytes=0-99',
      ifRange: '"100"',
      etag: 'W/"100"',
    });
    expect(result).toBe(false);
  });

  it('should never honour an If-Range date', () => {
    const base = { size: 1000, rangeHeader: 'bytes=0-99', etag: '"100"' };
    expect(shouldHonourRange({ ...base, ifRange: 'Thu, 01 Jan 2026 00:00:00 GMT' })).toBe(false);
    expect(shouldHonourRange({ ...base, ifRange: '2026-01-01T00:00:00.000Z' })).toBe(false);
  });
});

describe('formatContentRange', () => {
  it('should format range correctly', () => {
    const result = formatContentRange({ start: 0, end: 99 }, 1000);
    expect(result).toBe('bytes 0-99/1000');
  });

  it('should format open-ended range correctly', () => {
    const result = formatContentRange({ start: 500, end: 999 }, 1000);
    expect(result).toBe('bytes 500-999/1000');
  });

  it('should format suffix range correctly', () => {
    const result = formatContentRange({ start: 500, end: 999 }, 1000);
    expect(result).toBe('bytes 500-999/1000');
  });
});

describe('parseRange — multi-range', () => {
  it('should return null for multi-range (comma)', () => {
    const result = parseRange('bytes=0-99, 100-199', 1000);
    expect(result).toBeNull();
  });
});

describe('isRangeUnsatisfiable', () => {
  it('should return false for multi-range (comma)', () => {
    const result = isRangeUnsatisfiable('bytes=0-99, 100-199', 1000);
    expect(result).toBe(false);
  });

  it('should return true for start beyond size', () => {
    const result = isRangeUnsatisfiable('bytes=2000-3000', 1000);
    expect(result).toBe(true);
  });

  it('should return false for valid range', () => {
    const result = isRangeUnsatisfiable('bytes=0-99', 1000);
    expect(result).toBe(false);
  });

  it('should return false for an end before the start, which is not a range', () => {
    expect(isRangeUnsatisfiable('bytes=5-2', 1000)).toBe(false);
    expect(isRangeUnsatisfiable('bytes=2000-5', 1000)).toBe(false);
    expect(isRangeUnsatisfiable('bytes=2000-1500', 1000)).toBe(false);
  });

  it('should return false for malformed header', () => {
    const result = isRangeUnsatisfiable('invalid', 1000);
    expect(result).toBe(false);
  });

  it('should return false for a range without offsets (bytes=-)', () => {
    const result = isRangeUnsatisfiable('bytes=-', 1000);
    expect(result).toBe(false);
  });

  it('should return true for suffix range of zero', () => {
    const result = isRangeUnsatisfiable('bytes=-0', 1000);
    expect(result).toBe(true);
  });
});

describe('review regression — suffix range on an empty representation', () => {
  it('is unsatisfiable rather than producing a negative end offset', () => {
    // Without the fix this is `{ start: 0, end: -1 }`, which renders as
    // `Content-Range: bytes 0--1/0`.
    expect(parseRange('bytes=-500', 0)).toBe(null);
  });

  it('still resolves a suffix range against a non-empty file', () => {
    expect(parseRange('bytes=-2', 10)).toEqual({ start: 8, end: 9 });
  });
});

it.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  'refuses an invalid file size %s when parsing ranges',
  (size) => {
    expect(() => parseRange('bytes=0-', size)).toThrow(RangeError);
  },
);
