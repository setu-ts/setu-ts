/**
 * Cache store contract, implemented by the CachePlugin's stores (Memory,
 * Redis, Noop) under `CAPABILITIES.CACHE`.
 *
 * @module
 */

/**
 * Key/value cache with per-entry TTL.
 *
 * @example
 * ```typescript
 * const cache = ctx.services.get<ICacheStore>(CAPABILITIES.CACHE);
 * await cache.set('user:123', user, 3600);
 * const cached = await cache.get<User>('user:123');
 * ```
 * @since 0.1.0
 */
export interface ICacheStore {
  /**
   * The TTL, in seconds, that `set` applies when it is called without one; absent when such an
   * entry has no end. Response caching reads it to choose a lifetime.
   * @since 0.15.0
   */
  readonly defaultTtlSeconds?: number | undefined;
  /**
   * Reads a cached value.
   *
   * @typeParam T - The expected value type
   * @param key - Cache key
   * @returns The value, or `null` when absent or expired
   */
  get<T>(key: string): Promise<T | null>;
  /**
   * Stores a value.
   *
   * A `ttlSeconds` of zero or less means the entry is already expired: nothing
   * is stored and any existing entry under `key` is removed. A fractional TTL is
   * honoured to the millisecond. `NaN` and infinite TTLs are refused. (The
   * rule the `cache-plugin` memory and Redis stores follow since 0.14.0 and
   * the `cloudflare-plugin` Workers KV store follows; its no-op store ignores
   * the TTL.)
   *
   * @typeParam T - The value type
   * @param key - Cache key
   * @param value - Value to store
   * @param ttlSeconds - Time-to-live in seconds; omit for the store default
   * @throws {RangeError} From the `cache-plugin` memory and Redis stores and
   *   from the `cloudflare-plugin` Workers KV store, when `ttlSeconds` is
   *   `NaN` or infinite
   */
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  /**
   * Stores a value at once, also inside a database transaction. For state that no rollback may
   * undo, such as a session; a copy of database rows belongs in {@linkcode set}. A `delete` or
   * `clear` made earlier in the same transaction still removes the value when it ends.
   *
   * Absent on a store whose `set` always writes at once. A store that passes its calls on to
   * another one passes this call on too.
   *
   * @typeParam T - The value type
   * @param key - Cache key
   * @param value - Value to store
   * @param ttlSeconds - Time-to-live in seconds, with the rules of `set`
   * @since 0.15.0
   */
  setNow?<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  /**
   * Removes a cached value.
   *
   * @param key - Cache key
   * @returns `true` if an entry was removed
   */
  delete(key: string): Promise<boolean>;
  /**
   * Reports whether a live entry exists.
   *
   * @param key - Cache key
   * @returns `true` if present and unexpired, including a stored `null`
   */
  has(key: string): Promise<boolean>;
  /**
   * Removes every entry (respecting the store's key prefix, if configured).
   */
  clear(): Promise<void>;
}

/**
 * Options for a `getOrSet` call's third argument. Declared here so
 * `ICacheService` is self-contained; `@setu-ts/cache-plugin` re-exports the
 * type under the same name it has always published.
 *
 * A plain number keeps the pre-0.14.0 meaning: the TTL of the produced value.
 * Adding `staleSeconds` turns the entry into a stale-while-revalidate envelope:
 * a fresh hit returns it, a stale hit returns it while ONE background refresh
 * runs through the coalescer, and a refresh failure keeps serving it.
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
   * `RangeError`. With `0`, the entry stays fresh for its TTL and has no stale window.
   */
  readonly staleSeconds?: number;
}

/**
 * A cache store that can also produce-or-read atomically: the contract
 * `@Cacheable` in `@setu-ts/decorator-plugin` needs, and which the
 * `cache-plugin`'s `CacheService` implements. `CapabilityServices.cache`
 * deliberately keeps typing the token as {@linkcode ICacheStore}, so an
 * application registering a plain store keeps compiling; a decorator over
 * such a provider is refused at start instead.
 *
 * @example
 * ```typescript
 * const cache = ctx.services.get<ICacheService>(CAPABILITIES.CACHE);
 * const user = await cache.getOrSet('user:123', () => loadUser(123), { ttlSeconds: 60 });
 * ```
 * @since 0.14.0
 */
export interface ICacheService extends ICacheStore {
  /**
   * Reads a cached value or produces and stores it once for all concurrent
   * callers of the same key. A stored `null` is a miss, so a method returning
   * `null` runs again on the next call.
   * The cache plugin runs the loader without storing its result when the cache read cannot reach
   * its store, unless its `whenUnavailable` option is `'refuse'`.
   *
   * @typeParam T - The value type associated with `key`
   * @param key - Cache key without the service prefix
   * @param factory - Work that produces a value when the key is absent
   * @param ttlOrOptions - The produced value's TTL in seconds, or
   *   {@linkcode GetOrSetOptions} carrying a TTL and a stale window
   * @returns The cached or newly-produced value
   * @throws The factory's error, leaving no poisoned entry behind
   * @throws {RangeError} When `staleSeconds` is not a finite number >= 0, or
   *   is given with no TTL from either the options or the service default
   * @since 0.14.0
   */
  getOrSet<T>(
    key: string,
    factory: () => Promise<T>,
    ttlOrOptions?: number | GetOrSetOptions,
  ): Promise<T>;
}
