import { describe, expect, it, vi } from 'vitest';
import type { IRequestContext } from '../../../src/index.ts';
import {
  checkCacheKey,
  responseCacheRules,
  varyValues,
} from '../../../src/http/response-cache/index.ts';
import type { ResponseCacheOptions } from '../../../src/http/response-cache/index.ts';
import { oddValues, refusedValues } from '../../fixtures/odd-values.ts';

const ctx = {} as IRequestContext;
const rules = (options?: unknown) => responseCacheRules('test', options as ResponseCacheOptions);

describe('responseCacheRules', () => {
  it('has the documented defaults', async () => {
    for (const made of [rules(), rules({}), rules({ credentialCookies: undefined })]) {
      expect(made.cacheableStatuses).toEqual([200]);
      expect(made.credentialCookies).toBeUndefined();
      expect(made.credentialHeaders).toEqual([]);
      expect(made.customKey).toBe(false);
      expect(await made.bypass(ctx)).toBe(false);
      expect(await made.key(ctx)).toBeUndefined();
      expect(await made.vary(ctx)).toBeUndefined();
    }
  });

  it('refuses a member of the wrong type', () => {
    for (const { label, make } of refusedValues('object', ['undefined'])) {
      expect(() => rules(make()), label).toThrow("'options'");
    }
    for (const [key, kind] of [
      ['key', 'func'],
      ['vary', 'func'],
      ['bypass', 'func'],
      ['cacheableStatuses', 'numberList'],
      ['credentialCookies', 'textList'],
      ['credentialHeaders', 'textList'],
    ] as const) {
      for (const { label, make } of refusedValues(kind, ['undefined'])) {
        expect(() => rules({ [key]: make() }), `${key} ${label}`).toThrow(`'${key}`);
      }
    }
  });

  it('takes statuses from 100 to 599', () => {
    expect(rules({ cacheableStatuses: [100, 599] }).cacheableStatuses).toEqual([100, 599]);
    for (const status of [99, 600, 200.5, NaN]) {
      expect(() => rules({ cacheableStatuses: [200, status] })).toThrow(RangeError);
    }
  });

  it('takes the names of cookies and headers, without a value', () => {
    const lists = { credentialCookies: ['setu_session', 'cart[1]'], credentialHeaders: ['X-Key'] };
    expect(rules(lists)).toMatchObject(lists);
    expect(rules({ credentialCookies: [] }).credentialCookies).toEqual([]);
    for (const name of ['sid=1', 'a; b', 'a,b', 'a b', 'a\u0007b']) {
      expect(() => rules({ credentialCookies: ['ok', name] })).toThrow(
        "test: 'credentialCookies[1]' must be a cookie name, without its value.",
      );
    }
    for (const name of ['X-Key: 1', 'x key', 'x(key)', 'é']) {
      expect(() => rules({ credentialHeaders: [name] })).toThrow("'credentialHeaders[0]'");
    }
  });

  it('calls each callback on the options object, and waits for it', async () => {
    const options = {
      name: 'k',
      async key() {
        await Promise.resolve();
        return this.name;
      },
      async vary() {
        await Promise.resolve();
        return [this.name];
      },
      async bypass() {
        await Promise.resolve();
        return this.name === 'k';
      },
    };
    const made = rules(options);
    expect(made.customKey).toBe(true);
    expect([await made.key(ctx), await made.vary(ctx), await made.bypass(ctx)]).toEqual([
      'k',
      ['k'],
      true,
    ]);
  });

  it('reads the answer of bypass', async () => {
    for (const [answer, expected] of [
      [true, true],
      [false, false],
      [undefined, false],
      ['no', true],
      [0, true],
      [null, true],
    ]) {
      const warn = vi.fn();
      const made = rules({ bypass: () => answer });
      expect(await made.bypass(ctx, warn), String(answer)).toBe(expected);
      expect(await made.bypass(ctx, warn)).toBe(expected);
      expect(warn).toHaveBeenCalledTimes(
        typeof answer === 'boolean' || answer === undefined ? 0 : 1,
      );
      // Without a logger it is the same decision.
      expect(await rules({ bypass: () => answer }).bypass(ctx)).toBe(expected);
    }
  });

  it('refuses a key answer that is blank or no text', async () => {
    for (const { label, make } of oddValues) {
      const answer = make();
      if (answer === undefined || answer instanceof Promise) continue;
      if (typeof answer === 'string' && answer.trim() !== '') continue;
      await expect(rules({ key: () => answer }).key(ctx), label).rejects.toThrow(TypeError);
    }
  });

  it('refuses a vary answer that is no list, or holds something with no text of its own', async () => {
    for (const answer of [undefined, null, 'en', 5, {}, [{}], [null], [['a']], [() => 1]]) {
      await expect(rules({ vary: () => answer }).vary(ctx)).rejects.toThrow("'vary' callback");
    }
    const values = await rules({ vary: () => ['a', 1, true, undefined] }).vary(ctx);
    expect(values).toEqual(['a', 1, true, undefined]);
  });
});

describe('varyValues', () => {
  it('reads a hole as undefined', () => {
    const sparse = ['a'];
    sparse[2] = 'b';
    expect(varyValues(sparse, 'list')).toEqual(['a', undefined, 'b']);
  });

  it('refuses a promise and observes its rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const late = [Promise.reject(new Error('one')), Promise.reject(new Error('two'))];
      expect(() => varyValues(late as never, 'list')).toThrow('received a promise');
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('checkCacheKey', () => {
  it('takes any text that is not blank', () => {
    for (const key of ['a', ' a', 'search:x ', 'a\nb'])
      expect(() => checkCacheKey(key)).not.toThrow();
    for (const key of ['', ' ', '\n', undefined, null, 5, {}, ['a']]) {
      expect(() => checkCacheKey(key)).toThrow('a cache key must be non-blank text');
    }
  });
});
