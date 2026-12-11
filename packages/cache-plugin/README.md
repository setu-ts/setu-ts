# @setu-ts/cache-plugin

Caching with pluggable stores. Registers an `ICacheStore` under `CAPABILITIES.CACHE` (`'cache'`).

Three stores ship: `MemoryStore` (LRU with per-entry TTL, zero-dependency default), `RedisStore`
(over `ioredis`, lazily imported or injected), and `NoopStore`. A fourth arm, `store: 'custom'`,
wraps an application-built `ICacheStore` (see
[Application-built stores](#application-built-stores)).

**TTL and values.** The memory and Redis stores read a `ttlSeconds` of zero or less as "store
nothing" — any existing entry under that key is removed (`NoopStore` stores nothing anyway). A
fractional TTL is kept to the millisecond (Redis receives `PX <ms rounded up>` for a fractional TTL
and `EX <seconds>` for a whole one). On those two stores `NaN` or an infinite TTL throws
`RangeError`; a non-finite `defaultTtl` throws `RangeError` when `CachePlugin(...)` is called or
`CacheService` is constructed, and a non-finite `ttlSeconds` when `cacheMiddleware(...)` is called.
An injected Redis client's `set` receives `'EX'` or `'PX'` as its third argument. The memory store
keeps a JSON copy of each value and returns a fresh parse on each `get`, the same round trip the
Redis store makes: mutating an object after `set`, or mutating a `get` result, does not change the
cache, and a `Date` reads back as its ISO string. A value with no JSON form (`undefined`, a
function, a `BigInt`, a cycle) makes `set` throw `TypeError`.

## Installation

```typescript
import { CachePlugin } from '@setu-ts/cache-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { cacheMiddleware, CachePlugin, CacheService } from '@setu-ts/cache-plugin';
import { CAPABILITIES } from '@setu-ts/common';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    CachePlugin({ store: 'redis', options: { url: 'redis://localhost:6379' } }),
  ],
});
await app.start({ port: 3000 });

const cache = app.services.get(CAPABILITIES.CACHE);
await cache.set('user:1', { name: 'Ada' }, 60);
const user = await cache.get<{ name: string }>('user:1');

// The capability is typed as ICacheStore. The plugin registers a CacheService, so narrow with
// instanceof to reach its coalesced read-through for one cache key.
if (cache instanceof CacheService) {
  const profile = await cache.getOrSet('profile:1', async () => ({ name: 'Ada' }), 60);
}
```

## Options

| Option             | Type                                        | Default     | Description                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`            | `'memory' \| 'redis' \| 'noop' \| 'custom'` | `'memory'`  | Backend implementation.                                                                                                                                                                                                                                                                                                                                                                                             |
| `name`             | `string`                                    | `'default'` | Instance name for multi-cache setups.                                                                                                                                                                                                                                                                                                                                                                               |
| `options`          | `CacheStoreOptions`                         | —           | Store-specific configuration.                                                                                                                                                                                                                                                                                                                                                                                       |
| `diagnostics`      | `CacheDiagnosticsOptions`                   | —           | Opt-in operation counters (M98i).                                                                                                                                                                                                                                                                                                                                                                                   |
| `transactionScope` | `string`                                    | —           | Capability token of the transaction scope this cache defers through (M148 D27); the bare `CAPABILITIES.TRANSACTION_SCOPE` by default, `transaction-scope.<name>` for a named database instance. When set, the token is also added to the plugin's `dependencies` (M148 D30): startup fails with the kernel's missing-dependency error when no database instance provides it; the default bare token stays optional. |

With `store: 'redis'`, connection errors of the `ioredis` client the store builds go to the
application logger — the first error of an outage at `warn`, identical repeats at `debug`, the
recovery at `info` — instead of `ioredis` printing every reconnect failure to `console.error`. An
injected client gets no listener: it belongs to the caller.

**node-redis.** To use node-redis instead of ioredis, pass
`options: { client: fromNodeRedis(createClient({ url })) }` (`fromNodeRedis` from `@setu-ts/common`,
`createClient` from `redis`, installed in your application). The adapter bounds its own commands
(`fromNodeRedis(client, { commandTimeoutMs })`); this store's `commandTimeoutMs` applies only to the
client it builds. See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

`options.commandTimeoutMs` (Redis only, default `15000`, `0` disables) bounds each command on the
client the store builds. A paused or partitioned server keeps its socket open, so without the bound
a cache call waits forever; with it the call rejects and the diagnostics count it `failed`. (The
`cache` health indicator reports such a server `down` on its own, independent of this option: its
`ping()` probe has a fixed 2-second bound.) It is not applied to an injected `client`, and a value
outside `0`–`2147483647` throws `RangeError` when `CachePlugin(...)` is called.

A `name` other than `'default'` derives the capability token as `cache.<name>`, so several caches
can coexist in one application.

## Stale-while-revalidate reads

`getOrSet(key, factory, ttlOrOptions)` takes a plain number — the produced value's TTL, as before —
or a `GetOrSetOptions` object `{ ttlSeconds?, staleSeconds? }`, for example
`cache.getOrSet('profile:1', loadProfile, { ttlSeconds: 60, staleSeconds: 600 })`. `staleSeconds`
stores the entry as a stale-while-revalidate envelope whose store TTL covers BOTH windows
(`ttlSeconds + staleSeconds`), so the entry outlives the window it must keep serving. `get()`
unwraps the envelope: callers receive the value, never the envelope, and a plain value stored
without `staleSeconds` passes through untouched — the read returns exactly what `set()` or the
`getOrSet` factory produced, whatever shape the value has.

Inside an open database transaction the miss paths leave the coalescer behind — an uncommitted read
must never reach another caller's concurrent miss: the miss registers its settle callback ONCE,
before its loader runs, and the loader runs JOINED — it sees the caller's own writes and its value
goes back to the caller. The settle callback alone decides the cache write: the value is written
only when that callback reports a commit, whichever of "the loader resolved" and "the transaction
settled" comes second — a transaction that ends while the loader is still running is decided by the
callback, never by a second check — and a rollback drops the write. Every queued after-commit entry
— write, follow-up delete, follow-up clear — is handed to the runtime's `waitUntil` when it is
QUEUED, and runs through the service's serial queue — one entry at a time, in order; a write that
fails is reported at `warn` — the fixed message and the key only — and never reaches a caller. An
SWR stale hit returns the stale value and starts its background refresh only after the transaction
ends, whatever its outcome — the refresh's own `db.transaction()` then opens a fresh one instead of
joining one the caller waits on. The seam is `ITransactionScope`: `isOpen()` reports, registering
nothing, whether any transaction is open in the calling async context and picks a miss's path, and
`onSettled` does the registering — resolved at call time under the token the plugin is configured
with: the bare `CAPABILITIES.TRANSACTION_SCOPE` by default — the default database instance registers
it — or `transactionScope` (e.g. `transaction-scope.<name>`) when every database instance is named.
With only named database instances and no `transactionScope`, the cache cannot see their
transactions — a loader inside one can cache data that later rolls back — so pass
`transactionScope: 'transaction-scope.<name>'`. A plain `getOrSet` miss reads the store once, inside
or outside a transaction; an SWR miss outside one keeps its existing second read — the coalescer's
race check — as before M148. `set`, `delete` and `clear` — inside or outside a transaction — cancel
the after-commit writes waiting for their key (`clear`: every key), whether still waiting for their
commit or already queued; a queued follow-up delete or clear is never cancelled. Inside an open
transaction `delete` and `clear` also run again after the transaction settles, whatever its outcome,
so a queued write — or an outside reader re-caching between the mutation and the commit — cannot
leave the old value cached. A follow-up delete (a follow-up clear: every key) also cancels, at the
moment it runs, the writes from other transactions still pending for its key and the writes already
queued behind it. That cancel is a trade-off: it can also drop a CORRECT write — one from a
transaction that began after the delete's change committed, read the new value, and queued its write
while the store was busy — because a queued write carries no transaction identity to tell the two
apart; the key is then empty rather than stale, and the next read reloads it. With no transaction
open, no token registered at call time, or a `CacheService` built by hand without the SWR runtime,
the factories run exactly as before.

A hit inside the fresh window serves the value. A hit inside the stale window serves it too AND
starts ONE background refresh through the same per-key coalescer — concurrent stale hits share it,
and the refresh promise goes to the runtime's `waitUntil` when it has one — while the caller is
never kept waiting for the factory. A refresh failure keeps serving the stale value, writes nothing,
and warns `Cache refresh failed; serving the stale value` with the key — once, on the failed
attempt, never the error text or the value.

A background refresh writes only over the stale entry it replaces: after the factory it re-reads the
key and writes the new envelope only while that same stale envelope is still there. A `delete`, a
plain `set` or a `clear` during the factory — or a newer envelope — that lands before the re-read
wins, the key is left as the application left it, and the next read computes afresh. The re-read and
the write are two steps with no compare-and-set, so a change landing between them is overwritten. A
plain miss (no stale entry) is last-writer-wins: a load that started before an invalidation can
still write its result. A failing `waitUntil` or logger never breaks a stale read: the stale value
is returned immediately and the refresh runs behind it, a `waitUntil` that throws only loses the
keep-alive, and a `warn` that throws is swallowed.

`staleSeconds` must be a finite number >= 0 (`0` makes the entry stale as soon as it is written;
anything else throws `RangeError`), it needs a fresh window from `ttlSeconds` or the service's
default TTL (no window from either throws `RangeError`), and the service must have been built with
the SWR runtime the plugin assembles from `ctx.runtime` — a `CacheService` constructed by hand
without one throws.

## Application-built stores

`store: 'custom'` wraps an `ICacheStore` the application built itself — a client the app already
owns, a test double, or a third-party cache. The plugin's prefixing, default TTL, response
middleware, diagnostics and the stale-while-revalidate arm all apply to it unchanged:

`CachePlugin({ store: 'custom', options: { store: myStore } })`

`options.store` is REQUIRED with `'custom'` and refused with every other arm — both checked when
`CachePlugin(...)` is called, before any application exists: a missing store throws `TypeError`
(`CachePlugin({ store: 'custom' }) requires options.store: the application-built ICacheStore to wrap`),
and `options.store` on another arm throws
(`CachePlugin options.store is accepted only with store: 'custom', not '<type>'`). The application
owns the wrapped store's lifecycle and connections: the plugin never connects or disconnects it,
`isReady()` is `true` once it is wrapped, and the health indicator forwards an `isHealthy` the store
itself carries and otherwise reports `reachable: 'unknown'` rather than guessing a lifecycle state
as reachability. Keys arrive already prefixed, a miss is `null` (a loosely-typed store answering
`undefined` is normalized to `null`), and `clear()` forwards to the wrapped store's `clear()` — it
clears the ENTIRE store, not just this plugin's prefixed keys. The wrapped store follows the same
TTL rule as the built-in stores: a `ttlSeconds` of zero or less calls the wrapped store's `delete`
instead of `set`, and a `NaN` or infinite TTL throws `RangeError` before the wrapped store sees the
edge. The transaction-scope deferral's ordering guarantees (M148 D37) assume the wrapped store
COMPLETES calls in the order they are issued, as the memory and Redis stores do: a later
`set`/`delete`/`clear` wins over a deferred after-commit write only because the store runs them in
that order — a store that reorders or runs calls concurrently can leave the deferred value cached. A
deferred write already RUNNING is not cancelled either; the cancel reaches queued work only.

### BentoCache recipe

BentoCache — a multi-tier cache library — fits the `'custom'` arm as-is: a memory tier, a Redis tier
and BentoCache's Redis bus behind one adapter, so a `set` through one application is read by another
and a `delete` evicts the other's memory-tier copy over the bus. The application installs
`bentocache` and `ioredis`; see the
[multi-tier documentation](https://bentocache.dev/docs/multi-tier). Both applications share ONE
prefix: BentoCache namespaces bus invalidations by it, so a mismatch would silence them.

```javascript
import { BentoCache, bentostore } from 'bentocache';
import { memoryDriver } from 'bentocache/drivers/memory';
import { redisBusDriver, redisDriver } from 'bentocache/drivers/redis';

const connection = { host: '127.0.0.1', port: 6379 };
const bento = new BentoCache({
  default: 'main',
  stores: {
    main: bentostore({ prefix: 'my-app:' })
      .useL1Layer(memoryDriver())
      .useL2Layer(redisDriver({ connection }))
      .useBus(redisBusDriver({ connection })),
  },
});
```

The bus carries invalidations only; values themselves travel through the Redis tier. The adapter
maps the two differences between the APIs: BentoCache misses are `undefined` where `ICacheStore`
misses are `null`, and its TTLs are durations in MILLISECONDS where the port's are seconds — an
omitted TTL is BentoCache's `null`, forever, matching the port's rule for a missing TTL:

```typescript
import type { ICacheStore } from '@setu-ts/common';

/** The slice of a BentoCache instance the adapter touches: misses are
 *  undefined, TTLs are milliseconds, and null means forever. */
interface BentoLike {
  get(options: { key: string }): Promise<unknown>;
  set(options: { key: string; value: unknown; ttl: number | null }): Promise<unknown>;
  delete(options: { key: string }): Promise<boolean>;
  has(options: { key: string }): Promise<boolean>;
  clear(): Promise<void>;
}

export function bentoCacheStore(bento: BentoLike): ICacheStore {
  return {
    get: async <T>(key: string): Promise<T | null> => {
      const value = await bento.get({ key });
      return value === undefined ? null : (value as T);
    },
    set: async <T>(key: string, value: T, ttlSeconds?: number): Promise<void> => {
      await bento.set({ key, value, ttl: ttlSeconds === undefined ? null : ttlSeconds * 1000 });
    },
    delete: (key: string): Promise<boolean> => bento.delete({ key }),
    has: (key: string): Promise<boolean> => bento.has({ key }),
    clear: async (): Promise<void> => {
      await bento.clear();
    },
  };
}
```

Register it as `CachePlugin({ store: 'custom', options: { store: bentoCacheStore(bento) } })` in
each application.

## Diagnostics (M98i)

`CachePlugin({ diagnostics: { enabled: true, alias: 'primary' } })` counts every backend call this
instance's own `CacheService` makes (`get`, `set`, `delete`, `has`, `clear`; `getOrSet` counts as
its internal `get`/`set`) — succeeded, failed, hits, misses, present/absent and removed/notRemoved —
for the local diagnostics connector's `GET /v1/cache` (`@setu-ts/diagnostics-plugin`). Keys,
prefixes, values, Redis URLs, factory results and errors are never captured, and no eviction is
inferred. Without the option the instance registers an inert `disabled` source and its cache calls
are not touched. Results, errors, TTL, prefix and `getOrSet` coalescing are identical either way;
enabled calls add one clock read (two on the timed one-in-eight sample) and one derived promise each
(which re-rejects with the original reason, so an unhandled rejection stays unhandled), measured at
about 5% of throughput against a real Redis at 50 concurrent calls. Direct store calls and a
replacement service are outside coverage. Enable only on an approved development dataset: counts
aggregate every tenant using the instance.

## Response caching

`cacheMiddleware(options)` transparently caches responses. Streaming responses are skipped — a live
`ReadableStream` cannot be replayed from a cache, so those requests are marked `X-Cache: MISS` and
pass straight through.

Only `GET` and `HEAD` requests are cached. A request with any other method runs the route untouched
— no lookup, no store, no coalescing, and no `X-Cache` header. There is no option to change this:
the cache key cannot see a request body.

Concurrent misses for the same key are coalesced within one process, for requests carrying no cookie
and no `Authorization` (one carrying either runs its own origin): one request reaches a cacheable,
buffered origin response and waiters replay it with `X-Cache: COALESCED`. A failed, streaming, or
otherwise uncacheable leader is not replayed; every waiter runs the origin itself. Separate
processes do not coordinate, so one overlapping successful batch can produce at most one origin call
per process. `CacheService.getOrSet()` applies the same per-store coalescing to programmatic
read-through calls; the capability is typed as `ICacheStore`, so narrow it with
`instanceof CacheService` first.

### Per-visitor responses

`cacheMiddleware` stores nothing it can tell belongs to one visitor; a response the application
itself marks `public` is the application's claim that it is shared (the exceptions are below):

- A response is not stored when its `Cache-Control` holds `private` or `no-store` or is malformed
  (an unclosed quoted-string), or when it sets a cookie (as before), whatever the request.
- A request carrying `Authorization`, or a credential cookie, is **credentialed**. It is served a
  `HIT` only from an entry stored with `Cache-Control: public` whose `Vary` names neither `Cookie`
  nor `Authorization`, never shares an origin run with another request, and its own response is
  stored only when that response says `public`, varies on neither, and passes the checks above. A
  bearer API that marks its responses `public` without `Vary: Authorization` is still cached.
- A response whose `Vary` names `Cookie` or `Authorization` is stored only from a request carrying
  no cookie and no `Authorization` at all, so the entry is the cookie-less variant, and it is served
  only to such requests — also when `credentialCookies` names fewer cookies: a request carrying only
  cookies it does not name skips such entries and, like a credentialed one, never shares an origin
  run. A `Vary: *` response is never stored. A localized application, whose responses vary on
  `Cookie` by default, is still cached for visitors without cookies.

The middleware cannot know which cookie identifies a visitor, so by default **any cookie** makes a
request credentialed, an analytics or consent cookie included: such a request is taken out of the
cache. An application whose every visitor carries an unrelated cookie gets nothing shared-cached
until it marks responses `public` or names its session cookie in `credentialCookies`:

```typescript
import { cacheMiddleware } from '@setu-ts/cache-plugin';

export const pageCache = cacheMiddleware({ ttlSeconds: 60, credentialCookies: ['setu_session'] });
```

`credentialCookies: []` leaves only `Authorization`. With `@setu-ts/session-plugin`, a response for
a request that restored a session holding application data, that read a CSRF token, or whose commit
writes the session cookie is marked `private` unless the handler sets its own shared-cacheable
directive (see below; the cookie-writing case is `private` whatever the handler set); an anonymous
page that only read the session is marked `Vary: Cookie`, so it is stored for visitors without
cookies only. The session plugin also sets `PER_VISITOR_RESPONSE_STATE_KEY` on a request that writes
its session (an application key set, deleted or cleared, a `regenerate()` or a `destroy()`), reads a
CSRF token, or reads a restored session holding application data, and `cacheMiddleware` never stores
such a response, even when the handler marks it `public`. Reading a CSP nonce (`cspNonceOf` from
`@setu-ts/common`, under `@setu-ts/http-security-plugin`'s `nonce` option) sets the same key. One
case stays the application's: a response personalised without the session API (through
`ctx.request.user` or a bearer token, say) that the handler marks `public` keeps that directive with
no `Vary: Cookie`, so it can be stored and replayed (`RequestCacheMarking.finish()` keeps an
application directive, as it must for public assets). A page that read the session depends on the
visitor's cookies even when its handler replaces the plugin's `Vary: Cookie` and sets `public`: the
session plugin sets `COOKIE_DEPENDENT_RESPONSE_STATE_KEY` at the first read, and `cacheMiddleware`
stores such a response only for a request carrying no cookie and no `Authorization`, with `Cookie`
added to the stored `Vary`, whichever side of the session middleware it runs on. Never mark a
personalised response `public`. Register `cacheMiddleware` outside the session middleware (a
priority below 260) where you can, so a cached anonymous page is replayed before any session work.

## Exports

| Export                       | Kind      |
| ---------------------------- | --------- |
| `cacheMiddleware`            | function  |
| `CachePlugin`                | function  |
| `CacheService`               | class     |
| `CacheStoreUnavailableError` | class     |
| `MemoryStore`                | class     |
| `NoopStore`                  | class     |
| `RedisStore`                 | class     |
| `CacheDiagnosticsOptions`    | interface |
| `CachedResponsePayload`      | interface |
| `CacheMiddlewareOptions`     | interface |
| `CachePluginOptions`         | interface |
| `CacheStoreOptions`          | interface |
| `GetOrSetOptions`            | interface |
| `ICacheStore`                | interface |
| `IRedisClient`               | interface |
| `CacheStoreType`             | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#cacheplugin-setu-tscache-plugin).

## Readiness and dependency outages (M113b)

`RedisStore.get/set/delete/has/clear` wrap recognised connection faults in
`CacheStoreUnavailableError`, preserving the original as `cause`. With the exceptions
`errorHandler`, this returns 503 and the fixed detail `The cache is temporarily unavailable.` Other
errors propagate unchanged. Inspect `cause` for driver diagnostics.
