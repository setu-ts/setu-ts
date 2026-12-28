/* eslint-disable require-await -- interface requires Promise return types */
/**
 * In-memory cache store with LRU eviction, a byte limit and per-entry TTL.
 *
 * Uses `runtime.hrtime()` (monotonic ms) for TTL expiry — never `Date.now()`.
 *
 * @module
 */
import type { TimerHandle } from '@setu-ts/common';
import { CacheClosedError } from '../errors.ts';
import type { Expiring } from '../utils/expiry-heap.ts';
import { ExpiryHeap } from '../utils/expiry-heap.ts';
import { checks, requiredText } from '../utils/option-checks.ts';
import { classifyTtl } from '../utils/ttl.ts';
import type { CacheStore } from './cache-store.ts';

/**
 * When a key ends. Kept apart from the value: the heap holds on to it for a while after the entry
 * was overwritten, and must not keep the old value in memory.
 */
interface KeyExpiry extends Expiring {
  readonly key: string;
  /** Monotonic timestamp (ms); `Infinity` = no expiry. */
  readonly expiresAt: number;
}

/** Internal entry stored in the Map. */
interface Entry {
  /**
   * The cached value as JSON — the same round trip the Redis store makes, so a
   * caller's object is never shared with the cache and a value reads back the
   * same on every store.
   */
  readonly json: string;
  readonly expiry: KeyExpiry;
}

/** Default maximum entry count before LRU eviction. */
const DEFAULT_MAX_SIZE = 1000;

/** Default size limit: 64 MiB. */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/** How often expired entries are removed when nothing reads them. */
const SWEEP_INTERVAL_MS = 60_000;

/** The timers the store sweeps on; `IRuntimeServices` satisfies it. */
export interface MemoryStoreTimers {
  /** Starts a repeating timer. */
  setInterval(callback: () => void, ms: number): TimerHandle;
  /** Stops it. */
  clearInterval(handle: TimerHandle): void;
  /** Lets the process exit while the timer runs. */
  unrefTimer?(handle: TimerHandle): void;
}

/** What a {@linkcode MemoryStore} is built from. */
export interface MemoryStoreOptions {
  /** Maximum entry count (default 1000); `Infinity` for none. */
  maxSize?: number | undefined;
  /**
   * Size limit in bytes (default 67,108,864, which is 64 MiB); `Infinity` for none.
   * @since 0.15.0
   */
  maxBytes?: number | undefined;
  /** Monotonic clock in milliseconds (default bound `performance.now`). */
  clock?: (() => number) | undefined;
  /**
   * Timers for removing expired entries once a minute. Without them an expired entry leaves when
   * it is read or when room is needed.
   * @since 0.15.0
   */
  timers?: MemoryStoreTimers | undefined;
}

/**
 * Resolves and checks `maxSize`.
 *
 * @param value - The configured limit
 * @returns The limit in entries
 * @throws {TypeError} When it is no number
 * @throws {RangeError} When it is neither a whole number from 1 nor `Infinity`
 */
export function resolveMaxSize(value: number | undefined): number {
  const range = { min: 1, integer: true, infinity: true };
  return checks.number('options.maxSize', value, range) ?? DEFAULT_MAX_SIZE;
}

/**
 * Resolves and checks `maxBytes`.
 *
 * @param value - The configured limit
 * @returns The limit in bytes
 * @throws {RangeError} When it is neither a whole number from 1 nor `Infinity`
 */
export function resolveMaxBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_BYTES;
  if (value !== Infinity && !(Number.isSafeInteger(value) && value >= 1)) {
    throw new RangeError('cache maxBytes must be a whole number of bytes from 1, or Infinity');
  }
  return value;
}

/**
 * In-memory cache implementation with LRU eviction and per-entry TTL.
 *
 * Two limits apply: `maxSize` entries and `maxBytes` bytes. An entry counts two bytes per character
 * of its key and its JSON text. When room is needed, expired entries go first, then the ones that
 * were not read or written for the longest time. A value larger than `maxBytes` is not stored, and
 * an older value under its key is removed.
 *
 * Values are stored as JSON and parsed on every `get`, exactly as the Redis
 * store does: mutating a value after `set`, or a `get` result, never changes
 * the cache, and a value `JSON.stringify` cannot encode is refused.
 *
 * The constructor accepts a `prefix` for interface parity with other backends,
 * but MemoryStore intentionally does not use it: each plugin instance owns
 * its own Map, so emptying it in `clear()` naturally scopes to this instance.
 *
 * @since 0.1.0
 */
export class MemoryStore implements CacheStore {
  /** Least recently used first. */
  readonly #map = new Map<string, Entry>();
  /** The entries that have an end. */
  #expiries = new ExpiryHeap<KeyExpiry>();
  readonly #maxSize: number;
  readonly #maxBytes: number;
  readonly #clock: () => number;
  readonly #timers: MemoryStoreTimers | undefined;
  #sweep: TimerHandle | undefined;
  #bytes = 0;
  #ready = false;
  #closed = false;

  /**
   * @param prefix - Key prefix (accepted for interface parity; intentionally
   *   unused since each instance owns its own Map).
   * @param options - Limits, clock and timers
   * @throws {TypeError} When `prefix` is no text, or an option has the wrong type
   * @throws {RangeError} When `maxSize` or `maxBytes` is neither a whole number from 1 nor
   *   `Infinity`
   */
  constructor(prefix: string, options?: MemoryStoreOptions) {
    requiredText('prefix', prefix);
    checks.object('options', options);
    checks.func('options.clock', options?.clock);
    checks.object('options.timers', options?.timers);
    this.#maxSize = resolveMaxSize(options?.maxSize);
    this.#maxBytes = resolveMaxBytes(options?.maxBytes);
    this.#clock = options?.clock ?? (() => performance.now());
    this.#timers = options?.timers;
  }

  connect(): Promise<void> {
    this.#ready = true;
    this.#closed = false;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.#ready = false;
    this.#closed = true;
    this.#removeAll();
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.#ready;
  }

  /**
   * Lifecycle truth (M90b): an in-process Map has no separate backend to
   * reach, so reachability IS readiness — the process either holds the map
   * or it does not.
   *
   * @returns `true` when connected
   * @since 0.5.0
   */
  isHealthy(): Promise<boolean> {
    return Promise.resolve(this.#ready);
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = this.#live(key);
    if (entry === undefined) return null;
    // Reading counts as use: move the entry to the end.
    this.#map.delete(key);
    this.#map.set(key, entry);
    return JSON.parse(entry.json) as T;
  }

  /**
   * Store a JSON copy of `value`. A TTL of zero or less stores nothing and
   * removes any existing entry; a fractional TTL is kept to the millisecond.
   *
   * @throws {RangeError} When `ttlSeconds` is not finite or too large
   * @throws {TypeError} When `value` has no JSON form (`undefined`, a function,
   *   a `BigInt`, a cycle)
   * @throws {CacheClosedError} After `disconnect()`
   */
  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const ttl = classifyTtl(ttlSeconds);
    if (this.#closed) throw new CacheClosedError();
    if (ttl.kind === 'expired') {
      this.#remove(this.#map.get(key));
      return;
    }
    const entry: Entry = {
      json: encodeJson(value),
      expiry: {
        key,
        expiresAt: ttl.kind === 'expires' ? this.#clock() + ttl.ms : Infinity,
        removed: false,
      },
    };
    this.#remove(this.#map.get(key));
    const bytes = sizeOf(entry);
    if (bytes > this.#maxBytes) return;
    this.#makeRoom(bytes);
    this.#map.set(key, entry);
    this.#bytes += bytes;
    if (ttl.kind === 'expires') {
      this.#expiries.push(entry.expiry);
      // Overwritten entries wait in the heap; keep them below the number of live ones.
      if (this.#expiries.size > 2 * this.#map.size + 16) this.#expiries.compact();
      this.#startSweep();
    }
  }

  async delete(key: string): Promise<boolean> {
    const entry = this.#live(key);
    this.#remove(entry);
    return entry !== undefined;
  }

  async has(key: string): Promise<boolean> {
    return this.#live(key) !== undefined;
  }

  /**
   * Removes every entry.
   *
   * @throws {CacheClosedError} After `disconnect()`
   */
  async clear(): Promise<void> {
    if (this.#closed) throw new CacheClosedError();
    this.#removeAll();
  }

  /** The entry of a key; one that has expired is removed instead. */
  #live(key: string): Entry | undefined {
    const entry = this.#map.get(key);
    if (entry === undefined || this.#clock() <= entry.expiry.expiresAt) return entry;
    this.#remove(entry);
    return undefined;
  }

  #remove(entry: Entry | undefined): void {
    if (entry === undefined) return;
    entry.expiry.removed = true;
    this.#map.delete(entry.expiry.key);
    this.#bytes -= sizeOf(entry);
    if (this.#map.size === 0) this.#removeAll();
  }

  #removeAll(): void {
    this.#map.clear();
    this.#expiries = new ExpiryHeap();
    this.#bytes = 0;
    if (this.#sweep !== undefined) this.#timers?.clearInterval(this.#sweep);
    this.#sweep = undefined;
  }

  /** Makes both limits hold with one more entry of this size. */
  #makeRoom(bytes: number): void {
    const full = (): boolean =>
      this.#map.size > 0 &&
      (this.#map.size >= this.#maxSize || this.#bytes + bytes > this.#maxBytes);
    if (full()) this.#removeExpired();
    while (full()) this.#remove(this.#map.values().next().value);
  }

  #removeExpired(): void {
    const now = this.#clock();
    for (;;) {
      const expired = this.#expiries.popExpired(now);
      if (expired === undefined) return;
      this.#remove(this.#map.get(expired.key));
    }
  }

  #startSweep(): void {
    if (this.#sweep !== undefined || this.#timers === undefined) return;
    this.#sweep = this.#timers.setInterval(() => this.#removeExpired(), SWEEP_INTERVAL_MS);
    this.#timers.unrefTimer?.(this.#sweep);
  }
}

/** What an entry counts against `maxBytes`: JavaScript strings use up to two bytes a character. */
function sizeOf({ json, expiry }: Entry): number {
  return 2 * (expiry.key.length + json.length);
}

/**
 * `JSON.stringify` that refuses, as a Redis write would, a value with no JSON
 * form instead of storing nothing under the key.
 */
function encodeJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError(`cache value has no JSON form (${typeof value})`);
  }
  return json;
}
