import type { IRequestContext } from '@setu-ts/common';
import { isResponseCacheKey, responseCacheRules } from '@setu-ts/common/response-cache';
import { createTestContext } from '@setu-ts/testing';
import { describe, expect, it } from 'vitest';

import { cachedResponseKey, requestCacheKey } from '../../src/utils/cache-key.ts';

function request(
  url: string,
  method: 'GET' | 'HEAD' = 'GET',
  scope: { tenant?: string; locale?: string } = {},
): IRequestContext {
  return createTestContext({
    request: {
      url,
      method,
      headers: new Headers(),
      ...(scope.tenant === undefined ? {} : { tenant: { id: scope.tenant } }),
      ...(scope.locale === undefined ? {} : { locale: scope.locale }),
    },
  });
}

describe('cachedResponseKey', () => {
  const url = 'https://shop.test/products?page=1';

  it('names the entry the middleware uses for the same request', async () => {
    expect(cachedResponseKey(url)).toBe(
      (await requestCacheKey(request(url), responseCacheRules('test'))).key,
    );
    expect(
      cachedResponseKey('products', {
        method: 'HEAD',
        tenantId: 'acme',
        locale: 'de',
        vary: ['a', 'b'],
      }),
    ).toBe(
      (
        await requestCacheKey(
          request(url, 'HEAD', { tenant: 'acme', locale: 'de' }),
          responseCacheRules('test', { key: () => 'products', vary: () => ['a', 'b'] }),
        )
      ).key,
    );
  });

  it('is in the space of stored responses', () => {
    expect(isResponseCacheKey(cachedResponseKey(url))).toBe(true);
    expect(isResponseCacheKey(url)).toBe(false);
  });

  it('gives a key of its own to every difference', () => {
    const keys = [
      cachedResponseKey(url),
      cachedResponseKey('https://shop.test/products?page=2'),
      cachedResponseKey(url, { method: 'HEAD' }),
      cachedResponseKey(url, { tenantId: 'acme' }),
      cachedResponseKey(url, { tenantId: '' }),
      cachedResponseKey(url, { locale: 'acme' }),
      cachedResponseKey(url, { vary: ['acme'] }),
      cachedResponseKey(url, { vary: ['ac', 'me'] }),
      cachedResponseKey(url, { vary: [''] }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    // An empty list and none are the same thing.
    expect(cachedResponseKey(url, { vary: [] })).toBe(cachedResponseKey(url));
  });

  it('names the kind of a vary that is no list', () => {
    for (const [vary, kind] of [
      ['private-value', 'a string'],
      [null, 'null'],
      [Promise.resolve([]), 'a promise'],
    ] as const) {
      expect(() => cachedResponseKey(url, { vary } as never)).toThrow(
        new TypeError(
          `cache-plugin: 'vary' must be a list; received ${kind}. For one entry, use [value].`,
        ),
      );
    }
  });

  it('gives a key of its own to every combination of values', () => {
    const between = cachedResponseKey('a', { tenantId: 'a', locale: 'a', vary: ['a'] }).split('a');
    const texts = [
      ...new Set(['', 'a', ...between.flatMap((text) => [text, `a${text}`, `a${text}a`])]),
    ];
    const varied = [...texts.map((text) => [text]), ['a', 'a']];
    const keys = texts
      .filter((text) => text !== '')
      .flatMap((key) =>
        texts.flatMap((tenantId) =>
          texts.flatMap((locale) =>
            varied.map((vary) => cachedResponseKey(key, { tenantId, locale, vary })),
          ),
        ),
      );
    expect(new Set(keys).size).toBe(keys.length);
  });
});
