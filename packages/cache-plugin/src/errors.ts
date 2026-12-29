/** Cache backend outage errors. @module */
import { withHttpStatusHint } from '@setu-ts/common';

/**
 * A cache store is temporarily unavailable. Redis connection faults retain the driver error as
 * `cause`. A custom store can throw this class to let read-through calls run without caching.
 * When propagated, `errorHandler` returns 503.
 * @since 0.10.0
 */
export class CacheStoreUnavailableError extends Error {
  /** Stable discriminant across realms. */
  override readonly name = 'CacheStoreUnavailableError';

  /** @param cause - The original connection fault, preserved unchanged */
  constructor(cause: unknown) {
    super('The cache is temporarily unavailable.', { cause });
    withHttpStatusHint(this, {
      status: 503,
      title: 'Service Unavailable',
      detail: 'The cache is temporarily unavailable.',
    });
  }
}

/**
 * A `set` or `clear` on a cache store whose connection is not open: the plugin has closed it, or
 * `connect()` was never called. Reads answer as if the key were absent instead.
 * @since 0.15.0
 */
export class CacheClosedError extends Error {
  /** Stable discriminant across realms. */
  override readonly name = 'CacheClosedError';

  /** Creates the error. */
  constructor() {
    super(
      'The cache store is not open: the application has closed it, or connect() was not called.',
    );
  }
}

/**
 * A `getOrSet` loader asked for the key it is loading, so it would wait for itself. Read from the
 * source inside the loader, or use a different key for the inner value.
 * @since 0.15.0
 */
export class RecursiveCacheLoadError extends Error {
  /** Stable discriminant across realms. */
  override readonly name = 'RecursiveCacheLoadError';

  /** Creates the error. */
  constructor() {
    super(
      'A cache loader asked for the key it is loading. ' +
        'Read from the source inside the loader, or cache the inner value under another key.',
    );
  }
}

/**
 * `cacheMiddleware` names a cache that is not registered: `CachePlugin` is missing, or the `store`
 * option holds a token no plugin provides.
 * @since 0.15.0
 */
export class CacheStoreNotRegisteredError extends Error {
  /** Stable discriminant across realms. */
  override readonly name = 'CacheStoreNotRegisteredError';

  /**
   * Creates the error.
   *
   * @param tokens - The tokens nothing is registered under
   */
  constructor(tokens: readonly string[]) {
    super(
      `cacheMiddleware uses ${tokens.map((token) => JSON.stringify(token)).join(', ')}, and no cache ` +
        "is registered there. Register CachePlugin(), or CachePlugin({ name: 'x' }) for the token " +
        "'cache.x'.",
    );
  }
}
