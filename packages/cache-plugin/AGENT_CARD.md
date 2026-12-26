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

- The middleware sets `X-Cache`: `MISS` (handler ran), `HIT` (replayed), `COALESCED` (shared an
  equal request's run).
- Caches GET and HEAD only, status `200`, for 60 seconds by default. Never a stream, a
  cookie-setting, private, no-store, no-cache or `Vary: *` response. One entry per `Vary` variant.
- Put it after the guard: a `HIT` runs nothing behind it. Callers with a credential get and store
  only `public` responses.
- Remove a stored response with `cache.delete(cachedResponseKey(fullUrl, { tenantId }))`.
- `get` returns `null` for an absent or expired key, never `undefined`; memory and Redis keep JSON
  copies.
- `ttlSeconds` is seconds; omitted, `defaultTtl` applies, and without one the entry never expires; 0
  or less stores nothing; NaN throws.
- Inside `db.transaction()`, `set` writes after the commit.
- A failed `getOrSet` load rejects every caller that waited for it, unless the first caller was
  cancelled (an `AbortError` or a text): then another caller loads. Set `joinTimeoutMs` (5000) above
  your slowest loader, or its value may never be stored.
- Redis keys start with `cache:default:`; `clear()` rejects with `prefix: ''`.
- `CAPABILITIES.CACHE` resolves only after `app.start()`.

## Other options

- `CachePlugin({ store: 'redis', options: { url } })` uses Redis (install `ioredis`); node-redis via
  a helper. `'noop'` disables caching.
- Middleware options: `key(ctx)`, `vary(ctx)`, `bypass(ctx)`, named `store` and `credentialCookies`
  (omitted: any cookie counts), `credentialHeaders`.
- The registry returns `ICacheStore`. Check for `getOrSet` before using `ICacheService` from
  @setu-ts/common. `CachePlugin` supplies it, while Workers KV supplies a plain store. The third
  argument is TTL seconds or `GetOrSetOptions`. `staleSeconds` allows one background refresh. Then
  only `getOrSet` with `staleSeconds` sees an entry past its TTL.
- `store: 'custom'` wraps an app-built `ICacheStore` supplied as `options.store`.

<!-- card-allow: X MISS HIT COALESCED key vary bypass -->
