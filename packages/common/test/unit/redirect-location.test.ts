import { describe, expect, it } from 'vitest';
import { encodeRedirectLocation } from '@setu-ts/common';

describe('encodeRedirectLocation', () => {
  it.each([
    ['/next\r\nx-injected: 1', '/next%0D%0Ax-injected:%201'],
    ['/中', '/%E4%B8%AD'],
    ['/%E4%B8%AD', '/%E4%B8%AD'],
    ['/a%zz', '/a%25zz'],
    ['/a%4', '/a%254'],
    ['/a%', '/a%25'],
    ['https://x.test/p?q=a b#h', 'https://x.test/p?q=a%20b#h'],
    ['/\ud800x', '/%EF%BF%BDx'],
    ['/\udc00', '/%EF%BF%BD'],
    ['/ok?a=1&b=[2]|~!', '/ok?a=1&b=[2]|~!'],
    ['/é', '/%C3%A9'],
    ['/q"<>`{}', '/q%22%3C%3E%60%7B%7D'],
    ['/\ud800\ud800', '/%EF%BF%BD%EF%BF%BD'],
    ['\udc00\udc00', '%EF%BF%BD%EF%BF%BD'],
    ['a\ud800\ud800b', 'a%EF%BF%BD%EF%BF%BDb'],
    ['/\udc00\ud800', '/%EF%BF%BD%EF%BF%BD'],
    ['/\ud83d\ude00', '/%F0%9F%98%80'],
    ['%%41', '%25%41'],
    ['%4%41', '%254%41'],
    ['/a%2', '/a%252'],
    ['/a%2f', '/a%2f'],
    [' /x ', '/x'],
    ['\t/x\r\n', '/x'],
    [' /a b ', '/a%20b'],
    ['/x%20', '/x%20'],
    ['   ', ''],
  ])('encodes %j as %j', (url, expected) => {
    expect(encodeRedirectLocation(url)).toBe(expected);
    // Encoding is idempotent, and the result is always a legal header value.
    expect(encodeRedirectLocation(expected)).toBe(expected);
    expect(() => new Headers({ location: expected })).not.toThrow();
  });

  it('accepts any string, returns a legal header value and is idempotent', () => {
    // Deterministic pseudo-random strings over every UTF-16 code unit class:
    // ASCII, `%` with hex digits, Latin-1, BMP text and both surrogate halves.
    const alphabet = [
      '%',
      'A',
      'f',
      '9',
      ' ',
      '\r',
      '\n',
      '/',
      '\u00e9',
      '\u4e2d',
      '\ud800',
      '\udc00',
      '"',
    ];
    let seed = 7;
    const next = (): number => {
      seed = (seed * 48271) % 2147483647;
      return seed;
    };
    for (let round = 0; round < 2000; round++) {
      let url = '';
      for (let i = next() % 12; i > 0; i--) url += alphabet[next() % alphabet.length];
      const encoded = encodeRedirectLocation(url);
      expect(() => new Headers({ location: encoded })).not.toThrow();
      expect(/^[\x21-\x7e]*$/.test(encoded)).toBe(true);
      expect(encodeRedirectLocation(encoded)).toBe(encoded);
    }
  });

  it('trims and encodes a long interior whitespace run in linear time', () => {
    // A trim regex retries at every position of an interior run, which is
    // quadratic: 80,000 spaces took seconds. The index scan does not.
    const url = `/${' '.repeat(200_000)}x `;
    const started = performance.now();
    const encoded = encodeRedirectLocation(url);

    expect(encoded).toBe(`/${'%20'.repeat(200_000)}x`);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('accepts a target of millions of characters without overflowing the stack', () => {
    // An anchored whole-string regex overflowed V8's backtrack stack at about
    // 8 Mi kept characters, so "any string is accepted" was false there.
    const url = `/${'a'.repeat(9 * 1024 * 1024)}`;

    expect(encodeRedirectLocation(url)).toBe(url);
  });
});
