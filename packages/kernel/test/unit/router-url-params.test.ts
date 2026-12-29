import type { IRouterApi, UrlParams } from '@setu-ts/common';
import { describe, expect, it } from 'vitest';

import { Router } from '../../src/router/router.ts';

/** Keeps the pattern and its values tied, so a value the types refuse does not compile. */
const row = <const Pattern extends string>(
  pattern: Pattern,
  params: UrlParams<Pattern>,
  url: string,
): readonly [string, Readonly<Record<string, string>>, string] => [
  pattern,
  params as Readonly<Record<string, string>>,
  url,
];

const ROWS = [
  row('/a', {}, '/a'),
  row('/a/:id', { id: '1' }, '/a/1'),
  row('/a/:id/', { id: '1' }, '/a/1/'),
  row('/a/:x/b/:y', { x: '1', y: '2' }, '/a/1/b/2'),
  row('/a/:id?', { id: '1' }, '/a/1'),
  row('/a/:id?', {}, '/a'),
  row('/a/*', { '*': 'x/y' }, '/a/x/y'),
  row('/a/*/b', { '*': 'x' }, '/a/x/b'),
  row('*/a', { '*': 'x' }, '/x/a'),
  row('*/:id', { '*': 'x', id: '1' }, '/x/1'),
  row('/files/v*', { '*': '1' }, '/files/v1'),
  row('/a/*/b/*', { '*': 'x' }, '/a/x/b/x'),
  row('/t/:t/*/:id', { t: '1', '*': 'x', id: '2' }, '/t/1/x/2'),
];

describe('the values urlFor needs', () => {
  it.each(ROWS)('for %s are the ones its type names', (pattern, params, url) => {
    const router = new Router();
    router.get(pattern, { name: 'r', handler: (ctx) => ctx.response.json({}) });
    expect(router.urlFor('r', params)).toBe(url);
    // Every value the type requires is required by the router too.
    for (const name of Object.keys(params)) {
      const { [name]: _left, ...rest } = params;
      if (pattern.includes(`:${name}?`)) expect(() => router.urlFor('r', rest)).not.toThrow();
      else expect(() => router.urlFor('r', rest)).toThrow(TypeError);
    }
    // And one it does not name is refused.
    expect(() => router.urlFor('r', { ...params, unknown: '1' })).toThrow("no parameter 'unknown'");
  });

  it('are joined with the group and the version, also through a group', () => {
    const router: IRouterApi = new Router();
    router.group('/orders/:id', (orders) => {
      orders.get('/items/:item', {
        name: 'item',
        version: 'v1',
        handler: (ctx) => ctx.response.json(ctx.params.id + ctx.params.item),
      });
      expect(orders.urlFor('item', { id: '1', item: '2' }, { full: 'yes' })).toBe(
        '/orders/1/v1/items/2?full=yes',
      );
    });
    expect(router.listRoutes().map((route) => route.path)).toEqual(['/orders/:id/v1/items/:item']);
  });
});
