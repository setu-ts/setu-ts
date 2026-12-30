# @setu-ts/idempotency-plugin — replay keyed requests

**Add it:** `setu add idempotency` adds it and inserts `IdempotencyPlugin()` into a recognized
functional or full-stack `setu.config.ts`. It provides `CAPABILITIES.IDEMPOTENCY`
(`IIdempotencyService`).

## Replay a retried payment request

Authentication must establish a principal first. List this middleware after the route's guards and
validation:

```ts
import type { IRouterApi } from '@setu-ts/common';
import { idempotent } from '@setu-ts/idempotency-plugin';

export function registerPaymentRoutes(router: IRouterApi): void {
  router.post('/payments', {
    middleware: [idempotent({ required: true })],
    handler: (ctx) => ctx.response.status(201).json({ id: 'pay-1' }),
  });
}
```

## Behaviour the types do not show

- The default key comes from the Idempotency-Key header. Missing required keys answer 400 after the
  principal check; missing principals answer 401 by default, or 503/500 when authentication itself
  failed.
- A key with a different fingerprint answers 422; an active claim answers 409 with `Retry-After: 1`.
- A thrown error answered with 504 is recorded: a repeat gets the same 504 and the handler does not
  run. `onUnknownOutcome: 'release'` frees the key instead. It needs `errorHandler()`; an error
  inside `within` always frees the key.
- A repeat whose body was not stored carries `Idempotent-Body-Omitted: true`.
- `leaseMs` and `ttlMs` are milliseconds, defaulting to 60000 and 86400000 for HTTP.
- The default memory store is process-local; it cannot coordinate replicas. A completed record
  suppresses repeat processing only within the store's retention and claim limits.
- `key`, `fingerprint` and an ingress `scope` may be asynchronous functions that return text; a
  `key` function returns `undefined` for a missing key.
- Place `idempotent()` last so rejected guards or validation leave the key unused. Forward
  `derivedIdempotencyKey(ctx)` to a downstream provider that deduplicates.

## Other options

- `store` selects memory, Redis (`type: 'redis'`, `namespace`, `url` or `client`) or a custom store;
  on node-redis, `client: nodeRedisClient(url)`. `setu add idempotency --store redis` wires it on
  the Redis URL through the project's Redis client.
- `required: false` passes unkeyed requests; `response: 'status'` retains no body or headers.
- `idempotentIngress({ topics, jobNames })` builds a factory for the host's `behaviors` array. Work
  outside its allow-list passes through. `@UseIngressBehaviors(idempotentIngress({...}))`
  (`@setu-ts/decorator-plugin`) accepts the same factory on a decorated handler, resolved once at
  registration. Listed batch topics refuse. Unlisted topics pass. Set `queue` for a stable consumer
  ID across restarts.
- `within` needs `transactional: { store }` to commit work and the record together. Custom stores
  must use `DuplicateKeyError` from @setu-ts/common for claim races.
