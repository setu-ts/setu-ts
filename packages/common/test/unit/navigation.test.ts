import { describe, expect, it } from 'vitest';
import { isPageNavigation, parsePagePath } from '../../src/index.ts';

describe('isPageNavigation', () => {
  const CASES: readonly (readonly [Record<string, string>, boolean])[] = [
    [{ 'sec-fetch-mode': 'navigate' }, true],
    [{ 'sec-fetch-mode': 'Navigate ', accept: 'application/json' }, true],
    [{ 'sec-fetch-mode': 'cors', accept: 'text/html' }, false],
    [{ accept: 'text/html,*/*;q=0.8' }, true],
    [{ accept: 'application/xhtml+xml' }, true],
    [{ accept: 'text/html;q=0' }, false],
    [{ accept: '*/*' }, false],
    [{ 'sec-fetch-mode': 'navigate', 'x-requested-with': 'XMLHttpRequest' }, false],
    [{}, false],
  ];
  it.each(CASES)('%o is %s', (headers, expected) => {
    expect(isPageNavigation(new Headers(headers))).toBe(expected);
  });
});

describe('parsePagePath', () => {
  it.each(['/', '/login', '/session/new?locale=en#form', '/caf%C3%A9', `/${'a'.repeat(255)}`])(
    'accepts %s',
    (path) => {
      const page = parsePagePath(path)!;
      expect(page.pathname + page.search + page.hash).toBe(path);
    },
  );

  it.each([
    '',
    'login',
    '//',
    '//evil.test/login',
    'https://evil.test/login',
    '/\\evil.test',
    '/login?next=\\',
    '/a\nb',
    '/a\u007fb',
    '/a b',
    '/café',
    '/x/..//evil.test',
    '/.//evil.test',
    '/%2e%2e//evil.test',
    '/a/../login',
    `/${'a'.repeat(256)}`,
    42,
    null,
    undefined,
  ])('refuses %j', (path) => {
    expect(parsePagePath(path)).toBeUndefined();
  });
});
