/**
 * `KvCacheStore` — the committed {@linkcode ICacheStore} over a Workers KV
 * namespace.
 *
 * @module
 */

import { optionChecks } from '@setu-ts/common';
import type { ICacheStore } from '@setu-ts/common';
import { checkCacheKey } from '@setu-ts/common/response-cache';
import type { IKvNamespace } from '../bindings/facades.ts';
import { CloudflareUnsupportedError } from '../errors.ts';
import { assertKvKeyBytes } from './kv-key-limit.ts';
import type { EnvelopeRead } from './kv-envelope.ts';
import { decodeEnvelope, encodeEnvelope, physicalTtlSeconds } from './kv-envelope.ts';

/** KV's maximum (and default) page size for `list`. */
const KV_LIST_PAGE_SIZE = 1000;

/** The clock shape this store needs. `IRuntimeServices` satisfies it. */
export interface CacheClock {
  /**
   * Current wall-clock time.
   *
   * @returns Milliseconds since the Unix epoch
   */
  now(): number;
}

/**
 * Options for {@linkcode KvCacheStore}.
 *
 * @since 0.2.0
 */
export interface KvCacheStoreOptions {
  /**
   * Prefix applied to every key. Required for {@linkcode KvCacheStore.clear},
   * which otherwise has no way to tell this store's keys from anything else
   * sharing the namespace.
   */
  readonly prefix?: string;
  /**
   * TTL in seconds applied when `set` omits one. Omitted means no expiry.
   * Must be a finite number of seconds; refused at construction otherwise.
   */
  readonly defaultTtlSeconds?: number;
}

/**
 * Refuses a TTL the platform cannot honor: `NaN`, infinite or not a number.
 *
 * The message mirrors the `cache-plugin`'s, which plugins may not import.
 *
 * @param ttlSeconds - The TTL a caller passed, or the configured default
 * @throws {RangeError} When `ttlSeconds` is not a finite number of seconds
 */
function assertFiniteTtl(ttlSeconds: number): void {
  if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds)) {
    throw new RangeError(
      `cache TTL must be a finite number of seconds or omitted, got ${String(ttlSeconds)}`,
    );
  }
}

/**
 * A cache store backed by Workers KV.
 *
 * Two platform properties are worth knowing before choosing this store over a
 * Durable Object or an origin cache:
 *
 * - **Writes are eventually consistent.** A `set` is not guaranteed visible to
 *   a read in another location immediately. KV suits read-heavy, tolerant
 *   caching, not coordination.
 * - **TTLs below 60 seconds are enforced by this store, not by KV.** The value
 *   carries its own deadline, so a short entry reads as a miss on time even
 *   though the key survives up to a minute longer. See `kv-envelope.ts`.
 *
 * @example
 * ```typescript
 * const cache = ctx.services.get<ICacheStore>(CAPABILITIES.CACHE);
 * await cache.set('user:1', user, 30); // honored at 30s despite KV's 60s floor
 * ```
 * @since 0.2.0
 */
export class KvCacheStore implements ICacheStore {
  readonly #kv: IKvNamespace;
  readonly #clock: CacheClock;
  readonly #prefix: string | undefined;
  readonly #defaultTtlSeconds: number | undefined;

  /**
   * @param kv - The KV namespace binding
   * @param clock - Wall clock; pass `IRuntimeServices`
   * @param options - Key prefix and default TTL
   * @throws {TypeError} When `kv` or `clock` lacks a method, or `prefix` is no text with clean edges
   * @throws {RangeError} When `defaultTtlSeconds` is not a finite number of
   * seconds
   */
  constructor(kv: IKvNamespace, clock: CacheClock, options?: KvCacheStoreOptions) {
    const checks = optionChecks('cloudflare-plugin');
    // A function that carries the methods works and stays accepted.
    if (typeof kv !== 'function') {
      checks.required.object('kv', kv);
    }
    for (const method of ['get', 'put', 'delete', 'list'] as const) {
      checks.required.func(`kv.${method}`, kv[method]);
    }
    if (typeof clock !== 'function') {
      checks.required.object('clock', clock);
    }
    checks.required.func('clock.now', clock.now);
    checks.object('options', options);
    if (options?.defaultTtlSeconds !== undefined) {
      assertFiniteTtl(options.defaultTtlSeconds);
    }
    this.#kv = kv;
    this.#clock = clock;
    // An empty prefix is no prefix.
    this.#prefix = options?.prefix === '' ? undefined : checks.text('prefix', options?.prefix);
    this.#defaultTtlSeconds = options?.defaultTtlSeconds;
  }

  /** The configured default TTL in seconds, if any. @since 0.15.0 */
  get defaultTtlSeconds(): number | undefined {
    return this.#defaultTtlSeconds;
  }

  async get<T>(key: string): Promise<T | null> {
    checkCacheKey(key);
    // The length is this store's to refuse: the platform would reject a key
    // past its own limit only after the call left the code that composed it.
    assertKvKeyBytes(this.#key(key));
    const read = await this.#read<T>(key);

    if (read.kind === 'expired') {
      // Only an entry this store owns is swept — a foreign key sharing the
      // namespace reads as a miss and is left where it is.
      await this.#kv.delete(this.#key(key));
      return null;
    }
    // A stored `null` is a hit, but `ICacheStore.get` has no way to express it
    // apart from absence, so both answer null. The distinction survives on
    // `has` and `delete`, and — the point — neither path deletes the entry.
    return read.kind === 'hit' ? (read.value ?? null) : null;
  }

  /**
   * Stores a value, honoring the {@linkcode ICacheStore.set} rule exactly.
   *
   * A TTL of zero or less is already expired: the key is deleted and nothing
   * is written, per the rule. A non-finite or non-number TTL throws before
   * any KV call. Fractional TTLs are honored as today.
   *
   * @typeParam T - The value type
   * @param key - Cache key
   * @param value - Value to store
   * @param ttlSeconds - Time-to-live in seconds; omit for the store default
   * @throws {RangeError} When `ttlSeconds` (or the configured default) is not
   * a finite number of seconds
   */
  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    checkCacheKey(key);
    // The length is this store's to refuse: the platform would reject a key
    // past its own limit only after the call left the code that composed it.
    assertKvKeyBytes(this.#key(key));
    // A supplied TTL is checked before the default is resolved: an explicit
    // `null` from a JavaScript caller is refused, not read as "omitted".
    if (ttlSeconds !== undefined) assertFiniteTtl(ttlSeconds);
    const ttl = ttlSeconds ?? this.#defaultTtlSeconds;

    if (ttl === undefined) {
      await this.#kv.put(this.#key(key), encodeEnvelope(value, null));
      return;
    }

    assertFiniteTtl(ttl);

    if (ttl <= 0) {
      await this.#kv.delete(this.#key(key));
      return;
    }

    const expiresAt = this.#clock.now() + ttl * 1000;
    await this.#kv.put(this.#key(key), encodeEnvelope(value, expiresAt), {
      expirationTtl: physicalTtlSeconds(ttl),
    });
  }

  async delete(key: string): Promise<boolean> {
    checkCacheKey(key);
    // The length is this store's to refuse: the platform would reject a key
    // past its own limit only after the call left the code that composed it.
    assertKvKeyBytes(this.#key(key));
    // KV's delete reports nothing about what it removed, so presence is read
    // first to honor the committed Promise<boolean>. One read, one delete:
    // going through `has` would issue a second delete for an expired entry.
    const read = await this.#read(key);
    await this.#kv.delete(this.#key(key));
    return read.kind === 'hit';
  }

  async has(key: string): Promise<boolean> {
    checkCacheKey(key);
    // The length is this store's to refuse: the platform would reject a key
    // past its own limit only after the call left the code that composed it.
    assertKvKeyBytes(this.#key(key));
    const read = await this.#read(key);

    if (read.kind === 'expired') {
      await this.#kv.delete(this.#key(key));
      return false;
    }
    return read.kind === 'hit';
  }

  /**
   * Removes every key this store owns.
   *
   * KV has no bulk delete on the binding, so this pages `list` and issues one
   * `delete` per key — linear in the number of entries, and worth avoiding on
   * a hot path.
   *
   * @throws {CloudflareUnsupportedError} When the store has no key prefix
   */
  async clear(): Promise<void> {
    if (this.#prefix === undefined) {
      throw new CloudflareUnsupportedError(
        'KvCacheStore.clear() requires a key prefix. Without one the sweep would ' +
          'delete every key in the KV namespace, including entries written by other ' +
          "stores sharing it. Configure `cache.prefix` (for example 'cache:').",
      );
    }

    let cursor: string | undefined;
    do {
      const page = await this.#kv.list({
        prefix: this.#prefix,
        limit: KV_LIST_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });

      for (const entry of page.keys) {
        await this.#kv.delete(entry.name);
      }

      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor !== undefined);
  }

  /**
   * Reads a key without touching it.
   *
   * The single read `get`, `has`, and `delete` all funnel through, so the three
   * can never disagree about what is live — and deliberately side-effect-free,
   * so the caller decides whether a sweep is warranted.
   */
  async #read<T>(key: string): Promise<EnvelopeRead<T>> {
    return decodeEnvelope<T>(await this.#kv.get(this.#key(key)), this.#clock.now());
  }

  /** Applies the configured prefix. */
  #key(key: string): string {
    return this.#prefix === undefined ? key : `${this.#prefix}${key}`;
  }
}
