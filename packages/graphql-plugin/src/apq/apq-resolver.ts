/**
 * APQ (Automatic Persisted Queries) resolver.
 *
 * Handles the hash→document map over {@linkcode ICacheStore} with a bounded
 * in-memory LRU fallback when the cache capability is absent.
 *
 * @module
 * @since 0.3.0
 */

import { checks } from '../interfaces/option-checks.ts';
import type { GraphqlApqOptions } from '../interfaces/options.ts';
import type { ICacheStore, ILogger } from '@setu-ts/common';
import { extractPersistedQuery, persistedQueryHash } from './persisted-query.ts';

/** Error code for a missing cached document. */
const NOT_FOUND = 'PERSISTED_QUERY_NOT_FOUND';
/** Error code for a hash that does not match the query. */
const HASH_MISMATCH = 'PERSISTED_QUERY_HASH_MISMATCH';

/**
 * The `warn` written when the cache store cannot take a persisted query.
 *
 * The line is a fixed sentence: a store's own error text may quote the key it
 * was given, which carries the query's hash.
 *
 * @since 0.15.0
 */
export const APQ_WRITE_FAILED_LOG =
  'GraphQL APQ: the cache store did not accept a persisted query; the query still ran';

/**
 * The result of resolving APQ for a request.
 */
export type ApqResolveResult =
  { ok: true; query: string } | { ok: false; message: string; code: string; status: number };

/**
 * Bounded in-memory LRU using insertion-order eviction.
 *
 * When `CAPABILITIES.CACHE` is absent, this keeps APQ working gracefully
 * rather than requiring a hard dependency.
 */
class InMemoryLru {
  #map = new Map<string, string>();
  #maxEntries: number;

  constructor(maxEntries: number) {
    this.#maxEntries = maxEntries;
  }

  get(key: string): Promise<string | null> {
    const value = this.#map.get(key);
    if (value === undefined) {
      return Promise.resolve(null);
    }
    // Move to end (most recently used)
    this.#map.delete(key);
    this.#map.set(key, value);
    return Promise.resolve(value);
  }

  set(key: string, value: string): Promise<void> {
    this.#map.delete(key); // remove old entry if present
    if (this.#map.size >= this.#maxEntries) {
      // Evict oldest (first key)
      const oldest = this.#map.keys().next().value;
      if (oldest !== undefined) {
        this.#map.delete(oldest);
      }
    }
    this.#map.set(key, value);
    return Promise.resolve();
  }
}

/**
 * A refused option value as the refusal names it: a number as written, `null`
 * as `null`, and anything else by its type (`a string`, `an object`), so `'10'`
 * from an unconverted environment value does not read as a valid `10`. Nothing
 * is converted, so a null-prototype object or a throwing `toString` cannot
 * replace the refusal with another error.
 */
function describeOption(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (value === null) return 'null';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/** Unified store interface for both paths. */
interface ApqStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  setNow?(key: string, value: string, ttlSeconds?: number): Promise<void>;
}

/**
 * The surface the transports consume.
 *
 * Declared as a port rather than the concrete class so a transport depends on
 * the behaviour it uses, and a test can supply a double without casting past
 * the class's private fields.
 *
 * @since 0.3.0
 */
export interface IApqResolver {
  /**
   * Resolve APQ for a request.
   *
   * @param params - The request parameters (may carry extensions)
   * @returns The resolved query, or a refusal
   */
  resolve(params: {
    query?: string;
    extensions?: Record<string, unknown>;
  }): Promise<ApqResolveResult> | ApqResolveResult;
}

/** Reads optional APQ settings.
 * @since 0.15.0
 */
export function readApqOptions(
  options: GraphqlApqOptions | undefined,
): GraphqlApqOptions | undefined {
  options = checks.object('apq', options);
  if (options === undefined) return undefined;
  // Validate the TTL even when the in-memory fallback does not use it.
  const ttlSeconds = options.ttlSeconds;
  if (
    ttlSeconds !== undefined &&
    (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0)
  ) {
    throw new RangeError(
      `GraphQL APQ: ttlSeconds must be a finite number of seconds above 0, received ` +
        `${describeOption(ttlSeconds)}. Omit it for the 300-second default.`,
    );
  }
  // The in-memory fallback evicts only when its size reaches the bound, so a
  // `NaN` or `Infinity` bound never evicts and any client could grow it
  // without limit by sending distinct document-and-hash pairs.
  const maxEntries = options.maxEntries;
  if (maxEntries !== undefined && (!Number.isInteger(maxEntries) || (maxEntries as number) < 1)) {
    throw new RangeError(
      `GraphQL APQ: maxEntries must be a whole number of at least 1, received ` +
        `${describeOption(maxEntries)}. Omit it for the 1000-entry default.`,
    );
  }
  return {
    ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
    ...(maxEntries === undefined ? {} : { maxEntries: maxEntries as number }),
  };
}

/**
 * APQ resolver that verifies hashes before caching.
 *
 * A request that carries a query and its matching hash registers the query in
 * the store. When the store rejects the write or throws, the query still runs,
 * because the request carries it; the failure reaches `options.logger` as one
 * `warn` line per run of failures.
 *
 * @param options.logger - Receives the `warn` line when the store cannot take
 *   a persisted query. Absent, nothing is written. A logger that throws does
 *   not fail the request. (since 0.15.0)
 * @throws {RangeError} From the constructor when `options.ttlSeconds` is set
 *   and is not a finite number above 0, or `options.maxEntries` is set and is
 *   not a whole number of at least 1
 */
export class ApqResolver implements IApqResolver {
  #store: ApqStore;
  #subtle: SubtleCrypto;
  #ttlSeconds: number;
  #logger: Pick<ILogger, 'warn'> | undefined;
  /** Set by a failed write and cleared by a successful one, so a run of failures is reported once. */
  #writeFailing = false;

  constructor(
    store: ICacheStore | null,
    subtle: SubtleCrypto,
    options: {
      ttlSeconds?: number;
      maxEntries?: number;
      logger?: Pick<ILogger, 'warn'>;
    },
  ) {
    const { ttlSeconds, maxEntries } = readApqOptions(options) ?? {};
    if (store !== null) {
      this.#store = store;
    } else {
      this.#store = new InMemoryLru(maxEntries ?? 1000);
    }
    this.#subtle = subtle;
    this.#ttlSeconds = ttlSeconds ?? 300;
    this.#logger = options.logger;
  }

  /**
   * Resolve APQ for a request.
   *
   * @param params - The request parameters (may carry extensions)
   * @returns The resolved query or a refusal
   */
  async resolve(params: {
    query?: string;
    extensions?: Record<string, unknown>;
  }): Promise<ApqResolveResult> {
    const pqInfo = extractPersistedQuery(params.extensions);

    // No APQ info — pass through unchanged
    if (pqInfo === null) {
      // N3: A missing query without persisted-query extensions is a bad request,
      // not a persisted-query miss. Use a distinct error code.
      if (params.query === undefined) {
        return {
          ok: false,
          message: 'Query is required',
          code: 'BAD_REQUEST',
          status: 400,
        };
      }
      return { ok: true, query: params.query };
    }

    const { sha256Hash } = pqInfo;

    // Request carries both a query and a hash — verify
    if (params.query !== undefined && params.query.length > 0) {
      const computedHash = await persistedQueryHash(params.query, this.#subtle);
      if (computedHash !== sha256Hash) {
        return {
          ok: false,
          message: 'Persisted query hash mismatch',
          code: HASH_MISMATCH,
          status: 400,
        };
      }
      // Hash matches — persist. The request carries the query, so it runs
      // whether or not the store takes the document.
      await this.#persist(sha256Hash, params.query);
      return { ok: true, query: params.query };
    }

    // Hash-only request — lookup
    const cached = await this.#store.get(`apq:${sha256Hash}`);
    if (cached === null) {
      return {
        ok: false,
        message: 'PersistedQueryNotFound',
        code: NOT_FOUND,
        status: 400,
      };
    }
    return { ok: true, query: cached };
  }

  /**
   * Registers a verified document in the store for later hash-only requests.
   *
   * A store that rejects or throws is not allowed to fail the query: nothing
   * is rethrown. The first failure of a run is reported through the logger,
   * and a success in between re-arms the report.
   *
   * @param sha256Hash - The hash the query verified against
   * @param query - The verified query text
   */
  async #persist(sha256Hash: string, query: string): Promise<void> {
    try {
      const key = `apq:${sha256Hash}`;
      // At once also inside a database transaction: a document is no copy of database rows.
      if (this.#store.setNow !== undefined) {
        await this.#store.setNow(key, query, this.#ttlSeconds);
      } else {
        await this.#store.set(key, query, this.#ttlSeconds);
      }
    } catch {
      if (!this.#writeFailing) {
        this.#writeFailing = true;
        this.#warnWriteFailed();
      }
      return;
    }
    this.#writeFailing = false;
  }

  /** Writes the one line a run of failed writes produces, with nothing from the request in it. */
  #warnWriteFailed(): void {
    const logger = this.#logger;
    if (logger === undefined) return;
    try {
      logger.warn(APQ_WRITE_FAILED_LOG);
    } catch {
      // A logger that throws has nowhere to be reported through, and must not
      // fail a query that can run.
    }
  }
}
