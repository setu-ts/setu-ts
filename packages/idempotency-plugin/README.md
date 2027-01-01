# @setu-ts/idempotency-plugin

A repeated HTTP request, queue job or broker message is recognised by its key: a repeat of completed
work is **answered from its record or skipped** instead of running again. One core state machine —
`claim(key, fingerprint, lease)` → `claimed` with a token, then `complete(token, record)` or
`release(token)` — sits behind one store port in `@setu-ts/common`, with an in-process store and two
cross-replica stores (Redis and a Cloudflare Durable Object). Two entry points reach it: a
route-level `idempotent(options)` middleware plus an `@Idempotent()` decorator for HTTP, and an
ingress behaviour `idempotentIngress(options)` for queue jobs and broker messages.

The guarantee this package delivers is **no duplicate processing within the limits of the store** —
it is not, and does not claim to be, a single-execution guarantee. It is the first of three
guarantees; the other two are out of scope here:

1. **No duplicate processing.** A second arrival of a key whose work completed is answered from the
   record (HTTP) or skipped (ingress); a concurrent second arrival is refused (`409` on HTTP, a
   retryable rejection on ingress).
2. **The work and its record committed together** — tier C
   ([`within`](#tier-c-the-work-and-its-record-commit-together)) delivers this for database work:
   the claim, the business writes and the record commit in ONE transaction. Side effects outside
   that transaction are still at-least-once (guarantee 3).
3. **External side effects once** — achievable only by forwarding a derived key (see
   [`derivedIdempotencyKey`](#forwarding-a-key-to-a-provider)) to a provider that de-duplicates.

## Installation

```bash
npm install @setu-ts/idempotency-plugin
# Deno: deno add npm:@setu-ts/idempotency-plugin
```

The Redis store lazy-loads the optional peer `ioredis`:

```bash
npm install ioredis
# Deno: deno add npm:ioredis
```

Without it, startup fails with `OptionalDependencyUnavailableError` naming `ioredis`.

To use node-redis instead, inject it through the client arm —
`{ type: 'redis', namespace, client: fromNodeRedis(createClient({ url })) }` (`fromNodeRedis` from
`@setu-ts/common`, `createClient` from `redis`) — and `ioredis` is not needed. The store leaves a
client you created open: call its `quit()` when your application stops. It closes one made by a
factory, `fromNodeRedis(() => createClient({ url }))`. See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { IdempotencyPlugin, idempotent } from '@setu-ts/idempotency-plugin';

const app = createApplication({
  plugins: [RuntimePlugin(), IdempotencyPlugin({ store: { type: 'memory' } })],
});

app.router.post('/payments', {
  middleware: [idempotent()],
  handler: (ctx) => ctx.response.status(201).json({ id: 'pay-1' }),
});

await app.start({ port: 3000 });
```

The route needs an authenticated principal (`ctx.request.user`), so put the application's
authentication middleware before `idempotent()` (see [Placement](#placement)). A route with no
authentication answers `401` until it sets `idempotent({ principal: 'optional' })`; read step 4 of
[The HTTP check order](#the-http-check-order) first — anonymous callers share one scope. With
`required: false`, a request without a key reaches the handler with no principal check, so guard the
route itself; `idempotent()` is not an access check.

## Placement

**List `idempotent()` LAST in the route's `middleware` array — after guards and validation.** An
unkeyed or invalid request that never reaches the store must not consume a key, and a request that
fails validation must be retryable with the same key. `@Idempotent()` is appended by the decorator
plugin after every band of the route's chain except `@UseMiddleware` entries declared with
`position: 'after-idempotency'`, for the same reason.

## The HTTP check order

The middleware runs these steps in this order:

1. **Safe method** — `GET`, `HEAD`, `OPTIONS` pass through with no store call.
2. **Key extraction** — from the configured header (default `Idempotency-Key`), a body field, or a
   function, which may be asynchronous. `bodyField` reads JSON, URL-encoded and multipart bodies; a
   file is an invalid key. A function returns `undefined` for a missing key; any other value that is
   not usable text is an invalid key.
3. **Missing key with `required: false`** passes through, before any principal check.
4. **Principal** — `principal: 'required'` (the default) answers `401` when no principal is present.
   When nobody could tell who the caller is, because authentication itself failed, both modes answer
   `503` (or `500` when a callback answered with an unusable user) and no key is claimed. A
   `ctx.request.user` whose `id` is not non-empty text throws `TypeError`. With
   `principal: 'optional'`, every anonymous request shares one scope, so an anonymous caller who
   sends another anonymous caller's key is served that caller's stored response. Pair it with
   `response: 'status'` unless the response is safe to show any anonymous caller.
5. **Missing key with `required: true`** answers `400`; an invalid key answers `400`.
6. **Fingerprint** — by default a SHA-256 over the method, path, raw query, content-type and body
   bytes. A multipart form is compared by its fields and files in order (name, value, file name,
   type and content), as `ctx.request.formData()` returns them, so the boundary does not matter. A
   form without any field is compared by its raw bytes, the boundary included. The form token of
   session-plugin's form CSRF is left out of both form encodings. A `fingerprint` function, which
   may be asynchronous, returns text instead (empty text counts); any other answer throws
   `TypeError` before a key is claimed.
7. **Scope and key derivation**, then **claim**.
8. **Outcome** — replay, or an error status.

| Condition                      | Status       |
| ------------------------------ | ------------ |
| no principal (`required`)      | `401`        |
| authentication itself failed   | `503`, `500` |
| key missing (`required: true`) | `400`        |
| key invalid                    | `400`        |
| fingerprint mismatch           | `422`        |
| claim in progress              | `409`        |
| recorded timeout               | `504`        |
| capacity exceeded              | `429`        |
| claim failed / bad record      | `503`        |

With `errorHandler({ format: 'rfc9457' })`, the `409` has the type
`https://setu-ts.dev/errors/idempotency-key-in-use` and the `422`
`https://setu-ts.dev/errors/idempotency-key-reused`. The `409` carries `Retry-After: 1`.

<!-- version:history -->

`@setu-ts/openapi-plugin` documents this table for every non-GET/HEAD/OPTIONS route that carries the
middleware (`deriveErrorResponses`, on by default): `400`, `409`, `422`, `429`, and `401` unless the
route sets `principal: 'optional'`, plus `Idempotent-Replayed` on its success responses. The brand
records the principal rule as `principalRequired` (since 0.13.0). `503` (a store fault, or
authentication that failed), a recorded `504`, `Idempotent-Body-Omitted` and the `409`'s
`Retry-After` are not documented.

## Failure classification

After a claim, the middleware runs the handler and then:

- a **thrown** error the client is answered with `504` for is recorded: see
  [below](#when-the-outcome-of-a-write-is-unknown);
- any other **thrown** error — including a thrown 4xx — releases the claim and rethrows the original
  error;
- a **returned** `2xx`/`4xx` (except `408`, `425`, `429`) is recorded;
- a returned `5xx`, `408`, `425`, `429`, or any status below `200` is released, not recorded. This
  is a deliberate departure from providers that replay `500`s.

The caller sees the response the handler produced, even if `complete` or `release` failed. After a
failed `complete` the record stays in-progress: a retry inside the lease gets `409`, a retry after
it re-executes.

**Set `leaseMs` above the longest run of the handler.** The claim is held for `leaseMs` (default
60,000 ms for HTTP). When the handler takes longer, a repeat can claim the key and run it a second
time: `idempotent({ leaseMs: 180_000 })`.

### When the outcome of a write is unknown

A call that times out or loses its connection may still have done its work. Running the handler
again could then do it twice, so the key keeps the `504`: a repeat gets the same `504` with
`Idempotent-Replayed: true`, and the handler does not run. The record lives for `ttlMs`.

This holds for every error the handler throws that is answered with `504`: a database, mail or
broker call, a time limit of `resilience-plugin`, or the application's own. It needs
`errorHandler()`: without it such an error is answered with `500` and not recorded, and the key is
freed. A `504` the handler returns itself frees the key too.

When a time limit throws a `504` while the handler is still running, a repeat gets `409` until the
handler ends, and then the `504`. The handler's late answer is not stored. If the handler never
ends, the key stays claimed for `leaseMs`; after that a repeat runs the handler again.

- **A time limit inside `idempotent()` must throw.** One that writes a `504` itself frees the key
  while the handler is still running.
- **An `onResponse` hook that waits must run after the hook of `IdempotencyPlugin`.** Otherwise,
  when the handler ends meanwhile, its late answer can be stored, or the key is freed and a repeat
  runs the handler again. Hooks run in the order the plugins register: dependencies first, then the
  lower `priority` (`IdempotencyPlugin` has 500), then the order in `plugins`.
- **Two other waits have the same effect:** a middleware outside `errorHandler()` that waits after
  `next()`, and, with the time limit registered before `idempotent()`, a `respond` function of
  `errorHandler()` that waits.
- **A later `onResponse` hook does not change what is stored.** A change it makes to the `504` is
  sent but not stored, and a `504` it sets in place of another status is not stored at all.

What to do about an unknown outcome:

- **What the client does:** check whether the work was saved. If it was not, send the request with a
  new key.
- **A lost read counts too**, because the error does not say which call was lost. For a handler that
  only reads, or that is safe to run twice, set `idempotent({ onUnknownOutcome: 'release' })`: the
  key is freed and a repeat runs the handler. When the time limit is registered before
  `idempotent()`, the key is settled by what the handler answers after the limit.
- **An error inside `within`'s callback** releases the key: its transaction was rolled back. Throw a
  new error each time: one error object kept in a constant releases every key it is thrown for.
- Queue jobs and broker messages behind `idempotentIngress` run again after any thrown error.

A plain `fetch` with `AbortSignal.timeout()` still answers 500 if the timeout escapes the route
through `errorHandler()`. To answer 504, import `withHttpStatusHint` from `@setu-ts/common` and use
these two lines in the catch block for that fetch. Here `timeoutHint` is
`{ status: 504, title: 'Gateway Timeout', detail: 'The upstream service did not answer.' }`.

```typescript
if (error instanceof DOMException && error.name === 'TimeoutError') throw withHttpStatusHint(error, timeoutHint);
throw error;
```

## Replay rules

A replay writes the stored status and headers, adds `Idempotent-Replayed: true`, and sends the
stored body. Only an ALLOW list of headers is stored and replayed; a fixed DENY list (`Set-Cookie`,
`Content-Language`, `RateLimit-*`, `Retry-After`, `X-Request-Id`, `traceparent`, `Date`,
`Content-Length`, …) is never stored and is refused in `replayHeaders`. The stored record is
re-validated on every replay (status `200`–`499` or `504`, current allow/deny lists, body size), so
a tampered record answers `503` instead of being replayed. The record holds the answer as it left
`idempotent()`: when a middleware outside it rewrites the first answer with `json()`, a replay can
have another `Content-Type`, such as `application/problem+json`.

**A response whose body was not stored** is replayed with its status and
`Idempotent-Body-Omitted: true`. That is every body with `response: 'status'`, a stream, and a body
larger than `maxResponseBytes` (default 262,144 bytes). It is also a body that is not a JSON object
on a route with `redaction`, and a record larger than the store allows. When the client sees the
header, it can read the resource again.

**Query order matters.** The default fingerprint hashes the raw query exactly as received, so
`?a=1&b=2` and `?b=2&a=1` fingerprint differently.

## From a browser

A keyed request carries a non-safelisted header, so a cross-origin browser call is preflighted. The
`corsMiddleware` from `@setu-ts/http-security-plugin` must allow it and expose the replay header:
`allowedHeaders` must include `idempotency-key`, and
`exposedHeaders: ['idempotent-replayed', 'idempotent-body-omitted', 'retry-after']` is needed for
the page to read those headers. The CORS middleware must run before `idempotent()`: a replay only
adds headers, so the exposed list survives it.

Send the key per call through the generated operation's trailing `request` parameter
(`request?: OperationRequestOptions`): `api.createOrder({ body }, { idempotencyKey })`.
`ClientOptions.idempotency` (`ClientIdempotencyOptions`) generates a key by default for `POST` and
`PATCH`; `ClientOptions.headers` carrying the key header is refused while it is configured, so the
per-call `idempotencyKey` is the way to reuse one key across SDK client instances acting for the
same principal (a retry after a page reload, say). Records are scoped by the authenticated identity,
so on a route with `principal: 'required'` (the default) another principal's request with the same
key runs its own work rather than replaying yours. That isolation holds only for authenticated
callers and a correctly built scope: on a `principal: 'optional'` route every anonymous caller
shares one scope, so a caller who guesses another anonymous caller's key is served that caller's
stored result (see [the HTTP check order](#the-http-check-order)). Generate keys with enough entropy
to be unguessable, and pair such a route with `response: 'status'` unless its response is safe to
show any anonymous caller.

A custom key header is renamed in three places: the route's `key: { header }`,
`ClientIdempotencyOptions.header` on the SDK side, and the CORS `allowedHeaders` entry (the
preflight must allow the header the SDK sends under its new name).

## Ingress: the allow-list and the consumer identity

`idempotentIngress(options)` acts only on an explicit `topics` (broker) and/or `jobNames` (queue)
allow-list. Everything else — including every `scheduler` and `websocket` envelope, and the realtime
backplane's topic — passes through untouched, with no store call.

The key includes the **consumer** identity (`IngressContext.consumer`), so two subscribers on one
topic each run once rather than one being skipped as a "duplicate". On a listed topic, **pass
`queue` to `subscribe` for competing-consumer subscriptions**; a queue-less subscription's consumer
id is per process, so a redelivery to another replica is not de-duplicated.

The `key`, `fingerprint` and `scope` functions may be asynchronous; the work runs only after they
have answered.

On a listed topic or job with no key, the behaviour throws a named refusal: a queue job dead-letters
after its attempts, and a broker redelivers per its own policy.

**The decorator form.** A broker or queue handler written with `@setu-ts/decorator-plugin` passes
the factory straight to `@UseIngressBehaviors` — it is resolved once per method at registration,
against the service registry:

```typescript
import { Subscribe, UseIngressBehaviors } from '@setu-ts/decorator-plugin';
import { idempotentIngress } from '@setu-ts/idempotency-plugin';

class Orders {
  @Subscribe('orders')
  @UseIngressBehaviors(idempotentIngress({ topics: ['orders'] }))
  onOrder(_message: unknown): void {}
}
```

The idempotency plugin must be registered alongside it. A queue-less subscription's consumer id is
unique per process, so its dedupe records survive a restart only when the subscription declares a
`queue`.

**Batches.** A batch delivery has no per-message idempotency key — its envelope carries no headers
and its payload is an array — so a LISTED topic delivered as a batch is refused with a plain `Error`
naming the topic and the way out (consume it per message, or remove the topic from the allow-list).
An unlisted topic passes through untouched, as every other envelope does.

## Store guarantees

| Tier | Store                    | Claim atomicity                      | Across replicas | Crash mid-work                                | Clock               |
| ---- | ------------------------ | ------------------------------------ | --------------- | --------------------------------------------- | ------------------- |
| A    | memory                   | one event-loop turn                  | No              | the record dies with the process              | `runtime.hrtime()`  |
| B    | Redis (Lua)              | one `EVAL`                           | Yes             | the record survives; takeover after the lease | Redis server `TIME` |
| B    | Durable Object           | one object per key; input gate       | Yes             | the record survives; takeover after the lease | DO `now()`          |
| C    | the application database | one transaction, claim created first | Yes             | the record and the work commit together       | `runtime.now()`     |

Tier A on Cloudflare Workers is per isolate — use the Durable Object store there. The ingress entry
point is not available on Workers in this release.

### Tier C: the work and its record commit together

`within(options, fn)` is tier C, for a handler that owns a database transaction. It opens ONE
transaction, creates a claim row in it FIRST, runs `fn` with that transaction's unit of work,
creates a result row holding `fn`'s JSON result, and commits — so the work and its idempotency
record are all-or-nothing. A repeated key whose record is committed returns the stored result
without running `fn` (`replayed: true`); a concurrent duplicate loses the race on the claim's
primary key and its business writes roll back with it, then it replays the winner's result — or,
where the backend reports a write conflict before the winner committed, rejects with a retryable
`409` (which `@setu-ts/sdk`'s keyed client retries). An application-supplied transactional store
must raise `DuplicateKeyError` to signal a key held by another call. Only that class and the
`duplicate-key`, `write-conflict` or `lock-timeout` problem types count as holder conflicts. The
duplicate-key type also recognises errors from another copy of common. A foreign-key violation or a
status-only `409` is `store-failed` (`503`).

On both the first call and a replay, `value` is the JSON round trip of what `fn` returned: a `Date`
becomes an ISO string, `undefined` object members are absent, and nested `toJSON()` methods
determine their stored representation. A `void` result remains `undefined`.

`scope` is REQUIRED and must be built ONLY from authenticated identity (typically
`JSON.stringify([tenantId, principalId])`); `''` declares the record global on purpose. Do not join
parts with a separator that can appear inside them: distinct identities can collide. The raw key,
scope and namespace are never stored — only their derived hashes.

Configure it with `IdempotencyPlugin({ transactional: { store } })`, where `store` is
`createDatabaseIdempotencyStore()` from `@setu-ts/database-plugin` (or any
`ITransactionalIdempotencyStore`). The store is resolved and `verify()`d at `onInit`.
`idempotency.transactional` is `true` exactly when the option was given, from registration on: it
reports configuration, not readiness, so a plugin that needs `within` can refuse at its own
`register` (AgentRunsPlugin does).

The default purge is scheduled, so the example registers `SchedulerPlugin()`. Without
`CAPABILITIES.SCHEDULER`, startup rejects with `IdempotencyConfigurationError`. Alternatively set
`transactional.purge: { schedule: false }` and call `idempotency.purgeTransactional()` yourself.
That alternative is mandatory on Workers, where `SchedulerPlugin` throws; call the purge from a Cron
Trigger.

A handler that creates an order calls `within` itself, because middleware cannot own the handler's
transaction. The scope comes from the authenticated principal and tenant only — never from the
request body — and is encoded with `JSON.stringify`, so no tenant or user id can be crafted to
collide with another's:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IIdempotencyService } from '@setu-ts/common';
import { createDatabaseIdempotencyStore, DatabasePlugin } from '@setu-ts/database-plugin';
import type { IUnitOfWork } from '@setu-ts/database-plugin';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DatabasePlugin(),
    SchedulerPlugin(),
    IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore() } }),
  ],
});

app.router.post('/orders', async (ctx) => {
  const key = ctx.request.headers.get('Idempotency-Key');
  const principal = ctx.request.user?.id;
  if (key === null || principal === undefined) {
    return ctx.response.status(400).json({ error: 'an authenticated, keyed request is required' });
  }
  const body = await ctx.request.json<{ item: string }>();
  const idempotency = ctx.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY);
  const { value, replayed } = await idempotency.within<{ id: string }, IUnitOfWork>(
    {
      key,
      namespace: 'orders.create',
      scope: JSON.stringify([ctx.request.tenant?.id ?? null, principal]),
      fingerprint: body,
    },
    async (uow) => {
      const order = { id: crypto.randomUUID(), item: body.item };
      await uow.getRepository('Order').create(order);
      return { id: order.id };
    },
  );
  return ctx.response.status(replayed ? 200 : 201).json(value);
});
```

| Backend                         | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| memory                          | Supported, single process.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| PostgreSQL (Drizzle)            | Supported; a loser's claim insert blocks on the primary key until the winner commits, then replays. Each blocked loser holds a pooled connection for the length of `fn`.                                                                                                                                                                                                                                                                                          |
| PostgreSQL (Prisma)             | As Drizzle: a concurrent loser blocks on the winner's claim insert before running `fn`, then replays. Prisma's transaction timeout does not interrupt that wait (measured with a 1 s loser timeout against a winner holding the key 8 s: the loser waited and replayed). A loser whose own work exceeds its timeout answers `'store-failed'` (`503`); there is no timeout-to-`409` mapping.                                                                       |
| SQLite (Drizzle, `node:sqlite`) | Supported; one writer at a time.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| D1                              | Supported through `DatabasePlugin({ type: 'custom', adapter: D1Adapter })`; writes are deferred to one batch at commit, so `fn` runs before a concurrent duplicate is refused — its outside effects run for both.                                                                                                                                                                                                                                                 |
| MongoDB replica set             | Supported; a loser is an immediate write conflict.                                                                                                                                                                                                                                                                                                                                                                                                                |
| MongoDB standalone              | Refused, `'mongodb-standalone'`.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| DynamoDB                        | Supported (deferred, `TransactWriteItems`); a concurrent loser replays the winner's result, or rejects `'conflict'` when service transactions overlap. The `TransactionConflictException` outcome is documented-unverified on DynamoDB Local. Writes are deferred, so `fn` runs for both calls: database writes commit once, outside effects run twice. Reads are eventually consistent, so a sequential repeat inside the consistency window can run `fn` again. |
| Cosmos DB                       | Refused, `'cosmos-unsupported'`.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Bigtable                        | Refused, `'bigtable-unsupported'`.                                                                                                                                                                                                                                                                                                                                                                                                                                |

**Not verified:** DynamoDB's overlapping-service `TransactionConflictException` outcome on DynamoDB
Local. Tier C was driven against a real Prisma 7.10 client on PostgreSQL once, by hand; the
committed real-backend suite uses Drizzle.

**Expiry and retention.** A record is authoritative from commit until the scheduled purge deletes
it; `expiresAt` (from `within`'s `ttlMs`, default 86,400,000 ms) only makes it ELIGIBLE. `within`'s
`ttlMs` must be an integer from 60,000 ms (one minute) to 2,592,000,000 ms (30 days); outside that
range every call fails with an `IdempotencyConfigurationError` that names `within.ttlMs`. The purge
deletes up to `purge.batch` (default 100) eligible records every `purge.intervalMs` (default
60,000), so **the table stays bounded only while inflow stays below that rate**. A key reused after
`ttlMs` replays until the purge runs. On Workers, set `purge: { schedule: false }` and call
`service.purgeTransactional()` from a Cron Trigger.

**Known purge race.** Two purges running at once (two replicas, or a manual `purgeTransactional()`
beside the scheduled one) can delete a record that a client re-created in the moment between them,
so a retry of that request runs `fn` again. The purge re-reads each record inside its delete
transaction, which closes the window on MongoDB and narrows it elsewhere to about one round trip on
PostgreSQL (READ COMMITTED) and to the commit of the deferred batch on DynamoDB and D1. The portable
repository does offer a conditional delete (`deleteWhere(id, where)`), but the purge does not use
it: a record is two rows (`id` and `${id}.r`) that must go together. Run the scheduled purge on one
replica if a key can be reused right after it expires.

### Memory store capacity

The memory store caps each scope at `maxEntriesPerScope` (default 1,000) and the whole store at its
global entry and byte caps. A scope is the tenant and principal a key is derived for. A caller over
its scope's cap gets `429` while callers in other scopes still claim, but only until the GLOBAL cap
fills, after which every new claim gets `503`. One principal can occupy several scopes when the
tenant is chosen by the client (for example a tenant read from a request header), so the per-scope
cap alone does not stop one caller filling the store. Rate-limit upstream, or resolve the tenant
from a verified source.

### Redis durability caveat and version floor

A completed Redis record survives only under `maxmemory-policy noeviction` **and** persistence that
does not drop acknowledged writes on failover. Under any eviction policy, or when an asynchronous
replica is promoted after a primary dies, a completed record can vanish and the next duplicate
executes. The store warns at connect time when `maxmemory-policy` is not `noeviction`. Redis **≥ 5**
is required: `TIME` inside a script is safe only under script-effects replication, the default from
Redis 5.

### The queue retry span versus the lease

A lease held by a crashed holder blocks redeliveries of its key until it lapses; each redelivery
inside the lease is refused `in-progress`, which consumes a queue attempt. The retry span (the sum
of `computeBackoffMs(2..maxAttempts)`) must EXCEED the lease: with the default backoff and the
default 30 s ingress lease that means `defaultMaxAttempts ≥ 6`. The queue's retry configuration is
not readable from this plugin, so this is documented, not checked.

## Principal identity

A principal's identity is its `IPrincipal.id` alone — the type carries no issuer or strategy member.
An application authenticating through more than one issuer MUST ensure principal ids are unique
across them (for example by prefixing them in the strategy); otherwise two issuers' identical
subjects share a scope.

## Multi-replica deployments

Use the Redis or Durable Object store, each with a **required, per-application `namespace`** so two
applications sharing a backend never read each other's records.

## Retention and personal data

Completed records live for `ttlMs` (default 24 h). A stored response may hold personal data and
secrets at rest for that time, so retention counts toward the data inventory and erasure timelines.
Use `response: 'status'` and/or `redaction` where a body must not be stored. Note that in status
mode the **fingerprint** — an unsalted SHA-256 of the request body — is still stored, so a
low-entropy body (a short code, a PIN) can be confirmed by brute force from it.

## Forwarding a key to a provider

```typescript
import { derivedIdempotencyKey, idempotent } from '@setu-ts/idempotency-plugin';

app.router.post('/charges', {
  middleware: [idempotent()],
  handler: (ctx) => {
    // `key` is stable per principal + namespace + client key; forward it to a
    // provider that de-duplicates.
    const key = derivedIdempotencyKey(ctx) ?? '';
    return ctx.response.status(201).json({ forwardedKey: key });
  },
});
```

## What this mechanism is not

- It is **not** a substitute for a business uniqueness constraint ("one payroll run per company and
  period") — that is a unique index, not an idempotency key.
- It does **not** de-duplicate scheduler ticks; those are already slot-locked.
- It does **not** make an outbound call happen once, unless the provider de-duplicates on the key
  you forward.

## The IETF draft

The `Idempotency-Key` header and the status codes follow
[draft-ietf-httpapi-idempotency-key-header](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/),
**draft-07, expired**. It is cited for the header field and the `400`/`409`/`422` semantics this
package implements.

## Exports

| Export                                 | Kind      |
| -------------------------------------- | --------- |
| `derivedIdempotencyKey`                | function  |
| `IdempotencyPlugin`                    | function  |
| `idempotent`                           | function  |
| `idempotentIngress`                    | function  |
| `IdempotencyConfigurationError`        | class     |
| `IdempotencyRefusedError`              | class     |
| `IdempotencyVerifyTimeoutError`        | class     |
| `IdempotencyWithinError`               | class     |
| `IDEMPOTENCY_KEY_HEADER`               | const     |
| `IDEMPOTENT_REPLAYED_HEADER`           | const     |
| `IdempotencyPluginOptions`             | interface |
| `IRedisIdempotencyClient`              | interface |
| `TransactionalIdempotencyOptions`      | interface |
| `TransactionalIdempotencyPurgeOptions` | interface |
| `IdempotencyRefusalReason`             | type      |
| `IdempotencyStoreConfig`               | type      |
| `IdempotencyWithinErrorReason`         | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#idempotencyplugin-setu-tsidempotency-plugin).
