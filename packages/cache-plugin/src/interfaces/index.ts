/**
 * Public interfaces and types for the cache plugin.
 *
 * @module
 */

import type { StoredHeader } from '@setu-ts/common/response-cache';
import type { ICacheStore, IRequestContext } from '@setu-ts/common';

/** Supported cache store backends. */
export type CacheStoreType = 'memory' | 'redis' | 'noop' | 'custom';

/**
 * Options for creating a cache store backend.
 *
 * @since 0.1.0
 */
export interface CacheStoreOptions {
  /** Redis connection URL (used when store is `'redis'`). */
  url?: string;
  /**
   * A Redis client the application created, used instead of building one from `url`: an ioredis
   * `Redis`, or `fromNodeRedis(client)`. The plugin opens it when its `status` is `wait` and does
   * not close it. A client from a factory, `fromNodeRedis(() => client)`, belongs to the plugin,
   * which closes it.
   */
  client?: IRedisClient;
  /**
   * Key prefix applied to all cache keys. Default for store `'redis'`: `cache:default:`, or
   * `cache:<name>:` for a named instance; for the others `''`. With store `'redis'` and an explicit
   * `''`, `clear()` rejects, because every key on the server would match.
   * End a Redis prefix with `:` so `clear()` matches the intended namespace.
   */
  prefix?: string;
  /** Default TTL in seconds when `set` omits it. Without one such an entry has no expiry. */
  defaultTtlSeconds?: number;
  /** Maximum entry count of the memory store (default 1000). */
  maxSize?: number;
  /**
   * Size limit of the memory store in bytes, beside `maxSize`. Default 67,108,864 (64 MiB); a whole
   * number from 1, or `Infinity` for no limit. An entry counts two bytes per character of its key
   * and its JSON text. Expired entries make room first, then the least recently used. An entry
   * larger than the limit is not stored.
   *
   * @since 0.15.0
   */
  maxBytes?: number;
  /**
   * Bound on one Redis command, in milliseconds (store `'redis'` only;
   * ignored by `'memory'` and `'noop'`). Default `15000`; `0` disables it.
   * A paused or partitioned server keeps its socket open, so without a bound
   * a command waits indefinitely; with it the command rejects and is counted
   * as `failed`. Applied as ioredis
   * `commandTimeout` to the client the store builds — never to an injected
   * `client`, which keeps its own configuration. A value outside `0`–
   * `2147483647` (including `NaN`) throws `RangeError` at construction.
   *
   * @since 0.9.0
   */
  commandTimeoutMs?: number;
  /**
   * The application-built cache store wrapped by the `'custom'` arm.
   * Required with `store: 'custom'` and refused with every
   * other arm — both checked when `CachePlugin(...)` is called, before any
   * application exists. The application owns the store's lifecycle and
   * connections: the plugin never connects or disconnects it, and its health
   * indicator forwards an `isHealthy` the store itself carries and otherwise
   * reports `reachable: 'unknown'`.
   *
   * @since 0.14.0
   */
  store?: ICacheStore;
}

/**
 * Options for `CacheService.getOrSet`'s third argument. Declared in
 * `@setu-ts/common` beside `ICacheService` and re-exported here so
 * the name this package has always published keeps resolving.
 *
 * @since 0.14.0
 */
export type { GetOrSetOptions } from '@setu-ts/common';

/**
 * Options for the CachePlugin factory.
 *
 * @example
 * ```typescript
 * import { CachePlugin } from '@setu-ts/cache-plugin';
 *
 * // Memory store (default)
 * app.register(CachePlugin());
 *
 * // Redis store with URL
 * app.register(CachePlugin({ store: 'redis', options: { url: 'redis://localhost:6379' } }));
 * ```
 * @since 0.1.0
 */
export interface CachePluginOptions {
  /** Store backend type. Defaults to `'memory'`. */
  store?: CacheStoreType;
  /**
   * Plugin instance name for multi-cache setups. Derives the capability
   * token as `cache.<name>` when not `'default'`.
   */
  name?: string;
  /** Store-specific options. */
  options?: CacheStoreOptions;
  /**
   * When a cache read cannot reach its store, `'load'` runs the loader or handler and skips the
   * cache write. Use `'refuse'` to propagate the error; while the store hangs, simultaneous
   * `getOrSet` calls for one key can then wait one after another. Defaults to `'load'`.
   * @since 0.15.0
   */
  whenUnavailable?: 'load' | 'refuse';
  /**
   * The capability token of the transaction scope this cache defers through:
   * the `onSettled` seam is resolved at CALL time under
   * this token, so an application whose database instances are all NAMED
   * passes the derived name (`'transaction-scope.<name>'`). Defaults to the
   * bare `CAPABILITIES.TRANSACTION_SCOPE`. Checked with
   * `createCapabilityToken` when `CachePlugin(...)` is called — a name
   * outside the token grammar throws `TypeError` there, before any
   * application exists. When set, the token is ALSO added to the plugin's
   * `dependencies`, so startup fails with the kernel's
   * missing-dependency error naming the token when nothing provides it; the
   * default bare token stays optional.
   *
   * @since 0.14.0
   */
  transactionScope?: string;
  /**
   * How long a `getOrSet` caller, or a request behind `cacheMiddleware`, waits for another caller's
   * load of the same key, in milliseconds. Then one of the waiting callers starts a load of its own
   * and the others wait for that one. Default `5000`; a whole number from 1 to 2147483647.
   *
   * A load that was overtaken answers its callers but no longer writes. Set this above the time your
   * slowest loader takes, or under steady traffic its value is never stored.
   *
   * @since 0.15.0
   */
  joinTimeoutMs?: number;
  /**
   * Opt-in cache operation counters for the local diagnostics connector
   * (M98i). Absent (the default) registers an inert `disabled` source under
   * `CAPABILITIES.CACHE_DIAGNOSTICS` and observes nothing: no collector and
   * no clock read on any cache call. Validated when `CachePlugin(...)` is
   * called, with fixed messages that never echo a supplied value.
   *
   * @since 0.8.0
   */
  diagnostics?: CacheDiagnosticsOptions;
}

/**
 * The opt-in cache-observation policy (M98i).
 *
 * Only calls through THIS plugin instance's own `CacheService` are counted,
 * per fixed operation, under the one approved alias. Keys, prefixes, values,
 * Redis URLs, factory results and errors are never captured, and no per-key
 * label exists. "Safe" is a SHAPE, not secret detection: the alias is a
 * string of `1`–`64` UTF-8 bytes containing no control character, and
 * approving it IS authorizing its disclosure — never derive it from a key.
 *
 * @since 0.8.0
 */
export interface CacheDiagnosticsOptions {
  /**
   * The explicit opt-in, deliberately the LITERAL `true`: `enabled: false`
   * (or any other value) is refused; omit `diagnostics` instead.
   */
  readonly enabled: true;
  /** The display alias for this cache instance; unique across cache sources. */
  readonly alias: string;
}

/**
 * Structural shape of an ioredis-compatible client. Used for validation and
 * injection so that the plugin does not hard-depend on ioredis. An ioredis
 * `Redis` fits without a cast.
 *
 * @since 0.1.0
 */
export interface IRedisClient {
  /** Get a string value by key. Returns `null` when missing. */
  get(key: string): Promise<string | null>;
  /** Sets a key without an end. */
  set(key: string, value: string): Promise<string | null>;
  /** Sets a key that ends after whole seconds. */
  set(key: string, value: string, ttlMode: 'EX', seconds: number): Promise<string | null>;
  /** Sets a key that ends after whole milliseconds. */
  set(key: string, value: string, ttlMode: 'PX', milliseconds: number): Promise<string | null>;
  /** Delete one or more keys. Returns the count of removed keys. */
  del(...keys: string[]): Promise<number>;
  /** Check if a key exists. Returns `1` or `0`. */
  exists(key: string): Promise<number>;
  /**
   * Pings the server (M90b). The Redis store's reachability probe invokes it;
   * a `PONG` response proves the backend is reachable, and a rejection does
   * not. The real ioredis client implements it.
   *
   * @returns The server's `PONG` reply
   * @since 0.5.0
   */
  ping(): Promise<string>;
  /**
   * Cursor-based scan. Returns `[cursor, keys[]]`. Use `'0'` to start
   * and continue until cursor returns `'0'`.
   */
  scan(cursor: string, matcher: 'MATCH', pattern: string): Promise<[string, string[]]>;
  /** Gracefully close the connection. */
  quit(): Promise<unknown>;
  /** Establish the connection. */
  connect?(): Promise<unknown>;
  /** ioredis's connection state; a client in state `wait` is opened by the plugin. */
  readonly status?: string;
  /** ioredis's options, of which `clear()` reads the client's own key prefix. */
  readonly options?: { readonly keyPrefix?: string | undefined };
}

/**
 * Options for the transparent response-caching middleware.
 *
 * @example
 * ```typescript
 * import { cacheMiddleware } from '@setu-ts/cache-plugin';
 *
 * app.router.get('/api/data', {
 *   middleware: [cacheMiddleware({ ttlSeconds: 300 })],
 *   handler: (ctx) => ctx.response.json({ ready: true }),
 * });
 * ```
 * @since 0.1.0
 */
export interface CacheMiddlewareOptions {
  /**
   * How long a response is stored, in seconds. A shorter lifetime in the response itself
   * (`s-maxage`, `max-age`, `Expires`) wins. Omitted, the store's default TTL applies, and 60
   * seconds when it has none. Zero or less stores nothing; a `NaN` or infinite value makes
   * `cacheMiddleware(...)` throw `RangeError` when built.
   */
  ttlSeconds?: number;
  /**
   * Names the response; the complete request URL when omitted. The method, tenant, locale and
   * `vary` values are added to it, so a custom key need not hold them. `undefined` keeps the URL
   * for that request; a blank answer or one that is no text fails the request. May be async.
   */
  key?: (ctx: IRequestContext) => string | undefined | Promise<string | undefined>;
  /**
   * Values that tell responses with the same URL apart, for something the response's `Vary` header
   * does not name. Two requests that differ in any value never share an entry. May be async.
   */
  vary?: (
    ctx: IRequestContext,
  ) =>
    | readonly (string | number | boolean | undefined)[]
    | Promise<readonly (string | number | boolean | undefined)[]>;
  /**
   * Bypass function — when `true`, skip caching entirely for this
   * request and pass through to the handler. May be async. An answer that is
   * no boolean skips the cache too, and is logged once.
   */
  bypass?: (ctx: IRequestContext) => boolean | Promise<boolean>;
  /**
   * Capability token for the cache store to use. Defaults to
   * `CAPABILITIES.CACHE`. A route naming a token nobody registered fails `start()` when a
   * `CachePlugin` is registered, and its first request otherwise.
   */
  store?: string;
  /**
   * HTTP status codes eligible for caching, whole numbers from 100 to 599. Defaults to `[200]`.
   * A status applies to responses the handler sends; thrown errors are not cached.
   */
  cacheableStatuses?: readonly number[];
  /**
   * The cookies that make a request credentialed. Omitted, ANY cookie does: the middleware cannot
   * know which one identifies a visitor. An application whose visitors all carry an unrelated
   * cookie (analytics, consent) stores nothing for them until it names its session cookie here, for
   * example `['setu_session']`, or marks responses `public`. With `[]` no cookie counts.
   *
   * A credentialed request is served, and its response is stored, only when the response says
   * `Cache-Control: public` and its `Vary` names no credential. A request with cookies that do not
   * count is never served a response that varies on one.
   * @since 0.14.0
   */
  credentialCookies?: readonly string[];
  /**
   * Further request headers that make a request credentialed. `Authorization`, `X-API-Key`, a
   * signed-in principal and a decision by a guard always do.
   * @since 0.15.0
   */
  credentialHeaders?: readonly string[];
}

/**
 * A response as `cacheMiddleware` stores it. A binary body is base64-encoded, so that a store
 * holding JSON keeps it intact.
 *
 * @since 0.1.0
 */
export interface CachedResponsePayload {
  /** HTTP status code. */
  status: number;
  /** What the handler, and everything below the cache, did to the headers. */
  headers: readonly StoredHeader[];
  /** Body content (decoded string or base64-encoded bytes). */
  body: string | null;
  /** Present when the body was base64-encoded during storage. */
  bodyEncoding?: 'base64';
  /** The complete `Vary` of the original response. @since 0.15.0 */
  vary: string | null;
  /** The complete `Cache-Control` of the original response. @since 0.15.0 */
  cacheControl: string | null;
  /** When it was stored, wall clock in milliseconds. @since 0.15.0 */
  storedAt: number;
  /** When it ends, wall clock in milliseconds. @since 0.15.0 */
  expiresAt: number;
  /** How old it was when it was stored, in seconds, by its `Age` or `Date`. @since 0.15.0 */
  age: number;
}
