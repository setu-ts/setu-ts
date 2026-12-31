/**
 * Route patterns with spaces and non-ASCII text.
 *
 * Patterns are stored and reported as written, but matched in their
 * percent-encoded form, so an encoded request reaches a pattern written
 * either way and `urlFor` returns the encoded spelling.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { RouteRegistrationError } from '@setu-ts/common';
import type { RouteHandler } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createApplication } from '@setu-ts/kernel';
import { encodePatternText } from '../../src/router/route-matcher.ts';
import { Router } from '../../src/router/router.ts';

function newApp(): ReturnType<typeof createApplication> {
  return createApplication({ plugins: [RuntimePlugin()] });
}

describe('encodePatternText', () => {
  it.each([
    ['/café', '/caf%C3%A9'],
    ['/a b', '/a%20b'],
    ['/日本/:id', '/%E6%97%A5%E6%9C%AC/:id'],
    ['/über*', '/%C3%BCber*'],
    ['/caf%c3%a9', '/caf%C3%A9'],
    ['/caf%C3%A9', '/caf%C3%A9'],
    ['/a%2Fb', '/a%2Fb'],
    ['/a%2fb', '/a%2Fb'],
    ['/plain/:id?', '/plain/:id?'],
    ['/a|b\\c', '/a|b\\c'],
    ['/a"b<c>d`e{f}g^h', '/a%22b%3Cc%3Ed%60e%7Bf%7Dg%5Eh'],
    ['/a\tb', '/a%09b'],
    ['/a\x7fb', '/a%7Fb'],
    ['/a\ud800b', '/a%EF%BF%BDb'],
    ['/a%b', '/a%b'],
    ['/a%2', '/a%2'],
  ])('encodes %j as %j', (pattern, expected) => {
    expect(encodePatternText(pattern)).toBe(expected);
  });

  it('returns an ASCII pattern as is', () => {
    const pattern = '/users/:id';
    expect(encodePatternText(pattern)).toBe(pattern);
  });
});

describe('patterns with non-ASCII or space text', () => {
  it('reaches a pattern written as text by its encoded address', async () => {
    const app = newApp();
    const handler: RouteHandler = (c) =>
      c.response.json({ route: c.route, path: c.request.path, params: c.params });
    app.router.get('/café', handler);
    app.router.get('/a b', handler);
    app.router.get('/日本/:id', handler);
    app.router.get('/über*', handler);
    app.router.group('/é', (group) => group.get('/x', handler));
    await app.start();
    try {
      for (const url of ['/caf%C3%A9', '/caf%c3%a9']) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(200);
        expect(await response.json()).toEqual({
          route: '/café',
          path: url,
          params: {},
        });
      }
      expect(await (await app.inject({ method: 'GET', url: '/a%20b' })).json()).toEqual({
        route: '/a b',
        path: '/a%20b',
        params: {},
      });
      expect(
        await (await app.inject({ method: 'GET', url: '/%e6%97%a5%e6%9c%ac/%c3%a9' })).json(),
      ).toEqual({ route: '/日本/:id', path: '/%e6%97%a5%e6%9c%ac/%c3%a9', params: { id: 'é' } });
      expect(await (await app.inject({ method: 'GET', url: '/%c3%bcberview' })).json()).toEqual({
        route: '/über*',
        path: '/%c3%bcberview',
        params: {},
      });
      expect(await (await app.inject({ method: 'GET', url: '/%C3%A9/x' })).json()).toEqual({
        route: '/é/x',
        path: '/%C3%A9/x',
        params: {},
      });
    } finally {
      await app.stop();
    }
  });

  it('reaches a pattern written encoded in lower case', async () => {
    const app = newApp();
    app.router.get('/caf%c3%a9', (c) => c.response.json({ route: c.route }));
    await app.start();
    try {
      expect(app.router.listRoutes().map((route) => route.path)).toEqual(['/caf%c3%a9']);
      for (const url of ['/caf%C3%A9', '/caf%c3%a9']) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(200);
        expect(await response.json()).toEqual({ route: '/caf%c3%a9' });
      }
    } finally {
      await app.stop();
    }
  });

  it('reports listRoutes() and ctx.route as written', async () => {
    const app = newApp();
    app.router.get('/café', (c) => c.response.json({ route: c.route }));
    await app.start();
    try {
      expect(app.router.listRoutes().map((route) => route.path)).toEqual(['/café']);
      expect(await (await app.inject({ method: 'GET', url: '/caf%C3%A9' })).json()).toEqual({
        route: '/café',
      });
    } finally {
      await app.stop();
    }
  });

  it('refuses the same route written encoded after written as text', () => {
    const app = newApp();
    app.router.get('/café', (c) => c.response.json({}));
    expect(() => app.router.get('/caf%C3%A9', (c) => c.response.json({}))).toThrow(
      RouteRegistrationError,
    );
    expect(() => app.router.get('/caf%C3%A9', (c) => c.response.json({}))).toThrow(
      "Route 'GET /caf%C3%A9' is already registered",
    );
    expect(app.router.listRoutes()).toHaveLength(1);
  });

  it('refuses the same route written as text after written encoded', () => {
    const app = newApp();
    app.router.get('/caf%C3%A9', (c) => c.response.json({}));
    expect(() => app.router.get('/café', (c) => c.response.json({}))).toThrow(
      "Route 'GET /café' is already registered",
    );
    expect(app.router.listRoutes()).toHaveLength(1);
  });

  it('still refuses an ASCII duplicate and matches an ASCII pattern', async () => {
    const app = newApp();
    app.router.get('/users', (c) => c.response.json({ ok: true }));
    expect(() => app.router.get('/users', (c) => c.response.json({}))).toThrow(
      "Route 'GET /users' is already registered",
    );
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: '/users' })).statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it('keeps an encoded slash inside one segment', async () => {
    const app = newApp();
    app.router.get('/a%2Fb', (c) => c.response.json({ route: c.route }));
    await app.start();
    try {
      expect(await (await app.inject({ method: 'GET', url: '/a%2Fb' })).json()).toEqual({
        route: '/a%2Fb',
      });
      expect((await app.inject({ method: 'GET', url: '/a%2fb' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/a/b' })).statusCode).toBe(404);
    } finally {
      await app.stop();
    }
  });

  it('matches a caret sent as written, as Deno passes it on, or encoded', () => {
    const router = new Router();
    router.get('/a^b/:id', (c) => c.response.json({}));
    for (const path of ['/a^b/x^y', '/a%5Eb/x%5Ey', '/a%5eb/x%5ey']) {
      expect(router.match('GET', path)?.params).toEqual({ id: 'x^y' });
    }
  });

  it('generates encoded URLs that round-trip', async () => {
    const app = newApp();
    app.router.get('/café', { name: 'cafe', handler: (c) => c.response.json({}) });
    app.router.get('/a b', { name: 'space', handler: (c) => c.response.json({}) });
    app.router.get('/日本/:id', { name: 'jp', handler: (c) => c.response.json({}) });
    app.router.get('/über*', { name: 'uber', handler: (c) => c.response.json({}) });
    app.router.get('/na%c3%afve', { name: 'encoded', handler: (c) => c.response.json({}) });
    app.router.get('/users/:id', { name: 'user', handler: (c) => c.response.json({}) });
    app.router.group('/é', (group) =>
      group.get('/x', { name: 'grouped', handler: (c) => c.response.json({}) }),
    );
    expect(app.router.urlFor('cafe')).toBe('/caf%C3%A9');
    expect(app.router.urlFor('space')).toBe('/a%20b');
    expect(app.router.urlFor('jp', { id: '42' })).toBe('/%E6%97%A5%E6%9C%AC/42');
    expect(app.router.urlFor('uber', { '*': 'view' })).toBe('/%C3%BCberview');
    expect(app.router.urlFor('encoded')).toBe('/na%C3%AFve');
    expect(app.router.urlFor('user', { id: '42' })).toBe('/users/42');
    expect(app.router.urlFor('grouped')).toBe('/%C3%A9/x');
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: app.router.urlFor('cafe') })).statusCode).toBe(
        200,
      );
      expect(
        (await app.inject({ method: 'GET', url: app.router.urlFor('uber', { '*': 'view' }) }))
          .statusCode,
      ).toBe(200);
    } finally {
      await app.stop();
    }
  });
});
