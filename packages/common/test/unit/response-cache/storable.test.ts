import { describe, expect, it } from 'vitest';
import {
  assessStorable,
  judgeResponse,
  requestCredential,
  servableTo,
} from '@setu-ts/common/response-cache';
import type {
  RequestCredential,
  RequestCredentialInput,
  ResponseStoreRefusal,
  StorableInput,
} from '@setu-ts/common/response-cache';
import { accessWasDecided, markAccessDecided } from '../../../src/index.ts';

const caller = (
  headers: Record<string, string>,
  rest: Partial<RequestCredentialInput> = {},
): RequestCredential =>
  requestCredential({
    headers: new Headers(headers),
    principal: false,
    accessDecided: false,
    ...rest,
  });

describe('which requests carry a credential', () => {
  it.each<[string, Record<string, string>, Partial<RequestCredentialInput>, RequestCredential]>([
    ['nothing', {}, {}, 'none'],
    ['an ordinary header', { accept: '*/*', 'x-partner': 'a' }, {}, 'none'],
    ['Authorization', { authorization: 'Bearer a' }, {}, 'credentialed'],
    ['an empty Authorization', { authorization: '' }, {}, 'credentialed'],
    ['X-API-Key', { 'X-API-Key': 'k' }, {}, 'credentialed'],
    ['a named header', { 'x-partner': '' }, { credentialHeaders: ['X-Partner'] }, 'credentialed'],
    ['a principal', {}, { principal: true }, 'credentialed'],
    ['a decision', {}, { accessDecided: true }, 'credentialed'],
    ['any cookie by default', { cookie: 'theme=dark' }, {}, 'credentialed'],
    ['an empty Cookie header', { cookie: '' }, {}, 'credentialed'],
    ['a counted cookie', { cookie: 'a=1; sid=2' }, { credentialCookies: ['sid'] }, 'credentialed'],
    ['another cookie', { cookie: 'sidx=2' }, { credentialCookies: ['sid'] }, 'cookies'],
    ['a prototype name', { cookie: 'a=1' }, { credentialCookies: ['toString'] }, 'cookies'],
    ['a cookie, none counted', { cookie: 'a=1' }, { credentialCookies: [] }, 'cookies'],
    [
      'a principal and an uncounted cookie',
      { cookie: 'a=1' },
      { credentialCookies: [], principal: true },
      'credentialed',
    ],
  ])('%s', (_label, headers, rest, expected) => {
    expect(caller(headers, rest)).toBe(expected);
  });

  it('remembers a decision on the request it was made for', () => {
    const ctx = { state: new Map<string, unknown>() };
    expect(accessWasDecided(ctx)).toBe(false);
    markAccessDecided(ctx);
    expect(accessWasDecided(ctx)).toBe(true);
    expect(accessWasDecided({ state: new Map() })).toBe(false);
  });
});

/** The table of the module's documentation: who may see a response, by its two fields. */
const VISIBLE: [string | null, string | null, Record<RequestCredential, boolean>][] = [
  [null, null, { none: true, cookies: true, credentialed: false }],
  [null, 'max-age=60', { none: true, cookies: true, credentialed: false }],
  [null, 'public', { none: true, cookies: true, credentialed: true }],
  [null, 'PUBLIC, max-age=1', { none: true, cookies: true, credentialed: true }],
  [null, 'public, private', { none: true, cookies: true, credentialed: false }],
  [null, 'public, no-store', { none: true, cookies: true, credentialed: false }],
  [null, 'x="public"', { none: true, cookies: true, credentialed: false }],
  [null, 'public, x="', { none: true, cookies: true, credentialed: false }],
  ['Accept', 'public', { none: true, cookies: true, credentialed: true }],
  ['Accept, Cookie', 'public', { none: true, cookies: false, credentialed: false }],
  ['authorization', 'public', { none: true, cookies: false, credentialed: false }],
  ['X-Api-Key', 'public', { none: true, cookies: false, credentialed: false }],
  ['x-partner', 'public', { none: true, cookies: false, credentialed: false }],
  ['*', 'public', { none: true, cookies: false, credentialed: false }],
];

const input = (
  headers: Record<string, string>,
  rest: Partial<StorableInput> = {},
  cookieDependent = false,
): StorableInput => {
  const all = new Headers(headers);
  return {
    streaming: false,
    status: 200,
    cacheableStatuses: [200],
    headers: all,
    judgement: judgeResponse(all, cookieDependent),
    perVisitor: false,
    authenticationFailed: false,
    freshSeconds: 60,
    credential: 'none',
    before: { tenant: undefined, locale: undefined },
    after: { tenant: undefined, locale: undefined },
    ...rest,
  };
};

describe('who a response may be served to', () => {
  it.each(VISIBLE)('Vary %s, Cache-Control %s', (vary, cacheControl, expected) => {
    for (const credential of ['none', 'cookies', 'credentialed'] as const) {
      const judgement = { vary, cacheControl };
      expect(servableTo(judgement, credential, ['X-Partner'])).toBe(expected[credential]);
      // The store side asks the same question.
      const refusals = assessStorable(
        input({}, { judgement, credential, credentialHeaders: ['X-Partner'] }),
      );
      expect(refusals.includes('credential')).toBe(!expected[credential]);
    }
  });

  it('judges a cookie-dependent response as if Vary named Cookie', () => {
    expect(judgeResponse(new Headers(), true).vary).toBe('Cookie');
    expect(judgeResponse(new Headers({ vary: 'Accept' }), true).vary).toBe('Accept, Cookie');
    expect(judgeResponse(new Headers({ vary: 'cookie' }), true).vary).toBe('cookie');
    expect(judgeResponse(new Headers({ vary: '*' }), true).vary).toBe('*');
    expect(judgeResponse(new Headers({ vary: 'Accept' }))).toEqual({
      vary: 'Accept',
      cacheControl: null,
    });
  });
});

describe('which responses may be stored', () => {
  it.each<[string, StorableInput, ResponseStoreRefusal[]]>([
    ['a plain one', input({}), []],
    ['no lifetime at all', input({}, { freshSeconds: undefined }), []],
    ['a live stream', input({}, { streaming: true }), ['streaming']],
    ['another status', input({}, { status: 404 }), ['status']],
    ['a cookie', input({ 'set-cookie': 'a=1' }), ['set-cookie']],
    [
      'a per-visitor mark',
      input({ 'cache-control': 'public' }, { perVisitor: true }),
      ['per-visitor'],
    ],
    [
      'an answer after a failed authentication check',
      input({ 'cache-control': 'public' }, { authenticationFailed: true }),
      ['authentication-failed'],
    ],
    ['Vary: Accept, *', input({ vary: 'Accept, *' }), ['vary-star']],
    ['private with a field', input({ 'cache-control': 'private="set-cookie"' }), ['private']],
    ['no-store', input({ 'cache-control': 'no-store' }), ['private']],
    ['an unreadable value', input({ 'cache-control': 'public, x="' }), ['private']],
    ['no-cache', input({ 'cache-control': 'public, no-cache' }), ['no-cache']],
    ['a lifetime of 0', input({}, { freshSeconds: 0 }), ['stale']],
    ['a negative lifetime', input({}, { freshSeconds: -1 }), ['stale']],
    ['a caller known later', input({}, { credential: 'credentialed' }), ['credential']],
    ['the same, public', input({ 'cache-control': 'public' }, { credential: 'credentialed' }), []],
    [
      'another tenant',
      input(
        {},
        { before: { tenant: undefined, locale: 'en' }, after: { tenant: 'a', locale: 'en' } },
      ),
      ['tenant'],
    ],
    [
      'another locale',
      input({}, { before: { tenant: 'a', locale: 'en' }, after: { tenant: 'a', locale: 'de' } }),
      ['locale'],
    ],
  ])('%s', (_label, given, expected) => {
    expect(assessStorable(given)).toEqual(expected);
  });

  it('lists every reason at once', () => {
    const headers = { vary: '*', 'cache-control': 'private', 'set-cookie': 'a=1' };
    expect(
      assessStorable(input(headers, { status: 500, streaming: true, credential: 'cookies' })),
    ).toEqual(['streaming', 'status', 'set-cookie', 'vary-star', 'private', 'credential']);
  });
});
