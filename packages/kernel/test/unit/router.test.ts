import { describe, expect, it } from 'vitest';
import { RouteRegistrationError } from '@setu-ts/common';
import type { IRequestContext, IRouterApi } from '@setu-ts/common';
import { Router } from '../../src/router/router.ts';

describe('Router', () => {
  it('should register and match GET route', () => {
    const router = new Router();
    router.get('/users', { handler: () => ({ __handlerResult: true }) as never });
    const result = router.match('GET', '/users');
    expect(result).not.toBe(null);
  });

  it('should extract params from matched route', () => {
    const router = new Router();
    router.get('/users/:id', { handler: () => ({ __handlerResult: true }) as never });
    const result = router.match('GET', '/users/123');
    expect(result?.params).toEqual({ id: '123' });
  });

  it('should return null for unmatched route', () => {
    const router = new Router();
    router.get('/users', { handler: () => ({ __handlerResult: true }) as never });
    const result = router.match('GET', '/posts');
    expect(result).toBe(null);
  });

  it('should return null for wrong method', () => {
    const router = new Router();
    router.get('/users', { handler: () => ({ __handlerResult: true }) as never });
    const result = router.match('POST', '/users');
    expect(result).toBe(null);
  });

  it('refuses a duplicate method and path without replacing the first route', () => {
    const router = new Router();
    const first = () => ({ __handlerResult: true }) as never;
    router.get('/users', first);

    // The message names the FIRST claimant (M70g/X5-6): the stack trace already
    // carries the second, and "who got there first" is the half a developer needs.
    expect(() => router.get('/users', () => ({ __handlerResult: true }) as never)).toThrow(
      "Route 'GET /users' is already registered by the application.",
    );
    expect(router.match('GET', '/users')?.definition?.handler).toBe(first);
  });

  it('names one plugin once when it registers a route twice', () => {
    const router = new Router(() => 'shop');
    const handler = () => ({ __handlerResult: true }) as never;
    router.get('/users', handler);
    expect(() => router.get('/users', handler)).toThrow(
      /^Route 'GET \/users' is already registered by plugin 'shop'\.$/,
    );
  });

  it('refuses a duplicate route registered through a group', () => {
    const router = new Router();
    const first = () => ({ __handlerResult: true }) as never;
    router.group('/api', (group) => group.get('/status', first));

    expect(() => router.get('/api/status', () => ({ __handlerResult: true }) as never)).toThrow(
      "Route 'GET /api/status' is already registered by the application.",
    );
    expect(router.listRoutes()).toHaveLength(1);
    expect(router.match('GET', '/api/status')?.definition?.handler).toBe(first);
  });

  it('rejects a third per-route middleware argument on root and nested groups', () => {
    const router = new Router();
    const configure = (group: IRouterApi): void => {
      group.get('/status', () => ({ __handlerResult: true }) as never);
    };

    expect(() =>
      Reflect.apply(router.group, router, ['/api', configure, { middleware: [] }]),
    ).toThrow(/middleware/);

    router.group('/api', (group) => {
      expect(() =>
        Reflect.apply(group.group, group, ['/v1', configure, { middleware: [] }]),
      ).toThrow(/middleware/);
    });

    router.group('/api', configure);
    expect(router.match('GET', '/api/status')).not.toBeNull();
  });

  it('allows the same path under different HTTP methods', () => {
    const router = new Router();
    router.get('/users', () => ({ __handlerResult: true }) as never);
    router.post('/users', () => ({ __handlerResult: true }) as never);

    expect(router.listRoutes().map((route) => route.method)).toEqual(['GET', 'POST']);
  });

  it('snapshots the registering plugin as the route owner', () => {
    let owner: string | undefined = 'health-plugin';
    const router = new Router(() => owner);
    router.group('/internal', (group) => {
      group.get('/health', () => ({ __handlerResult: true }) as never);
    });
    owner = undefined;
    router.get('/application', () => ({ __handlerResult: true }) as never);

    expect(router.listRoutes()).toEqual([
      expect.objectContaining({ method: 'GET', path: '/internal/health', owner: 'health-plugin' }),
      expect.objectContaining({ method: 'GET', path: '/application' }),
    ]);
    expect(router.listRoutes()[1].owner).toBe(undefined);
  });

  it('should support all 7 verbs', () => {
    const router = new Router();
    router.get('/g', { handler: () => ({ __handlerResult: true }) as never });
    router.post('/p', { handler: () => ({ __handlerResult: true }) as never });
    router.put('/pu', { handler: () => ({ __handlerResult: true }) as never });
    router.patch('/pa', { handler: () => ({ __handlerResult: true }) as never });
    router.delete('/d', { handler: () => ({ __handlerResult: true }) as never });
    router.head('/h', { handler: () => ({ __handlerResult: true }) as never });
    router.options('/o', { handler: () => ({ __handlerResult: true }) as never });

    expect(router.match('GET', '/g')).not.toBe(null);
    expect(router.match('POST', '/p')).not.toBe(null);
    expect(router.match('PUT', '/pu')).not.toBe(null);
    expect(router.match('PATCH', '/pa')).not.toBe(null);
    expect(router.match('DELETE', '/d')).not.toBe(null);
    expect(router.match('HEAD', '/h')).not.toBe(null);
    expect(router.match('OPTIONS', '/o')).not.toBe(null);
  });

  it('should prefer static segments over params', () => {
    const router = new Router();
    router.get('/users/:id', { handler: () => ({ __handlerResult: true }) as never });
    router.get('/users/me', { handler: () => ({ __handlerResult: true }) as never });

    const result = router.match('GET', '/users/me');
    expect(result?.params).toEqual({});
  });

  it('should break ties with earliest registration', () => {
    const router = new Router();
    router.get('/a/:x', { handler: () => ({ __handlerResult: true }) as never });
    router.get('/a/:y', { handler: () => ({ __handlerResult: true }) as never });

    const result = router.match('GET', '/a/123');
    expect(result?.params).toEqual({ x: '123' });
  });

  it('should support groups with prefix', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.get('/users', { handler: () => ({ __handlerResult: true }) as never });
    });

    const result = router.match('GET', '/api/users');
    expect(result).not.toBe(null);
  });

  it('should support nested groups', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.group('/v1', (r2) => {
        r2.get('/users', { handler: () => ({ __handlerResult: true }) as never });
      });
    });

    const result = router.match('GET', '/api/v1/users');
    expect(result).not.toBe(null);
  });

  it('should accept bare handler', () => {
    const router = new Router();
    router.get('/bare', () => ({ __handlerResult: true }) as never);
    const result = router.match('GET', '/bare');
    expect(result).not.toBe(null);
    expect(result?.definition).toBeDefined();
    expect(result?.definition?.middleware).toBeUndefined();
  });

  it('should accept route definition with middleware', () => {
    const router = new Router();
    const mw = [() => {}];
    router.get('/with-mw', {
      handler: () => ({ __handlerResult: true }) as never,
      middleware: mw,
    });
    const result = router.match('GET', '/with-mw');
    expect(result?.definition?.middleware).toBe(mw);
  });

  it('should expose getAll for introspection', () => {
    const router = new Router();
    router.get('/a', () => ({ __handlerResult: true }) as never);
    router.post('/b', () => ({ __handlerResult: true }) as never);
    const all = router.getAll();
    expect(all.length).toBe(2);
    expect(all[0].method).toBe('GET');
    expect(all[1].method).toBe('POST');
  });

  it('should handle group with root path inside', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.get('/', () => ({ __handlerResult: true }) as never);
    });
    const result = router.match('GET', '/api');
    expect(result).not.toBe(null);
  });

  it('should handle nested group with root path', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.group('/v1', (r2) => {
        r2.get('/', () => ({ __handlerResult: true }) as never);
      });
    });
    const result = router.match('GET', '/api/v1');
    expect(result).not.toBe(null);
  });

  it('should match route with multiple params', () => {
    const router = new Router();
    router.get('/users/:userId/posts/:postId', () => ({ __handlerResult: true }) as never);
    const result = router.match('GET', '/users/123/posts/456');
    expect(result?.params).toEqual({ userId: '123', postId: '456' });
  });

  it('should prefer route with more static segments', () => {
    const router = new Router();
    router.get('/:a/:b/:c', () => ({ __handlerResult: true }) as never);
    router.get('/users/:id/profile', () => ({ __handlerResult: true }) as never);
    const result = router.match('GET', '/users/123/profile');
    expect(result?.params).toEqual({ id: '123' });
  });

  it('GroupRouter: every verb routes through the prefix', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.put('/p', () => ({ __handlerResult: true }) as never);
      r.patch('/pa', () => ({ __handlerResult: true }) as never);
      r.delete('/d', () => ({ __handlerResult: true }) as never);
      r.head('/h', () => ({ __handlerResult: true }) as never);
      r.options('/o', () => ({ __handlerResult: true }) as never);
    });
    expect(router.match('PUT', '/api/p')).not.toBe(null);
    expect(router.match('PATCH', '/api/pa')).not.toBe(null);
    expect(router.match('DELETE', '/api/d')).not.toBe(null);
    expect(router.match('HEAD', '/api/h')).not.toBe(null);
    expect(router.match('OPTIONS', '/api/o')).not.toBe(null);
  });

  it('GroupRouter: nested groups compose prefixes for every verb', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.group('/v1', (r2) => {
        r2.get('/g', () => ({ __handlerResult: true }) as never);
        r2.post('/p', () => ({ __handlerResult: true }) as never);
        r2.put('/pu', () => ({ __handlerResult: true }) as never);
        r2.patch('/pa', () => ({ __handlerResult: true }) as never);
        r2.delete('/d', () => ({ __handlerResult: true }) as never);
        r2.head('/h', () => ({ __handlerResult: true }) as never);
        r2.options('/o', () => ({ __handlerResult: true }) as never);
      });
    });
    expect(router.match('GET', '/api/v1/g')).not.toBe(null);
    expect(router.match('POST', '/api/v1/p')).not.toBe(null);
    expect(router.match('PUT', '/api/v1/pu')).not.toBe(null);
    expect(router.match('PATCH', '/api/v1/pa')).not.toBe(null);
    expect(router.match('DELETE', '/api/v1/d')).not.toBe(null);
    expect(router.match('HEAD', '/api/v1/h')).not.toBe(null);
    expect(router.match('OPTIONS', '/api/v1/o')).not.toBe(null);
  });

  it('GroupRouter: group with "/" path resolves to the bare prefix', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.get('/', () => ({ __handlerResult: true }) as never);
    });
    expect(router.match('GET', '/api')).not.toBe(null);
  });

  it('getAll returns every registered route with method and pattern', () => {
    const router = new Router();
    router.get('/a', () => ({ __handlerResult: true }) as never);
    router.group('/api', (r) => {
      r.post('/b', () => ({ __handlerResult: true }) as never);
      r.put('/c', () => ({ __handlerResult: true }) as never);
    });
    const all = router.getAll();
    expect(all.length).toBe(3);
    expect(all.map((e) => `${e.method} ${e.pattern}`).sort()).toEqual([
      'GET /a',
      'POST /api/b',
      'PUT /api/c',
    ]);
  });

  // M22 new cases — listRoutes() registration order with composed group paths
  it('listRoutes() returns routes in registration order with composed group paths', () => {
    const router = new Router();
    router.get('/first', () => ({ __handlerResult: true }) as never);
    router.group('/api', (r) => {
      r.get('/users', () => ({ __handlerResult: true }) as never);
      r.post('/users', () => ({ __handlerResult: true }) as never);
    });
    const routes = router.listRoutes();
    expect(routes.length).toBe(3);
    expect(routes[0].path).toBe('/first');
    expect(routes[1].path).toBe('/api/users');
    expect(routes[2].path).toBe('/api/users');
    expect(routes[2].method).toBe('POST');
  });

  // M22 new cases — route registered after a group still in getAll
  it('route registered after a group still appears in getAll', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.get('/users', () => ({ __handlerResult: true }) as never);
    });
    router.get('/after-group', () => ({ __handlerResult: true }) as never);
    const all = router.getAll();
    expect(all.length).toBe(2);
    expect(all[1].pattern).toBe('/after-group');
  });

  // M22 coverage — parsePattern edge cases
  it('parsePattern handles bare "/" pattern', () => {
    const router = new Router();
    router.get('/', () => ({ __handlerResult: true }) as never);
    const all = router.getAll();
    expect(all.length).toBe(1);
    expect(all[0].pattern).toBe('/');
    expect(all[0].statics).toBe(1);
  });

  // M22 coverage — parsePattern edge cases (N1: test name corrected to match actual behavior)
  it('RouteEntry.pattern stores the raw path (trailing slashes preserved)', () => {
    const router = new Router();
    router.get('/trailing/', () => ({ __handlerResult: true }) as never);
    const all = router.getAll();
    expect(all.length).toBe(1);
    // pattern stores the raw path; parsePattern strips trailing slashes only for segment counting
    expect(all[0].pattern).toBe('/trailing/');
  });

  // M22 coverage — GroupRouter.group() and listRoutes()
  it('GroupRouter.group() composes prefixes for nested groups', () => {
    const router = new Router();
    router.group('/api', (r) => {
      r.group('/v1', (inner) => {
        inner.get('/resource', () => ({ __handlerResult: true }) as never);
      });
    });
    const result = router.match('GET', '/api/v1/resource');
    expect(result).not.toBe(null);
  });

  it('GroupRouter.listRoutes() delegates to parent', () => {
    const router = new Router();
    router.get('/standalone', () => ({ __handlerResult: true }) as never);
    router.group('/api', (r) => {
      r.get('/items', () => ({ __handlerResult: true }) as never);
    });
    const routes = router.listRoutes();
    expect(routes.length).toBe(2);
  });

  // M22 parity — Hono's low-level router.match() returns raw param values;
  // match() must decode them (the pre-M22 matcher decoded per segment).
  it('decodes percent-encoded param values (parity with pre-M22 matcher)', () => {
    const router = new Router();
    router.get('/users/:id', () => ({ __handlerResult: true }) as never);
    expect(router.match('GET', '/users/a%20b')?.params).toEqual({ id: 'a b' });
    expect(router.match('GET', '/users/jos%C3%A9')?.params).toEqual({ id: 'josé' });
  });

  // M22 coverage — a malformed param escape drops the candidate → null
  // (the application 400s these upstream via isPathDecodable; this guards
  // direct callers of match()).
  it('match returns null when a param value is a malformed percent-escape', () => {
    const router = new Router();
    router.get('/users/:id', () => ({ __handlerResult: true }) as never);
    expect(router.match('GET', '/users/%zz')).toBe(null);
  });

  // M22 coverage — tie-break: multiple candidates, statics differ
  it('tie-break: more static segments wins', () => {
    const router = new Router();
    router.get('/a/b/c', () => ({ __handlerResult: true }) as never);
    router.get('/a/:x/:y', () => ({ __handlerResult: true }) as never);
    // Matching /a/b/c triggers tie-break: both routes match, /a/b/c has 3 statics, /a/:x/:y has 0
    const result = router.match('GET', '/a/b/c');
    expect(result).not.toBe(null);
    expect(result?.params).toEqual({});
  });

  // M22 coverage — tie-break: same statics, earliest registration wins
  it('tie-break: same statics → earliest registration wins', () => {
    const router = new Router();
    router.get('/a/:x', () => ({ __handlerResult: true }) as never);
    router.get('/a/:y', () => ({ __handlerResult: true }) as never);
    const result = router.match('GET', '/a/123');
    expect(result).not.toBe(null);
    expect(result?.params).toEqual({ x: '123' });
  });

  // M22 coverage — statics counting for param segments
  it('staticSegmentCount returns 0 for all-param pattern', () => {
    const router = new Router();
    router.get('/:a/:b/:c', () => ({ __handlerResult: true }) as never);
    const all = router.getAll();
    expect(all[0].statics).toBe(0);
  });

  // M22 coverage — GroupRouter.resolvePath with '/'
  it('GroupRouter resolves "/" path inside group to bare prefix', () => {
    const router = new Router();
    router.group('/prefix', (r) => {
      r.get('/', () => ({ __handlerResult: true }) as never);
    });
    const result = router.match('GET', '/prefix');
    expect(result).not.toBe(null);
  });

  // M22 coverage — match with no candidates at all
  it('match returns null when router has no routes', () => {
    const router = new Router();
    const result = router.match('GET', '/anything');
    expect(result).toBe(null);
  });
});

it.each([
  ['regex-parameter', '/x/:id{[0-9]+}'],
  ['unsupported-pattern', '/files/*.json'],
  ['duplicate', '/x'],
] as const)('M131b 3.11 names %s route refusals', (reason, path) => {
  const router = new Router();
  const handler = (ctx: IRequestContext) => ctx.response.text('ok');
  if (reason === 'duplicate') router.get(path, handler);
  try {
    router.get(path, handler);
    throw new Error('expected refusal');
  } catch (error) {
    expect(error).toBeInstanceOf(RouteRegistrationError);
    expect(error).toMatchObject({ reason, method: 'GET', path });
  }
});

describe('optional parameter after a wildcard segment', () => {
  const handler = (ctx: IRequestContext) => ctx.response.text('ok');

  it.each(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const)(
    'refuses %s with the application pattern and its replacement',
    (verb) => {
      expect.assertions(5);
      const router = new Router();
      const path = '/files/*/:name?';
      try {
        router[verb](path, handler);
      } catch (error) {
        expect(error).toBeInstanceOf(RouteRegistrationError);
        expect(error).toMatchObject({
          reason: 'unsupported-pattern',
          method: verb.toUpperCase(),
          path,
        });
        const message = (error as Error).message;
        expect(message).toContain(path);
        expect(message).toContain("use '/files/*'");
        expect(message).not.toContain(':p0');
      }
    },
  );

  it('refuses the pattern formed by a group prefix and names its replacement', () => {
    const router = new Router();
    expect(() => router.group('/a/b/*', (group) => group.post('/:c?', handler))).toThrow(
      expect.objectContaining({
        reason: 'unsupported-pattern',
        message: expect.stringMatching(/\/a\/b\/\*\/:c\?.*use '\/a\/b\/\*'/),
      }),
    );
  });

  it('refuses the pattern formed by a URI version and names its replacement', () => {
    const router = new Router();
    expect(() => router.get('/:c?', { version: 'v1/files/*', handler })).toThrow(
      expect.objectContaining({
        reason: 'unsupported-pattern',
        message: expect.stringMatching(/\/v1\/files\/\*\/:c\?.*use '\/v1\/files\/\*'/),
      }),
    );
  });

  it('records nothing on refusal and then registers the wildcard route', () => {
    const router = new Router();
    const route = { name: 'files', handler };
    const register = () => router.get('/files/*/:name?', route);
    try {
      register();
    } catch (error) {
      expect(error).toBeInstanceOf(RouteRegistrationError);
    }
    expect(router.listRoutes()).toEqual([]);
    router.get('/files/*', route);
    expect(router.listRoutes()).toMatchObject([{ method: 'GET', path: '/files/*' }]);
  });

  it.each(['/files/*/:name', '/files/*/x/:name?', '/:a/:b?', '/files/*'])(
    'still registers %s',
    (path) => {
      const router = new Router();
      router.get(path, handler);
      expect(router.listRoutes()).toMatchObject([{ method: 'GET', path }]);
    },
  );
});
