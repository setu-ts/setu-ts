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

- The default key comes from the Idempotency-Key header. A missing required key answers 400, after
  the principal check; a missing principal 401, or 503/500 when authentication failed.
- A key with a different fingerprint answers 422; an active claim answers 409 with `Retry-After: 1`.
- A thrown error the error handler answers with 504 is recorded and replayed, unless
  `onUnknownOutcome` is `'release'`.
- A replay whose body was not stored carries `Idempotent-Body-Omitted: true`.
- `leaseMs` and `ttlMs` default to 60000 and 86400000 ms for HTTP.
- The default memory store cannot coordinate replicas. A completed record suppresses repeats only
  within the store's retention and claim limits.
- `key`, `fingerprint` and an ingress `scope` may be asynchronous functions that return text; a
  `key` function returns `undefined` for a missing key.
- Place `idempotent()` last so rejected guards or validation leave the key unused. Forward
  `derivedIdempotencyKey(ctx)` to a deduplicating provider.

## Other options

- `store` selects memory, Redis (`type: 'redis'`, `namespace`, `url` or `client`) or a custom store;
  on node-redis, `client: nodeRedisClient(url)`. `setu add idempotency --store redis` wires it on
  the Redis URL through the project's Redis client.
- `required: false` passes unkeyed requests; `response: 'status'` retains no body or headers.
- `idempotentIngress({ topics, jobNames })` builds a factory for the host's `behaviors` array. Work
  outside its list passes. `@UseIngressBehaviors(idempotentIngress({...}))`
  (`@setu-ts/decorator-plugin`) accepts the same factory on a decorated handler. Listed batch topics
  refuse. Set `queue` for a stable consumer ID across restarts.
- `within` needs `transactional: { store }` to commit work and the record together. Custom stores
  use `DuplicateKeyError` from @setu-ts/common for claim races.
