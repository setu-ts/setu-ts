/**
 * A malformed escape on a versioned path is a 404.
 *
 * A candidate whose version MATCHED but whose params failed `decodeParams`
 * must not count toward the version-mismatch set: the request path itself is
 * malformed, and the single-candidate fast path already answers 404 for it.
 * The multi-candidate path must agree.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { RouteHandler } from '@setu-ts/common';

import { Router } from '../../src/router/router.ts';
import type { ResolvedVersioning } from '../../src/router/versioning.ts';

/** A handler the matcher never invokes. */
const handler: RouteHandler = () => ({ __handlerResult: true }) as never;

/** A header-strategy router with the given versioned routes. */
function routerWith(version: string, ...paths: string[]): Router {
  const versioning: ResolvedVersioning = {
    strategy: 'header',
    header: 'X-API-Version',
    defaultVersion: undefined,
  };
  const router = new Router(() => undefined, versioning);
  for (const path of paths) {
    router.get(path, { version, handler });
  }
  return router;
}

describe('malformed escape on a versioned path', () => {
  const malformed = '/users/%C3'; // decodeURIComponent throws: lonely lead byte

  it('answers 404 on the single-candidate fast path', () => {
    const router = routerWith('1', '/users/:id');
    expect(router.match('GET', malformed, '1')).toBeNull();
  });

  it('answers 404 on the multi-candidate path instead of a version mismatch', () => {
    // Two versioned candidates for the same request path, both matching the
    // requested version, both failing to decode their params. Before the fix
    // this came back as `{ versionMismatch: true }` blaming the version for
    // what the path did.
    const router = routerWith('1', '/users/:id', '/users/:name');
    expect(router.match('GET', malformed, '1')).toBeNull();
  });

  it('lets a version-matching candidate that failed decode void the mismatch set', () => {
    // v1 would be "supported but not requested", v2 matched the request but
    // its params are malformed: the path is malformed, so 404, not a 400
    // listing ['1', '2'].
    const versioning: ResolvedVersioning = {
      strategy: 'header',
      header: 'X-API-Version',
      defaultVersion: undefined,
    };
    const router = new Router(() => undefined, versioning);
    router.get('/users/:id', { version: '1', handler });
    router.get('/users/:id', { version: '2', handler });
    const result = router.match('GET', malformed, '2');
    expect(result).toBeNull();
  });

  it('decodes before the version filter, so a non-matching version still gives 404', () => {
    // One candidate: the fast path already decodes first.
    const one = routerWith('1', '/users/:id');
    expect(one.match('GET', malformed, '2')).toBeNull();
    // Two candidates: before the fix both were filtered out by version first,
    // and the answer was a version mismatch listing ['1', '2'].
    const versioning: ResolvedVersioning = {
      strategy: 'header',
      header: 'X-API-Version',
      defaultVersion: undefined,
    };
    const two = new Router(() => undefined, versioning);
    two.get('/users/:id', { version: '1', handler });
    two.get('/users/:name', { version: '2', handler });
    expect(two.match('GET', malformed, '3')).toBeNull();
  });
});
