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
- Edge hits skip the handler. Put per-route caching after guards. Put it before a middleware that
  opens a database transaction: inside one nothing is stored. Per-visitor responses are never
  stored, nor ones whose Vary names a request header beyond those in the README (Origin from CORS).
  Pair `cacheApiKey` with `purgeCacheApi` to evict.
- Pass the platform `waitUntil` so background work outlives the response.

## Other options

- For jobs, export `createQueueHandler(app)` as queue. Consumed queues need a `deadLetterQueue`
  (producer or false).
- For broker consumption, export `createMessagingHandler(app)` as queue. RPC replies via a Durable
  Object.
- `durableObject` supplies the rooms backplane. Export `createScheduledHandler(cron)` as scheduled
  for `WorkersCron`.
- Wrap and export the configured Durable Object classes using `RealtimeBackplaneObjectCore`,
  `DistributedLockObjectCore`, `ReplyInboxObjectCore` or `IdempotencyObjectCore`.
- `VectorizeVectorStore` serves vectors (namespace = scope; no `replaceSource`/`deleteScope`).
- R2 supports `putStream`. Missing reads throw `StorageObjectNotFoundError` from @setu-ts/common.
