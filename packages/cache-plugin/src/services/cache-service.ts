/**
 * CacheService — the registered `ICacheStore` that wraps a backend
 * `CacheStore` and applies key prefixing and default TTL.
 *
 * @module
 */
import type { GetOrSetOptions, ICacheService } from '@setu-ts/common';
import type { CacheStore } from '../stores/cache-store.ts';
import { cacheCoalescer, refreshCoalescer } from './coalescer.ts';
import {
  type CacheObservationCollector,
  observeCacheCall,
} from '../diagnostics/cache-observations.ts';
import { classifyTtl } from '../utils/ttl.ts';

/**
 * The stale-while-revalidate runtime a plugin hands its service.
 *
 * `now` is WALL-CLOCK milliseconds (`IRuntimeServices.now()`), not a
 * monotonic reading: several service instances can share one store, and only
 * the epoch clock gives the stored freshness boundary `f` the same meaning
 * in all of them. `waitUntil` keeps a background refresh alive on platforms
 * that end an invocation when its response is done; it is absent where a
 * process outlives its requests (Node, Deno, Bun). `warn` reports one failed
 * background refresh — the fixed message and the key only, never the error
 * text or the value — while the stale value keeps being served.
 *
 * @since 0.14.0
 */
export interface CacheSwrRuntime {
  /** Wall-clock milliseconds, from `IRuntimeServices.now()`. */
  now: () => number;
  /**
   * A fresh write id per envelope write, from
   * `IRuntimeServices.uuid()`: the background refresh skips its write when
   * the entry is no longer the stale one it replaces. A change landing
   * between the refresh's re-read and its write is not caught — the store
   * has no compare-and-set.
   */
  uuid: () => string;
  /** Keeps a background refresh alive for the current invocation, when the platform has one. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  /** Reports one failed background refresh; the stale value keeps being served. */
  warn?: ((message: string, meta: Record<string, unknown>) => void) | undefined;
  /**
   * Registers `callback` on the caller's open database transaction
   * — the seam the plugin builds from the transaction-scope token it
   * resolves at call time (the bare `CAPABILITIES.TRANSACTION_SCOPE` by
   * default), so a service registered before the database plugin still
   * gets the seam once that plugin registers. A `getOrSet` miss makes ONE
   * registration here, before its loader runs: the loader reads JOINED — no
   * second transaction the caller's could wait on — and the value is written
   * only when the callback reports a commit. An SWR stale hit starts its
   * refresh from it (whatever the transaction's outcome), and `delete` and
   * `clear` use it to queue a second delete / clear after the transaction
   * settles, whatever its outcome. Returns `false` when the token
   * was not registered at call time or no transaction is open, and the work
   * then runs exactly as before. ABSENT when the service was built without a
   * runtime.
   *
   * @since 0.14.0
   */
  onSettled?: ((callback: (committed: boolean) => void) => boolean) | undefined;
  /**
   * Reports whether the caller's async context holds an open database
   * transaction, registering NOTHING — the plugin builds it from
   * the same transaction-scope token it resolves at call time. `getOrSet`
   * uses it to choose the joined path (one read, one registration) over the
   * out-of-transaction coalesced path, so a plain miss costs exactly one
   * store read either way and a hit never registers. Returns `false` when
   * the token was not registered at call time. ABSENT when the service was
   * built without a runtime.
   *
   * @since 0.14.0
   */
  isOpen?: (() => boolean) | undefined;
}

/**
 * The freshness boundary of the escape envelope a marker-carrying plain
 * value is stored inside: a wall-clock instant no real clock
 * reaches, so the entry is never stale and no background refresh ever
 * replaces it. Finite — unlike `Infinity`, which a JSON-serializing store
 * (Redis) round-trips as `null` — so every store agrees the entry is fresh.
 */
const ESCAPED_ENTRY_FRESH_UNTIL = Number.MAX_SAFE_INTEGER;

/**
 * One piece of queued after-commit cache work. The service keeps
 * a per-instance list of these in the order they were queued and runs them
 * serially — one at a time, in order — so a delete or `set` landing while a
 * write is still pending cancels it instead of racing it.
 *
 * @internal
 */
interface QueuedCacheWork {
  /**
   * The store-prefixed key this work targets, so a `delete` or `set` can
   * cancel it; `undefined` for a `clear()` follow-up, which targets every
   * key. A queued write carries no transaction identity — the cancel set is
   * cache-wide.
   */
  readonly key: string | undefined;
  /** What the work is, named in the failure report. */
  readonly operation: 'write' | 'delete' | 'clear';
  /**
   * Runs the work. The serial chain awaits it one entry at a time; a
   * rejection is reported at the runtime's `warn` and never breaks the
   * chain or reaches a caller. The keep-alive wrapper around this settles
   * the entry's `waitUntil` promise when the work finishes.
   */
  readonly run: () => Promise<unknown>;
  /**
   * Settles the entry's keep-alive promise when the entry is
   * DROPPED before it runs — a queued write a `set`, `delete` or `clear`
   * cancels — so the host's `waitUntil` is not held for work that will never
   * run. The drain settles it through the wrapped {@linkcode run} instead; a
   * no-op when there was no `waitUntil` to keep alive.
   */
  readonly settleKeepAlive: () => void;
}

/**
 * A joined `getOrSet` write that has registered but is not yet QUEUED.
 * It lives in {@linkcode CacheService}'s pending
 * map from the moment the miss registers until it is queued, dropped (a
 * rollback or a rejecting loader) or cancelled — so a `set`, `delete` or
 * `clear` for its key can cancel it while the caller's transaction is still
 * open. The queue itself holds nothing until the settle callback fires, so
 * without this record a cancel landing mid-transaction would find an empty
 * queue and miss the write entirely.
 *
 * @internal
 */
interface PendingJoinedWrite {
  /** Set by a `set`, `delete` or `clear` for this key: the write is dropped. */
  cancelled: boolean;
}

/**
 * The stored shape of a stale-while-revalidate entry: the value
 * plus the wall-clock millisecond instant it stops being fresh. `$setuSwr`
 * marks the shape so {@linkcode CacheService.get} can unwrap it and a plain
 * stored value is never mistaken for one.
 *
 * @internal
 */
interface SwrEnvelope<T> {
  readonly $setuSwr: 1;
  readonly v: T;
  /** Wall-clock milliseconds until which `v` is fresh. */
  readonly f: number;
  /**
   * The write id of THIS write, from `CacheSwrRuntime.uuid()`.
   * {@linkcode CacheService}'s background refresh writes its new envelope
   * only while the stored envelope still carries the id the stale read saw —
   * a delete, a plain `set` or a clear during the factory leaves the key as
   * the application left it. ABSENT on envelopes written before the guard
   * existed: those are treated as having no id and are replaced normally.
   */
  readonly w?: string;
}

/**
 * Whether a stored value is an SWR envelope — the one object shape `get()`
 * unwraps. Everything else (including `null`) passes through untouched.
 *
 * @param value - The raw value read from the backend
 * @returns Whether `value` carries the `$setuSwr` marker
 */
function isSwrEnvelope(value: unknown): value is SwrEnvelope<unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { $setuSwr?: unknown };
  return candidate.$setuSwr === 1;
}

/**
 * Whether a produced value reads back as `null` from a store, and so is a
 * miss rather than a value to keep. The memory and Redis stores hold JSON:
 * `null` itself and every value whose JSON form is `null` (`NaN`, `Infinity`,
 * an invalid `Date`, a `toJSON()` returning `null`) read back as `null`.
 * Without a stale window such a value is written and read back as a miss on
 * those stores; inside an envelope it would read back as a fresh `null` hit,
 * so the stale path skips it on every store. A custom store decides for
 * itself: one that serializes to JSON reads `NaN` back as `null` too, while
 * one that keeps values as given makes a plain write of `NaN` a hit.
 *
 * @param value - The value a factory produced
 * @returns `true` when the value reads back as `null`
 * @throws {TypeError} When the value has no JSON form (`undefined`, a
 *   function, a symbol), with the stores' own message: wrapped in an envelope
 *   it would vanish from the JSON and read back as a fresh `undefined`
 */
function readsBackAsNull(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError(`cache value has no JSON form (${typeof value})`);
  }
  return json === 'null';
}

/** Writes a service's private collector slot; bound in the class's static block. */
let writeCollector: (
  service: CacheService,
  collector: CacheObservationCollector | undefined,
) => void;

/**
 * Reads a service's pending joined-write count; bound in the class's static
 * block so the internal test seam below can see the private map.
 */
let readPendingJoinedWrites: (service: CacheService) => number;

/**
 * Service layer that delegates to a backend `CacheStore` while applying:
 * - **Key prefix**: Prepended to all keyed operations (`get`/`set`/`delete`/
 *   `has`). The prefix is also passed to the backend at construction so that
 *   `clear()` can scope to it.
 * - **Default TTL**: Used when `set()` is called without `ttlSeconds`.
 *
 * When its CachePlugin was opted into diagnostics (M98i), each backend call
 * is additionally counted — `getOrSet`'s internal `get` and `set` included.
 * A service constructed directly carries no collector and runs unobserved.
 *
 * `getOrSet` also carries a stale-while-revalidate arm: with
 * `staleSeconds`, the stored entry is an envelope whose fresh window serves
 * hits directly and whose stale window serves the old value while ONE
 * background refresh runs. The refresh writes only over the stale entry it
 * replaces: a delete, a plain `set` or a clear during its factory
 * leaves the key as the application left it. {@linkcode get} unwraps an
 * envelope back to its value, so readers that never asked for SWR see plain
 * values either way.
 *
 * @since 0.1.0
 */
export class CacheService implements ICacheService {
  #backend: CacheStore;
  #prefix: string;
  #defaultTtl: number | undefined;
  /**
   * The stale-while-revalidate runtime, set only by the owning
   * CachePlugin. `undefined` means the service was built without one:
   * `getOrSet` with `staleSeconds` then throws rather than serving a stale
   * window it cannot measure.
   */
  #swr: CacheSwrRuntime | undefined = undefined;
  /**
   * The M98i collector, set only by the owning CachePlugin through
   * {@linkcode attachCacheCollector}. `undefined` means unobserved: each
   * operation then calls its backend directly, exactly as before M98i, and
   * the only added work is this field read.
   */
  #collector: CacheObservationCollector | undefined = undefined;
  /**
   * Queued after-commit cache work, in the order it was queued.
   * One list per service instance: the serial chain below drains it, and a
   * `delete`, `clear` or `set` drops the QUEUED WRITES whose key it names
   * (a queued follow-up delete or clear is never
   * cancelled). Writes still pending their settle callback are tracked in
   * {@linkcode #pendingJoinedWrites}, not here.
   */
  #queuedCacheWork: QueuedCacheWork[] = [];
  /**
   * The serial chain guard: one drain runs at a time per service,
   * so queued work executes one entry at a time, in order.
   */
  #cacheWorkBusy = false;
  /**
   * Joined writes still PENDING their settle callback, grouped by the
   * store-prefixed key. A record is removed once it
   * is queued, dropped (a rollback or a rejecting loader) or cancelled, so
   * the map does not grow. `set`, `delete` and `clear` cancel the records
   * their key names — `clear` every one — while the transaction is still
   * open and the queue itself is still empty.
   */
  #pendingJoinedWrites: Map<string, Set<PendingJoinedWrite>> = new Map();

  static {
    writeCollector = (service, collector) => {
      service.#collector = collector;
    };
    readPendingJoinedWrites = (service) => {
      let total = 0;
      for (const pendingSet of service.#pendingJoinedWrites.values()) {
        total += pendingSet.size;
      }
      return total;
    };
  }

  /**
   * @param backend - The CacheStore backend implementation
   * @param prefix - Key prefix prepended to all keyed operations. Also passed
   *   to the backend constructor for `clear()` scoping.
   * @param defaultTtl - Default TTL in seconds applied when `set()` omits ttlSeconds
   * @param swr - The stale-while-revalidate runtime; the plugin
   *   builds one from `ctx.runtime`. Without it, `getOrSet` with
   *   `staleSeconds` throws.
   * @throws {RangeError} When `defaultTtl` is `NaN` or infinite
   */
  constructor(
    backend: CacheStore,
    prefix: string,
    defaultTtl?: number,
    swr?: CacheSwrRuntime | undefined,
  ) {
    classifyTtl(defaultTtl);
    this.#backend = backend;
    this.#prefix = prefix;
    this.#defaultTtl = defaultTtl;
    this.#swr = swr;
  }

  get<T>(key: string): Promise<T | null> {
    const prefixed = `${this.#prefix}${key}`;
    const stored = this.#readStored(prefixed);
    return stored.then((value): T | null =>
      isSwrEnvelope(value) ? (value.v as T) : (value as T | null),
    );
  }

  /**
   * Reads the raw stored value under an already-prefixed key, bypassing the
   * `get()` unwrap: the stale-while-revalidate reader needs the envelope
   * itself (its `f` is the freshness boundary). Counted as a `get` when a
   * diagnostics collector is attached, exactly as `get()` is.
   *
   * @param prefixedKey - The key with the service prefix already applied
   * @returns The stored value, or `null` when absent/expired
   */
  #readStored(prefixedKey: string): Promise<unknown> {
    const collector = this.#collector;
    return collector === undefined
      ? this.#backend.get<unknown>(prefixedKey)
      : observeCacheCall(collector, 'get', () => this.#backend.get<unknown>(prefixedKey));
  }

  /**
   * Writes one value under its key, running now. Inside an open transaction
   * it ALSO cancels the after-commit writes waiting for the key —
   * both those still PENDING their settle callback and those already QUEUED —
   * and queues no follow-up; a queued follow-up delete or clear is never
   * cancelled. Outside a transaction the cancel still runs: the cancel set is
   * cache-wide, and it only ever drops a cache write.
   *
   * @param key - Cache key without the service prefix
   * @param value - Value to store
   * @param ttlSeconds - The caller's TTL override, or `undefined` for the
   *   service default
   */
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const prefixed = `${this.#prefix}${key}`;
    // An explicit `set` runs now AND cancels
    // the deferred write for the same key — both one still PENDING its settle
    // callback (the queue holds nothing while the transaction is open) and
    // one already QUEUED. A queued follow-up delete or clear is never
    // cancelled. No follow-up is queued.
    this.#cancelQueuedWrites(prefixed);
    this.#cancelPendingJoinedWrites(prefixed);
    return this.#writeValue(key, value, ttlSeconds);
  }

  /**
   * Writes one value under its key, applying the service default TTL and the
   * escape check — the write path shared by {@linkcode set} and the
   * deferred after-commit writes `getOrSet`'s miss path queues.
   * Unlike `set`, this does NOT cancel queued work: a deferred write is
   * already part of the serial queue, and cancelling from inside it could
   * drop the delete follow-up queued right behind it.
   *
   * @param key - Cache key without the service prefix
   * @param value - Value to store
   * @param ttlSeconds - The caller's TTL override, or `undefined` for the
   *   service default
   */
  #writeValue<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const ttl = ttlSeconds ?? this.#defaultTtl;
    const prefixed = `${this.#prefix}${key}`;
    // A plain value `isSwrEnvelope` would match is stored inside a
    // never-stale envelope WITHOUT a write id, so `get()`/`getOrSet` unwrap
    // it back to the value exactly as given instead of handing the caller a
    // fragment of it. Every other value is stored exactly as today. The SWR
    // path does not come through here: `#storeEnvelope` writes its own
    // envelope through `#writeStored` directly, so a real envelope is stored
    // as the envelope it is.
    const stored: unknown = isSwrEnvelope(value)
      ? { $setuSwr: 1, v: value, f: ESCAPED_ENTRY_FRESH_UNTIL }
      : value;
    return this.#writeStored(prefixed, stored, ttl);
  }

  /**
   * Writes one already-shaped value to the backend under an already-prefixed
   * key, counted as a `set` when a diagnostics collector is attached (M98i).
   * {@linkcode set} routes through here after the escape check;
   * `#storeEnvelope` uses it directly.
   *
   * @param prefixedKey - The key with the service prefix already applied
   * @param value - The value to store, in its final stored shape
   * @param ttl - The resolved store TTL in seconds, or `undefined` for the
   *   backend's default
   */
  #writeStored(prefixedKey: string, value: unknown, ttl: number | undefined): Promise<void> {
    const collector = this.#collector;
    return collector === undefined
      ? this.#backend.set<unknown>(prefixedKey, value, ttl)
      : observeCacheCall(collector, 'set', () =>
          this.#backend.set<unknown>(prefixedKey, value, ttl),
        );
  }

  /**
   * Runs one miss-path factory JOINED under the ONE settle registration the
   * miss makes before its loader runs:
   * the registration is the whole decision. `onSettled`
   * returning `false` — no transaction is open in the caller's async context
   * — returns `undefined` WITHOUT running the factory, and the caller falls
   * through to today's coalesced path. Otherwise the factory runs JOINED — no
   * second transaction the caller's could wait on — and the value is queued
   * for the store only once the settle callback has reported
   * `committed === true`: whichever of "the loader resolved" and "the
   * callback fired" comes second does the queueing. A rollback, or a loader
   * that rejects, queues nothing. From the moment it registers the write is a
   * cancellable PENDING record: a `set`, `delete` or
   * `clear` for the key while the transaction is open drops it, and the
   * record leaves the pending map once it is queued, dropped or cancelled.
   *
   * @param prefixedKey - The key with the service prefix already applied —
   *   the key the queued write carries, so a `delete` or `set` can cancel it
   * @param factory - The miss-path factory
   * @param onSettled - The resolved transaction-scope seam
   * @param store - The path's store write: the plain value write or the
   *   envelope writer
   * @returns The produced value, or `undefined` when no transaction was open
   *   and the caller must run today's coalesced path
   */
  #runMissJoined<T>(
    prefixedKey: string,
    factory: () => Promise<T>,
    onSettled: (callback: (committed: boolean) => void) => boolean,
    store: (value: T) => Promise<void>,
  ): Promise<T> | undefined {
    let committed = false;
    let produced: { readonly value: T } | undefined;
    // The pending record: cancellable from the moment
    // this miss registers, not only once its write is queued.
    const pending: PendingJoinedWrite = { cancelled: false };
    // The write is queued only when BOTH are known: the loader resolved with
    // a value AND the transaction committed. Whichever of the two events
    // lands second calls this and does the queueing.
    const queueWriteIfCommitted = (): void => {
      if (pending.cancelled) {
        // A set, delete or clear cancelled this write while the transaction
        // was open: drop the record and queue nothing.
        this.#removePendingJoinedWrite(prefixedKey, pending);
        return;
      }
      if (!committed) {
        return;
      }
      const producedValue = produced;
      if (producedValue !== undefined) {
        this.#removePendingJoinedWrite(prefixedKey, pending);
        this.#queueDeferredWrite(prefixedKey, store, producedValue.value);
      }
    };
    const registered = onSettled((txCommitted: boolean): void => {
      committed = txCommitted;
      if (!txCommitted) {
        // Rollback: the write will never be queued. Drop the record.
        this.#removePendingJoinedWrite(prefixedKey, pending);
        return;
      }
      queueWriteIfCommitted();
    });
    if (!registered) {
      // No transaction is open in this caller's async context: the miss is
      // not deferred at all, and the caller runs today's coalesced path.
      return undefined;
    }
    this.#addPendingJoinedWrite(prefixedKey, pending);
    return (async (): Promise<T> => {
      try {
        const value = await factory();
        produced = { value };
        queueWriteIfCommitted();
        return value;
      } catch (error) {
        // The loader rejected: the write will never be queued. Drop the
        // record, then let the error reach the caller exactly as before.
        this.#removePendingJoinedWrite(prefixedKey, pending);
        throw error;
      }
    })();
  }

  /**
   * Queues one deferred after-commit write. The queued entry
   * carries its prefixed key, so a `delete`, `clear` or `set` can cancel it
   * before the chain reaches it. Its keep-alive is handed to the runtime's
   * `waitUntil` when it is QUEUED
   * — not when the chain starts running it — so this run is just the store
   * write; a write that rejects is reported at the runtime's `warn` and never
   * thrown to a caller.
   *
   * @param prefixedKey - The key with the service prefix already applied
   * @param store - The path's store write
   * @param value - The produced value to write once the transaction commits
   */
  #queueDeferredWrite<T>(prefixedKey: string, store: (value: T) => Promise<void>, value: T): void {
    this.#queueCacheWork({
      key: prefixedKey,
      operation: 'write',
      run: (): Promise<void> => store(value),
    });
  }

  /**
   * Queues one piece of after-commit work and starts the serial drain when
   * the chain is idle. The first entry of an idle chain is kicked
   * off synchronously — a deferred write lands in the same microtask window
   * as the settle that queued it, exactly as an immediate write would — and
   * every later entry waits for the entry ahead of it.
   *
   * The entry's completion promise is handed to the runtime's `waitUntil`
   * HERE, when it is QUEUED — not when the chain starts running it
   * — so the host keeps the invocation alive for the whole life of the queued
   * work, including the time it spends waiting behind earlier entries.
   *
   * @param input - The queued work: its key, operation and run
   */
  #queueCacheWork(input: Omit<QueuedCacheWork, 'settleKeepAlive'>): void {
    this.#queuedCacheWork.push(this.#withKeepAlive(input));
    if (this.#cacheWorkBusy) {
      // The running drain picks this entry up when it finishes the current one.
      return;
    }
    this.#cacheWorkBusy = true;
    void this.#drainCacheWork();
  }

  /**
   * Wraps one queued entry so its completion promise reaches the runtime's
   * `waitUntil` when it is queued. The promise settles when the
   * work finishes — whatever its outcome — through the wrapped
   * {@linkcode QueuedCacheWork.run}, or at once when the entry is dropped
   * before it runs. A runtime without `waitUntil`, or a host that throws
   * (called outside a request), loses only the keep-alive extension: the
   * entry still runs, and the completion promise is never handed to anyone,
   * so it can never surface an unhandled rejection.
   *
   * @param input - The queued work: its key, operation and run
   * @returns The entry, with its keep-alive wired to `waitUntil`
   */
  #withKeepAlive(input: Omit<QueuedCacheWork, 'settleKeepAlive'>): QueuedCacheWork {
    const waitUntil = this.#swr?.waitUntil;
    if (waitUntil === undefined) {
      return { ...input, settleKeepAlive: (): void => {} };
    }
    let settleKeepAlive = (): void => {};
    const completion = new Promise<void>((resolve): void => {
      settleKeepAlive = (): void => {
        resolve();
      };
    });
    try {
      waitUntil(completion);
    } catch {
      // The host threw (called outside a request): the entry runs as before;
      // only the keep-alive extension is lost. The orphaned completion
      // promise is never settled, so it never rejects.
      return { ...input, settleKeepAlive: (): void => {} };
    }
    return {
      key: input.key,
      operation: input.operation,
      run: async (): Promise<unknown> => {
        try {
          return await input.run();
        } finally {
          settleKeepAlive();
        }
      },
      settleKeepAlive,
    };
  }

  /**
   * Drains the queued after-commit work one entry at a time, in order.
   * Each entry's rejection is reported at the runtime's `warn` and
   * skipped — the chain never breaks and a failure never reaches a caller.
   */
  async #drainCacheWork(): Promise<void> {
    try {
      while (this.#queuedCacheWork.length > 0) {
        const entry = this.#queuedCacheWork.shift();
        if (entry === undefined) {
          break;
        }
        try {
          await entry.run();
        } catch {
          this.#reportQueuedWorkFailure(entry);
        }
      }
    } finally {
      this.#cacheWorkBusy = false;
    }
  }

  /**
   * Drops QUEUED after-commit writes:
   * every queued `write` for `prefixedKey`, or — when `prefixedKey` is
   * `undefined` — every queued `write`. Only a queued WRITE is ever dropped
   * here: a queued follow-up `delete` or `clear` survives, so a `set` cannot
   * cancel a delete another caller already queued. Cancelling only ever
   * DROPS work; it never runs any of it, and the cancel set is cache-wide (a
   * queued write carries no transaction identity). A dropped entry's
   * keep-alive settles at once, so the host's `waitUntil` is not
   * held for work that will never run. Writes still PENDING their settle
   * callback are cancelled separately by {@linkcode #cancelPendingJoinedWrites}
   * — the queue holds nothing for them yet.
   *
   * @param prefixedKey - The key to cancel, or `undefined` for every key
   */
  #cancelQueuedWrites(prefixedKey: string | undefined): void {
    const kept: QueuedCacheWork[] = [];
    for (const entry of this.#queuedCacheWork) {
      // Only a queued WRITE is ever dropped here: a queued follow-up delete
      // or clear survives. A `clear` (no key) drops every queued write.
      const drops =
        entry.operation === 'write' && (prefixedKey === undefined || entry.key === prefixedKey);
      if (drops) {
        entry.settleKeepAlive();
      } else {
        kept.push(entry);
      }
    }
    this.#queuedCacheWork = kept;
  }

  /**
   * Records one pending joined write under its prefixed key, so a `set`,
   * `delete` or `clear` can cancel it before its settle callback queues it.
   *
   * @param prefixedKey - The key with the service prefix already applied
   * @param pending - The pending record
   */
  #addPendingJoinedWrite(prefixedKey: string, pending: PendingJoinedWrite): void {
    const existing = this.#pendingJoinedWrites.get(prefixedKey);
    if (existing === undefined) {
      this.#pendingJoinedWrites.set(prefixedKey, new Set([pending]));
      return;
    }
    existing.add(pending);
  }

  /**
   * Removes one pending joined write from the map, once
   * it is queued, dropped (a rollback or a rejecting loader) or cancelled, so
   * the map does not grow. Removing an absent record is a no-op.
   *
   * @param prefixedKey - The key with the service prefix already applied
   * @param pending - The pending record
   */
  #removePendingJoinedWrite(prefixedKey: string, pending: PendingJoinedWrite): void {
    const existing = this.#pendingJoinedWrites.get(prefixedKey);
    if (existing === undefined) {
      return;
    }
    existing.delete(pending);
    if (existing.size === 0) {
      this.#pendingJoinedWrites.delete(prefixedKey);
    }
  }

  /**
   * Cancels the pending joined writes a `set`, `delete` or `clear` supersedes:
   * every record for `prefixedKey`, or — when it is
   * `undefined` — every record under every key. Cancelling marks the records
   * dropped and removes them from the map, so a cancelled record queues
   * nothing when its settle callback fires.
   *
   * @param prefixedKey - The key to cancel, or `undefined` for every key
   */
  #cancelPendingJoinedWrites(prefixedKey: string | undefined): void {
    if (prefixedKey === undefined) {
      for (const pendingSet of this.#pendingJoinedWrites.values()) {
        for (const pending of pendingSet) {
          pending.cancelled = true;
        }
      }
      this.#pendingJoinedWrites.clear();
      return;
    }
    const pendingSet = this.#pendingJoinedWrites.get(prefixedKey);
    if (pendingSet === undefined) {
      return;
    }
    for (const pending of pendingSet) {
      pending.cancelled = true;
    }
    this.#pendingJoinedWrites.delete(prefixedKey);
  }

  /**
   * Reports one queued-work failure through the runtime's `warn` —
   * the fixed message and the key only, never the error text or the value —
   * the same seam the background refresh reports through. A `warn` that throws
   * is swallowed the same way: the queue has already moved on, and the
   * reported failure must never become an unhandled rejection.
   *
   * @param entry - The queued work that failed
   */
  #reportQueuedWorkFailure(entry: QueuedCacheWork): void {
    try {
      this.#swr?.warn?.(
        `Cache ${entry.operation} failed`,
        entry.key === undefined ? {} : { key: entry.key },
      );
    } catch {
      // A logger that throws must not turn the reported failure into an
      // unhandled rejection.
    }
  }

  /**
   * Reads a cached value or produces and stores it once for all concurrent
   * callers of this service and key.
   *
   * The in-flight registry is cleared after either success or failure. A
   * rejected factory therefore leaves no poisoned entry and the next caller
   * gets a fresh attempt. The factory result is written with the same explicit
   * or default TTL resolution as {@linkcode set}.
   *
   * With `staleSeconds` the entry is stored as a stale-while-
   * revalidate envelope: a fresh hit returns it, a stale hit returns it
   * immediately while ONE background refresh runs through the coalescer (the
   * refresh promise goes to the runtime's `waitUntil` when it has one), and a
   * refresh failure keeps serving the stale value and warns once per failed
   * refresh. The refresh writes only over the stale entry it replaces:
   * a delete, a plain `set` or a clear during its factory leaves the
   * key as the application left it. The service must have been built with a
   * {@linkcode CacheSwrRuntime}.
   *
   * Inside an open database transaction
   * the miss paths leave the coalescer behind — an uncommitted
   * read must never reach another caller's concurrent miss — and the miss
   * registers its settle callback ONCE, before its loader runs. The loader
   * runs JOINED (no second transaction the caller's could wait on) and the
   * callback ALONE decides the write: the value is queued only when it
   * reports a commit, whichever of "the loader resolved" and "the
   * transaction settled" comes second — a transaction that ends while the
   * loader runs is decided by the callback, never by a second check — and
   * the queued write runs through the service's serial queue, handed to the
   * runtime's `waitUntil` when it has one, a failure reported at `warn`. An
   * SWR stale hit starts its refresh only after the transaction ends,
   * whatever its outcome. `set`, `delete` and `clear` cancel the queued
   * writes their key names. Without the seam — or with no transaction
   * open — the factories run exactly as before.
   *
   * @typeParam T - Value type associated with `key`
   * @param key - Cache key without the service prefix
   * @param factory - Work that produces a value when the key is absent
   * @param ttlOrOptions - Optional TTL override for the produced value, or
   *   {@linkcode GetOrSetOptions} carrying an optional stale window
   * @returns The cached or newly-produced value
   * @throws {RangeError} When `staleSeconds` is not a finite number >= 0, or
   *   `staleSeconds` is given with no TTL from either the options or the
   *   service default
   * @throws {Error} When `staleSeconds` is given and the service was built
   *   without a stale-while-revalidate runtime
   * @since 0.5.0
   */
  async getOrSet<T>(
    key: string,
    factory: () => Promise<T>,
    ttlOrOptions?: number | GetOrSetOptions,
  ): Promise<T> {
    const explicitTtl = typeof ttlOrOptions === 'number' ? ttlOrOptions : ttlOrOptions?.ttlSeconds;
    const staleSeconds = typeof ttlOrOptions === 'number' ? undefined : ttlOrOptions?.staleSeconds;
    if (staleSeconds !== undefined) {
      return await this.#getOrSetStaleWhileRevalidate(key, factory, explicitTtl, staleSeconds);
    }

    const prefixedKey = `${this.#prefix}${key}`;
    // The scope is asked FIRST whether a transaction is open
    // in this caller's async context. Open: the joined path — its ONE read
    // (the hit check), then its ONE settle registration before the loader
    // runs; the callback alone decides the write, so a transaction that ends
    // while the loader runs is decided by the callback, never by a second
    // check. Closed (or no scope): today's out-of-transaction coalesced path,
    // with NO read before it — one store read per miss either way. If the
    // transaction ends between `isOpen()` and `onSettled`, the joined path
    // falls through to the coalesced path; the second read is accepted there
    // only.
    const onSettled = this.#swr?.onSettled;
    const isOpen = this.#swr?.isOpen;
    if (onSettled !== undefined && isOpen !== undefined && isOpen()) {
      const stored = await this.#readStored(prefixedKey);
      const cached = isSwrEnvelope(stored) ? (stored.v as T) : (stored as T | null);
      if (cached !== null) {
        return cached;
      }
      const joined = this.#runMissJoined(
        prefixedKey,
        factory,
        onSettled,
        (value: T): Promise<void> => this.#writeValue(key, value, explicitTtl),
      );
      if (joined !== undefined) {
        return await joined;
      }
      // The transaction ended between isOpen() and onSettled: fall through to
      // the coalesced path — the second read is accepted here only.
    }

    const loaded = await cacheCoalescer.run(this.#backend, prefixedKey, async (): Promise<T> => {
      // The lookup belongs INSIDE the coalesced work. If it happened before
      // registration, two concurrent misses could both pass it before either
      // caller installed the in-flight entry. The read is the raw one and
      // the envelope unwrap is synchronous here, so this path keeps the
      // exact microtask cadence it had before stale-while-revalidate.
      const stored = await this.#readStored(prefixedKey);
      const cached = isSwrEnvelope(stored) ? (stored.v as T) : (stored as T | null);
      if (cached !== null) {
        return cached;
      }
      const value = await factory();
      await this.set(key, value, explicitTtl);
      return value;
    });

    if (loaded.ok) {
      return loaded.value;
    }
    if (!loaded.joined) {
      throw loaded.error;
    }

    // A caller that joined a rejected leader cannot reuse its result. It runs
    // its own factory, matching the pre-coalescing failure behaviour.
    const value = await factory();
    await this.set(key, value, explicitTtl);
    return value;
  }

  /**
   * The stale-while-revalidate arm of {@linkcode getOrSet}.
   *
   * The value is read through the backend directly (prefixed key), bypassing
   * the `get()` unwrap: a fresh envelope returns its value; a stale one
   * returns its value immediately AND starts ONE background refresh; a miss
   * (or a value that is not an envelope) takes the existing coalesced compute
   * path, writing an envelope instead of the plain value.
   *
   * @param key - Cache key without the service prefix
   * @param factory - Work that produces a value when the key is absent or stale
   * @param explicitTtl - The caller's TTL override, or `undefined` for the service default
   * @param staleSeconds - Validated length of the stale window in seconds
   * @returns The fresh, stale, or newly-produced value
   * @throws {RangeError} When `staleSeconds` is not finite or negative, or no
   *   fresh window can be resolved
   * @throws {Error} When the service was built without a stale-while-revalidate runtime
   */
  async #getOrSetStaleWhileRevalidate<T>(
    key: string,
    factory: () => Promise<T>,
    explicitTtl: number | undefined,
    staleSeconds: number,
  ): Promise<T> {
    if (!Number.isFinite(staleSeconds) || staleSeconds < 0) {
      throw new RangeError(
        `cache staleSeconds must be a finite number of seconds >= 0, got ${String(staleSeconds)}`,
      );
    }
    const swr = this.#swr;
    if (swr === undefined) {
      throw new Error(
        'CacheService built without a stale-while-revalidate clock cannot use getOrSet with staleSeconds',
      );
    }
    const freshSeconds = explicitTtl ?? this.#defaultTtl;
    if (freshSeconds === undefined) {
      throw new RangeError(
        'cache getOrSet with staleSeconds requires a fresh window: pass ttlSeconds or configure a default TTL',
      );
    }

    const prefixedKey = `${this.#prefix}${key}`;
    const stored = await this.#readStored(prefixedKey);
    const envelope = isSwrEnvelope(stored) ? stored : null;
    if (envelope !== null) {
      if (swr.now() < envelope.f) {
        return envelope.v as T;
      }
      // Stale: serve the old value NOW, refresh behind it. When a
      // transaction is open in the caller's async context the refresh starts
      // only once it has settled — whatever its outcome — so the refresh's
      // own `db.transaction()` opens a FRESH one instead of joining one the
      // caller waits on. `onSettled` returning `false` (no open transaction)
      // starts it immediately, as today.
      const startRefresh = (): void => {
        this.#refreshStale(key, prefixedKey, factory, swr, freshSeconds, staleSeconds, envelope.w);
      };
      const onSettled = swr.onSettled;
      if (onSettled === undefined || onSettled((): void => startRefresh()) === false) {
        startRefresh();
      }
      return envelope.v as T;
    }

    // Miss: the coalesced compute path writing an envelope — or, when the
    // scope reports an OPEN transaction in the caller's async context,
    // the ONE-registration joined path whose write waits for the
    // callback to report a commit. The envelope read above already settled the
    // hit check, so a joined miss registers here with no second read. With no
    // open transaction (or no scope) the join is not even attempted: today's
    // coalesced path below runs, its re-read the one that catches a leader
    // that wrote between the read above and this registration.
    const onSettled = swr.onSettled;
    const isOpen = swr.isOpen;
    if (onSettled !== undefined && isOpen !== undefined && isOpen()) {
      const joined = this.#runMissJoined(
        prefixedKey,
        factory,
        onSettled,
        (value: T): Promise<void> =>
          this.#storeEnvelope(key, value, swr, freshSeconds, staleSeconds),
      );
      if (joined !== undefined) {
        return await joined;
      }
      // The transaction ended between isOpen() and onSettled: fall through to
      // the coalesced path — the second read is accepted here only.
    }
    const loaded = await cacheCoalescer.run(this.#backend, prefixedKey, async (): Promise<T> => {
      // Read again inside the coalesced work, as the plain path does: a
      // leader that finished between the read above and this registration
      // has already written an envelope, and computing again would run the
      // factory twice for one miss.
      const again = await this.#readStored(prefixedKey);
      if (isSwrEnvelope(again)) {
        if (swr.now() >= again.f) {
          this.#refreshStale(key, prefixedKey, factory, swr, freshSeconds, staleSeconds, again.w);
        }
        return again.v as T;
      }
      const value = await factory();
      await this.#storeEnvelope(key, value, swr, freshSeconds, staleSeconds);
      return value;
    });
    if (loaded.ok) {
      return loaded.value;
    }
    if (!loaded.joined) {
      throw loaded.error;
    }

    // A caller that joined a rejected leader cannot reuse its result. It runs
    // its own factory, matching the plain path's failure behaviour.
    const value = await factory();
    await this.#storeEnvelope(key, value, swr, freshSeconds, staleSeconds);
    return value;
  }

  /**
   * Writes one stale-while-revalidate envelope: the value, the wall-clock
   * instant it stops being fresh (`now() + ttlSeconds * 1000`), a FRESH write
   * id, and a store TTL covering BOTH windows
   * (`ttlSeconds + staleSeconds`), so the entry outlives the stale window it
   * must keep serving.
   *
   * A value that reads back as `null` is never stored: `null` is a miss on
   * every path, so the next call runs the factory again, exactly as without a
   * stale window ({@linkcode readsBackAsNull}).
   *
   * @param key - Cache key without the service prefix
   * @param value - The produced value
   * @param swr - The service's stale-while-revalidate runtime
   * @param freshSeconds - Resolved fresh window in seconds
   * @param staleSeconds - Validated stale window in seconds
   */
  async #storeEnvelope<T>(
    key: string,
    value: T,
    swr: CacheSwrRuntime,
    freshSeconds: number,
    staleSeconds: number,
  ): Promise<void> {
    if (readsBackAsNull(value)) {
      return;
    }
    const envelope: SwrEnvelope<T> = {
      $setuSwr: 1,
      v: value,
      f: swr.now() + freshSeconds * 1000,
      w: swr.uuid(),
    };
    // The writer below, NOT `set()` — a real envelope is stored as
    // the envelope it is, never escaped into a double wrap.
    await this.#writeStored(`${this.#prefix}${key}`, envelope, freshSeconds + staleSeconds);
  }

  /**
   * Starts the ONE background refresh for a stale hit. The
   * process-wide refresh coalescer gives single-flight per store — keyed
   * by the prefixed key alone, in a registry no ordinary load ever touches —
   * so concurrent stale hits share one refresh; the refresh promise goes to
   * `waitUntil` when the runtime has one. A `waitUntil` that throws loses
   * only the keep-alive extension, never the work: the refresh still runs. A
   * rejection keeps the stale entry (nothing is written), never rejects to
   * anyone, and warns once — on the failed leader's own attempt only, never
   * the error text or the value; a `warn` that throws is swallowed the same
   * way, so a failed refresh can never surface as an unhandled rejection.
   *
   * A refresh whose value reads back as `null` deletes the stale entry
   * instead of writing, under the same guard, so the next read computes
   * afresh. A value with no JSON form is a failed refresh whatever the entry
   * holds by then: it is refused before the re-read.
   *
   * The refresh skips its write when the entry is no longer the stale one it
   * replaces: after the factory resolves the stored value is
   * re-read, and the new envelope is written only when that same stale
   * envelope is still stored AT THE RE-READ — the same write id, or no id on
   * either side (an envelope written before the guard existed). A delete, a
   * plain `set` or a clear during the factory — or a newer envelope — leaves
   * the key as the application left it, and the next read computes afresh.
   * The re-read and the write are two steps: a change landing between them is
   * not caught — the store has no compare-and-set — and can still be
   * overwritten.
   *
   * The refresh starts only after the caller's transaction has settled when
   * one was open at the stale hit: its factory's own
   * `db.transaction()` then opens a FRESH transaction instead of joining one
   * that is over — or that could wait on the caller forever — and a failing
   * factory can never mark the caller's transaction rollback-only.
   *
   * @param key - Cache key without the service prefix
   * @param prefixedKey - The key with the service prefix already applied
   * @param factory - Work that produces the refreshed value
   * @param swr - The service's stale-while-revalidate runtime
   * @param freshSeconds - Resolved fresh window in seconds
   * @param staleSeconds - Validated stale window in seconds
   * @param staleWriteId - The stale envelope's write id, or
   *   `undefined` when it carries none
   */
  #refreshStale<T>(
    key: string,
    prefixedKey: string,
    factory: () => Promise<T>,
    swr: CacheSwrRuntime,
    freshSeconds: number,
    staleSeconds: number,
    staleWriteId: string | undefined,
  ): void {
    const refresh = refreshCoalescer.run(this.#backend, prefixedKey, async (): Promise<T> => {
      const value = await factory();
      // Decided before the re-read, so a value with no JSON form fails the
      // refresh even when the stale entry has already gone.
      const isMiss = readsBackAsNull(value);
      // The guard. The write happens only while the entry this
      // refresh would replace is still the one that was stale — the stored
      // envelope carries the SAME write id the stale read saw, an id-less
      // envelope on either side counting as "no id". Anything else (gone,
      // plain, or a different envelope) leaves the key as the application
      // left it, and the next read computes afresh.
      const current = await this.#readStored(prefixedKey);
      if (isSwrEnvelope(current) && current.w === staleWriteId) {
        // A refresh that produced `null` removes the stale entry rather than
        // keeping it: `null` is a miss, so the next call computes afresh.
        if (isMiss) {
          await this.#deleteStored(prefixedKey);
        } else {
          await this.#storeEnvelope(key, value, swr, freshSeconds, staleSeconds);
        }
      }
      return value;
    });
    try {
      swr.waitUntil?.(refresh);
    } catch {
      // The host threw (called outside a request): the refresh still runs;
      // only the keep-alive extension is lost.
    }
    void refresh.then((result): void => {
      if (!result.ok && !result.joined) {
        try {
          swr.warn?.('Cache refresh failed; serving the stale value', { key });
        } catch {
          // A logger that throws must not turn the reported failure into an
          // unhandled rejection: the stale value is already being served.
        }
      }
    });
  }

  /**
   * Deletes one key, running now as before. Inside an open transaction
   * it ALSO cancels the deferred write for the key — both one
   * still PENDING its settle callback (the queue holds
   * nothing while the transaction is open) and one already QUEUED — and
   * queues a second delete for after the transaction settles, whatever its
   * outcome, so a queued write, or an outside reader re-caching the old row
   * between here and the commit, can never leave the old row cached. The
   * settle callback cancels any joined write still PENDING for the key BEFORE
   * it queues the follow-up delete, and the follow-up, at the moment it RUNS,
   * cancels BOTH the joined writes still pending and the writes QUEUED behind
   * it: a transaction that missed on the key after this delete and
   * commits later — its write queued behind the follow-up while the chain is
   * busy — must not cache the old row over the deletion. A queued follow-up
   * delete or clear is never cancelled. Outside a transaction the cancel
   * still runs: the cancel set is cache-wide, and it only ever drops a cache
   * write.
   *
   * @param key - Cache key without the service prefix
   * @returns `true` when the key was present
   */
  delete(key: string): Promise<boolean> {
    const prefixed = `${this.#prefix}${key}`;
    const immediate = this.#deleteStored(prefixed);
    const onSettled = this.#swr?.onSettled;
    if (onSettled !== undefined) {
      onSettled((): void => {
        // Joined writes still PENDING here belong to transactions that
        // have not committed yet; cancelling them BEFORE the follow-up is
        // queued drops a stale write EARLIER — its settle callback can no
        // longer queue the old value BEHIND the follow-up. A miss that
        // registers or queues before the follow-up runs is still caught then.
        this.#cancelPendingJoinedWrites(prefixed);
        this.#queueCacheWork({
          key: prefixed,
          operation: 'delete',
          run: (): Promise<boolean> => {
            // Between this follow-up being queued and running, a
            // transaction can still miss the key and queue its write behind
            // it — cancel both the joined writes still PENDING and the
            // writes QUEUED behind this entry, then delete. A queued
            // follow-up delete or clear is never cancelled.
            this.#cancelPendingJoinedWrites(prefixed);
            this.#cancelQueuedWrites(prefixed);
            return this.#deleteStored(prefixed);
          },
        });
      });
    }
    this.#cancelQueuedWrites(prefixed);
    this.#cancelPendingJoinedWrites(prefixed);
    return immediate;
  }

  /**
   * Deletes one already-prefixed key from the backend, counted as a `delete`
   * when a diagnostics collector is attached (M98i) — shared by the immediate
   * {@linkcode delete} and its queued follow-up.
   *
   * @param prefixedKey - The key with the service prefix already applied
   */
  #deleteStored(prefixedKey: string): Promise<boolean> {
    const collector = this.#collector;
    return collector === undefined
      ? this.#backend.delete(prefixedKey)
      : observeCacheCall(collector, 'delete', () => this.#backend.delete(prefixedKey));
  }

  has(key: string): Promise<boolean> {
    const prefixed = `${this.#prefix}${key}`;
    const collector = this.#collector;
    return collector === undefined
      ? this.#backend.has(prefixed)
      : observeCacheCall(collector, 'has', () => this.#backend.has(prefixed));
  }

  /**
   * Delegates to the backend's `clear()`, which uses the construction-time
   * prefix to scope the deletion. CacheService does not prepend a key here
   * since `clear()` takes no key argument. Runs now as before; inside an open
   * transaction it ALSO cancels the deferred writes for every key
   * — both those still PENDING their settle callback and
   * those already QUEUED — and queues a second clear for after the
   * transaction settles, whatever its outcome. The settle callback cancels
   * every joined write still pending — whatever the key — BEFORE it queues
   * the follow-up clear, and the follow-up, at the moment it RUNS, cancels
   * BOTH the joined writes still pending and the writes QUEUED behind it.
   * A queued follow-up delete or clear is never cancelled. Outside
   * a transaction the cancel still runs.
   */
  clear(): Promise<void> {
    const immediate = this.#clearStored();
    const onSettled = this.#swr?.onSettled;
    if (onSettled !== undefined) {
      onSettled((): void => {
        // Joined writes still PENDING here belong to transactions that
        // have not committed yet; cancelling them BEFORE the follow-up is
        // queued drops stale writes EARLIER — their settle callbacks can no
        // longer queue their values BEHIND the follow-up. A miss that
        // registers or queues before the follow-up runs is still caught then.
        this.#cancelPendingJoinedWrites(undefined);
        this.#queueCacheWork({
          key: undefined,
          operation: 'clear',
          run: (): Promise<void> => {
            // Between this follow-up being queued and running, a
            // transaction can still miss and queue its write behind it —
            // cancel both the joined writes still PENDING (whatever the key)
            // and the writes QUEUED behind this entry, then clear. A queued
            // follow-up delete or clear is never cancelled.
            this.#cancelPendingJoinedWrites(undefined);
            this.#cancelQueuedWrites(undefined);
            return this.#clearStored();
          },
        });
      });
    }
    this.#cancelQueuedWrites(undefined);
    this.#cancelPendingJoinedWrites(undefined);
    return immediate;
  }

  /**
   * Clears the backend, counted as a `clear` when a diagnostics collector is
   * attached (M98i) — shared by the immediate {@linkcode clear} and its
   * queued follow-up.
   */
  #clearStored(): Promise<void> {
    const collector = this.#collector;
    return collector === undefined
      ? this.#backend.clear()
      : observeCacheCall(collector, 'clear', () => this.#backend.clear());
  }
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
 * The number of joined `getOrSet` writes still PENDING their settle callback
 * for a service. INTERNAL: not exported from the
 * package barrel — a test seam over the pending-record map that `set`,
 * `delete` and `clear` cancel while the caller's transaction is still open
 * and the work queue itself is still empty.
 *
 * @param service - The service to inspect
 * @returns How many pending joined-write records the service holds
 * @internal
 */
export function pendingJoinedWriteCount(service: CacheService): number {
  return readPendingJoinedWrites(service);
}
