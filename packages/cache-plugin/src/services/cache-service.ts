/**
 * CacheService — the registered `ICacheStore` that wraps a backend
 * `CacheStore` and applies key prefixing and default TTL.
 *
 * @module
 */
import { checkCacheKey, isResponseCacheKey } from '@setu-ts/common/response-cache';
import type { GetOrSetOptions, IAsyncContext, ICacheService, TimerHandle } from '@setu-ts/common';
import {
  type CacheObservationCollector,
  observeCacheCall,
} from '../diagnostics/cache-observations.ts';
import {
  CacheClosedError,
  CacheStoreUnavailableError,
  RecursiveCacheLoadError,
} from '../errors.ts';
import type { CacheStore } from '../stores/cache-store.ts';
import { checks, requiredText } from '../utils/option-checks.ts';
import { classifyTtl } from '../utils/ttl.ts';
import type { FirstRead, LoadFrame, LoadWaiting, WriteTicket } from './load-registry.ts';
import {
  endTickets,
  insideLoadOf,
  releaseTicket,
  runInsideLoad,
  shareLoad,
  writeLoadedValue,
  startRefresh,
  takeTicket,
} from './load-registry.ts';
import { SettledWorkQueue } from './settled-work.ts';
import type { StaleEnvelope } from './stale-envelope.ts';
import { freshValue, isStaleEnvelope, plainStoredForm } from './stale-envelope.ts';
import { UNAVAILABLE, WriteAttempts, warnSafely } from './write-attempts.ts';

/** How long a caller waits for another caller's load when nothing is configured, in ms. */
export const DEFAULT_JOIN_TIMEOUT_MS = 5_000;

/**
 * What a plugin hands its service from the runtime and the database.
 *
 * `now` is WALL-CLOCK milliseconds (`IRuntimeServices.now()`), not a
 * monotonic reading: several service instances can share one store, and only
 * the epoch clock gives the stored end of the fresh window the same meaning
 * in all of them.
 *
 * @since 0.14.0
 */
export interface CacheSwrRuntime {
  /** Wall-clock milliseconds, from `IRuntimeServices.now()`. */
  now: () => number;
  /**
   * A fresh id per write of an entry with a stale window, from `IRuntimeServices.uuid()`. A
   * background refresh skips its write when the entry is no longer the one it replaces, which also
   * covers a change by another process. A change between its last read and its write is not caught:
   * the store has no compare-and-set.
   */
  uuid: () => string;
  /** Keeps background work alive for the current invocation, when the platform has one. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  /** Reports cache read outages and background refresh or write failures. */
  warn?: ((message: string, meta: Record<string, unknown>) => void) | undefined;
  /** Whether a load proceeds when the cache read cannot reach its store. @since 0.15.0 */
  whenUnavailable?: 'load' | 'refuse' | undefined;
  /**
   * `ITransactionScope.onSettled` of the configured scope, resolved at call time. Returns `false`
   * when no transaction is open or no scope is registered; the work then runs at once.
   *
   * @since 0.14.0
   */
  onSettled?: ((callback: (committed: boolean) => void) => boolean) | undefined;
  /**
   * `ITransactionScope.isOpen` of the same scope; registers nothing.
   *
   * @since 0.14.0
   */
  isOpen?: (() => boolean) | undefined;
  /**
   * `ITransactionScope.openTransactions` of the same scope; empty when the scope has no such member.
   *
   * @since 0.15.0
   */
  openTransactions?: (() => readonly object[]) | undefined;
  /**
   * Where I/O ends with the request that started it (Cloudflare Workers): work after a transaction
   * is kept per request instead of in one shared queue. Set by the plugin from the platform.
   *
   * @internal
   */
  requestBound?: boolean | undefined;
  /**
   * The request the caller runs in, `undefined` outside one. Read only with `requestBound`.
   *
   * @internal
   */
  currentRequest?: (() => object | undefined) | undefined;
  /**
   * The delay before another load starts, in milliseconds. Default `5000`.
   *
   * @since 0.15.0
   */
  joinTimeoutMs?: number | undefined;
  /** Starts a one-shot timer; without it a wait for another caller's load has no bound. */
  setTimer?: ((callback: () => void, ms: number) => TimerHandle) | undefined;
  /** Cancels a timer from `setTimer`. */
  clearTimer?: ((handle: TimerHandle) => void) | undefined;
  /** Tells a loader that asks for its own key; from `IRuntimeServices.createAsyncContext`. */
  loadContext?: IAsyncContext<LoadFrame> | undefined;
}

/** A value `set` inside a transaction that has not ended. */
interface PendingSet {
  /** The value as JSON, taken when `set` was called. */
  readonly json: string;
  /** `false` once a later `set`, `delete` or `clear` of the same transaction replaced it. */
  live: boolean;
}

/** How long one `getOrSet` call lets its value live. */
interface Lifetime {
  readonly ttlSeconds: number | undefined;
  /** Present for a call with `staleSeconds`. */
  readonly stale: { readonly seconds: number; readonly runtime: CacheSwrRuntime } | undefined;
}

/** One `getOrSet` call. */
interface LoadRequest<T> {
  readonly prefixed: string;
  readonly key: string;
  readonly factory: () => Promise<T>;
  readonly lifetime: Lifetime;
}

/**
 * What the response middleware uses of a service, beside its public methods.
 *
 * @internal
 */
export interface CacheServiceInternals {
  /** The object that identifies the store in the load registry. */
  readonly backend: object;
  /** The service's key prefix. */
  readonly prefix: string;
  /** How long and by which means a caller waits for another. */
  readonly waiting: LoadWaiting;
  /** Reads for a response lookup under the service's outage policy. */
  readonly read: <T>(
    work: () => Promise<T>,
    afterHandler?: true,
  ) => Promise<T | typeof UNAVAILABLE>;
  /** Writes under a key the public `set` refuses. */
  readonly write: (key: string, value: unknown, ttlSeconds: number) => Promise<void>;
  /** Runs a write whose failure must not reach the caller; `true` when it succeeded. */
  readonly attempt: (work: () => Promise<unknown>) => Promise<boolean>;
  /**
   * Keeps the write of a loaded value for the commit of the caller's transaction; `false` when
   * none is open. The write does not run after a rollback, or when the key was changed meanwhile.
   */
  readonly afterCommit: (key: string, write: (ticket: WriteTicket) => Promise<unknown>) => boolean;
  /** Follows the transactions the caller is in; `undefined` when none is open. */
  readonly followTransaction: () => FollowedTransaction | undefined;
}

/** The transactions that were open when some work began. */
export interface FollowedTransaction {
  /** `undefined` until all have ended, then whether every one committed. */
  readonly committed: boolean | undefined;
}

/** Writes a service's private collector slot; bound in the class's static block. */
let writeCollector: (
  service: CacheService,
  collector: CacheObservationCollector | undefined,
) => void;

/** Reads a service's private parts for the middleware; bound in the class's static block. */
let readInternals: (service: CacheService) => CacheServiceInternals;

/**
 * Service layer that delegates to a backend `CacheStore` while applying:
 * - **Key prefix**: Prepended to all keyed operations (`get`/`set`/`delete`/
 *   `has`). The prefix is also passed to the backend at construction so that
 *   `clear()` can scope to it.
 * - **Default TTL**: Used when `set()` is called without `ttlSeconds`.
 *
 * **Writes win over running loads.** A `set`, `delete` or `clear` ends every load of the key that
 * began before it: the load still answers its callers and no longer writes. This holds inside one
 * process. Another process sharing the same Redis can still write an older value it loaded before.
 *
 * **Stale values.** `getOrSet` with `staleSeconds` keeps an entry beyond its TTL and serves it while
 * one background refresh runs. Every other caller sees such an entry only while it is fresh.
 *
 * **Transactions.** With a transaction scope, a value loaded or `set` inside a database transaction
 * is stored after the commit, and not at all after a rollback.
 *
 * When its CachePlugin was opted into diagnostics (M98i), each backend call
 * is additionally counted — `getOrSet`'s internal `get` and `set` included.
 * A service constructed directly carries no collector and runs unobserved.
 *
 * @since 0.1.0
 */
export class CacheService implements ICacheService {
  readonly #backend: CacheStore;
  readonly #prefix: string;
  readonly #defaultTtl: number | undefined;
  readonly #runtime: CacheSwrRuntime | undefined;
  readonly #waiting: LoadWaiting;
  /** Writes, deletes and clears that waited for a transaction to end. */
  readonly #afterTransaction: SettledWorkQueue;
  /** What each open transaction has `set`, by complete key. */
  readonly #pendingSets = new WeakMap<object, Map<string, PendingSet>>();
  /** Writes nobody waits for. */
  readonly #writes = new WriteAttempts();
  readonly #reads = new WriteAttempts();
  /**
   * The M98i collector, set only by the owning CachePlugin through
   * {@linkcode attachCacheCollector}. `undefined` means unobserved.
   */
  #collector: CacheObservationCollector | undefined = undefined;

  static {
    writeCollector = (service, collector) => {
      service.#collector = collector;
    };
    readInternals = (service) => ({
      backend: service.#backend,
      prefix: service.#prefix,
      waiting: service.#waiting,
      read: (work, afterHandler) => service.#readForLoad(work, afterHandler),
      write: (key, value, ttlSeconds) =>
        service.#writeStored(`${service.#prefix}${key}`, value, ttlSeconds),
      attempt: (work) => service.#attempt('set', work),
      afterCommit: (key, write) => service.#afterCommit(`${service.#prefix}${key}`, write),
      followTransaction: () => {
        const followed: { committed: boolean | undefined } = { committed: undefined };
        const waits = service.#runtime?.onSettled?.((committed) => {
          followed.committed = committed;
        });
        return waits === true ? followed : undefined;
      },
    });
  }

  /**
   * @param backend - The CacheStore backend implementation
   * @param prefix - Key prefix prepended to all keyed operations. Also passed
   *   to the backend constructor for `clear()` scoping.
   * @param defaultTtl - Default TTL in seconds applied when `set()` omits ttlSeconds
   * @param runtime - Clock, timers and transaction scope; the plugin builds it from `ctx.runtime`.
   *   Without it `getOrSet` with `staleSeconds` throws, and a wait for another caller's load has no
   *   bound.
   * @throws {TypeError} When `backend` is no object, or a function without `get`, or `prefix` is no text
   * @throws {RangeError} When `defaultTtl` is not finite or too large
   */
  constructor(
    backend: CacheStore,
    prefix: string,
    defaultTtl?: number,
    runtime?: CacheSwrRuntime | undefined,
  ) {
    // A function that carries the methods works and stays accepted.
    if (typeof backend !== 'function' || !('get' in backend)) {
      checks.required.object('backend', backend);
    }
    requiredText('prefix', prefix);
    classifyTtl(defaultTtl);
    this.#backend = backend;
    this.#prefix = prefix;
    this.#defaultTtl = defaultTtl;
    this.#runtime = runtime;
    this.#waiting = {
      joinTimeoutMs: runtime?.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS,
      setTimer: runtime?.setTimer,
      clearTimer: runtime?.clearTimer,
      context: runtime?.loadContext,
    };
    this.#afterTransaction = new SettledWorkQueue(
      runtime?.waitUntil,
      runtime?.requestBound === true,
    );
  }

  /**
   * The TTL in seconds `set` applies when it is called without one: the service's own, or the
   * default of an application-built store.
   * @since 0.15.0
   */
  get defaultTtlSeconds(): number | undefined {
    return this.#defaultTtl ?? this.#backend.defaultTtlSeconds;
  }

  /**
   * Reads a value. An entry in its stale window counts as absent, and inside a transaction a value
   * that transaction has `set` is returned.
   *
   * @typeParam T - The expected value type
   * @param key - Cache key without the service prefix
   * @returns The value, or `null` when absent, expired or stale
   */
  async get<T>(key: string): Promise<T | null> {
    checkCacheKey(key);
    const prefixed = `${this.#prefix}${key}`;
    const pending = this.#pendingSet(prefixed);
    if (pending !== undefined) return JSON.parse(pending.json) as T;
    const value = await this.#readStored(prefixed);
    this.#reads.succeeded();
    return freshValue(value, this.#runtime?.now) as T | null;
  }

  /**
   * Writes one value under its key.
   *
   * Inside an open transaction the stored entry is removed now, and the value (a JSON copy taken
   * now) is written after the commit; a rollback writes nothing. Until then reads inside the
   * transaction give the new value; reads outside find nothing, or what another caller has stored
   * meanwhile. When that write fails, the
   * failure is logged and the transaction's caller does not see it.
   *
   * @param key - Cache key without the service prefix
   * @param value - Value to store
   * @param ttlSeconds - TTL in seconds; the service default when omitted, and no expiry without one.
   *   Zero or less removes the entry.
   * @throws {TypeError} When the key belongs to a cached response, or the value has no JSON form
   * @throws {RangeError} When the TTL is not finite or too large
   */
  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    refuseResponseKey(key);
    // An explicit `null` from JavaScript is refused by the stores, not read as omitted.
    const ttl = ttlSeconds === undefined ? this.#defaultTtl : ttlSeconds;
    const prefixed = `${this.#prefix}${key}`;
    if (this.#runtime?.isOpen?.() === true) {
      // Without a TTL here or in the service, a store applies its own default, which may be zero.
      if (classifyTtl(ttl === undefined ? this.defaultTtlSeconds : ttl).kind === 'expired') {
        await this.delete(key);
        return;
      }
      if (this.#setAfterCommit(prefixed, value, ttl)) {
        await this.#change(prefixed, () => this.#removeStored(prefixed));
        return;
      }
    }
    await this.#change(prefixed, () => this.#writeStored(prefixed, plainStoredForm(value), ttl));
  }

  /**
   * Writes one value at once, also inside an open transaction, and replaces what that transaction
   * has `set` for the key. For state that no rollback may undo, such as a session.
   *
   * A `delete` or `clear` made earlier in the same transaction still runs again when it ends, and
   * then removes this value too.
   *
   * @param key - Cache key without the service prefix
   * @param value - Value to store
   * @param ttlSeconds - TTL in seconds, as for {@linkcode set}
   * @throws {TypeError} When the key belongs to a cached response, or the value has no JSON form
   * @throws {RangeError} When the TTL is not finite or too large
   * @since 0.15.0
   */
  async setNow<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    refuseResponseKey(key);
    const ttl = ttlSeconds === undefined ? this.#defaultTtl : ttlSeconds;
    const prefixed = `${this.#prefix}${key}`;
    // A call that is refused leaves the waiting value in place.
    classifyTtl(ttl);
    if (this.#pendingSet(prefixed) !== undefined) {
      jsonOf(value);
      this.#dropPendingSets(prefixed);
    }
    const stored = plainStoredForm(value);
    await this.#change(prefixed, () => this.#writeStored(prefixed, stored, ttl, true));
  }

  /**
   * Reads a cached value, or loads and stores it once for all concurrent
   * callers of this store and key.
   *
   * - After `joinTimeoutMs` without a result, one waiting caller starts another load. The first
   *   successful load answers every caller. When the latest load still has no answer from the
   *   store, the next load runs without the store.
   * - A caller whose own load fails gets that error at once. When the newest load fails, its error
   *   reaches every caller that only waited. When that
   *   caller was cancelled, one of the others loads for all; when that
   *   one was cancelled too, each of the rest loads for itself. A loader tells of it with an
   *   `AbortError` or a text, thrown or as a `cause`. For its own time limit it should therefore
   *   throw another error, as `AbortSignal.timeout` does.
   * - A waiting caller gets a copy of the value, as a later hit would.
   * - A loader that resolves `undefined`: the caller gets `undefined` and nothing is stored.
   * - When only storing the value fails, the value is returned and one warning is logged.
   * - If the store is unavailable during a read, the loader still runs and its result is returned
   *   without writing to the cache. Set `whenUnavailable: 'refuse'` to propagate the read error.
   *
   * With `staleSeconds` an entry past its TTL is served for that much longer, while ONE background
   * refresh loads the new value (kept alive by the runtime's `waitUntil` where it has one). After a
   * failed refresh the next one starts ten seconds later at the earliest.
   *
   * Inside an open database transaction the loader runs in that transaction and is not shared,
   * because it may read uncommitted rows. Its value is stored after the commit. A refresh starts
   * after the transaction has ended.
   *
   * @typeParam T - Value type associated with `key`
   * @param key - Cache key without the service prefix
   * @param factory - Work that produces a value when the key is absent
   * @param ttlOrOptions - Optional TTL override for the produced value, or
   *   {@linkcode GetOrSetOptions} carrying an optional stale window
   * @returns The cached or newly-produced value
   * @throws {RangeError} When a TTL or `staleSeconds` is out of range, or
   *   `staleSeconds` is given with no TTL from either the options or the
   *   service default
   * @throws {TypeError} When the key belongs to a cached response
   * @throws {RecursiveCacheLoadError} When the loader asks for the key it is loading
   * @throws {Error} When `staleSeconds` is given and the service was built
   *   without a clock
   * @since 0.5.0
   */
  async getOrSet<T>(
    key: string,
    factory: () => Promise<T>,
    ttlOrOptions?: number | GetOrSetOptions,
  ): Promise<T> {
    refuseResponseKey(key);
    checks.required.func('factory', factory);
    const lifetime = this.#lifetimeOf(ttlOrOptions);
    const prefixed = `${this.#prefix}${key}`;
    const request: LoadRequest<T> = { prefixed, key, factory, lifetime };
    const recursive = insideLoadOf(this.#backend, prefixed, this.#waiting.context);
    let unavailable = false;

    if (this.#runtime?.isOpen?.() === true) {
      const pending = this.#pendingSet(prefixed);
      const known: unknown =
        pending === undefined ? await this.#lookUp(request) : JSON.parse(pending.json);
      unavailable = known === UNAVAILABLE;
      if (!unavailable && known !== null) return known as T;
      if (recursive) throw new RecursiveCacheLoadError();
      const loading = this.#loadInTransaction(request, unavailable);
      if (loading !== undefined) return await loading;
      // The transaction ended between the two calls: load as outside one.
    } else if (lifetime.stale !== undefined) {
      // A stale hit must not wait for a load that is running.
      const known = await this.#lookUp(request);
      unavailable = known === UNAVAILABLE;
      if (!unavailable && known !== null) return known as T;
    }

    const load = async (ticket: WriteTicket, read?: FirstRead): Promise<T> => {
      // Read inside the load: one that ended just before it has stored its value.
      const known = unavailable || read?.skip === true ? UNAVAILABLE : await this.#lookUp(request);
      if (known !== UNAVAILABLE) read?.answered();
      if (known !== null && known !== UNAVAILABLE) return known as T;
      if (recursive) throw new RecursiveCacheLoadError();
      const value = await factory();
      if (known !== UNAVAILABLE && value !== undefined) {
        await writeLoadedValue(this.#backend, ticket, () =>
          this.#attempt('set', () => this.#storeLoaded(prefixed, value, lifetime)),
        );
      }
      return value;
    };
    // A caller that was cancelled must not fail the others. They follow one more shared load; were
    // they to go on like that, a loader that aborts by itself would make them queue up.
    for (let followed = 0; followed < 2; followed++) {
      const outcome = await shareLoad(
        this.#backend,
        prefixed,
        load,
        this.#waiting,
        laterHits,
        this.#runtime?.whenUnavailable !== 'refuse',
      );
      if (outcome.ok === 'recursive') throw new RecursiveCacheLoadError();
      if (outcome.ok) return outcome.value;
      if (!outcome.joined || !isCancellation(outcome.error)) throw outcome.error;
      unavailable ||= outcome.unavailable === true;
    }
    const ticket = takeTicket(this.#backend, prefixed);
    try {
      return await runInsideLoad(this.#backend, prefixed, this.#waiting.context, () =>
        load(ticket),
      );
    } finally {
      releaseTicket(this.#backend, prefixed, ticket);
    }
  }

  /**
   * Deletes one key now. Inside an open transaction it is deleted again after the transaction has
   * ended, whatever its outcome, because a reader outside may have stored the old value meanwhile.
   *
   * @param key - Cache key without the service prefix
   * @returns `true` when an entry was removed, also one kept only for its stale window
   */
  async delete(key: string): Promise<boolean> {
    checkCacheKey(key);
    const prefixed = `${this.#prefix}${key}`;
    this.#repeatAfterTransaction('delete', prefixed, () => this.#deleteStored(prefixed));
    return await this.#change(prefixed, () => this.#deleteStored(prefixed));
  }

  /**
   * Reports whether a fresh entry exists, including one whose stored value is `null`.
   *
   * @param key - Cache key without the service prefix
   * @returns `true` when present and fresh; also for a stored `null`
   */
  async has(key: string): Promise<boolean> {
    checkCacheKey(key);
    const prefixed = `${this.#prefix}${key}`;
    if (this.#pendingSet(prefixed) !== undefined) return true;
    return await this.#observed('has', async () => {
      const stored = await this.#backend.get<unknown>(prefixed);
      if (isStaleEnvelope(stored)) return freshValue(stored, this.#runtime?.now) !== null;
      // A read cannot tell a stored `null` from no entry.
      return stored !== null || (await this.#backend.has(prefixed));
    });
  }

  /**
   * Removes every entry under the service's prefix, now and, inside an open transaction, again
   * after it has ended.
   */
  clear(): Promise<void> {
    const clearStored = (): Promise<void> => this.#observed('clear', () => this.#backend.clear());
    this.#repeatAfterTransaction('clear', undefined, clearStored);
    return this.#change(undefined, clearStored);
  }

  /**
   * Runs one change of a key; loads that began before or during it may not write. A value a
   * transaction has committed is given up only for a change that began after that commit.
   *
   * @param afterCommit - Whether the change is itself such a value, so that one committed later,
   *   which waits behind it, stays
   */
  async #change<T>(
    prefixed: string | undefined,
    change: () => Promise<T>,
    afterCommit = false,
  ): Promise<T> {
    endTickets(this.#backend, prefixed, afterCommit);
    try {
      return await change();
    } finally {
      endTickets(this.#backend, prefixed, true);
    }
  }

  /** Repeats a `delete` or `clear` once the caller's transaction, if any, has ended. */
  #repeatAfterTransaction(
    operation: 'delete' | 'clear',
    prefixed: string | undefined,
    change: () => Promise<unknown>,
  ): void {
    this.#dropPendingSets(prefixed);
    const line = this.#workLine();
    this.#runtime?.onSettled?.(() => {
      endTickets(this.#backend, prefixed, true);
      this.#afterTransaction.add(async () => {
        // A load inside another transaction may have been queued behind this since.
        endTickets(this.#backend, prefixed, true);
        await this.#attempt(operation, change);
      }, line);
    });
  }

  /** Keeps a value for the end of the caller's transaction; `false` when none is open any more. */
  #setAfterCommit(prefixed: string, value: unknown, ttl: number | undefined): boolean {
    const json = jsonOf(value);
    const pending: PendingSet = { json, live: true };
    const line = this.#workLine();
    const waits = this.#runtime?.onSettled?.((committed) => {
      if (!committed || !pending.live) return;
      // A change made after the commit is newer than this value.
      const ticket = takeTicket(this.#backend, prefixed, true);
      this.#afterTransaction.add(async () => {
        if (!ticket.current) return;
        const stored = plainStoredForm(JSON.parse(json));
        await this.#attempt('set', () =>
          this.#change(prefixed, () => this.#writeStored(prefixed, stored, ttl), true),
        );
        releaseTicket(this.#backend, prefixed, ticket);
      }, line);
    });
    if (waits !== true) return false;
    this.#dropPendingSets(prefixed);
    for (const transaction of this.#openTransactions()) {
      const sets = this.#pendingSets.get(transaction) ?? new Map<string, PendingSet>();
      this.#pendingSets.set(transaction, sets.set(prefixed, pending));
    }
    return true;
  }

  /** Keeps the write of a loaded value for the commit; `false` when no transaction is open. */
  #afterCommit(prefixed: string, write: (ticket: WriteTicket) => Promise<unknown>): boolean {
    const ticket = takeTicket(this.#backend, prefixed);
    const release = (): void => releaseTicket(this.#backend, prefixed, ticket);
    const line = this.#workLine();
    const waits = this.#runtime?.onSettled?.((committed) => {
      if (!committed) return release();
      this.#afterTransaction.add(async () => {
        if (ticket.current) await write(ticket);
        release();
      }, line);
    });
    if (waits !== true) release();
    return waits === true;
  }

  /** The value the caller's own transaction has `set`, if any. */
  #pendingSet(prefixed: string): PendingSet | undefined {
    for (const transaction of this.#openTransactions()) {
      const pending = this.#pendingSets.get(transaction)?.get(prefixed);
      if (pending !== undefined) return pending;
    }
    return undefined;
  }

  /** Forgets what the caller's own transaction has `set`: one key, or all of them. */
  #dropPendingSets(prefixed: string | undefined): void {
    for (const transaction of this.#openTransactions()) {
      const sets = this.#pendingSets.get(transaction) ?? new Map<string, PendingSet>();
      for (const key of prefixed === undefined ? [...sets.keys()] : [prefixed]) {
        const pending = sets.get(key);
        if (pending !== undefined) pending.live = false;
        sets.delete(key);
      }
    }
  }

  #openTransactions(): readonly object[] {
    return this.#runtime?.openTransactions?.() ?? [];
  }

  /**
   * What queued work is lined up by where requests are kept apart: the caller's request, so work
   * after two transactions of one request keeps its order. Outside a request (a queue job, a Cron
   * Trigger) it is the first transaction open in the caller's context, which keeps the same state
   * object until it ends.
   */
  #workLine(): object | undefined {
    return this.#runtime?.currentRequest?.() ?? this.#openTransactions()[0];
  }

  /**
   * Reads the entry for a `getOrSet` call. A stale entry is a value only when the call allows it,
   * and then a refresh starts behind it. A plain entry is fresh until its own TTL ends.
   */
  async #lookUp<T>(request: LoadRequest<T>): Promise<unknown> {
    const stored = await this.#readForLoad(() => this.#readStored(request.prefixed));
    if (stored === UNAVAILABLE) return stored;
    const { stale } = request.lifetime;
    const fresh = freshValue(stored, this.#runtime?.now);
    if (fresh !== null || stale === undefined || !isStaleEnvelope(stored)) return fresh;
    const refresh = (): void => this.#refresh(request, stored, stale.runtime);
    // The refresh must not run inside the caller's transaction.
    if (stale.runtime.onSettled?.(refresh) !== true) refresh();
    return stored.v;
  }

  /** Loads the next value behind a stale one, unless a refresh runs or has just failed. */
  #refresh<T>(request: LoadRequest<T>, replaced: StaleEnvelope, runtime: CacheSwrRuntime): void {
    const { prefixed, key, factory, lifetime } = request;
    const refresh = startRefresh(this.#backend, prefixed, runtime.now, async (ticket) => {
      try {
        const value = await factory();
        const missing = readsBackAsNull(value);
        // Write only over the entry this refresh replaces. The ticket tells of changes in this
        // process, the write id of those made by another.
        const current = ticket.current ? await this.#readStored(prefixed) : null;
        if (!isStaleEnvelope(current) || current.w !== replaced.w || !ticket.current) return;
        if (missing) await this.#deleteStored(prefixed);
        else await this.#storeLoaded(prefixed, value, lifetime);
      } catch (error) {
        if (!(error instanceof CacheClosedError)) {
          warnSafely(runtime.warn, 'Cache refresh failed; serving the stale value', { key });
        }
        throw error;
      }
    });
    if (refresh === undefined) return;
    try {
      runtime.waitUntil?.(refresh);
    } catch {
      // The host refuses outside a request. The refresh still runs, without the extra lifetime.
    }
  }

  /**
   * Runs a loader inside the caller's transaction and stores its value after the commit.
   *
   * @returns The value, or `undefined` when no transaction is open any more
   */
  #loadInTransaction<T>(request: LoadRequest<T>, unavailable: boolean): Promise<T> | undefined {
    const { prefixed, factory, lifetime } = request;
    const line = this.#workLine();
    let committed: boolean | undefined;
    let loaded: { readonly value: T } | 'nothing' | undefined;
    // Runs at both events, in whichever order they come; the second one decides.
    const decide = (): void => {
      if (committed === false || loaded === 'nothing') {
        releaseTicket(this.#backend, prefixed, ticket);
      } else if (committed === true && loaded !== undefined) {
        const { value } = loaded;
        this.#afterTransaction.add(async () => {
          if (ticket.current) {
            await this.#attempt('set', () => this.#storeLoaded(prefixed, value, lifetime));
          }
          releaseTicket(this.#backend, prefixed, ticket);
        }, line);
      }
    };
    const waits = this.#runtime?.onSettled?.((outcome) => {
      committed = outcome;
      decide();
    });
    if (waits !== true) return undefined;
    const ticket: WriteTicket = takeTicket(this.#backend, prefixed);
    return runInsideLoad(this.#backend, prefixed, this.#waiting.context, factory).then(
      (value) => {
        loaded = unavailable || value === undefined ? 'nothing' : { value };
        decide();
        return value;
      },
      (error: unknown) => {
        loaded = 'nothing';
        decide();
        throw error;
      },
    );
  }

  /** Stores what a loader produced, with or without a stale window. */
  async #storeLoaded(prefixed: string, value: unknown, lifetime: Lifetime): Promise<void> {
    const { ttlSeconds, stale } = lifetime;
    if (stale === undefined) {
      await this.#writeStored(prefixed, plainStoredForm(value), ttlSeconds);
      return;
    }
    // A stored `null` is a miss; inside an envelope it would be a hit.
    if (readsBackAsNull(value)) return;
    const fresh = classifyTtl(ttlSeconds);
    if (fresh.kind !== 'expires') {
      await this.#deleteStored(prefixed);
      return;
    }
    const envelope: StaleEnvelope = {
      $setuSwr: 1,
      v: value,
      f: stale.runtime.now() + fresh.ms,
      w: stale.runtime.uuid(),
    };
    await this.#writeStored(prefixed, envelope, fresh.ms / 1000 + stale.seconds);
  }

  /** Checks the lifetime of a `getOrSet` call before anything runs. */
  #lifetimeOf(ttlOrOptions: number | GetOrSetOptions | undefined): Lifetime {
    const {
      ttlSeconds: own,
      staleSeconds,
    }: { ttlSeconds?: number | undefined; staleSeconds?: number } =
      // `classifyTtl` refuses what is neither a number nor an object, as it does for `set`.
      typeof ttlOrOptions === 'object' && ttlOrOptions !== null
        ? checks.required.object('ttlOrOptions', ttlOrOptions)
        : { ttlSeconds: ttlOrOptions };
    const ttlSeconds = own === undefined ? this.defaultTtlSeconds : own;
    classifyTtl(ttlSeconds);
    if (staleSeconds === undefined) return { ttlSeconds, stale: undefined };
    if (!Number.isFinite(staleSeconds) || staleSeconds < 0) {
      throw new RangeError(
        `cache staleSeconds must be a finite number of seconds >= 0, got ${String(staleSeconds)}`,
      );
    }
    if (this.#runtime === undefined) {
      throw new Error(
        'CacheService built without a stale-while-revalidate clock cannot use getOrSet with staleSeconds',
      );
    }
    if (ttlSeconds === undefined) {
      throw new RangeError(
        'cache getOrSet with staleSeconds requires a fresh window: pass ttlSeconds or configure a default TTL',
      );
    }
    classifyTtl(ttlSeconds + staleSeconds);
    return { ttlSeconds, stale: { seconds: staleSeconds, runtime: this.#runtime } };
  }

  /** Reads the stored form of an entry. */
  #readStored(prefixed: string): Promise<unknown> {
    return this.#observed('get', () => this.#backend.get<unknown>(prefixed));
  }

  /** Runs only the cache read under the outage policy. */
  #readForLoad<T>(work: () => Promise<T>, afterHandler?: true): Promise<T | typeof UNAVAILABLE> {
    const policy = afterHandler === true ? 'load' : this.#runtime?.whenUnavailable;
    return this.#reads.read(work, this.#runtime?.warn, policy);
  }

  /** Writes the stored form of an entry. */
  async #writeStored(
    prefixed: string,
    stored: unknown,
    ttl: number | undefined,
    atOnce = false,
  ): Promise<void> {
    await this.#observed('set', () =>
      atOnce && this.#backend.setNow !== undefined
        ? this.#backend.setNow(prefixed, stored, ttl)
        : this.#backend.set(prefixed, stored, ttl),
    );
    this.#writes.succeeded();
  }

  /**
   * Removes an entry once. The `delete` of a cache of this plugin behind this one would run again
   * after the transaction and remove the value written then.
   */
  #removeStored(prefixed: string): Promise<unknown> {
    if (this.#backend.setNow === undefined) return this.#deleteStored(prefixed);
    return this.#observed('delete', () => this.#backend.setNow!(prefixed, null, 0));
  }

  #deleteStored(prefixed: string): Promise<boolean> {
    return this.#observed('delete', () => this.#backend.delete(prefixed));
  }

  /** Runs one backend call, counted when a diagnostics collector is attached (M98i). */
  #observed<T>(operation: 'get' | 'set' | 'delete' | 'has' | 'clear', call: () => Promise<T>) {
    const collector = this.#collector;
    return collector === undefined ? call() : observeCacheCall(collector, operation, call);
  }

  /** Runs a write whose failure must not reach a caller. */
  #attempt(operation: 'set' | 'delete' | 'clear', work: () => Promise<unknown>): Promise<boolean> {
    return this.#writes.run(operation, work, this.#runtime?.warn);
  }
}

/** The JSON of a value to store. */
function jsonOf(value: unknown): string {
  const json: string | undefined = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError(`cache value has no JSON form (${typeof value})`);
  }
  return json;
}

/** Refuses an application value where a cached response would be read. */
function refuseResponseKey(key: string): void {
  checkCacheKey(key);
  if (isResponseCacheKey(key)) {
    throw new TypeError(
      'This key belongs to a cached response. It can be read and deleted, and only cacheMiddleware writes it.',
    );
  }
}

/** Gives a value as later hits would: a new copy each time, of what it is now. */
function laterHits<T>(value: T): () => T {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    // Such a value cannot be stored either, so there is no later hit to match.
  }
  return () => (json === undefined ? value : (JSON.parse(json) as T));
}

/**
 * Whether a load failed because the caller that started it was cancelled. The signal of a request
 * whose client has gone gives a text as its reason on Node; `fetch` throws that reason, and a loader
 * may pass it on as the `cause` of its own error.
 */
function isCancellation(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof CacheStoreUnavailableError) return false;
    if (current.name === 'AbortError') return true;
    current = current.cause;
  }
  return typeof current === 'string';
}

/**
 * Whether a store gives `null`, a miss, for a value: `null`, `undefined`, and what JSON turns into
 * `null` (`NaN`, `Infinity`, an invalid `Date`).
 *
 * @throws {TypeError} When the value has no JSON form (a function, a symbol)
 */
function readsBackAsNull(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError(`cache value has no JSON form (${typeof value})`);
  }
  return json === 'null';
}

/**
 * Attaches the owning plugin's collector to its service (M98i). INTERNAL:
 * not exported from the package barrel, so application code cannot observe
 * or replace a service's collector.
 *
 * @param service - The plugin-owned service
 * @param collector - Its collector
 * @internal
 */
export function attachCacheCollector(
  service: CacheService,
  collector: CacheObservationCollector,
): void {
  writeCollector(service, collector);
}

/**
 * Detaches a service's collector. The plugin's close hook detaches FIRST and
 * then clears the collector, so no late call is observed.
 *
 * @param service - The plugin-owned service
 * @internal
 */
export function detachCacheCollector(service: CacheService): void {
  writeCollector(service, undefined);
}

/**
 * The parts of a service the response middleware needs.
 *
 * @param store - The registered cache
 * @returns Its internals, or `undefined` for a store that is no `CacheService`
 * @internal
 */
export function cacheServiceInternals(store: object): CacheServiceInternals | undefined {
  return store instanceof CacheService ? readInternals(store) : undefined;
}
