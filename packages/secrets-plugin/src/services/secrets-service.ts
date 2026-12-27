/**
 * SecretsService — the {@linkcode ISecretManager} implementation registered
 * under `CAPABILITIES.SECRETS`. Wraps a {@linkcode SecretProvider} with a
 * monotonic-clock in-memory read cache.
 *
 * @module
 */
import { callbackAnswers, isSecretNotFound, SecretNotFoundError } from '@setu-ts/common';
import { checks } from '../providers/options.ts';
import type { ISecretManager } from '@setu-ts/common';
import { printableSecretName } from './secret-name.ts';
import type { SecretProvider } from '../interfaces/index.ts';

/** Default read-cache TTL in seconds. */
const DEFAULT_CACHE_TTL_SECONDS = 300;

/** Reads the cache lifetime in seconds. @since 0.15.0 */
export function readCacheTtl(name: string, value: unknown): number | undefined {
  return checks.number(name, value, { min: 0 });
}

/** One cached secret entry. */
interface CacheEntry {
  readonly value: string;
  /** Monotonic-clock expiry in milliseconds. */
  readonly expiresAt: number;
}

/** In-flight reads and rotations of one secret name, and its rotation epoch. */
interface NameState {
  /** Provider reads (`get`/`has`) currently awaiting the provider. */
  reads: number;
  /** `rotate` calls currently awaiting the provider. */
  rotations: number;
  /** Incremented when a rotation of the name starts and again when it ends. */
  epoch: number;
}

/**
 * A provider read in progress.
 *
 * @since 0.15.0
 */
export interface ReadGuard {
  /**
   * Whether the read may cache what it read: no rotation of the name started
   * or ended since the read began. Call once, after the provider answers and
   * before {@linkcode ReadGuard.done}.
   */
  mayCache(): boolean;
  /** Marks the read finished. Call exactly once. */
  done(): void;
}

/**
 * A rotation in progress.
 *
 * @since 0.15.0
 */
export interface RotationGuard {
  /**
   * Whether this rotation was the only one of the name running from its start
   * to its end. Call once, when the rotation settles and before
   * {@linkcode RotationGuard.done}.
   */
  wasSole(): boolean;
  /** Marks the rotation finished, success or failure. Call exactly once. */
  done(): void;
}

/**
 * Bookkeeping of the reads and rotations in flight per secret name.
 *
 * A read may cache what it read only when no rotation of the name started or
 * ended while it was reading; a rotation may cache its value only when it was
 * the only rotation of the name running for its whole life. The epoch counts
 * every rotation start and end, so a read or rotation detects any change that
 * happened while it was in flight.
 *
 * State is kept only for names with a read or a rotation in progress and is
 * dropped when the last one finishes, so it does not grow with the number of
 * names ever read.
 *
 * Internal seam: exported for the unit test that asserts the state empties,
 * NOT re-exported from `src/index.ts`.
 *
 * @since 0.15.0
 */
export class RotationLedger {
  readonly #names = new Map<string, NameState>();

  /** The number of names with a read or a rotation in progress. */
  get size(): number {
    return this.#names.size;
  }

  /**
   * Registers a provider read of `name`.
   *
   * @param name - Secret name
   * @returns A guard reporting whether the read may cache, and ending it
   */
  beginRead(name: string): ReadGuard {
    const state = this.#acquire(name);
    state.reads += 1;
    const startEpoch = state.epoch;
    return {
      mayCache: (): boolean => state.epoch === startEpoch,
      done: (): void => {
        state.reads -= 1;
        this.#release(name, state);
      },
    };
  }

  /**
   * Registers a rotation of `name`, marking the name changed at the start.
   *
   * @param name - Secret name
   * @returns A guard reporting whether the rotation was sole, and ending it
   */
  beginRotation(name: string): RotationGuard {
    const state = this.#acquire(name);
    state.rotations += 1;
    state.epoch += 1;
    const startEpoch = state.epoch;
    return {
      wasSole: (): boolean => state.rotations === 1 && state.epoch === startEpoch,
      done: (): void => {
        state.epoch += 1;
        state.rotations -= 1;
        this.#release(name, state);
      },
    };
  }

  /** Returns the name's state, creating it on first use. */
  #acquire(name: string): NameState {
    let state = this.#names.get(name);
    if (state === undefined) {
      state = { reads: 0, rotations: 0, epoch: 0 };
      this.#names.set(name, state);
    }
    return state;
  }

  /** Drops the name's state once no read or rotation of it is in progress. */
  #release(name: string, state: NameState): void {
    if (state.reads === 0 && state.rotations === 0) {
      this.#names.delete(name);
    }
  }
}

/**
 * Options for {@linkcode SecretsService}.
 *
 * @since 0.1.0
 */
export interface SecretsServiceOptions {
  /** Finite read-cache TTL in seconds, at least zero. `0` disables caching. Default `300`. */
  cacheTtlSeconds?: number;
  /**
   * Monotonic clock in milliseconds (e.g. `runtime.hrtime`). Defaults to
   * `performance.now()`, which is monotonic and exists on Node, Deno, Bun and
   * Workers — a directly built service therefore caches for the TTL instead of
   * caching forever and never refreshing a rotated secret.
   */
  clock?: () => number;
}

/**
 * Secret manager backed by a pluggable provider with a read-through cache.
 *
 * The committed `ISecretManager.get` throws when a secret is absent; providers
 * signal absence with `null`, and this service performs the `null → throw`
 * conversion so the throw contract lives in one place.
 *
 * A read that overlaps a rotation does not put the older value back: a `get`
 * or `has` caches what it read only when no rotation of the name started or
 * ended while it was reading, and a `rotate` caches its value only when it was
 * the only rotation of the name running for its whole life. A failed rotation
 * leaves nothing cached for the name, because the provider may have applied
 * the value even though the write threw.
 *
 * @since 0.1.0
 */
export class SecretsService implements ISecretManager {
  readonly #provider: SecretProvider;
  readonly #cacheTtlMs: number;
  readonly #clock: () => number;
  readonly #clockAnswers = callbackAnswers('secrets-plugin', 'clock');
  readonly #cache = new Map<string, CacheEntry>();
  readonly #ledger = new RotationLedger();

  /**
   * @param provider - The backing provider adapter
   * @param options - Cache TTL and clock
   */
  constructor(provider: SecretProvider, options?: SecretsServiceOptions) {
    options = checks.object('options', options);
    this.#provider = provider;
    const ttlSeconds =
      readCacheTtl('cacheTtlSeconds', options?.cacheTtlSeconds) ?? DEFAULT_CACHE_TTL_SECONDS;
    this.#cacheTtlMs = ttlSeconds * 1000;
    this.#clock =
      checks.func('clock', options?.clock)?.bind(options) ?? ((): number => performance.now());
  }

  /**
   * Retrieves a secret, serving a fresh cache entry when present.
   *
   * The value read from the provider is returned even when a rotation of the
   * name overlaps the read; it is cached only when no rotation started or
   * ended while the read was in flight, so an older value never replaces a
   * newer one.
   *
   * @param name - Secret name (provider-specific path syntax)
   * @returns The secret value
   * @throws {SecretNotFoundError} When the provider reports the secret is missing
   */
  async get(name: string): Promise<string> {
    const cached = this.#readCache(name);
    if (cached !== null) {
      return cached;
    }
    const read = this.#ledger.beginRead(name);
    try {
      const value = await this.#readProvider(name);
      if (value === null) {
        throw new SecretNotFoundError(printableSecretName(name));
      }
      if (read.mayCache()) {
        this.#writeCache(name, value);
      }
      return value;
    } finally {
      read.done();
    }
  }

  /**
   * Reports whether a secret exists and is accessible.
   *
   * Like {@linkcode SecretsService.get}, a present value read from the
   * provider is cached only when no rotation of the name started or ended
   * while the read was in flight.
   *
   * @param name - Secret name
   * @returns `true` if the secret exists, or `false` when the provider reports it missing
   */
  async has(name: string): Promise<boolean> {
    const cached = this.#readCache(name);
    if (cached !== null) {
      return true;
    }
    const read = this.#ledger.beginRead(name);
    try {
      const value = await this.#readProvider(name);
      if (value === null) {
        return false;
      }
      if (read.mayCache()) {
        this.#writeCache(name, value);
      }
      return true;
    } catch (error) {
      if (isSecretNotFound(error)) return false;
      throw error;
    } finally {
      read.done();
    }
  }

  /**
   * Rotates a secret to a new value and refreshes the cache entry.
   *
   * The new value is cached only when this was the only rotation of the name
   * running from its start to its end; overlapping rotations leave nothing
   * cached, so the next read asks the provider. A failed rotation also leaves
   * nothing cached, because the provider may have applied the value even
   * though the write threw.
   *
   * @param name - Secret name
   * @param value - The new secret value
   */
  async rotate(name: string, value: string): Promise<void> {
    const rotation = this.#ledger.beginRotation(name);
    let applied = false;
    try {
      await this.#provider.set(name, value);
      applied = true;
    } finally {
      try {
        // Dropped first, so a clock that throws leaves no older value cached.
        this.#cache.delete(name);
        if (applied && rotation.wasSole()) this.#writeCache(name, value);
      } finally {
        rotation.done();
      }
    }
  }

  async #readProvider(name: string): Promise<string | null> {
    const value = await this.#provider.get(name);
    if (value === null || typeof value === 'string') return value;
    throw new TypeError(
      'secrets-plugin: provider must return a string or report a missing secret.',
    );
  }

  #now(): number {
    const value = this.#clockAnswers.sync(this.#clock());
    if (!Number.isFinite(value))
      throw new TypeError('secrets-plugin: clock must return a finite number.');
    return value;
  }

  /** Returns a live cached value, or `null` when missing/expired/disabled. */
  #readCache(name: string): string | null {
    if (this.#cacheTtlMs === 0) {
      return null;
    }
    const entry = this.#cache.get(name);
    if (entry === undefined) {
      return null;
    }
    if (this.#now() >= entry.expiresAt) {
      this.#cache.delete(name);
      return null;
    }
    return entry.value;
  }

  /** Stores a value with a fresh expiry, unless caching is disabled. */
  #writeCache(name: string, value: string): void {
    if (this.#cacheTtlMs === 0) {
      return;
    }
    this.#cache.set(name, { value, expiresAt: this.#now() + this.#cacheTtlMs });
  }
}
