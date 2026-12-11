/**
 * Public interfaces and types for the cache plugin.
 *
 * @module
 */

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
  /** Injected ioredis-compatible client (bypasses lazy import). */
  client?: IRedisClient;
  /** Key prefix applied to all cache keys. */
  prefix?: string;
  /** Default TTL in seconds when {@linkcode set} omits ttlSeconds. */
  defaultTtl?: number;
  /** Maximum entry count for MemoryStore LRU eviction. */
  maxSize?: number;
  /**
   * Bound on one Redis command, in milliseconds (store `'redis'` only;
   * ignored by `'memory'` and `'noop'`). Default `15000`; `0` disables it.
   * A paused or partitioned server keeps its socket open, so without a bound
   * a command waits forever; with it the command REJECTS, the cache call is
   * counted `failed`, and the caller sees the error. Applied as ioredis
   * `commandTimeout` to the client the store builds — never to an injected
   * `client`, which keeps its own configuration. A value outside `0`–
   * `2147483647` (including `NaN`) throws `RangeError` at construction.
   *
   * @since 0.9.0
   */
  commandTimeoutMs?: number;
  /**
   * The application-built cache store wrapped by the `'custom'` arm
   * (M148 §3.9). Required with `store: 'custom'` and refused with every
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
 * Options for `CacheService.getOrSet`'s third argument.
 *
 * A plain number keeps the pre-0.14.0 meaning: the TTL of the produced
 * value. Adding `staleSeconds` turns the entry into a stale-while-revalidate
 * envelope: a fresh hit returns it, a stale hit returns it while ONE
 * background refresh runs through the coalescer, and a refresh failure keeps
 * serving it.
 *
 * @since 0.14.0
 */
export interface GetOrSetOptions {
  /**
   * TTL of the produced value in seconds; falls back to the service's
   * default TTL. A stale window needs a fresh window: `staleSeconds` with no
   * TTL from either source throws `RangeError`.
   */
  readonly ttlSeconds?: number;
  /**
   * Length of the stale window in seconds, added to the store TTL
   * (`ttlSeconds + staleSeconds`) so the entry outlives the window it must
   * keep serving. Must be a finite number >= 0 or `getOrSet` throws
   * `RangeError`; `0` makes the entry stale as soon as it is written.
   */
  readonly staleSeconds?: number;
}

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
   * The capability token of the transaction scope this cache defers through
   * (M148 D26/D27): the `onSettled` seam is resolved at CALL time under
   * this token, so an application whose database instances are all NAMED
   * passes the derived name (`'transaction-scope.<name>'`). Defaults to the
   * bare `CAPABILITIES.TRANSACTION_SCOPE`. Checked with
   * `createCapabilityToken` when `CachePlugin(...)` is called — a name
   * outside the token grammar throws `TypeError` there, before any
   * application exists. When set, the token is ALSO added to the plugin's
   * `dependencies` (M148 D30), so startup fails with the kernel's
   * missing-dependency error naming the token when nothing provides it; the
   * default bare token stays optional.
   *
   * @since 0.14.0
   */
  transactionScope?: string;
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
 * injection so that the plugin does not hard-depend on ioredis.
 *
 * @since 0.1.0
 */
export interface IRedisClient {
  /** Get a string value by key. Returns `null` when missing. */
  get(key: string): Promise<string | null>;
  /**
   * Set a key with an optional TTL: `EX` takes whole seconds, `PX` whole
   * milliseconds (sent for a fractional TTL, since 0.14.0).
   */
  set(key: string, value: string, ttlMode?: 'EX' | 'PX', ttl?: number): Promise<string | null>;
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
  scan(cursor: string, matcher: string, matchValue?: string): Promise<[string, string[]]>;
  /** Gracefully close the connection. */
  quit(): Promise<void>;
  /** Establish the connection. */
  connect?(): Promise<void>;
}

/**
 * Options for the transparent response-caching middleware.
 *
 * @example
 * ```typescript
 * import { cacheMiddleware } from '@setu-ts/cache-plugin';
 *
 * app.router.use('/api/data', cacheMiddleware({ ttlSeconds: 300 }));
 * ```
 * @since 0.1.0
 */
export interface CacheMiddlewareOptions {
  /**
   * Per-route TTL override in seconds. Zero or less stores nothing; a `NaN` or
   * infinite value makes `cacheMiddleware(...)` throw `RangeError` when built.
   */
  ttlSeconds?: number;
  /**
   * Custom cache key generator. Defaults to
   * `${request.method}:${request.url}`.
   *
   * The tenant discriminator segment is composed around this key too, so a
   * tenant-aware application stores one entry per tenant regardless.
   */
  key?: (ctx: IRequestContext) => string;
  /**
   * Per-request discriminator values appended to the cache key after the
   * tenant segment. Each returned string is length-prefixed and joined in
   * order, so two requests differing in any value never share an entry.
   * Omitted leaves the key unchanged.
   */
  vary?: (ctx: IRequestContext) => readonly string[];
  /**
   * Bypass function — when `true`, skip caching entirely for this
   * request and pass through to the handler.
   */
  bypass?: (ctx: IRequestContext) => boolean;
  /**
   * Capability token for the cache store to use. Defaults to
   * `CAPABILITIES.CACHE`.
   */
  store?: string;
  /**
   * HTTP status codes eligible for caching. Defaults to `[200]`.
   */
  cacheableStatuses?: number[];
  /**
   * The cookie names that make a request credentialed. A credentialed request
   * is served a HIT only from an entry stored with `Cache-Control: public`
   * whose `Vary` names neither `Cookie` nor `Authorization`, never shares an
   * origin run with another request, and its own response is stored only when
   * it says `public` and varies on neither. A response varying on `Cookie` or
   * `Authorization` is stored and served only for requests carrying no cookie
   * and no `Authorization`, whatever this option names, and a request carrying
   * any cookie never shares an origin run with another request. A response
   * that read the session (`COOKIE_DEPENDENT_RESPONSE_STATE_KEY`) counts as
   * varying on `Cookie` whatever its own `Vary` says.
   * `Authorization` always makes a request credentialed.
   *
   * Omitted, ANY cookie counts: the middleware cannot know which cookie
   * identifies a visitor. An application whose every visitor carries an
   * unrelated cookie (analytics, consent) gets nothing shared-cached until it
   * names its session cookie here (for example `['setu_session']`) or marks
   * responses `public`. `[]` means only `Authorization` counts.
   * @since 0.14.0
   */
  credentialCookies?: readonly string[];
}

/**
 * Serializable cached response payload stored in the cache backend.
 * Body is base64-encoded when binary so that JSON-safe stores (Redis) can
 * persist it without corruption.
 *
 * @since 0.1.0
 */
export interface CachedResponsePayload {
  /** HTTP status code. */
  status: number;
  /** Headers as `[name, value]` pairs. */
  headers: Array<[string, string]>;
  /** Body content (decoded string or base64-encoded bytes). */
  body: string | null;
  /**
   * Present when the body was base64-encoded during storage. The replay
   * helper decodes it back to `Uint8Array`.
   */
  bodyEncoding?: 'base64';
}
