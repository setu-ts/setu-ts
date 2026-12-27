import { describe, expect, it } from 'vitest';
import { ageSeconds, freshnessSeconds, initialAgeSeconds } from '@setu-ts/common/response-cache';
import { cacheControlDirectives, parseCacheControl } from '../../../src/index.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const at = (seconds: number): string => new Date(NOW + seconds * 1000).toUTCString();
const cc = (value: string): Record<string, string> => ({ 'cache-control': value });

describe('how long a response stays fresh', () => {
  it.each<[string, Record<string, string>, number | undefined, number | undefined]>([
    ['nothing', {}, undefined, undefined],
    ['only the configured time', {}, 30, 30],
    ['a configured 0', {}, 0, 0],
    ['max-age', cc('max-age=60'), undefined, 60],
    ['max-age, shorter', cc('max-age=60'), 90, 60],
    ['max-age, longer', cc('max-age=60'), 30, 30],
    ['s-maxage before max-age', cc('max-age=60, s-maxage=10'), undefined, 10],
    ['s-maxage longer than max-age', cc('max-age=10, s-maxage=60'), undefined, 60],
    ['s-maxage beside a repeated max-age', cc('s-maxage=5, max-age=1, max-age=2'), undefined, 5],
    ['a quoted number', cc('max-age="60"'), undefined, 60],
    ['spaces around a quoted number', cc('max-age = "60" , public'), undefined, 60],
    ['spaces inside the quotes', cc('max-age=" 60 "'), 30, 0],
    ['a space inside the number', cc('max-age=6 0'), 30, 0],
    ['max-age=0', cc('max-age=0'), 30, 0],
    ['a repeated directive', cc('max-age=60, max-age=60'), 30, 0],
    ['no number', cc('max-age'), 30, 0],
    ['an empty number', cc('max-age='), 30, 0],
    ['a sign', cc('max-age=-1'), 30, 0],
    ['a plus', cc('max-age=+60'), 30, 0],
    ['a fraction', cc('max-age=1.5'), 30, 0],
    ['words', cc('s-maxage=soon, max-age=60'), 30, 0],
    ['more than any integer', cc(`max-age=${'9'.repeat(400)}`), undefined, 2 ** 31],
    ['an unreadable value', cc('max-age=60, x="'), 30, 0],
    ['max-age before Expires', { ...cc('max-age=60'), expires: at(5) }, undefined, 60],
    ['Expires minus now', { expires: at(45) }, undefined, 45],
    ['Expires minus a later Date', { expires: at(45), date: at(15) }, undefined, 30],
    ['Expires with an earlier Date', { expires: at(45), date: at(-15) }, undefined, 45],
    ['a Date in the past', { ...cc('max-age=60'), date: at(-20) }, undefined, 40],
    ['Expires with another directive', { ...cc('public'), expires: at(45) }, undefined, 45],
    ['Expires in the past', { expires: at(-1) }, 30, 0],
    ['Expires: 0', { expires: '0' }, 30, 0],
    ['Expires as an ISO date', { expires: '2099-01-01T00:00:00Z' }, 30, 0],
    ['a Date that is none', { expires: at(45), date: 'today' }, undefined, 45],
    ['an Age it came with', { ...cc('max-age=60'), age: '20' }, undefined, 40],
    ['an Age past its lifetime', { ...cc('max-age=60'), age: '90' }, undefined, 0],
    ['an unreadable Age', { ...cc('max-age=60'), age: 'old' }, undefined, 60],
  ])('%s', (_label, headers, ttlSeconds, expected) => {
    expect(freshnessSeconds(new Headers(headers), ttlSeconds, NOW)).toBe(expected);
  });

  it.each([
    [{}, 0],
    [{ age: '20' }, 20],
    [{ date: at(-20) }, 20],
    [{ age: '30', date: at(-20) }, 30],
    [{ age: '10', date: at(-20) }, 20],
    [{ date: at(20) }, 0],
    [{ age: 'old', date: 'today' }, 0],
  ])('a response that arrives with %j is %d seconds old', (headers, expected) => {
    expect(initialAgeSeconds(new Headers(headers as Record<string, string>), NOW)).toBe(expected);
  });

  it.each([
    [1_000, 1_000, 0, 0],
    [1_000, 1_999, 0, 0],
    [1_000, 3_500, 0, 2],
    [1_000, 3_500, 10, 12],
    [5_000, 1_000, 0, 0],
    [0, Number.MAX_SAFE_INTEGER, 0, 2 ** 31],
  ])('stored at %d, now %d, age %d: %d', (storedAt, now, storedAge, expected) => {
    expect(ageSeconds(storedAt, now, storedAge)).toBe(expected);
    if (storedAge === 0) expect(ageSeconds(storedAt, now)).toBe(expected);
  });
});

describe('reading Cache-Control', () => {
  it.each([
    ['', [{ name: '' }]],
    ['Public', [{ name: 'public' }]],
    [
      'max-age = 60 , x="a,\\"b=c" , private',
      [{ name: 'max-age', value: '60' }, { name: 'x', value: 'a,"b=c' }, { name: 'private' }],
    ],
    ['a=b=c', [{ name: 'a', value: 'b=c' }]],
    ['a= b c ,d', [{ name: 'a', value: 'b c' }, { name: 'd' }]],
    ['a= " b" c ', [{ name: 'a', value: ' b c' }]],
    [
      'a="" 5,b=',
      [
        { name: 'a', value: ' 5' },
        { name: 'b', value: '' },
      ],
    ],
    ['"quoted"no-store', [{ name: 'no-store' }]],
    ['x="a', undefined],
    ['x="a\\"', undefined],
  ])('%s', (value, expected) => {
    expect(parseCacheControl(value)).toEqual(expected);
    expect(cacheControlDirectives(value)).toEqual(expected?.map((directive) => directive.name));
  });
});
