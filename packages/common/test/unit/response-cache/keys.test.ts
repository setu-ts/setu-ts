import { describe, expect, it } from 'vitest';
import {
  isResponseCacheKey,
  responseCacheKey,
  variantKey,
  varyNames,
} from '@setu-ts/common/response-cache';
import type { ResponseCacheKeyInput } from '@setu-ts/common/response-cache';

const subtle = globalThis.crypto.subtle;

describe('the key of a stored response', () => {
  it('is different for every different choice of parts', () => {
    // Values built from the key's own separators, digits, prefixes and segment names.
    const values = [undefined, '', '-', '0:', '1:a', 'a', '|', '|t-', 'l1:a|', 'm3:GET|t-|l-|v0:|'];
    const lists = [
      ...[undefined, [''], ['', ''], ['-'], ['a', ''], ['', 'a'], ['1:a'], ['a|', '-']],
      ...[['1'], [1], ['n1:1'], ['true'], [true], ['b4:true'], ['undefined'], [undefined]],
    ];
    const seen = new Map<string, string>();
    for (const tenant of values) {
      for (const locale of values) {
        for (const vary of lists) {
          for (const base of ['', '-', 'v0:|/a', '/a', '|/a']) {
            for (const method of ['GET', 'HEAD']) {
              const choice: ResponseCacheKeyInput = { base, method, tenant, locale, vary };
              const key = responseCacheKey(choice);
              const shown = vary?.map((value) => `${typeof value} ${value}`) ?? 0;
              const label = JSON.stringify([tenant ?? 0, locale ?? 0, shown, base, method]);
              expect(seen.get(key), `${label} and ${seen.get(key)}`).toBeUndefined();
              seen.set(key, label);
            }
          }
        }
      }
    }
    expect(seen.size).toBe(values.length ** 2 * lists.length * 5 * 2);
  });

  it('is the same for equal choices, whatever the case of the method', () => {
    expect(responseCacheKey({ base: '/a', method: 'get', vary: [] })).toBe(
      responseCacheKey({ base: '/a', method: 'GET', tenant: undefined, locale: undefined }),
    );
  });

  it('has a space of its own', async () => {
    const key = responseCacheKey({ base: '/a', method: 'GET' });
    expect(isResponseCacheKey(key)).toBe(true);
    const variant = await variantKey(key, 'g', [], new Headers(), subtle);
    expect(isResponseCacheKey(variant!)).toBe(true);
    for (const other of ['', '/a', 'user:1', `x${key}`, key.slice(1), 'setu:response']) {
      expect(isResponseCacheKey(other)).toBe(false);
    }
  });
});

describe('the names a response varies on', () => {
  it.each([
    [null, []],
    ['', []],
    [' , ', []],
    ['Origin, accept,Origin , ACCEPT', ['accept', 'origin']],
    ['Accept-Language, Accept', ['accept', 'accept-language']],
    ['Accept, *', '*'],
  ])('%s', (vary, expected) => {
    expect(varyNames(vary)).toEqual(expected);
  });

  it('leaves out Accept-Language when the key holds the locale', () => {
    expect(varyNames('Accept-Language, Accept', true)).toEqual(['accept']);
    expect(varyNames('Accept-Language, *', true)).toBe('*');
  });
});

describe('the key of a variant', () => {
  const variant = (names: string[], headers: Record<string, string>, generation = 'g', key = 'k') =>
    variantKey(key, generation, names, new Headers(headers), subtle);

  it('differs by value, absence, names, generation and key, and by nothing else', async () => {
    const keys = await Promise.all([
      variant(['accept'], { accept: 'a' }),
      variant(['accept'], { accept: '' }),
      variant(['accept'], {}),
      variant([], { accept: 'a' }),
      variant(['accept', 'origin'], { accept: 'a' }),
      variant(['accept', 'origin'], { origin: 'a' }),
      variant(['accept', 'origin'], { accept: 'a', origin: '1:b' }),
      variant(['accept', 'origin'], { accept: 'a1:b', origin: '' }),
      variant(['accept'], { accept: 'a' }, 'g2'),
      variant(['accept'], { accept: 'a' }, 'g', 'k2'),
      variant(['accept'], { accept: 'a' }, 'g1', 'k'),
      variant(['accept'], { accept: 'a' }, 'g', '1k'),
    ]);
    expect(new Set(keys).size).toBe(keys.length);
    expect(await variant(['accept'], { accept: 'a', origin: 'x' })).toBe(keys[0]);
  });

  it('does not contain the values, and refuses a long one', async () => {
    expect(await variant(['cookie'], { cookie: 'sid=s3cret' })).not.toContain('s3cret');
    expect(await variant(['accept'], { accept: 'a'.repeat(1_024) })).toBeDefined();
    expect(await variant(['accept'], { accept: 'a'.repeat(1_025) })).toBeUndefined();
  });

  it.each(['a b', 'ä', 'a:b', 'a\nb'])(
    'is undefined for a name that is no header name %j',
    async (name) => {
      expect(await variant([name], {})).toBeUndefined();
    },
  );

  it('still answers a valid name however unusual', async () => {
    expect(await variant(['x-a!'], { 'x-a!': 'v' })).toBeDefined();
  });
});
