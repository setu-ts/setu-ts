/**
 * The host rule over values, and over what each runtime hands an adapter.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import {
  isValidHost,
  refuseNodeHost,
  refuseWebHost,
} from '../../src/adapters/shared/host-header.ts';

const VALID = [
  'a.test',
  'A.TEST',
  'a.test:80',
  'a.test:65535',
  'a.test:',
  'a_b.test',
  'xn--bcher-kva.test',
  '127.0.0.1',
  '127.1:80',
  '1',
  '[::1]',
  '[::1]:80',
  '[0:0:0:0:0:0:0:1]:80',
  'a%41.test',
  'b%C3%BCcher.test',
];

const INVALID = [
  '',
  ' ',
  ':80',
  'a b',
  'a.test/x',
  'a.test?x',
  'a.test#x',
  'a.test\\x',
  'u@a.test',
  'u:p@a.test',
  'a.test,b.test',
  '*',
  '*.a.test',
  '%2A',
  'a%2ab.test:80',
  'a%2Cb',
  'a%22b',
  'a%7Bb',
  'a%60b:80',
  'a"b',
  'a{b}',
  'a`b',
  'h:99999',
  'h:-1',
  'h:8o',
  'web.1',
  'web.0x1',
  '1.2.3.256',
  'a%2Fb.test',
  '[::1',
  '[::g]',
  '[::1]x',
  '::1',
  'http://a.test',
];

describe('isValidHost', () => {
  it.each(VALID)('accepts %j', (value) => {
    expect(isValidHost(value)).toBe(true);
    // The host stands in a URL without changing the path or adding userinfo.
    const url = new URL(`http://${value}/p?q`);
    expect([url.pathname, url.search, url.username, url.password]).toEqual(['/p', '?q', '', '']);
  });

  it.each(INVALID)('refuses %j', (value) => {
    expect(isValidHost(value)).toBe(false);
  });
});

describe('refuseNodeHost', () => {
  it.each<[string, readonly string[], string, string | undefined]>([
    ['one host', ['Host', 'a.test', 'Accept', '*/*'], '/x', undefined],
    ['no host', ['Accept', '*/*'], '/x', undefined],
    ['a header that ends in host', ['X-Forwarded-Host', 'a/b'], '/x', undefined],
    ['two hosts', ['HOST', 'a.test', 'host', 'a.test'], '/x', 'Repeated host header'],
    ['a bad host', ['Host', 'a/b'], '/x', 'Invalid host header'],
    ['a good target', ['Host', 'a.test'], 'http://b.test/x', undefined],
    ['a bad target', ['Host', 'a.test'], 'http://u@b.test/x', 'Invalid authority'],
    ['a target with a backslash', ['Host', 'a.test'], 'http://b.test\\x/y', 'Invalid authority'],
    ['a bad host with a good target', ['Host', ''], 'http://b.test/x', 'Invalid host header'],
    ['a good :authority', [':authority', 'a.test:1'], '/x', undefined],
    ['a bad :authority', [':authority', 'a,b'], '/x', 'Invalid authority'],
  ])('%s', (_name, rawHeaders, url, expected) => {
    expect(refuseNodeHost({ rawHeaders, url })).toBe(expected);
  });

  it('refuses nothing it was not given', () => {
    expect(refuseNodeHost({})).toBeUndefined();
  });
});

describe('refuseWebHost', () => {
  /** What Bun and Deno hand over: a URL that need not parse. */
  const request = (url: string, host?: string): Request =>
    ({ url, headers: new Headers(host === undefined ? {} : { host }) }) as Request;

  it.each<[string, Request, string | undefined]>([
    ['a good host', request('http://a.test/x', 'a.test'), undefined],
    ['a good host over TLS', request('https://a.test/x', 'a.test'), undefined],
    ['no host header', request('http://a.test/x'), undefined],
    ['a bad host', request('http://a.test/x', 'a/b'), 'Invalid host header'],
    ['a bad authority', request('http://u@a.test/x', 'a.test'), 'Invalid authority'],
    ['a backslash after the host', request('http://a.test\\x/y', 'a.test'), 'Invalid authority'],
    ['a path of *', request('http://a.test*', 'a.test'), 'Invalid authority'],
    ['a path from *', request('http://a.test*.b.test/x', 'a.test'), 'Invalid authority'],
    ['no authority', request('/x'), 'Invalid authority'],
    ['an empty authority', request('http:///x'), 'Invalid authority'],
    ['another scheme', request('ftp://a.test/x', 'a.test'), 'Invalid authority'],
  ])('%s', (_name, value, expected) => {
    expect(refuseWebHost(value)).toBe(expected);
  });
});
