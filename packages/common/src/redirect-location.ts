/**
 * The one encoding rule for a redirect's `Location` value, shared by the kernel's response builder
 * and the testing package's mock response so both send the same header.
 *
 * @module
 */

/** An ASCII character a `Location` value keeps as written (`%` is handled separately). */
const KEPT = /[\x21\x23\x24\x26-\x3B\x3D\x3F-\x5F\x61-\x7A\x7C\x7E]/;
/** Two hex digits, the tail of a valid escape. */
const HEX_PAIR = /^[0-9A-Fa-f]{2}$/;
/** The UTF-8 escape of U+FFFD, written for each lone surrogate. */
const REPLACEMENT = '%EF%BF%BD';

/**
 * Percent-encodes a redirect target so it can always be sent as a header value. Tabs, line breaks
 * and spaces at either end are dropped first, as `Headers` drops them, so `' /x '` sends `/x`.
 * Then valid `%XX` escapes and URL punctuation are kept, a lone surrogate becomes U+FFFD, and
 * spaces, control characters, non-ASCII text and a `%` that starts no escape are UTF-8
 * percent-encoded. A URL that is already encoded comes back unchanged. Where the target points is
 * not checked.
 *
 * @param target - The redirect target as the handler supplied it
 * @returns The encoded target
 * @example
 * ```typescript
 * encodeRedirectLocation('/中?q=a b'); // '/%E4%B8%AD?q=a%20b'
 * ```
 * @since 0.14.0
 */
export function encodeRedirectLocation(target: string): string {
  const url = trimHttpWhitespace(target);
  let out = '';
  for (let i = 0; i < url.length; i++) {
    const char = url[i]!;
    const code = url.charCodeAt(i);
    if (char === '%') {
      // A `%` is kept only when it starts a valid escape; the two hex digits
      // after it are kept characters, so the escape passes through whole.
      out += HEX_PAIR.test(url.slice(i + 1, i + 3)) ? '%' : '%25';
    } else if (code < 0x80 && KEPT.test(char)) {
      out += char;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = url.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += encodeURIComponent(url.slice(i, i + 2));
        i++;
      } else {
        out += REPLACEMENT;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += REPLACEMENT;
    } else {
      out += encodeURIComponent(char);
    }
  }
  return out;
}

/**
 * Drops HTTP whitespace (tab, LF, CR, space) at either end, as `Headers` does. An index scan, not a
 * trim regex: `/^\s+|\s+$/g` retries at every position of an interior run and is quadratic.
 *
 * @param value - The target as supplied
 * @returns The target without edge whitespace
 */
function trimHttpWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isHttpWhitespace(value.charCodeAt(start))) start++;
  while (end > start && isHttpWhitespace(value.charCodeAt(end - 1))) end--;
  return value.slice(start, end);
}

/**
 * @param code - A UTF-16 code unit
 * @returns Whether it is tab, LF, CR or space
 */
function isHttpWhitespace(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0d || code === 0x20;
}
