/**
 * Stored responses: finding the one that fits a request, and storing a new one.
 *
 * A response without `Vary` lives at its own key. With `Vary`, that key holds a small index (the
 * names and a random generation), and each variant lives at a key made from the generation and the
 * request's own values. Deleting the key therefore ends every variant.
 *
 * @module
 * @internal
 */
import type { ICacheStore, ILogger, IRequestContext, IRuntimeServices } from '@setu-ts/common';
import { CAPABILITIES, guardLogger } from '@setu-ts/common';
import { variantKey, varyNames } from '@setu-ts/common/response-cache';
import { CacheStoreNotRegisteredError } from '../errors.ts';
import type { CachedResponsePayload } from '../interfaces/index.ts';
import type { StoredResponse, VariantIndex } from '../utils/cache-payload.ts';
import { readIndex, readResponse } from '../utils/cache-payload.ts';
import type { CacheServiceInternals, FollowedTransaction } from './cache-service.ts';
import { cacheServiceInternals, DEFAULT_JOIN_TIMEOUT_MS } from './cache-service.ts';
import type { LoadOutcome, LoadWaiting, WriteTicket } from './load-registry.ts';
import { releaseTicket, shareLoad, takeTicket, writeLoadedValue } from './load-registry.ts';
import type { Warn } from './write-attempts.ts';
import { NOTHING_WRITTEN, UNAVAILABLE, WriteAttempts } from './write-attempts.ts';

/** The most `Vary` names a response may be stored under. */
const MAX_VARY_NAMES = 10;

/** How much longer an index lives than the variants under it, in seconds. */
const INDEX_MARGIN_SECONDS = 60;

/** The lifetime when neither the middleware nor the store names one, in seconds. */
const DEFAULT_TTL_SECONDS = 60;

/** What a response varies on, without how long its index lives. */
export type Variants = Pick<VariantIndex, 'names' | 'generation'>;

/** What the store has for a request. */
export interface Lookup {
  /** The stored response, if there is one for the request's own values. */
  readonly response: StoredResponse | undefined;
  /** The names in force for the key, if the response varies. */
  readonly variants: Variants | undefined;
  /** The key that belongs to this request; `undefined` when it cannot be stored. */
  readonly at: string | undefined;
  /** Whether a cache read could not reach the store. */
  readonly unavailable?: boolean;
}

/** A response to store. */
export interface Placement {
  /** The response's own key. */
  readonly key: string;
  /** The names that were in force when the request was looked up. */
  readonly known: Variants | undefined;
  /** The entry. */
  readonly payload: CachedResponsePayload;
  /** Whether the key already tells locales apart. */
  readonly localeInKey: boolean;
  /** How long it stays fresh, in seconds. */
  readonly freshSeconds: number;
  /** The request headers. */
  readonly headers: Headers;
  /** The rights to write; each must still be current. */
  readonly ticket: WriteTicket;
  /** The transaction the request came in; see {@linkcode followTransaction}. */
  readonly transaction: FollowedTransaction | undefined;
  /** Skip the placement read and write after a failed lookup. */
  readonly unavailable?: boolean;
}

/** Where a response belongs. */
export interface Placed {
  /** The names in force from now on; `undefined` for a response that does not vary. */
  readonly variants: Variants | undefined;
  /** The key of the requests that may share it. */
  readonly at: string;
}

/** Failure state of stores that are no `CacheService`, which keeps its own. */
const attemptsByStore = new WeakMap<object, WriteAttempts>();
const readsByStore = new WeakMap<object, WriteAttempts>();

/**
 * Follows the transaction a request came in, for {@linkcode Placement.transaction}. Called before
 * the first wait, because the transaction may end while a callback, the lookup or the handler runs.
 *
 * @param ctx - The request
 * @param token - The token the cache is registered under
 * @returns The transaction, or `undefined` when none is open or the cache follows none
 */
export function followTransaction(
  ctx: IRequestContext,
  token: string,
): FollowedTransaction | undefined {
  if (!ctx.services.has(token)) return undefined;
  return cacheServiceInternals(ctx.services.get<ICacheStore>(token))?.followTransaction();
}

/** The responses in one cache, for one request. */
export class ResponseStore {
  readonly #store: ICacheStore;
  readonly #runtime: IRuntimeServices;
  /** The object that identifies the store in the load registry. */
  readonly #identity: object;
  readonly #prefix: string;
  readonly #waiting: LoadWaiting;
  readonly #read: CacheServiceInternals['read'];
  readonly #write: (key: string, value: unknown, ttlSeconds: number) => Promise<void>;
  readonly #attempt: (work: () => Promise<unknown>) => Promise<boolean>;
  readonly #afterCommit: CacheServiceInternals['afterCommit'] | undefined;

  /**
   * @param ctx - The request
   * @param token - The token the cache is registered under
   * @throws {CacheStoreNotRegisteredError} When nothing is registered under the token
   */
  constructor(ctx: IRequestContext, token: string) {
    if (!ctx.services.has(token)) throw new CacheStoreNotRegisteredError([token]);
    const store = ctx.services.get<ICacheStore>(token);
    const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    this.#store = store;
    this.#runtime = runtime;
    const internals = cacheServiceInternals(store);
    if (internals !== undefined) {
      this.#identity = internals.backend;
      this.#prefix = internals.prefix;
      this.#waiting = internals.waiting;
      this.#read = internals.read;
      this.#write = internals.write;
      this.#attempt = internals.attempt;
      this.#afterCommit = internals.afterCommit;
      return;
    }
    const attempts = attemptsByStore.get(store) ?? new WriteAttempts();
    attemptsByStore.set(store, attempts);
    const reads = readsByStore.get(store) ?? new WriteAttempts();
    readsByStore.set(store, reads);
    this.#read = (work) => reads.read(work, loggerOf(ctx));
    this.#identity = store;
    this.#prefix = '';
    this.#waiting = {
      joinTimeoutMs: DEFAULT_JOIN_TIMEOUT_MS,
      setTimer: (callback, ms) => runtime.setTimeout(callback, ms),
      clearTimer: (handle) => runtime.clearTimeout(handle),
    };
    this.#write = (key, value, ttlSeconds) => store.set(key, value, ttlSeconds);
    this.#attempt = (work) => attempts.run('set', work, loggerOf(ctx));
  }

  /** The wall clock, in milliseconds. */
  now(): number {
    return this.#runtime.now();
  }

  /**
   * The lifetime to use, in seconds.
   *
   * @param configured - The middleware's `ttlSeconds`
   */
  ttlSeconds(configured: number | undefined): number {
    return configured ?? this.#store.defaultTtlSeconds ?? DEFAULT_TTL_SECONDS;
  }

  /**
   * Finds what is stored for a request.
   *
   * @param key - The response's key
   * @param headers - The request headers
   */
  async lookUp(key: string, headers: Headers): Promise<Lookup> {
    const stored = await this.#read(() => this.#store.get<unknown>(key));
    if (stored === UNAVAILABLE) {
      return { response: undefined, variants: undefined, at: key, unavailable: true };
    }
    const variants = readIndex(stored);
    if (variants === undefined) {
      return { response: readResponse(stored, this.now()), variants, at: key };
    }
    const at = await this.variantAt(key, variants, headers);
    const variant = at === undefined ? null : await this.#read(() => this.#store.get<unknown>(at));
    // Only requests for the same variant may share a run.
    if (variant === UNAVAILABLE) return { response: undefined, variants, at, unavailable: true };
    return { response: readResponse(variant, this.now()), variants, at };
  }

  /**
   * The key of the variant a request belongs to.
   *
   * @returns The key, or `undefined` when a name is not a valid header name or a value is too long
   */
  variantAt(key: string, variants: Variants, headers: Headers): Promise<string | undefined> {
    return variantKey(key, variants.generation, variants.names, headers, this.#runtime.subtle);
  }

  /** Shares a run of the handler between equal requests; see {@linkcode shareLoad}. */
  share<T>(
    key: string,
    at: string,
    work: (ticket: WriteTicket) => Promise<T>,
  ): Promise<LoadOutcome<T>> {
    const base = key === at ? undefined : `${this.#prefix}${key}`;
    return shareLoad(
      this.#identity,
      `${this.#prefix}${at}`,
      work,
      this.#waiting,
      undefined,
      false,
      base,
    );
  }

  /** Runs work with the right to write a key, which a `delete` of the key ends. */
  async withTicket<T>(key: string, work: (ticket: WriteTicket) => Promise<T>): Promise<T> {
    const prefixed = `${this.#prefix}${key}`;
    const ticket = takeTicket(this.#identity, prefixed);
    try {
      return await work(ticket);
    } finally {
      releaseTicket(this.#identity, prefixed, ticket);
    }
  }

  /**
   * Stores a response. A failure is logged and does not reach the request.
   *
   * It is not stored when it varies on too much, when its key was deleted since the request began,
   * or when another request has changed the names in force since. Inside a database transaction it is
   * stored after the commit, and no other request gets it before: it may show uncommitted rows. After a
   * rollback nobody gets it, also when the handler ended later than the transaction. A store that is no
   * `CacheService` does not know about transactions and is written at once.
   *
   * @returns Where it belongs, stored or not, for the requests waiting for it; `undefined` when no
   *   other request can be told to match
   */
  async place(placement: Placement): Promise<Placed | undefined> {
    const { transaction } = placement;
    // Also while the commit or the rollback still runs: nobody knows yet how it ends.
    const mayBeUndone = (): boolean => transaction !== undefined && transaction.committed !== true;
    if (placement.unavailable === true) {
      return mayBeUndone() || varyNames(placement.payload.vary).length !== 0
        ? undefined
        : { variants: undefined, at: placement.key };
    }
    const isCurrent = placement.ticket.current;
    const later = async (ticket: WriteTicket): Promise<void> => {
      const freshSeconds = (placement.payload.expiresAt - this.now()) / 1000;
      if (!isCurrent || freshSeconds <= 0 || mayBeUndone()) return;
      await this.#placeNow({ ...placement, freshSeconds, ticket });
    };
    if (this.#afterCommit?.(placement.key, later) === true || mayBeUndone()) return undefined;
    return await this.#placeNow(placement);
  }

  async #placeNow(placement: Placement): Promise<Placed | undefined> {
    const { key, known, payload, freshSeconds, headers, ticket } = placement;
    const own = varyNames(payload.vary, placement.localeInKey);
    // What holds while the store cannot be read: nobody else can be told to match a variant.
    let placed: Placed | undefined =
      own.length === 0 ? { variants: undefined, at: key } : undefined;
    await this.#attempt(async () => {
      const stored = await this.#read(() => this.#store.get<unknown>(key), true);
      if (stored === UNAVAILABLE) {
        if (varyNames(payload.vary).length !== 0) placed = undefined;
        return NOTHING_WRITTEN;
      }
      const index = readIndex(stored);
      const names = [...new Set([...own, ...(index?.names ?? [])])].sort();
      placed = await this.#belongs(key, names, index, headers);
      // Also when it is gone: the key was deleted, maybe by another process.
      const changed = index?.generation !== known?.generation;
      if (placed === undefined || changed || !ticket.current) return NOTHING_WRITTEN;
      const { variants, at } = placed;
      const write = async (): Promise<boolean> => {
        if (variants === undefined) {
          await this.#write(at, payload, freshSeconds);
          return true;
        }
        const now = this.now();
        const expiresAt = Math.max(
          now + (freshSeconds + INDEX_MARGIN_SECONDS) * 1000,
          index?.expiresAt ?? 0,
        );
        const renewed: VariantIndex = { variants: 1, ...variants, expiresAt };
        await Promise.all([
          this.#write(key, renewed, (expiresAt - now) / 1000),
          this.#write(at, payload, freshSeconds),
        ]);
        return true;
      };
      return (await writeLoadedValue(this.#identity, ticket, write)) ? undefined : NOTHING_WRITTEN;
    });
    return placed;
  }

  /** The place of a response that varies on `names`, or `undefined` when there is none. */
  async #belongs(
    key: string,
    names: readonly string[],
    index: VariantIndex | undefined,
    headers: Headers,
  ): Promise<Placed | undefined> {
    if (names.length === 0) return { variants: undefined, at: key };
    if (names.length > MAX_VARY_NAMES) return undefined;
    // Names only grow while an index lives, and a new name ends the variants stored without it.
    const kept = index !== undefined && index.names.length === names.length;
    const variants: Variants = kept
      ? { names: index.names, generation: index.generation }
      : { names, generation: this.#runtime.uuid() };
    const at = await this.variantAt(key, variants, headers);
    return at === undefined ? undefined : { variants, at };
  }
}

/** The application's logger as a warning function, if one is registered. */
export function loggerOf(ctx: IRequestContext): Warn | undefined {
  if (!ctx.services.has(CAPABILITIES.LOGGER)) return undefined;
  const logger = guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER));
  return (message, meta) => logger.warn(message, meta);
}
