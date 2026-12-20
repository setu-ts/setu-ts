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

- The middleware sets `X-Cache`: `MISS` (handler ran), `HIT` (replayed), `COALESCED` (concurrent
  miss shared one run).
- Caches GET and HEAD only, status `200` — never a stream, cookie-setting, private, no-store,
  malformed, `Vary: *` or session-flagged one. Vary Cookie/Authorization or a session read: only
  without either. Credentialed: public only. Key: method, URL, tenant, locale.
- `get` returns `null` for an absent or expired key, never `undefined`; memory values are JSON
  copies.
- `ttlSeconds` is seconds; omitted, `defaultTtl` applies; 0 or less stores nothing; NaN throws.
- `CAPABILITIES.CACHE` resolves only after `app.start()`.

## Other options

- `CachePlugin({ store: 'redis', options: { url } })` uses Redis (install `ioredis`); node-redis via
  a helper. `'noop'` disables caching.
- Middleware options: `key(ctx)`, `vary(ctx)`, `bypass(ctx)`, named `store` and `credentialCookies`
  (omitted: any cookie counts).
- The registry returns `ICacheStore`. Check for `getOrSet` before using `ICacheService` from
  @setu-ts/common. `CachePlugin` supplies it, while Workers KV supplies a plain store. The third
  argument is TTL seconds or `GetOrSetOptions`. `staleSeconds` allows one background refresh.
  Transactional misses cache only after commit. Stale refreshes wait until settlement.
- `store: 'custom'` wraps an app-built `ICacheStore` supplied as `options.store`.

<!-- card-allow: X MISS HIT COALESCED key vary bypass -->
