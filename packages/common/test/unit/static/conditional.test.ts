import { describe, expect, it } from 'vitest';
import {
  computeETag,
  formatHttpDate,
  ifMatchFails,
  ifNoneMatchMatches,
  ifUnmodifiedSinceFails,
  shouldReturn304,
} from '../../../src/static/conditional.ts';

describe('computeETag', () => {
  it('is STRONG and includes mtime when present', () => {
    const mtime = new Date('2024-01-01T00:00:00.000Z');
    const etag = computeETag({ isFile: true, isDirectory: false, size: 100, mtime });
    // Strong, i.e. no `W/` prefix — a weak validator makes the server ignore
    // If-Range, which restarts every resumed download from byte zero.
    expect(etag).toBe('"100-1704067200000"');
    expect(etag.startsWith('W/')).toBe(false);
  });

  it('degrades to a WEAK size-only validator when mtime is absent', () => {
    const etag = computeETag({ isFile: true, isDirectory: false, size: 100 });
    // Size alone cannot prove byte-equality, so this one must stay weak.
    expect(etag).toBe('W/"100"');
  });
});

describe('shouldReturn304', () => {
  const stat = {
    isFile: true,
    isDirectory: false,
    size: 100,
    mtime: new Date('2024-01-01T00:00:00.000Z'),
  };

  it('should return true when ETag matches', () => {
    const result = shouldReturn304({
      stat,
      ifNoneMatch: 'W/"100-1704067200000"',
    });
    expect(result).toBe(true);
  });

  it('should return false when ETag does not match', () => {
    const result = shouldReturn304({
      stat,
      ifNoneMatch: 'W/"different"',
    });
    expect(result).toBe(false);
  });

  it('should return true for wildcard If-None-Match', () => {
    const result = shouldReturn304({
      stat,
      ifNoneMatch: '*',
    });
    expect(result).toBe(true);
  });

  it('should prefer If-None-Match over If-Modified-Since', () => {
    const result = shouldReturn304({
      stat,
      ifNoneMatch: 'W/"100-1704067200000"',
      ifModifiedSince: 'Sun, 01 Jan 2023 00:00:00 GMT',
    });
    expect(result).toBe(true);
  });

  it('should return true when If-Modified-Since is after mtime', () => {
    const result = shouldReturn304({
      stat,
      ifModifiedSince: 'Sat, 01 Jun 2024 00:00:00 GMT',
    });
    expect(result).toBe(true);
  });

  it('should return false when If-Modified-Since is before mtime', () => {
    const result = shouldReturn304({
      stat,
      ifModifiedSince: 'Sun, 01 Jan 2023 00:00:00 GMT',
    });
    expect(result).toBe(false);
  });

  it('should return false when etag is disabled and If-None-Match is present', () => {
    const result = shouldReturn304({
      stat,
      etag: false,
      ifNoneMatch: 'W/"100-1704067200000"',
    });
    expect(result).toBe(false);
  });

  it('should evaluate If-Modified-Since independently when etag is disabled', () => {
    const result = shouldReturn304({
      stat,
      etag: false,
      ifModifiedSince: 'Sat, 01 Jun 2024 00:00:00 GMT',
    });
    expect(result).toBe(true);
  });

  it('should use weak comparison for If-None-Match', () => {
    // Strong tag should match weak tag
    const result = shouldReturn304({
      stat,
      ifNoneMatch: '"100-1704067200000"',
    });
    expect(result).toBe(true);
  });

  it('should compare at whole-second precision', () => {
    const statWithMs = {
      isFile: true,
      isDirectory: false,
      size: 100,
      mtime: new Date('2024-01-01T00:00:00.999Z'),
    };
    // The .999 should be truncated to whole seconds for comparison
    const result = shouldReturn304({
      stat: statWithMs,
      ifModifiedSince: 'Mon, 01 Jan 2024 00:00:01 GMT',
    });
    expect(result).toBe(true);
  });
});

describe('shouldReturn304: If-Modified-Since accepts only an HTTP-date (RFC 9110 §5.6.7, §13.1.3)', () => {
  const stat = {
    isFile: true,
    isDirectory: false,
    size: 100,
    mtime: new Date('1994-11-06T08:49:37.000Z'),
  };
  const notModified = (ifModifiedSince: string): boolean =>
    shouldReturn304({ etag: false, stat, ifModifiedSince });

  it('honours the IMF-fixdate and both obsolete forms of the same instant', () => {
    for (const value of [
      'Sun, 06 Nov 1994 08:49:37 GMT',
      'Sunday, 06-Nov-94 08:49:37 GMT',
      'Sun Nov  6 08:49:37 1994',
    ]) {
      expect(notModified(value), value).toBe(true);
    }
    // One second earlier is older than the file in every form.
    for (const value of [
      'Sun, 06 Nov 1994 08:49:36 GMT',
      'Sunday, 06-Nov-94 08:49:36 GMT',
      'Sun Nov  6 08:49:36 1994',
    ]) {
      expect(notModified(value), value).toBe(false);
    }
  });

  it('reads a two-digit RFC 850 year below 70 as 20yy', () => {
    expect(notModified('Monday, 01-Jan-35 00:00:00 GMT')).toBe(true);
  });

  it('ignores anything that is not an HTTP-date, even when Date would parse it', () => {
    for (const value of [
      '2026-11-01T00:00:00Z',
      '2026-11-01',
      'Sun, 06 Nov 2094 08:49:37 UTC',
      'Sun, 6 Nov 2094 08:49:37 GMT',
      'Sun, 30 Feb 2094 08:49:37 GMT',
      'Sun, 06 Foo 2094 08:49:37 GMT',
      'Sun, 06 Nov 2094 24:00:00 GMT',
      'Sun, 06 Nov 2094 08:49:60 GMT',
      'Sun Nov 31 08:49:37 2094',
      'Thu, 01 Jan 0099 00:00:00 GMT',
      'garbage',
    ]) {
      expect(notModified(value), value).toBe(false);
    }
  });
});

describe('formatHttpDate', () => {
  it('formats a Date as an RFC 7231 HTTP-date string', () => {
    // The exact string `Date.toUTCString()` produces for this instant —
    // verified against the host runtime before finalizing the assertion.
    expect(formatHttpDate(new Date('2024-01-01T00:00:00.000Z'))).toBe(
      'Mon, 01 Jan 2024 00:00:00 GMT',
    );
  });
});

it('requires a boolean etag switch', () => {
  expect(() =>
    shouldReturn304({
      etag: 'false' as unknown as boolean,
      stat: { size: 1, isFile: true, isDirectory: false },
      ifNoneMatch: '*',
    }),
  ).toThrow(/'etag'.*boolean/);
});

describe('ifNoneMatchMatches', () => {
  it.each([
    ['"a"', '"a"', true],
    ['W/"a"', '"a"', true],
    ['"a"', 'W/"a"', true],
    ['"b", W/"a"', '"a"', true],
    ['*', '"a"', true],
    [' * ', 'W/"a"', true],
    ['"a,b"', '"a,b"', true],
    ['"x", W/"a,b" , "c"', '"a,b"', true],
    ['"a,b"', '"a"', false],
    ['"a,b"', '"b"', false],
    ['w/"a"', '"a"', false],
    ['a', '"a"', false],
    ['"a', '"a"', false],
    ['x"a"', '"a"', false],
    ['"*"', '"a"', false],
    ['', '"a"', false],
    [',,', '"a"', false],
  ])('%s against %s: %s', (header, etag, expected) => {
    expect(ifNoneMatchMatches(header, etag)).toBe(expected);
  });
});

describe('ifMatchFails (RFC 9110 §13.1.1 — strong comparison only)', () => {
  it.each([
    // `*` matches any existing representation, even a weak file tag.
    ['*', '"b"', false],
    ['*', 'W/"b"', false],
    [' * ', '"b"', false],
    // A listed strong tag equal to the file's strong tag satisfies it.
    ['"b"', '"b"', false],
    ['"a", "b"', '"b"', false],
    [' "b" ', '"b"', false],
    ['"b,c"', '"b,c"', false],
    ['"x", "b,c"', '"b,c"', false],
    // A weak tag in the header never matches, even against the same opaque tag.
    ['W/"b"', '"b"', true],
    ['"a", W/"b"', '"b"', true],
    // No listed tag equals the file tag.
    ['"a"', '"b"', true],
    ['', '"b"', true],
    [',,', '"b"', true],
    // A weak FILE tag is never a strong validator, so any list fails.
    ['"b"', 'W/"b"', true],
    ['W/"b"', 'W/"b"', true],
  ])('%s against %s fails: %s', (header, etag, expected) => {
    expect(ifMatchFails(header, etag)).toBe(expected);
  });
});

describe('ifUnmodifiedSinceFails (RFC 9110 §13.1.2)', () => {
  const mtime = new Date('2024-01-01T00:00:00.000Z');

  it('fails when the file is newer than the named date', () => {
    expect(ifUnmodifiedSinceFails('Sun, 31 Dec 2023 23:59:59 GMT', mtime)).toBe(true);
  });

  it('passes when the file is the same age or older', () => {
    expect(ifUnmodifiedSinceFails('Mon, 01 Jan 2024 00:00:00 GMT', mtime)).toBe(false);
    expect(ifUnmodifiedSinceFails('Mon, 01 Jan 2024 00:00:01 GMT', mtime)).toBe(false);
  });

  it('compares at whole-second precision', () => {
    const withMs = new Date('2024-01-01T00:00:00.999Z');
    // The .999 truncates to the same second as the named date: not newer.
    expect(ifUnmodifiedSinceFails('Mon, 01 Jan 2024 00:00:00 GMT', withMs)).toBe(false);
    expect(ifUnmodifiedSinceFails('Sun, 31 Dec 2023 23:59:59 GMT', withMs)).toBe(true);
  });

  it('ignores a value that is not an HTTP-date', () => {
    for (const value of ['2024-01-01T00:00:00Z', '2024-01-01', 'garbage', '']) {
      expect(ifUnmodifiedSinceFails(value, mtime), value).toBe(false);
    }
  });

  it('passes when the file reports no mtime', () => {
    expect(ifUnmodifiedSinceFails('Sun, 31 Dec 2023 23:59:59 GMT', undefined)).toBe(false);
  });
});
