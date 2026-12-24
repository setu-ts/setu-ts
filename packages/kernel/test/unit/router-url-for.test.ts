/**
 * Named routes and `urlFor`.
 *
 * Every generated path is fed back through the real matcher, so the table proves
 * a round trip rather than a string shape. The error rows are the other half:
 * a path that would route somewhere else is refused, never produced.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { RouteRegistrationError } from '@setu-ts/common';
import type { IRouterApi, RouteHandler } from '@setu-ts/common';

import { Router } from '../../src/router/router.ts';

/** A handler the matcher never invokes. */
const handler: RouteHandler = () => ({ __handlerResult: true }) as never;

/** Registers one named route and returns the router. */
function routerWith(pattern: string, name = 'target'): Router {
  const router = new Router();
  router.get(pattern, { name, handler });
  return router;
}

describe('Router.urlFor', () => {
  it.each([
    ['static', '/health', {}, '/health'],
    ['root', '/', {}, '/'],
    ['one parameter', '/users/:id', { id: '42' }, '/users/42'],
    [
      'two parameters',
      '/users/:userId/posts/:postId',
      { userId: 'u1', postId: 'p2' },
      '/users/u1/posts/p2',
    ],
    ['optional parameter present', '/users/:id?', { id: '42' }, '/users/42'],
    ['optional parameter omitted', '/users/:id?', {}, '/users'],
    ['wildcard', '/files/*', { '*': 'a/b/c' }, '/files/a/b/c'],
    ['prefixed wildcard', '/assets/pre*', { '*': 'view.js' }, '/assets/preview.js'],
    ['trailing slash', '/reports/', {}, '/reports/'],
    ['parameter with trailing slash', '/users/:id/', { id: '7' }, '/users/7/'],
    ['slash is encoded', '/users/:id', { id: 'a/b' }, '/users/a%2Fb'],
    ['space is encoded', '/users/:id', { id: 'a b' }, '/users/a%20b'],
    ['percent is encoded', '/users/:id', { id: '100%' }, '/users/100%25'],
    ['unicode is encoded', '/users/:name', { name: 'Jöhn' }, '/users/J%C3%B6hn'],
  ])('round-trips %s through match()', (_name, pattern, params, expected) => {
    const router = routerWith(pattern);
    const url = router.urlFor('target', params);
    expect(url).toBe(expected);
    const result = router.match('GET', url);
    expect(result).not.toBeNull();
    expect(result?.entry?.pattern).toBe(pattern);
    // A wildcard's value is matched, not echoed back as a named parameter: the
    // matcher exposes only the registered `:name` keys.
    if (!pattern.includes('*')) {
      expect(result?.params).toEqual(params);
    }
  });

  it('refuses a URL that would select a static route over its named route', () => {
    const router = routerWith('/users/:id');
    router.get('/users/new', handler);
    expect(router.urlFor('target', { id: '42' })).toBe('/users/42');
    expect(() => router.urlFor('target', { id: 'new' })).toThrow(TypeError);
  });

  it('reads required and optional parameters from own properties only', () => {
    expect(() => routerWith('/users/:constructor').urlFor('target', {})).toThrow(/constructor/);
    const router = routerWith('/users/:toString?');
    expect(router.urlFor('target', {})).toBe('/users');
    expect(router.urlFor('target', { toString: '42' })).toBe('/users/42');
  });

  it('refuses a route pattern containing a fragment delimiter', () => {
    expect(() => routerWith('/users/#new')).toThrow(RouteRegistrationError);
    expect(() => routerWith('/users/#new')).toThrow('/users/#new');
    expect(() => routerWith('/users/#new')).toThrow("write a literal hash as '%23'");
    expect(() => routerWith('/users/#new')).not.toThrow('fragment delimiter, which');
  });

  it('refuses a neutral route shadowed by the default header version', () => {
    const router = new Router(undefined, {
      strategy: 'header',
      header: 'X-API-Version',
      defaultVersion: '2',
    });
    router.get('/users', { name: 'neutral', handler });
    router.get('/users', { name: 'versioned', version: '2', handler });
    router.get('/unshadowed', { name: 'unshadowed', handler });

    expect(router.match('GET', '/users', '2')?.entry?.definition.name).toBe('versioned');
    expect(() => router.urlFor('neutral')).toThrow(/does not match named route 'neutral'/);
    expect(router.urlFor('versioned')).toBe('/users');
    expect(router.urlFor('unshadowed')).toBe('/unshadowed');
  });

  it('encodes and appends query entries', () => {
    const router = routerWith('/search');
    expect(router.urlFor('target', {}, { q: 'a b&c' })).toBe('/search?q=a%20b%26c');
  });

  it('includes a group prefix', () => {
    const router = new Router();
    router.group('/api/v1', (group) => {
      group.get('/users/:id', { name: 'user', handler });
    });
    expect(router.urlFor('user', { id: '9' })).toBe('/api/v1/users/9');
  });

  it('is available on a group facade and resolves through the parent', () => {
    const router = new Router();
    let generated: string | undefined;
    router.group('/api', (group) => {
      group.get('/users/:id', { name: 'user', handler });
      generated = (group as IRouterApi).urlFor('user', { id: '9' });
    });
    expect(generated).toBe('/api/users/9');
  });

  it.each([
    ['missing required parameter', '/users/:id', {}, "requires parameter 'id'"],
    ['empty parameter', '/users/:id', { id: '' }, 'must not be empty'],
    ['dot parameter', '/users/:id', { id: '.' }, "must not be '.' or '..'"],
    ['dot-dot parameter', '/users/:id', { id: '..' }, "must not be '.' or '..'"],
    ['extra parameter', '/users/:id', { id: '1', extra: 'x' }, "has no parameter 'extra'"],
    ['empty wildcard segment', '/files/*', { '*': 'a//b' }, 'must not be empty'],
    ['dot wildcard segment', '/files/*', { '*': 'a/../b' }, "must not be '.' or '..'"],
    ['dot-dot wildcard segment', '/files/*', { '*': '..' }, "must not be '.' or '..'"],
  ])('refuses a %s', (_name, pattern, params, message) => {
    const router = routerWith(pattern);
    expect(() => router.urlFor('target', params)).toThrow(TypeError);
    expect(() => router.urlFor('target', params)).toThrow(message);
  });

  it('refuses an unknown route name', () => {
    const router = new Router();
    expect(() => router.urlFor('missing')).toThrow(
      "no route is registered with the name 'missing'",
    );
  });

  it('reports the method of a named route, and refuses an unknown name', () => {
    const router = new Router();
    router.post('/orders', { name: 'orders.create', handler });
    expect(router.methodFor('orders.create')).toBe('POST');
    expect(() => router.methodFor('missing')).toThrow(TypeError);
    expect(() => router.methodFor('missing')).toThrow(
      "no route is registered with the name 'missing'",
    );
  });

  it('reports whether versions become part of the path, per strategy', () => {
    expect(new Router().prefixesVersionsInPaths()).toBe(true);
    expect(
      new Router(() => undefined, {
        strategy: 'header',
        header: 'X-API-Version',
        defaultVersion: undefined,
      }).prefixesVersionsInPaths(),
    ).toBe(false);
    expect(
      new Router(() => undefined, {
        strategy: 'media-type',
        parameter: 'version',
        defaultVersion: undefined,
      }).prefixesVersionsInPaths(),
    ).toBe(false);
    // A group facade answers through its parent.
    const router = new Router();
    let fromGroup: boolean | undefined;
    router.group('/api', (group) => {
      fromGroup = group.prefixesVersionsInPaths();
    });
    expect(fromGroup).toBe(true);
  });

  it('refuses a duplicate name and names both owners and paths', () => {
    let owner = 'first-plugin';
    const router = new Router(() => owner);
    router.get('/a', { name: 'shared', handler });
    owner = 'second-plugin';
    let caught: unknown;
    try {
      router.get('/b', { name: 'shared', handler });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RouteRegistrationError);
    expect((caught as RouteRegistrationError).reason).toBe('duplicate-name');
    expect((caught as Error).message).toContain("plugin 'first-plugin'");
    expect((caught as Error).message).toContain('GET /a');
    expect((caught as Error).message).toContain("plugin 'second-plugin'");
    expect((caught as Error).message).toContain('GET /b');
  });

  it('allows the same name under a different method only once', () => {
    const router = new Router();
    router.get('/a', { name: 'shared', handler });
    expect(() => router.post('/a', { name: 'shared', handler })).toThrow(RouteRegistrationError);
  });
});
