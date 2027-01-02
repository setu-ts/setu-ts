# @setu-ts/cache-plugin

Caching with pluggable stores. Registers an `ICacheStore` under `CAPABILITIES.CACHE` (`'cache'`).

Three stores ship: `MemoryStore` (LRU with per-entry TTL, zero-dependency default), `RedisStore`
(over `ioredis`, lazily imported or injected), and `NoopStore`. A fourth arm, `store: 'custom'`,
wraps an application-built `ICacheStore` (see
[Application-built stores](#application-built-stores)).

**TTL and values.** TTLs are seconds; a fraction is kept to the millisecond.

- Zero or less stores nothing and removes the entry under that key.
- Without a TTL and without `defaultTtlSeconds`, an entry has no end. It stays until it is deleted
  or evicted.
- `NaN`, an infinite TTL and one above 8,640,000,000,000 throw `RangeError`. A bad
  `defaultTtlSeconds` is refused when `CachePlugin(...)` is called, a bad `ttlSeconds` when
  `cacheMiddleware(...)` is.
- The memory and Redis stores keep a JSON copy: changing an object after `set`, or a `get` result,
  does not change the cache, and a `Date` reads back as its ISO string. A value with no JSON form
  (`undefined`, a function, a `BigInt`, a cycle) makes `set` throw `TypeError`. What a store of your
  own keeps is up to it.

## Installation

```bash
npm install @setu-ts/cache-plugin
# Deno: deno add npm:@setu-ts/cache-plugin
```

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

| Option             | Type                                        | Default     | Description                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`            | `'memory' \| 'redis' \| 'noop' \| 'custom'` | `'memory'`  | Backend implementation.                                                                                                                                                                                                                                                                                                                                                                       |
| `name`             | `string`                                    | `'default'` | Instance name for multi-cache setups.                                                                                                                                                                                                                                                                                                                                                         |
| `options`          | `CacheStoreOptions`                         | —           | Store-specific configuration.                                                                                                                                                                                                                                                                                                                                                                 |
| `diagnostics`      | `CacheDiagnosticsOptions`                   | —           | Opt-in operation counters.                                                                                                                                                                                                                                                                                                                                                                    |
| `transactionScope` | `string`                                    | —           | Capability token of the transaction scope this cache defers through; the bare `CAPABILITIES.TRANSACTION_SCOPE` by default, `transaction-scope.<name>` for a named database instance. When set, the token is also added to the plugin's `dependencies`: startup fails with the kernel's missing-dependency error when no database instance provides it; the default bare token stays optional. |
| `joinTimeoutMs`    | `number`                                    | `5000`      | How long to wait before one waiting caller starts another load of the same key, in milliseconds.                                                                                                                                                                                                                                                                                              |
| `whenUnavailable`  | `'load' \| 'refuse'`                        | `'load'`    | Run the loader or handler when a cache read cannot reach its store, or propagate the read error.                                                                                                                                                                                                                                                                                              |

Fields of `options`:

| Field               | Store    | Default                              | Description                                                                         |
| ------------------- | -------- | ------------------------------------ | ----------------------------------------------------------------------------------- |
| `prefix`            | all      | Redis: `cache:<name>:`; others: none | Put before every key.                                                               |
| `defaultTtlSeconds` | all      | none                                 | TTL in seconds when a call gives none.                                              |
| `maxSize`           | `memory` | `1000`                               | The most entries.                                                                   |
| `maxBytes`          | `memory` | 64 MiB                               | The most bytes, at two per character of key and JSON text. `Infinity` for no limit. |
| `url`               | `redis`  | `redis://localhost:6379`             | Where Redis is.                                                                     |
| `client`            | `redis`  | —                                    | A client your application created, used instead of `url`.                           |
| `commandTimeoutMs`  | `redis`  | `15000`                              | The bound on one command.                                                           |
| `store`             | `custom` | —                                    | Your own `ICacheStore`.                                                             |

The application logger warns once at startup about options the selected store ignores.

**Memory limits.** When either limit is reached, expired entries leave first, then the ones unused
for the longest time. A value larger than `maxBytes` is not stored. Expired entries are also removed
once a minute.

**Redis keys.** The default cache keeps its entries under `cache:default:`, a named one under
`cache:<name>:`. End a custom prefix with `:`. For example, `app:` scopes `clear()` to that
namespace, while `app` also matches `app2:…`. With `prefix: ''` reads and writes work, and `clear()`
rejects, because every key on the server would match. Two applications on one Redis need different
prefixes.

**Your own Redis client.** The plugin opens a client that is not connected yet (`lazyConnect`) and
does not close it: your application does. A client from a factory, `fromNodeRedis(() => client)`,
belongs to the plugin, which closes it.

Connection errors of the client go to the application logger: the first error of an outage at
`warn`, identical repeats at `debug`, the recovery at `info`.

**node-redis.** To use node-redis instead of ioredis, pass
`options: { client: fromNodeRedis(createClient({ url })) }` (`fromNodeRedis` from `@setu-ts/common`,
`createClient` from `redis`, installed in your application). The adapter bounds its own commands
(`fromNodeRedis(client, { commandTimeoutMs })`); this store's `commandTimeoutMs` applies only to the
client it builds. See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

`options.commandTimeoutMs` (Redis only, default `15000`, `0` disables) bounds each command on the
client the store builds. A command that exceeds the bound rejects and the diagnostics count it
`failed`. The `cache` health indicator has its own 2-second probe bound. Configure an injected
`client` separately. A value outside `0`–`2147483647` throws `RangeError` when `CachePlugin(...)` is
called.

### Values that are refused

Options are checked in `CachePlugin(...)` and `cacheMiddleware(...)`, and by the exported stores
when you construct them yourself. A value of the wrong type is a `TypeError`, a number out of its
range a `RangeError`; for some numbers a wrong type is a `RangeError` too. Both name the option; a
time to live is named `cache TTL`. `maxSize` is a whole number from 1, or `Infinity` for no limit. A
custom `store` needs `get`, `set`, `delete`, `has` and `clear`, and an injected Redis `client` every
method the store calls. When a custom store has `isHealthy()`, `true` is reported as reachable and
any other answer as not reachable, with one `warn` for an answer that is no boolean.

A key is text that is not blank: `get`, `set`, `delete`, `has` and `getOrSet` refuse any other with
a `TypeError`. The loader of `getOrSet` is a function.

A `name` other than `'default'` derives the capability token as `cache.<name>`, so several caches
can coexist in one application.

## Loading a value once

`getOrSet(key, loader, ttl)` returns the cached value, or runs the loader and stores its result. All
callers in one process that ask for the same key share the first successful result:

- After `joinTimeoutMs` without a result, one waiting caller starts another load, and so on. The
  first successful load answers every waiting caller. Loads that still run then, or once the newest
  load has failed, store nothing, and neither does a load whose key was changed in the meantime.
- A caller whose own load fails gets that error at once. When the newest load fails, its error
  reaches every caller that only waited, also while an older load still runs. When the caller whose
  load failed was cancelled, one of the others loads for all of them; when that one was cancelled
  too, each of the rest loads for itself. The cache sees a cancellation in an `AbortError` or a
  text, thrown or as the `cause` of the error. A loader with a time limit of its own should throw
  another error, as `AbortSignal.timeout` does: a limit that keeps throwing `AbortError` ends with
  every waiting caller loading for itself.
- A waiting caller gets its own copy of the value.
- A loader that gives `undefined` is not stored; a loader that gives `null` counts as a miss at the
  next call. `has()` returns `true` for a stored `null`; `get()` and `getOrSet()` treat it as a
  miss.
- If the cache read cannot reach the store, the loader still runs and its result is returned without
  writing to the cache. Set `whenUnavailable: 'refuse'` to propagate the read error.
- When the value was loaded but could not be stored, the caller still gets it. The log line is
  `Cache write failed; the caller was answered without it`, once per outage.
- A loader that asks for its own key gets `RecursiveCacheLoadError`.

**A write wins over a running load.** After a `set`, `delete` or `clear`, a load that began earlier
still answers its callers and does not write. This holds inside one process. Another process on the
same Redis can still store an older value it loaded before the write, so give shared entries a TTL.

## Serving a stale value while loading

```typescript
import type { ICacheService } from '@setu-ts/common';

declare const cache: ICacheService;
declare function loadRates(): Promise<Record<string, number>>;

const rates = await cache.getOrSet('rates', loadRates, { ttlSeconds: 60, staleSeconds: 600 });
```

For 60 seconds the value is fresh. For ten minutes after that, callers get the old value at once and
one refresh runs behind them; the runtime's `waitUntil` keeps it alive where there is one.

- When a refresh fails, the old value stays, `Cache refresh failed; serving the stale value` is
  logged with the key, and the next refresh starts ten seconds later at the earliest.
- A refresh writes only while the entry it replaces is still there. Between two processes the check
  and the write are two steps, so a change that lands between them can be overwritten.
- Past its TTL, only a `getOrSet` with `staleSeconds` sees the entry. `get`, `has` and a `getOrSet`
  without it treat the entry as absent.
- `null` is not stored with a stale window; a refresh that gives `null` removes the entry.
- `staleSeconds` is a finite number from 0 and needs a TTL, from the call or from
  `defaultTtlSeconds`.

## Inside a database transaction

With `@setu-ts/database-plugin`, the cache knows whether the calling code runs inside
`db.transaction()`:

- **`set`** removes the stored entry now and writes the new value after the commit. Until then the
  transaction reads its own value. Others find nothing, or what another request has stored
  meanwhile. After a rollback nothing is written.
- **`delete` and `clear`** run now, and again when the transaction ends, because another request may
  have stored the old value meanwhile.
- **`getOrSet`** runs the loader inside the transaction and does not share it. The value is stored
  after the commit, unless something changed the key since; a `delete` of the key earlier in the
  same transaction counts, because it runs again at the end. A refresh of a stale value starts after
  the transaction.
- **`cacheMiddleware`** stores the response after the commit too, when the transaction was opened
  around it. Until then no other request gets that response. This needs a cache of this plugin: any
  other `ICacheStore`, such as `KvCacheStore`, is written at once.
- **Await your own work.** A `set` made while the transaction commits or rolls back, or after it, is
  written at once. A transaction that a handler opens and does not await may still be open when
  `cacheMiddleware` stores the response.
- A write after the commit that fails is logged and does not reach the caller.
- **On Cloudflare Workers** the writes that follow transactions keep their order within one request.
  When two requests change the same key at almost the same time, the older value can stay until its
  TTL ends or the key changes again, with or without a transaction. Use a short TTL where that
  matters. Outside a request, such as in a queue job or a Cron Trigger, the order is kept within one
  transaction.
- **`setNow`** writes at once, and a rollback does not undo it. Use it for state that is no copy of
  database rows. A `delete` or `clear` earlier in the same transaction still runs again at its end,
  and then removes the value.

Sessions and GraphQL's stored queries in this cache are written at once.

The cache finds the transaction through `CAPABILITIES.TRANSACTION_SCOPE`, which the default database
instance registers. When every database instance has a name, pass
`transactionScope: 'transaction-scope.<name>'`; without it the cache cannot see their transactions,
and a value that later rolls back can be cached.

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
owns the store and its connections: the plugin neither opens nor closes it. The health indicator
uses the store's own `isHealthy`, if it has one, and reports `reachable: 'unknown'` otherwise.

What the plugin expects of the store:

- A miss is `null`; `undefined` is read as `null`.
- `clear()` empties the whole store, not only the keys under this plugin's prefix.
- Calls complete in the order they were made. Otherwise an older value can land after a newer one.
- A store that passes its calls on to a cache of this plugin also passes on `setNow`. Give the cache
  in front a `prefix`; without one `cacheMiddleware` cannot store through it. Give both caches the
  same `transactionScope`. When only the cache behind has it, a load through the cache in front can
  write an older value over a committed one.

A TTL of zero or less reaches the store as `delete`, except in a call of its own `setNow`. A TTL
that is not finite never reaches it.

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

## Diagnostics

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

`cacheMiddleware(options)` stores complete responses and answers later requests with them, without
running the handler. Only `GET` and `HEAD` requests are cached, each apart from the other. Any other
method runs the route untouched.

| Option              | Default              | Description                                                                     |
| ------------------- | -------------------- | ------------------------------------------------------------------------------- |
| `ttlSeconds`        | the store's, then 60 | How long a response is stored. A shorter lifetime in the response wins.         |
| `key(ctx)`          | the full request URL | Names the response. Method, tenant and locale are added to it.                  |
| `vary(ctx)`         | —                    | Values that tell responses apart when no header does.                           |
| `bypass(ctx)`       | —                    | `true` runs the handler without the cache.                                      |
| `store`             | `CAPABILITIES.CACHE` | The token of another cache, such as `cache.pages`.                              |
| `cacheableStatuses` | `[200]`              | The statuses that may be stored, whole numbers from 100 to 599.                 |
| `credentialCookies` | every cookie         | The cookies that identify a visitor.                                            |
| `credentialHeaders` | —                    | Request headers that identify a caller, beside `Authorization` and `X-API-Key`. |

`X-Cache` tells what happened: `MISS` (the response needed a handler run), `HIT` (a stored response)
or `COALESCED` (the response of an equal request that was running). A stored response also carries
`Age`. When the request's `If-None-Match` matches its `ETag`, the answer is a `304`.

With `cacheableStatuses: [200, 404]`, send a 404 from the handler to cache it. A thrown `notFound()`
goes to the error handler and is not cached.

**Callbacks.** `key`, `vary` and `bypass` may be asynchronous. `key` returns text that is not blank,
or `undefined` for the URL. `vary` returns a list of text, numbers, booleans or `undefined`, and `1`
and `'1'` are different values. Any other answer fails the request with a `TypeError`. For `bypass`,
an answer that is no boolean runs the handler without the cache, and is logged once.

**How long.** The response's own `s-maxage`, `max-age` or `Expires` counts, less the age it came
with (`Age`, or the time since `Date` when that is longer); the shorter of that and `ttlSeconds`
wins. A response that is stale at once is not stored.

**Where to put it.** Register it after the middleware that sets the tenant (40) and the locale (45),
and on a protected route after the guard: a `HIT` runs nothing behind the cache. When the tenant or
the locale changes after the lookup, the response is not stored and one warning says so.

**Equal requests.** Requests that carry no cookie and no credential share the first successful run
of the handler in one process. After `joinTimeoutMs` without a result, one waiting request starts
another run, and its own handler answers it. An error, a stream or a response that may not be stored
is never passed on; each request then runs the handler itself.

**Never stored:** a stream, a response that sets a cookie, `Cache-Control` with `private`,
`no-store` or `no-cache` or one that cannot be read, `Vary: *`, and a response that varies on more
than ten headers or on a header value longer than 1,024 characters.

**A cache that is missing.** A route whose `store` nobody registered makes `app.start()` reject with
`CacheStoreNotRegisteredError`. A `cacheMiddleware` in the global pipeline, or an application
without any `CachePlugin`, reports it at the first request.

### Responses that depend on a header

When a response names request headers in `Vary`, one entry is kept for each combination of their
values. A page with `Vary: Accept-Language` has one entry per language header, so prefer few
distinct values: the localization plugin sets `ctx.request.locale`, which is part of the key, and
then `Accept-Language` alone makes no further entries.

### Removing a stored response

```typescript
import { cachedResponseKey } from '@setu-ts/cache-plugin';
import type { ICacheStore } from '@setu-ts/common';

declare const cache: ICacheStore;

await cache.delete(cachedResponseKey('https://shop.example/products/7', { tenantId: 'acme' }));
```

The first argument is the full URL as the server sees it, or what the `key` option returned. Name
the tenant, the locale and the `vary` values the response was stored under. `GET` and `HEAD`
responses are stored apart; pass `{ method: 'HEAD' }` for the second. Deleting the key removes every
`Vary` variant of the response, and a response whose handler is still running in this process is
then not stored. Another process on the same Redis can still store the one it is producing, unless
variants of it were stored before; the same holds in this process on a cache that is a plain
`ICacheStore` instead of `CachePlugin`'s. `set`, `setNow` and `getOrSet` refuse these keys with
`TypeError`.

### Per-visitor responses

A request is **credentialed** when it carries `Authorization`, `X-API-Key`, a header named in
`credentialHeaders` or a credential cookie, when it has a signed-in principal, or when a guard of
`@setu-ts/auth-plugin` or an authorization decorator decided about it. This is checked at the lookup
and again after the handler. A response to a request whose authentication could not be checked, or
gave an unusable user, is stored for nobody. A refused credential is no such case: the rules for a
request with a credential apply to it. A strategy of your own that cannot check a caller throws
`AuthenticationUnavailableError`; any other error counts as a refused credential.

| The request carries                              | It gets a stored response, and its own is stored, when        |
| ------------------------------------------------ | ------------------------------------------------------------- |
| nothing personal                                 | always                                                        |
| only cookies that `credentialCookies` leaves out | `Vary` names no credential                                    |
| a credential                                     | `Vary` names no credential, and `Cache-Control` says `public` |

Credentials in `Vary` are `Cookie`, `Authorization`, `X-API-Key` and your `credentialHeaders`. The
last two kinds of request never share a run of the handler. A guard of your own that decides by
something else, such as the client's address, calls `markAccessDecided(ctx)` from `@setu-ts/common`.

By default **any cookie** counts, an analytics or consent cookie included, because the middleware
cannot know which one identifies a visitor. An application whose visitors all carry such a cookie
gets nothing from the cache until it marks responses `public` or names its session cookie:

```typescript
import { cacheMiddleware } from '@setu-ts/cache-plugin';

export const pageCache = cacheMiddleware({ ttlSeconds: 60, credentialCookies: ['setu_session'] });
```

With `credentialCookies: []` no cookie counts. With `@setu-ts/session-plugin`, a response for a
request that restored a session holding application data, that read a CSRF token, or whose commit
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
stores such a response only for a request carrying no cookie and no credential, with `Cookie` added
to the stored `Vary`, whichever side of the session middleware it runs on. Never mark a personalised
response `public`. Register `cacheMiddleware` outside the session middleware (a priority below 260)
where you can, so a cached anonymous page is replayed before any session work.

## Exports

| Export                         | Kind      |
| ------------------------------ | --------- |
| `cachedResponseKey`            | function  |
| `cacheMiddleware`              | function  |
| `CachePlugin`                  | function  |
| `CacheClosedError`             | class     |
| `CacheService`                 | class     |
| `CacheStoreNotRegisteredError` | class     |
| `CacheStoreUnavailableError`   | class     |
| `MemoryStore`                  | class     |
| `NoopStore`                    | class     |
| `RecursiveCacheLoadError`      | class     |
| `RedisStore`                   | class     |
| `CacheDiagnosticsOptions`      | interface |
| `CachedResponseKeyOptions`     | interface |
| `CachedResponsePayload`        | interface |
| `CacheMiddlewareOptions`       | interface |
| `CachePluginOptions`           | interface |
| `CacheStoreOptions`            | interface |
| `GetOrSetOptions`              | interface |
| `ICacheStore`                  | interface |
| `IRedisClient`                 | interface |
| `CacheStoreType`               | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#cacheplugin-setu-tscache-plugin).

## Readiness and dependency outages

Start the application with Redis reachable. If the plugin cannot open the connection, startup fails.
Connect an application-managed client before starting the application.

During an outage, `getOrSet`, `@Cacheable` and `cacheMiddleware` run the loader or handler when a
cache read fails with `CacheStoreUnavailableError`. They skip further cache reads and writes for
that call. The middleware answers with `X-Cache: MISS` and shares only eligible responses without
`Vary` names. The first failed read logs one warning per cache service. A successful read allows the
next outage to log again. Custom stores opt in by throwing `CacheStoreUnavailableError`.

Set `whenUnavailable: 'refuse'` to propagate the read error and return 503 through `errorHandler`.
The 503 is not always quick: while Redis hangs, simultaneous `getOrSet` calls for one key can wait
one after another. Direct `get`, `set`, `setNow`, `has`, `delete` and `clear` still propagate store
errors. Other read errors and errors from the loader or handler propagate. The Redis health check
still reports the outage.

When Redis accepts connections but does not answer, a request can wait up to
`options.commandTimeoutMs` (15 seconds by default) before its loader or handler runs. Lower it to
shorten that wait. Set the command timeout on the client itself if you supply one.

After the application has stopped, `get` and `has` answer as if the key were absent, and `set` and
`clear` reject with `CacheClosedError`.
