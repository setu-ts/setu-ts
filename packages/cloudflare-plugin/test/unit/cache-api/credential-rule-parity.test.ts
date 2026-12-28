import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * One credential rule for both response caches (V13-111): every row runs
 * through `cache-plugin`'s `cacheMiddleware` and this package's
 * `cacheApiMiddleware`, and both must reach the same outcome — stored or not,
 * and served from cache or not. Outcomes only, never refusal reasons.
 *
 * Excluded, because only `cacheMiddleware` has them: coalescing on the
 * cookie-less path, and the streaming refusal through the coalescer.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  AUTHENTICATION_FAILURE_STATE_KEY,
  CAPABILITIES,
  COOKIE_DEPENDENT_RESPONSE_STATE_KEY,
  markAccessDecided,
  PER_VISITOR_RESPONSE_STATE_KEY,
} from '@setu-ts/common';
import type { ICacheStore, IRequestContext, MiddlewareFunction } from '@setu-ts/common';
import { createRuntimeServices } from '@setu-ts/runtime';
import { createTestContext, MockServiceRegistry } from '@setu-ts/testing';
import { cacheMiddleware } from '@setu-ts/cache-plugin';

import { cacheApiMiddleware } from '../../../src/cache-api/cache-api-middleware.ts';
import { FakeCacheApi } from '../../fakes.ts';

/** A Map-backed `ICacheStore`, enough for `cacheMiddleware`. */
class MapStore implements ICacheStore {
  readonly #map = new Map<string, unknown>();
  /** How many writes reached the store. */
  sets = 0;
  get<T>(key: string): Promise<T | null> {
    return Promise.resolve((this.#map.get(key) as T | undefined) ?? null);
  }
  set<T>(key: string, value: T): Promise<void> {
    this.sets++;
    this.#map.set(key, value);
    return Promise.resolve();
  }
  delete(key: string): Promise<boolean> {
    return Promise.resolve(this.#map.delete(key));
  }
  has(key: string): Promise<boolean> {
    return Promise.resolve(this.#map.has(key));
  }
  clear(): Promise<void> {
    this.#map.clear();
    return Promise.resolve();
  }
}

interface Row {
  readonly name: string;
  /** Request headers of the request that may store. */
  readonly storeRequest: Record<string, string>;
  /** Response headers the handler sets, and state flags it raises. */
  readonly response: Record<string, string>;
  readonly flags?: readonly string[];
  /** Request headers of the second request, which may be served from cache. */
  readonly readRequest: Record<string, string>;
  readonly credentialCookies?: readonly string[];
  readonly credentialHeaders?: readonly string[];
  /** What a guard behind the cache does. */
  readonly guard?: 'signs in' | 'decides' | 'cannot check';
  readonly stored: boolean;
  readonly served: boolean;
}

const ROWS: readonly Row[] = [
  {
    name: 'anonymous public response, anonymous reader',
    storeRequest: {},
    response: { 'cache-control': 'public, max-age=60' },
    readRequest: {},
    stored: true,
    served: true,
  },
  {
    name: 'private response',
    storeRequest: {},
    response: { 'cache-control': 'private, max-age=60' },
    readRequest: {},
    stored: false,
    served: false,
  },
  {
    name: 'no-store response',
    storeRequest: {},
    response: { 'cache-control': 'no-store' },
    readRequest: {},
    stored: false,
    served: false,
  },
  {
    name: 'per-visitor flag after a public header',
    storeRequest: {},
    response: { 'cache-control': 'public, max-age=60' },
    flags: [PER_VISITOR_RESPONSE_STATE_KEY],
    readRequest: {},
    stored: false,
    served: false,
  },
  {
    name: 'credentialed request, response without public',
    storeRequest: { authorization: 'Bearer t' },
    response: { 'cache-control': 'max-age=60' },
    readRequest: { authorization: 'Bearer t' },
    stored: false,
    served: false,
  },
  {
    name: 'credentialed request, public response',
    storeRequest: { authorization: 'Bearer t' },
    response: { 'cache-control': 'public, max-age=60' },
    readRequest: { authorization: 'Bearer u' },
    stored: true,
    served: true,
  },
  {
    name: 'anonymous non-public entry, credentialed reader',
    storeRequest: {},
    response: { 'cache-control': 'max-age=60' },
    readRequest: { cookie: 'sid=1' },
    stored: true,
    served: false,
  },
  {
    name: 'entry varying on Cookie, reader with an uncounted cookie',
    storeRequest: {},
    response: { 'cache-control': 'public, max-age=60', vary: 'Cookie' },
    readRequest: { cookie: 'ab=1' },
    credentialCookies: ['sid'],
    stored: true,
    served: false,
  },
  {
    name: 'cookie-dependent response from a request with a cookie',
    storeRequest: { cookie: 'ab=1' },
    response: { 'cache-control': 'public, max-age=60' },
    flags: [COOKIE_DEPENDENT_RESPONSE_STATE_KEY],
    readRequest: {},
    credentialCookies: [],
    stored: false,
    served: false,
  },
  {
    name: 'cookie-dependent response stored cookie-less, cookie reader',
    storeRequest: {},
    response: { 'cache-control': 'public, max-age=60' },
    flags: [COOKIE_DEPENDENT_RESPONSE_STATE_KEY],
    readRequest: { cookie: 'ab=1' },
    credentialCookies: [],
    stored: true,
    served: false,
  },
  {
    name: 'Set-Cookie response',
    storeRequest: {},
    response: { 'cache-control': 'public, max-age=60', 'set-cookie': 'a=1' },
    readRequest: {},
    stored: false,
    served: false,
  },
  ...(['x-api-key', 'x-ticket'] as const).flatMap((name): Row[] => [
    {
      name: `${name}: a response without public is not stored`,
      storeRequest: { [name]: 'k' },
      response: { 'cache-control': 'max-age=60' },
      readRequest: {},
      credentialHeaders: ['X-Ticket'],
      stored: false,
      served: false,
    },
    {
      name: `${name}: an anonymous entry without public is not served`,
      storeRequest: {},
      response: { 'cache-control': 'max-age=60' },
      readRequest: { [name]: 'k' },
      credentialHeaders: ['X-Ticket'],
      stored: true,
      served: false,
    },
    {
      name: `${name}: a public entry varying on it is not served`,
      storeRequest: {},
      response: { 'cache-control': 'public, max-age=60', vary: name },
      readRequest: { [name]: 'k' },
      credentialHeaders: ['X-Ticket'],
      stored: true,
      served: false,
    },
  ]),
  ...(['signs in', 'decides'] as const).flatMap((guard): Row[] => [
    {
      name: `a guard behind the cache ${guard}: not stored without public`,
      storeRequest: {},
      response: { 'cache-control': 'max-age=60' },
      readRequest: {},
      guard,
      stored: false,
      served: false,
    },
    {
      name: `a guard behind the cache ${guard}: stored with public`,
      storeRequest: {},
      response: { 'cache-control': 'public, max-age=60' },
      readRequest: {},
      guard,
      stored: true,
      served: true,
    },
  ]),
  {
    name: 'a guard behind the cache could not check the caller: not stored, even with public',
    storeRequest: {},
    response: { 'cache-control': 'public, max-age=60' },
    readRequest: {},
    guard: 'cannot check',
    stored: false,
    served: false,
  },
  ...['no-cache', 'public, no-cache', 'public, no-cache="x-a"', 'max-age=60, x="open'].map(
    (cacheControl): Row => ({
      name: `Cache-Control: ${cacheControl}`,
      storeRequest: {},
      response: { 'cache-control': cacheControl },
      readRequest: {},
      stored: false,
      served: false,
    }),
  ),
];

/** Runs one request through `middleware`; reports whether the handler ran. */
async function request(
  middleware: MiddlewareFunction,
  services: MockServiceRegistry,
  headers: Record<string, string>,
  row: Row,
): Promise<boolean> {
  const ctx: IRequestContext = createTestContext({
    request: { url: 'https://shop.test/catalog', method: 'GET', headers: new Headers(headers) },
    services,
  });
  let ran = false;
  await middleware(ctx, () => {
    ran = true;
    if (row.guard === 'signs in') ctx.request.user = { id: 'u1', roles: [] };
    if (row.guard === 'decides') markAccessDecided(ctx);
    if (row.guard === 'cannot check') {
      ctx.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
    }
    for (const flag of row.flags ?? []) ctx.state.set(flag, true);
    for (const [name, value] of Object.entries(row.response)) {
      ctx.response.header(name, value);
    }
    ctx.response.text('body');
    return Promise.resolve();
  });
  return ran;
}

/** Store then read through one middleware; returns the two outcomes. */
async function outcome(
  kind: 'cacheMiddleware' | 'cacheApiMiddleware',
  row: Row,
): Promise<{ stored: boolean; served: boolean }> {
  const services = new MockServiceRegistry();
  const store = new MapStore();
  const edge = new FakeCacheApi();
  services.register(CAPABILITIES.CACHE, store);
  services.register(CAPABILITIES.RUNTIME, createRuntimeServices());
  const options = {
    ...(row.credentialCookies === undefined ? {} : { credentialCookies: row.credentialCookies }),
    ...(row.credentialHeaders === undefined ? {} : { credentialHeaders: row.credentialHeaders }),
  };
  const middleware =
    kind === 'cacheMiddleware'
      ? cacheMiddleware(options)
      : cacheApiMiddleware({ cache: edge, ...options });
  await request(middleware, services, row.storeRequest, row);
  const stored = kind === 'cacheMiddleware' ? store.sets > 0 : edge.puts.length > 0;
  const ran = await request(middleware, services, row.readRequest, row);
  return { stored, served: !ran };
}

describe('one credential rule for cacheMiddleware and cacheApiMiddleware', () => {
  it.each(ROWS)('$name', async (row) => {
    const shared = await outcome('cacheMiddleware', row);
    const edge = await outcome('cacheApiMiddleware', row);
    expect(edge).toEqual(shared);
    expect(edge).toEqual({ stored: row.stored, served: row.served });
  });
});
