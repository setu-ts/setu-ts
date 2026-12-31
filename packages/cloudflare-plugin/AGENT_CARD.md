# @setu-ts/cloudflare-plugin — use Workers bindings

**Add it:** on Workers, `setu add cloudflare` registers `CloudflarePlugin({ env })` or prints the
steps. Provides `CAPABILITIES.CLOUDFLARE` (`ICloudflareBindings`) and selected arm capabilities.

## Register platform cache and storage

```ts
import { CloudflarePlugin, type CloudflareWorkerEnv, type WaitUntilHost } from '@setu-ts/cloudflare-plugin';

export function bindings(env: CloudflareWorkerEnv, waitUntil: WaitUntilHost) {
  return CloudflarePlugin({
    env,
    waitUntil,
    requireBindings: ['CACHE_KV', 'UPLOADS'],
    cache: { binding: 'CACHE_KV', prefix: 'cache:', defaultTtlSeconds: 60 },
    storage: { binding: 'UPLOADS' },
  });
}
```

## Cache a public route at the edge

```ts
import type { IRouterApi } from '@setu-ts/common';
import { cacheApiMiddleware } from '@setu-ts/cloudflare-plugin';

export function registerCatalogRoutes(router: IRouterApi): void {
  router.get('/catalog', {
    middleware: [cacheApiMiddleware({ ttlSeconds: 60 })],
    handler: (ctx) => ctx.response.json([{ id: 'p1' }]),
  });
}
```

## Behaviour the types do not show

- Missing `requireBindings` entries fail registration; a missing binding throws
  `CloudflareBindingMissingError`.
- Omitted arms register nothing. Cache supplies `CAPABILITIES.CACHE` (`ICacheStore`), storage
  `CAPABILITIES.STORAGE` (`IStorage`); named arms derive separate tokens.
- KV and edge TTLs use seconds. KV: omitted means no expiry; nonfinite throws; ≤0 deletes.
- The edge cache is per datacenter; without one, middleware passes through.
- Edge hits skip the handler. Put per-route caching after guards. Never stored: per-visitor
  responses, those with a Vary header not in the README (Origin from CORS), and any made inside a
  database transaction. Pair `cacheApiKey` with `purgeCacheApi` to evict.
- Pass `waitUntil` so background work outlives the response.

## Other options

- For jobs, export `createQueueHandler(app)` as queue. Consumed queues need a `deadLetterQueue`
  (producer or false).
- For broker consumption, export `createMessagingHandler(app)` as queue. RPC replies via a Durable
  Object.
- `durableObject` supplies the rooms backplane. Export `createScheduledHandler(cron)` as scheduled
  for `WorkersCron`.
- Export a Durable Object class per feature, wrapping its core: `RealtimeBackplaneObjectCore`,
  `SessionObjectCore`, `RateLimitObjectCore` (README has the rest).
- `VectorizeVectorStore` serves vectors (namespace = scope; no `replaceSource`/`deleteScope`).
- `D1Adapter`: declare boolean, date, JSON columns in `types`.
- R2 `putStream` needs `contentLength` for your own streams.
