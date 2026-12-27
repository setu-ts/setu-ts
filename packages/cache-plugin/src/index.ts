/**
 * @module
 *
 * Caching plugin with Memory and Redis stores and cache middleware.
 *
 * Exports the plugin factory, service, store implementations, middleware,
 * and all public option types.
 */

// ── Plugin factory ──────────────────────────────────────────────────────────

/**
 * CachePlugin factory — registers an {@linkcode ICacheStore} under
 * `CAPABILITIES.CACHE`.
 */
export { CachePlugin } from './plugin/cache-plugin.ts';

// ── Service ─────────────────────────────────────────────────────────────────

/**
 * CacheService — wraps a backend CacheStore and applies key prefixing
 * and default TTL.
 */
export { CacheService } from './services/cache-service.ts';

// ── Store implementations ──────────────────────────────────────────────────

/**
 * In-memory cache with LRU eviction and per-entry TTL.
 */
export { MemoryStore } from './stores/memory-store.ts';

/**
 * Redis-backed cache using ioredis (lazy-loaded or injected).
 */
export { RedisStore } from './stores/redis-store.ts';

/**
 * No-op cache — all operations resolve immediately without effect.
 */
export { NoopStore } from './stores/noop-store.ts';

// ── Middleware ──────────────────────────────────────────────────────────────

/**
 * Transparent response-caching middleware.
 */
export { cacheMiddleware } from './middleware/cache-middleware.ts';

/** The key of a stored response, for deleting it. */
export { cachedResponseKey } from './utils/cache-key.ts';

/** What tells one stored response from another with the same URL. */
export type { CachedResponseKeyOptions } from './utils/cache-key.ts';

// ── Public types ────────────────────────────────────────────────────────────

/**
 * Supported cache store backend types (`'memory' | 'redis' | 'noop' | 'custom'`).
 */
export type { CacheStoreType } from './interfaces/index.ts';

/** Options for creating a cache store backend. */
export type { CacheStoreOptions } from './interfaces/index.ts';

/**
 * Options for `CacheService.getOrSet`'s TTL and stale window. Re-exported
 * from `@setu-ts/common`.
 */
export type { GetOrSetOptions } from '@setu-ts/common';

/** Options for the CachePlugin factory. */
export type { CachePluginOptions } from './interfaces/index.ts';

/** Structural shape of an ioredis-compatible client. */
export type { IRedisClient } from './interfaces/index.ts';

/** Opt-in cache operation counters for the local diagnostics connector (M98i). */
export type { CacheDiagnosticsOptions } from './interfaces/index.ts';

/** Options for the transparent response-caching middleware. */
export type { CacheMiddlewareOptions } from './interfaces/index.ts';

/** Serializable cached response payload stored in the cache backend. */
export type { CachedResponsePayload } from './interfaces/index.ts';

// ── Re-exported from @setu-ts/common ────────────────────────────────

/**
 * The committed cache store interface (get, set, delete, has, clear, and the optional setNow).
 */
export type { ICacheStore } from '@setu-ts/common';

/** A cache connection outage carrying a value-free HTTP 503 status hint. */
export { CacheStoreUnavailableError } from './errors.ts';

/** A write to a cache that is not open. */
export { CacheClosedError } from './errors.ts';

/** A `getOrSet` loader that asked for its own key. */
export { RecursiveCacheLoadError } from './errors.ts';

/** A `cacheMiddleware` whose cache is not registered. */
export { CacheStoreNotRegisteredError } from './errors.ts';
