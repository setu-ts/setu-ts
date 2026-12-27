# @setu-ts/cache-plugin — response and value caching

**Add it:** `setu add cache` inserts `CachePlugin()`; `--store redis` wires Redis. Provides
`CAPABILITIES.CACHE`.

## Cache a route's response

Put `cacheMiddleware` on the route:

```ts
import type { IRouterApi } from '@setu-ts/common';
import { cacheMiddleware } from '@setu-ts/cache-plugin';

export function registerProductRoutes(router: IRouterApi): void {
  router.get('/products', {
    middleware: [cacheMiddleware({ ttlSeconds: 60 })],
    handler: (ctx) => ctx.response.json([]),
  });
}
```

## Cache a value

```ts
import { CAPABILITIES, type ICacheService } from '@setu-ts/common';

const store = ctx.services.get(CAPABILITIES.CACHE);
if (!('getOrSet' in store) || typeof store.getOrSet !== 'function') {
  throw new Error('This cache provider does not support getOrSet');
}
const cache = store as ICacheService;
const rates = await cache.getOrSet('rates', async () => ({ eur: 1.1 }), { ttlSeconds: 300 });
```

## Behaviour the types do not show

- `X-Cache`: `MISS` (handler ran), `HIT` (replayed), `COALESCED` (shared another run).
- Caches GET and HEAD, status `200`, 60 seconds by default. Never a stream, a cookie-setting,
  private, no-store, no-cache or `Vary: *` response. One entry per Vary variant.
- Put it after the guard: a `HIT` runs nothing behind it. Callers with a credential get and store
  only `public` responses.
- Remove a stored response with `cache.delete(cachedResponseKey(fullUrl, { tenantId }))`.
- `get` returns `null` for an absent or expired key; memory and Redis keep JSON copies.
- Without `ttlSeconds`, `defaultTtl` applies; without both, no expiry. 0 or less stores nothing.
- Inside `db.transaction()`, `set` writes after the commit.
- A failed `getOrSet` load rejects every waiting caller, unless the first was cancelled. Set
  `joinTimeoutMs` (5000) above your slowest loader.
- Redis keys start with `cache:default:`; `cache.clear()` rejects with `prefix: ''`.
- `CAPABILITIES.CACHE` resolves only after `app.start()`.

## Other options

- `CachePlugin({ store: 'redis', options: { url } })` needs `ioredis`; node-redis via a helper.
  `'noop'` caches nothing.
- Middleware: `key(ctx)`, `vary(ctx)`, `bypass(ctx)`, `store`, `credentialCookies` (omitted: any
  cookie counts), `credentialHeaders`.
- The registry returns `ICacheStore`: check for `getOrSet` before using `ICacheService`. Workers KV
  has none. Its third argument is TTL seconds or `GetOrSetOptions`; `staleSeconds` allows one
  background refresh.
- `store: 'custom'` wraps an app-built `ICacheStore` given as `options.store`.

<!-- card-allow: X MISS HIT COALESCED key vary bypass -->
