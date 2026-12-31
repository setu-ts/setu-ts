/**
 * Conditional request handling (ETag, If-None-Match, If-Modified-Since).
 *
 * @module
 */

import type { StatResult } from '../runtime.ts';

import { optionChecks } from '../checks.ts';

const checks = optionChecks('common');

/**
 * Options for conditional request handling.
 *
 * @since 0.14.0
 */
export type ConditionalOptions = {
  /** Whether to generate ETags (default: true) */
  etag?: boolean | undefined;
  /** The stat result for the file */
  stat: StatResult;
  /** The If-None-Match header value */
  ifNoneMatch?: string | undefined;
  /** The If-Modified-Since header value */
  ifModifiedSince?: string | undefined;
};

/**
 * Computes the ETag for a file based on its stat result.
 *
 * **Strong when the runtime reports `mtime`**, weak otherwise. A resumed
 * download is honoured only against a strong tag (RFC 9110 §13.1.5).
 * `sendStaticFile` sends no ETag at all without an `mtime`, so the weak form
 * reaches only a direct caller. `size` + `mtime` is exactly what nginx and Apache emit as a STRONG
 * validator for static files, on the reasoning that writing different bytes to
 * a file moves its mtime; our `mtime` is millisecond-precision, so the
 * validator is finer-grained than either.
 *
 * With no `mtime` the tag degrades to size alone, which cannot prove
 * byte-equality, so it stays weak. `sendStaticFile` sends no validator at all
 * in that case.
 *
 * @param stat - The file stat result
 * @returns The ETag string — strong (`"…"`) with an mtime, weak (`W/"…"`) without
 * @since 0.14.0
 */
export function computeETag(stat: StatResult): string {
  if (stat.mtime) {
    const mtimeMs = stat.mtime.getTime();
    return `"${stat.size}-${mtimeMs}"`;
  }
  return `W/"${stat.size}"`;
}

/** Splits an entity-tag list on commas that sit outside quotes. */
function listedTags(value: string): readonly string[] {
  // An entity tag may contain a comma, so split only outside its quotes.
  return value.match(/(?:"[^"]*"|[^,"])+/g) ?? [];
}

/**
 * Whether an `If-None-Match` value names an entity tag, by the weak comparison (RFC 9110 §13.1.2):
 * `W/"a"` and `"a"` match. `*` matches every tag.
 *
 * @param ifNoneMatch - The request header value
 * @param etag - The entity tag of the current response
 * @returns `true` when the client already has this response
 * @example
 * ```typescript
 * ifNoneMatchMatches('"a", W/"b,c"', '"b,c"'); // true
 * ```
 * @since 0.15.0
 */
export function ifNoneMatchMatches(ifNoneMatch: string, etag: string): boolean {
  if (ifNoneMatch.trim() === '*') return true;
  const strong = (tag: string): string => (tag.startsWith('W/"') ? tag.slice(2) : tag);
  const wanted = strong(etag);
  return listedTags(ifNoneMatch).some((tag) => strong(tag.trim()) === wanted);
}

/**
 * Whether an `If-Match` precondition fails against a file's tag (RFC 9110
 * §13.1.1). Only `*` and the file's STRONG tag satisfy it: a weak tag listed
 * in the header never matches, and a file whose tag is weak — a stat without
 * an `mtime` — matches nothing, so any list, and any tag at all, answers 412.
 *
 * @param ifMatch - The request header value
 * @param etag - The entity tag of the current representation
 * @returns `true` when the precondition fails and the request must be refused with 412
 * @example
 * ```typescript
 * ifMatchFails('"a", W/"b"', '"b"'); // true — the only match offered is weak
 * ifMatchFails('*', '"b"'); // false — the file exists
 * ```
 * @since 0.15.0
 */
export function ifMatchFails(ifMatch: string, etag: string): boolean {
  if (ifMatch.trim() === '*') return false;
  // A weak comparison could pair `W/"a"` with `"a"`, but If-Match guards a
  // byte-identical body, so only the strong comparison applies here — and a
  // weak file tag is never a strong validator for anything.
  if (etag.startsWith('W/')) return true;
  return !listedTags(ifMatch).some((tag) => !tag.trim().startsWith('W/') && tag.trim() === etag);
}

/**
 * Whether an `If-Unmodified-Since` precondition fails (RFC 9110 §13.1.4): the
 * file's modification time, at whole-second precision, is NEWER than the date
 * the request names. A value that is not an HTTP-date is ignored, as is a file
 * without an `mtime` — neither proves the file changed.
 *
 * @param ifUnmodifiedSince - The request header value
 * @param mtime - The file's modification time, when the stat reported one
 * @returns `true` when the precondition fails and the request must be refused with 412
 * @since 0.15.0
 */
export function ifUnmodifiedSinceFails(
  ifUnmodifiedSince: string,
  mtime: Date | undefined,
): boolean {
  if (mtime === undefined) return false;
  const sinceMs = parseHttpDate(ifUnmodifiedSince);
  if (sinceMs === undefined) return false;
  // Compare at whole-second precision (RFC 9110 §5.6.7 has no fractions).
  return Math.floor(mtime.getTime() / 1000) > Math.floor(sinceMs / 1000);
}

/**
 * Checks if a conditional request should result in a 304 Not Modified.
 *
 * If-None-Match takes precedence over If-Modified-Since per RFC 9110 §13.1.3.
 * If-Modified-Since is evaluated independently when ETag generation is disabled
 * and only when If-None-Match is absent.
 *
 * @param options - Conditional request options
 * @returns True if the response should be 304
 * @since 0.14.0
 */
export function shouldReturn304(options: ConditionalOptions): boolean {
  const { stat, ifNoneMatch, ifModifiedSince } = options;
  const etag = checks.boolean('etag', options.etag) ?? true;

  // If-None-Match takes precedence over If-Modified-Since (RFC 9110 §13.1.3)
  if (etag && ifNoneMatch) {
    return ifNoneMatchMatches(ifNoneMatch, computeETag(stat));
  }

  // Reached only when If-None-Match is absent or ETags are disabled, so this
  // one block covers both cases — an earlier `!etag`-guarded copy was
  // byte-identical to this one and unreachable in any state this does not
  // already handle.
  if (ifModifiedSince && stat.mtime) {
    // RFC 9110 §13.1.3: a value that is not a valid HTTP-date is ignored.
    const sinceMs = parseHttpDate(ifModifiedSince);
    if (sinceMs === undefined) return false;
    // Compare at whole-second precision (RFC 9110 §5.6.7 has no fractions)
    const mtimeSeconds = Math.floor(stat.mtime.getTime() / 1000);
    return mtimeSeconds <= Math.floor(sinceMs / 1000);
  }

  return false;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** IMF-fixdate: `Sun, 06 Nov 1994 08:49:37 GMT`. */
const IMF_FIXDATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
/** Obsolete RFC 850 date: `Sunday, 06-Nov-94 08:49:37 GMT`. */
const RFC850_DATE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
/** Obsolete asctime date: `Sun Nov  6 08:49:37 1994`. */
const ASCTIME_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/**
 * Parses an HTTP-date (RFC 9110 §5.6.7) into epoch milliseconds: the preferred
 * IMF-fixdate and the two obsolete forms a recipient must also accept. Anything
 * else, an ISO 8601 string included, and any out-of-range field, is `undefined`.
 * A two-digit RFC 850 year below 70 is read as 20yy, otherwise as 19yy: a fixed
 * cutoff, not RFC 9110's rolling fifty-year rule, which would need the wall clock
 * this package does not read; the form is obsolete, and clients send IMF-fixdate.
 *
 * @param value - The header value
 * @returns Epoch milliseconds, or `undefined` when it is not an HTTP-date
 */
export function parseHttpDate(value: string): number | undefined {
  let day: string, month: string, year: number, hh: string, mm: string, ss: string;
  const imf = IMF_FIXDATE.exec(value);
  const rfc850 = imf === null ? RFC850_DATE.exec(value) : null;
  const asctime = imf === null && rfc850 === null ? ASCTIME_DATE.exec(value) : null;
  if (imf !== null) {
    [, day, month, , hh, mm, ss] = imf;
    year = Number(imf[3]);
  } else if (rfc850 !== null) {
    [, day, month, , hh, mm, ss] = rfc850;
    const yy = Number(rfc850[3]);
    year = yy < 70 ? 2000 + yy : 1900 + yy;
  } else if (asctime !== null) {
    [, month, day, hh, mm, ss] = asctime;
    year = Number(asctime[6]);
  } else {
    return undefined;
  }
  const monthIndex = MONTHS.indexOf(month);
  const d = Number(day.trim());
  const ms = Date.UTC(year, monthIndex, d, Number(hh), Number(mm), Number(ss));
  const parsed = new Date(ms);
  // Refuse a field Date.UTC would roll over (Feb 30, hour 24, second 60), a year below 100 (which
  // Date.UTC maps to 19yy) and an unknown month.
  if (
    monthIndex < 0 ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCDate() !== d ||
    parsed.getUTCMonth() !== monthIndex ||
    parsed.getUTCHours() !== Number(hh) ||
    parsed.getUTCMinutes() !== Number(mm) ||
    parsed.getUTCSeconds() !== Number(ss)
  ) {
    return undefined;
  }
  return ms;
}

/**
 * Formats a Date as an HTTP-date string (RFC 7231).
 *
 * @param date - The date to format
 * @returns The HTTP-date string
 * @since 0.14.0
 */
export function formatHttpDate(date: Date): string {
  return date.toUTCString();
}
