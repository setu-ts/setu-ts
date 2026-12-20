/* eslint-disable require-await -- ICacheStore requires Promise return types */
import type { ICacheStore } from '@setu-ts/common';

/** The store's TTL when a `set` omits one, in seconds. */
const DEFAULT_TTL_SECONDS = 60;

/** One stored entry: the value as given, and the instant it goes stale. */
interface Entry {
  readonly value: unknown;
  /** The clock reading after which the entry reads as a miss. */
  readonly expiresAt: number;
}

/**
 * A Map-backed `ICacheStore` that counts its reads: `hits` for a read that
 * found a live entry, `misses` for one that found none, and `sets` for every
 * write it accepted. The smoke reads the counters to show which
 * `@Cacheable` calls reached the repository behind the cache and which the
 * store answered.
 *
 * The clock is injected: expiry is measured against the `now` the
 * application hands in, never `Date.now()` read here.
 */
export class CountingStore implements ICacheStore {
  readonly #entries = new Map<string, Entry>();
  readonly #now: () => number;

  /** @param now - The wall clock the store measures TTLs against */
  constructor(now: () => number) {
    this.#now = now;
  }

  /** Reads that found a live entry. */
  hits = 0;

  /** Reads that found no live entry (absent or expired). */
  misses = 0;

  /** Writes the store accepted. */
  sets = 0;

  async get<T>(key: string): Promise<T | null> {
    const entry = this.#entries.get(key);
    if (entry !== undefined && entry.expiresAt > this.#now()) {
      this.hits += 1;
      return entry.value as T;
    }
    this.misses += 1;
    if (entry !== undefined) this.#entries.delete(key);
    return null;
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    this.sets += 1;
    const seconds = ttlSeconds ?? DEFAULT_TTL_SECONDS;
    this.#entries.set(key, { value, expiresAt: this.#now() + seconds * 1000 });
  }

  async delete(key: string): Promise<boolean> {
    return this.#entries.delete(key);
  }

  async has(key: string): Promise<boolean> {
    const entry = this.#entries.get(key);
    return entry !== undefined && entry.expiresAt > this.#now();
  }

  async clear(): Promise<void> {
    this.#entries.clear();
  }
}
