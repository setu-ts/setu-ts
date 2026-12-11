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
import { CAPABILITIES, type ICacheStore } from '@setu-ts/common';

const cache = ctx.services.get<ICacheStore>(CAPABILITIES.CACHE);
await cache.set('rates', { eur: 1.1 }, 300);
const rates = await cache.get<{ eur: number }>('rates');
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
- `cacheMiddleware` also takes `key(ctx)`, `vary(ctx)`, `bypass(ctx)` and a named `store`.
- `CacheService.getOrSet(key, factory, ttl)` coalesces cold reads; the capability is typed as
  `ICacheStore`, so narrow with `cache instanceof CacheService`. `staleSeconds` serves a stale value
  during ONE background refresh, writing only over the stale entry it replaces (a `delete`, `set` or
  `clear` wins only before its re-read); a plain miss is last-writer-wins. Inside an open
  transaction a miss runs its loader joined, caches only after commit; a stale hit refreshes after
  the transaction ends. Token: `transactionScope`, bare by default.
- `store: 'custom'` wraps an app-built `ICacheStore` (`options.store`, required there, refused
  elsewhere), same TTL rule; `store.clear()` clears the ENTIRE store, not only plugin keys.

<!-- card-allow: X MISS HIT COALESCED key vary bypass -->
