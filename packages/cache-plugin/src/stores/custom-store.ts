/**
 * CustomStore — the internal `CacheStore` port wrapped around an
 * application-built `ICacheStore`.
 *
 * NOT exported from `src/index.ts`: the `'custom'` arm's public surface is
 * the `store` option, never this wrapper. The application owns the wrapped
 * store's lifecycle and connections — `connect`/`disconnect` resolve without
 * touching it, and `isReady()` is `true` once wrapped. `isHealthy` exists
 * ONLY when the wrapped object carries an `isHealthy` function, and then
 * forwards to it bound to the wrapped object, so the plugin's health
 * indicator reports `reachable: 'unknown'` rather than guessing a lifecycle
 * state as reachability.
 *
 * Keys arrive already prefixed by `CacheService`; this wrapper prefixes
 * nothing.
 *
 * @module
 */
import { callbackAnswers } from '@setu-ts/common';
import type { ICacheStore, ILogger } from '@setu-ts/common';
import type { CacheStore } from './cache-store.ts';
import { classifyTtl } from '../utils/ttl.ts';

/**
 * An application store that may carry its own reachability probe. The
 * internal port's optional `isHealthy` mirrors it, so the wrapper can
 * forward the probe when the application provides one.
 *
 * @internal
 */
interface ProbeableStore extends ICacheStore {
  isHealthy?(): Promise<boolean>;
}

/**
 * Wraps an application-built {@linkcode ICacheStore} in the internal
 * `CacheStore` port, so the plugin's prefixing, default TTL, response
 * middleware, diagnostics and stale-while-revalidate arm all apply to it
 * unchanged.
 *
 * @since 0.14.0
 */
export class CustomStore implements CacheStore {
  #store: ICacheStore;
  /**
   * Present ONLY when the wrapped store has an `isHealthy` function; the
   * plugin's health indicator reads its presence to choose between a real
   * probe and `reachable: 'unknown'`.
   */
  readonly isHealthy?: () => Promise<boolean>;
  /** The wrapped store's own `setNow`; absent when it has none. */
  readonly setNow?: <T>(key: string, value: T, ttlSeconds?: number) => Promise<void>;

  /**
   * @param store - The application-built cache store to wrap
   * @param logger - Reads the logger that hears of an unusable health answer
   */
  constructor(store: ICacheStore, logger?: () => ILogger | undefined) {
    this.#store = store;
    const probe = (store as ProbeableStore).isHealthy;
    if (typeof probe === 'function') {
      // Bound to the WRAPPED object: a store reading private state through
      // `this` must see its own.
      const answers = callbackAnswers('cache-plugin', 'isHealthy', logger);
      this.isHealthy = async (): Promise<boolean> =>
        answers.yesNo((await probe.call(store)) as unknown, false);
    }
    if (store.setNow !== undefined) {
      this.setNow = (key, value, ttlSeconds) => store.setNow!(key, value, ttlSeconds);
    }
  }

  /** The wrapped store's own default, which it applies when `set` gets no TTL. */
  get defaultTtlSeconds(): number | undefined {
    return this.#store.defaultTtlSeconds;
  }

  /** Resolves without touching the wrapped store — the application owns it. */
  connect(): Promise<void> {
    return Promise.resolve();
  }

  /** Resolves without touching the wrapped store — the application owns it. */
  disconnect(): Promise<void> {
    return Promise.resolve();
  }

  /** A wrapped store is ready as soon as it is wrapped. */
  isReady(): boolean {
    return true;
  }

  async get<T>(key: string): Promise<T | null> {
    const value = await this.#store.get<T>(key);
    // A loosely-typed application store may answer `undefined` for a miss;
    // the port answers `null` for both.
    return value === null || value === undefined ? null : value;
  }

  /**
   * Stores `value` under `key`, honouring the `ICacheStore` TTL rule the
   * memory and Redis stores follow: a TTL of zero or less means the entry is
   * already expired, so the wrapped store's `delete` removes it instead of
   * `set` storing it, and a `NaN` or infinite TTL is refused with the same
   * `RangeError` — the wrapped application store never sees the edge.
   *
   * @throws {RangeError} When `ttlSeconds` is `NaN` or infinite
   */
  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const ttl = classifyTtl(ttlSeconds);
    if (ttl.kind === 'expired') {
      await this.#store.delete(key);
      return;
    }
    await this.#store.set<T>(key, value, ttlSeconds);
  }

  delete(key: string): Promise<boolean> {
    return this.#store.delete(key);
  }

  has(key: string): Promise<boolean> {
    return this.#store.has(key);
  }

  clear(): Promise<void> {
    return this.#store.clear();
  }
}
