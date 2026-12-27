import { describe, expect, it } from 'vitest';
import {
  headerDifference,
  mergeStoredHeaders,
  SINGLE_RESPONSE_HEADERS,
} from '@setu-ts/common/response-cache';

const difference = (before: Record<string, string>, after: Record<string, string>) =>
  headerDifference(new Headers(before), new Headers(after));

describe('the headers a stored response keeps', () => {
  it('keeps what was added or changed below the cache', () => {
    expect(
      difference(
        { 'content-security-policy': "script-src 'nonce-1'", 'x-frame-options': 'DENY', a: '1' },
        {
          'content-security-policy': "script-src 'nonce-1'",
          'x-frame-options': 'SAMEORIGIN',
          a: '1',
          etag: '"e"',
        },
      ),
    ).toEqual([
      ['etag', '"e"', 'set'],
      ['x-frame-options', 'SAMEORIGIN', 'set'],
    ]);
  });

  it('keeps only the added part of an extended list', () => {
    expect(
      difference(
        { link: '</a>', vary: 'Origin, Accept', 'x-list': '' },
        { link: '</a>, </b>, </c>', vary: 'Origin, Accept, accept, Cookie', 'x-list': 'v' },
      ),
    ).toEqual([
      ['link', '</b>, </c>', 'add'],
      ['vary', 'Cookie', 'add'],
      ['x-list', 'v', 'set'],
    ]);
  });

  it('keeps Content-Type even when it did not change, and an unchanged Vary not at all', () => {
    expect(
      difference(
        { 'content-type': 'text/html', vary: 'Origin' },
        { 'content-type': 'text/html', vary: 'Origin' },
      ),
    ).toEqual([['content-type', 'text/html', 'set']]);
  });

  it('never keeps a header of one response, one connection or one timing', () => {
    const names = [
      ...SINGLE_RESPONSE_HEADERS,
      'proxy-authenticate',
      'proxy-authorization',
      'proxy-connection',
      'te',
      'trailer',
      'upgrade',
      'server-timing',
      'x-per-connection',
    ];
    const after = new Headers(names.map((name): [string, string] => [name, 'v']));
    after.set('connection', 'close, X-Per-Connection');
    expect(headerDifference(new Headers(), after)).toEqual([]);
    expect(SINGLE_RESPONSE_HEADERS).toEqual(
      SINGLE_RESPONSE_HEADERS.map((name) => name.toLowerCase()),
    );
    // A language belongs to the stored text, so a cache replays it.
    expect(difference({}, { 'content-language': 'de' })).toEqual([
      ['content-language', 'de', 'set'],
    ]);
  });
});

describe('joining stored headers with the current ones', () => {
  it('replaces, adds, and leaves the rest alone', () => {
    const current = new Headers({
      'x-request-id': 'now',
      vary: 'Origin',
      link: '</now>',
      'x-frame-options': 'DENY',
    });
    expect(
      mergeStoredHeaders(current, [
        ['content-type', 'text/plain', 'set'],
        ['x-frame-options', 'SAMEORIGIN', 'set'],
        ['link', '</b>', 'add'],
        ['vary', 'origin, accept', 'add'],
        ['x-new', 'a', 'add'],
        ['x-new', 'b', 'add'],
      ]),
    ).toEqual([
      ['content-type', 'text/plain'],
      ['link', '</now>, </b>'],
      ['vary', 'Origin, accept'],
      ['x-frame-options', 'SAMEORIGIN'],
      ['x-new', 'a, b'],
    ]);
    expect([...current]).toHaveLength(4);
  });

  it.each([
    ['*', 'accept'],
    ['Accept', '*'],
  ])('keeps Vary * when %s meets %s', (now, stored) => {
    expect(mergeStoredHeaders(new Headers({ vary: now }), [['vary', stored, 'add']])).toEqual([
      ['vary', '*'],
    ]);
  });

  it('gives back the original headers for an equal request', () => {
    const before = new Headers({ vary: 'Origin', link: '</a>' });
    const after = new Headers({ vary: 'Origin, Accept', link: '</a>, </b>', etag: '"1"' });
    const merged = new Headers(before);
    for (const [name, value] of mergeStoredHeaders(before, headerDifference(before, after))) {
      merged.set(name, value);
    }
    expect(Object.fromEntries(merged)).toEqual({
      vary: 'Origin, Accept',
      link: '</a>, </b>',
      etag: '"1"',
    });
  });
});
