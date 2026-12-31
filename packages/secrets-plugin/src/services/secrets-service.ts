/**
 * SecretsService — the {@linkcode ISecretManager} implementation registered
 * under `CAPABILITIES.SECRETS`. Wraps a {@linkcode SecretProvider} with a
 * monotonic-clock in-memory read cache.
 *
 * @module
 */
import {
  callbackAnswers,
  isSecretNotFound,
  observeCallback,
  SecretNotFoundError,
} from '@setu-ts/common';
import { checks } from '../providers/options.ts';
import type { ISecretManager } from '@setu-ts/common';
import { printableSecretName } from './secret-name.ts';
import type { SecretProvider } from '../interfaces/index.ts';
import { SecretProviderUnavailableError } from '../errors.ts';

/** Default read-cache TTL in seconds. */
const DEFAULT_CACHE_TTL_SECONDS = 300;

/** Reads the cache lifetime in seconds. @since 0.15.0 */
export function readCacheTtl(name: string, value: unknown): number | undefined {
  return checks.number(name, value, { min: 0 });
}

/** How long an outage suppresses fresh provider reads for one name. */
const OUTAGE_RETRY_MS = 10_000;

/** One cached secret entry. */
interface CacheEntry {
  readonly value: string;
  /** Monotonic-clock expiry in milliseconds. */
  readonly expiresAt: number;
  /** Set by an outage: until this monotonic-clock time the entry is served without a read. */
  retryAt: number | undefined;
  /** When the read that gave the value started, or its rotation ended. */
  readonly order: number;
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
  /**
   * Serve an expired cached value when a refresh fails because the provider
   * is unreachable, instead of failing the read. Default `true`.
   *
   * @since 0.15.0
   */
  staleOnOutage?: boolean;
  /**
   * Share one running provider read between concurrent `get`/`has` calls for
   * the same name. Default `true`; a request-bound runtime passes `false`,
   * because a promise started by one request must never be awaited by another.
   *
   * @since 0.15.0
   */
  shareReads?: boolean;
  /**
   * Called once per outage per name when an expired value is served during a
   * provider outage. Receives only the secret name, never the value.
   *
   * @since 0.15.0
   */
  onStale?: (name: string) => void;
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
 * Concurrent reads of a name share one provider read, and an expired entry
 * is kept, so it can still be served while the provider is unreachable
 * (`SecretsServiceOptions.staleOnOutage`).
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
  readonly #inflight = new Map<string, Promise<string | null>>();
  /** Counts reads and rotations, in the order they started or ended. */
  #order = 0;
  readonly #staleOnOutage: boolean;
  readonly #shareReads: boolean;
  readonly #onStale: ((name: string) => void) | undefined;

  /**
   * @param provider - The backing provider adapter
   * @param options - Cache TTL, clock, and outage and read-sharing behaviour
   */
  constructor(provider: SecretProvider, options?: SecretsServiceOptions) {
    options = checks.object('options', options);
    this.#provider = provider;
    const ttlSeconds =
      readCacheTtl('cacheTtlSeconds', options?.cacheTtlSeconds) ?? DEFAULT_CACHE_TTL_SECONDS;
    this.#cacheTtlMs = ttlSeconds * 1000;
    this.#clock =
      checks.func('clock', options?.clock)?.bind(options) ?? ((): number => performance.now());
    this.#staleOnOutage = checks.boolean('staleOnOutage', options?.staleOnOutage) ?? true;
    this.#shareReads = checks.boolean('shareReads', options?.shareReads) ?? true;
    this.#onStale = checks.func('onStale', options?.onStale)?.bind(options);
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
    const value = await this.#lookup(name);
    if (value === null) {
      throw new SecretNotFoundError(printableSecretName(name));
    }
    return value;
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
    try {
      return (await this.#lookup(name)) !== null;
    } catch (error) {
      if (isSecretNotFound(error)) return false;
      throw error;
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
    // A rotation may change the value, so callers after this point must not
    // join a read started before it; already-joined callers keep its answer.
    this.#inflight.delete(name);
    const rotation = this.#ledger.beginRotation(name);
    let applied = false;
    try {
      await this.#provider.set(name, value);
      applied = true;
    } finally {
      try {
        // Dropped first, so a clock that throws leaves no older value cached.
        this.#cache.delete(name);
        if (applied && rotation.wasSole()) this.#writeCache(name, value, ++this.#order);
      } finally {
        // A read that started during the rotation may still give the older value.
        this.#inflight.delete(name);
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

  /**
   * Returns the value for `name`, or `null` when the provider reports it
   * missing. Serves a fresh entry, or an expired entry inside its outage
   * retry window, without a provider read; otherwise reads the provider,
   * joining the running read of the name when reads are shared.
   */
  #lookup(name: string): Promise<string | null> {
    const captured = this.#cacheTtlMs === 0 ? undefined : this.#cache.get(name);
    if (captured !== undefined) {
      const now = this.#now();
      if (now < captured.expiresAt) {
        return Promise.resolve(captured.value);
      }
      if (this.#staleOnOutage && captured.retryAt !== undefined && now < captured.retryAt) {
        return Promise.resolve(captured.value);
      }
    }
    if (this.#shareReads) {
      const running = this.#inflight.get(name);
      if (running !== undefined) {
        return running;
      }
    }
    const promise = this.#fetch(name, captured);
    if (this.#shareReads) {
      this.#inflight.set(name, promise);
      // Remove only this read's own entry: a rotation may have replaced it.
      const cleanup = (): void => {
        if (this.#inflight.get(name) === promise) {
          this.#inflight.delete(name);
        }
      };
      void promise.then(cleanup, cleanup);
    }
    return promise;
  }

  /**
   * Reads the provider for `name`, caching a present value only when no
   * rotation overlapped. On an outage with stale serving enabled, re-reads
   * the cache: the entry present now is served, and the outage is recorded
   * only on the entry the read started from, so a rotation's entry is never
   * overwritten, revived or extended by a failed refresh.
   */
  async #fetch(name: string, captured: CacheEntry | undefined): Promise<string | null> {
    const read = this.#ledger.beginRead(name);
    const order = ++this.#order;
    try {
      let value: string | null;
      try {
        value = await this.#readProvider(name);
      } catch (error) {
        if (isSecretNotFound(error)) {
          this.#dropIfCurrent(name, captured);
          return null;
        }
        if (
          error instanceof SecretProviderUnavailableError &&
          this.#staleOnOutage &&
          this.#cacheTtlMs !== 0
        ) {
          const current = this.#cache.get(name);
          if (current !== undefined) {
            if (current === captured) {
              this.#markOutage(name, current);
            }
            return current.value;
          }
        }
        this.#dropIfCurrent(name, captured);
        throw error;
      }
      if (value === null) {
        this.#dropIfCurrent(name, captured);
        return null;
      }
      // Unshared reads may end out of order: the one started last is kept.
      if (read.mayCache() && order > (this.#cache.get(name)?.order ?? 0)) {
        this.#writeCache(name, value, order);
      }
      return value;
    } finally {
      read.done();
    }
  }

  /** Deletes the cache entry only when it is still the one the read started from. */
  #dropIfCurrent(name: string, captured: CacheEntry | undefined): void {
    if (captured !== undefined && this.#cache.get(name) === captured) {
      this.#cache.delete(name);
    }
  }

  /** Records a failed refresh on the entry it started from; the first of an outage is reported. */
  #markOutage(name: string, entry: CacheEntry): void {
    const first = entry.retryAt === undefined;
    entry.retryAt = this.#now() + OUTAGE_RETRY_MS;
    if (first) {
      observeCallback(
        () => this.#onStale?.(name),
        () => undefined,
      );
    }
  }

  /** Stores a value with a fresh expiry, unless caching is disabled. */
  #writeCache(name: string, value: string, order: number): void {
    if (this.#cacheTtlMs === 0) {
      return;
    }
    this.#cache.set(name, {
      value,
      order,
      expiresAt: this.#now() + this.#cacheTtlMs,
      retryAt: undefined,
    });
  }
}
