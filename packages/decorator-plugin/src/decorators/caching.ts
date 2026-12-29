/**
 * `@Cacheable(options)` and `@CacheEvict(options)` — cache read-through and
 * eviction over the SAME `getOrSet`/`delete`/`clear` an application calls by
 * hand.
 *
 * Both decorators record their options with `mutateMethod` (for
 * `DecoratorPlugin`'s binding pass and its start-time provider walk) AND
 * return a replacement method. The replacement resolves the cache token —
 * `CAPABILITIES.CACHE`, or `cache.<name>` when `cache: '<name>'` is given —
 * on the instance's binding and calls the cache service's own method, so
 * coalescing, the stale-while-revalidate envelope and the transaction rules
 * of `CacheService` (deferred writes, cancellation inside a transaction) all
 * apply unchanged.
 *
 * `@Cacheable` derives nothing: the application's `key` function builds the
 * whole key from the method's own argument tuple, so a tenant-scoped method
 * puts the tenant in its key (the cache service's keys carry no tenant
 * segment). `@CacheEvict` evicts only after the method resolves — a throwing
 * method evicts nothing because eviction follows a successful call. An
 * eviction that fails is logged and does not fail the call.
 *
 * `@Cacheable` refuses `undefined` results at compile time: the cache stores
 * have no JSON form for `undefined`, so only `null`-tolerant result types are
 * accepted; `null` reads back as a miss and re-runs. The stores' runtime
 * `TypeError` stays as the backstop for untyped code.
 *
 * Only methods returning a `Promise` can be decorated — a type error
 * otherwise. The provider is resolved on the first call through the binding
 * and cached on it.
 *
 * @module
 * @since 0.14.0
 */
import '../metadata/symbol-metadata.ts';

import type { GetOrSetOptions, ICacheService } from '@setu-ts/common';
import { CAPABILITIES, createCapabilityToken, serializeError, optionChecks } from '@setu-ts/common';

import { labelOf, rejectably, requireBinding } from '../metadata/method-binding.ts';
import type {
  CacheableMethodDecorator,
  CacheEvictMethodDecorator,
} from '../metadata/method-binding.ts';
import { defer } from '../metadata/pending.ts';
import { requireDecoratorMetadata } from '../metadata/symbol-metadata.ts';

const checks = optionChecks('decorator-plugin');

/**
 * Options for {@linkcode Cacheable}. The type parameter is the decorated
 * method's argument tuple: the key function must declare exactly those
 * parameters, in that order, because the replacement passes the method's
 * arguments straight through.
 *
 * @since 0.14.1
 */
export interface CacheableOptions<A extends unknown[]> {
  /**
   * Builds the cache key from the method's arguments. Required, and never
   * derived: declare the parameters to mirror the decorated method's — the
   * replacement passes the method's arguments in order — so two calls that
   * must not share a value cannot collide silently. The compiler refuses a
   * missing required parameter, but not a missing optional, defaulted or rest
   * one. An empty string or a
   * non-string result throws `TypeError` (as a rejection) before the method
   * runs.
   */
  readonly key: (...args: A) => string;
  /** TTL of the produced value in seconds; omitted keeps the service default. */
  readonly ttlSeconds?: number;
  /**
   * Length of the stale-while-revalidate window in seconds. A stale hit
   * returns the old value while ONE background refresh runs.
   */
  readonly staleSeconds?: number;
  /**
   * A named cache instance: the replacement resolves `cache.<name>` instead
   * of the bare `CAPABILITIES.CACHE` token. The instance is the one
   * `CachePlugin({ name })` registered.
   */
  readonly cache?: string;
}

/**
 * Options for {@linkcode CacheEvict}, by key or for the whole instance —
 * exactly one arm. Both set (or neither) is refused at start, with the class
 * and method named.
 *
 * @since 0.14.1
 */
export interface CacheEvictByKeyOptions<A extends unknown[]> {
  /**
   * Builds the key to delete from the method's arguments, the same way
   * {@linkcode CacheableOptions.key} does. Declare every parameter of the
   * decorated method, in order, used or not: the compiler refuses a missing
   * required parameter, but not a missing optional, defaulted or rest one.
   */
  readonly key: (...args: A) => string;
  /** Never set on this arm: a declaration names `key` or `allEntries`, not both. */
  readonly allEntries?: never;
  /**
   * A named cache instance: the replacement resolves `cache.<name>` instead
   * of the bare `CAPABILITIES.CACHE` token.
   */
  readonly cache?: string;
}

/**
 * The whole-instance arm of {@linkcode CacheEvictOptions}: calls the cache
 * instance's `clear()`. The memory store empties its own entries and the Redis
 * store deletes only its prefixed keys, but a `store: 'custom'` cache clears the
 * whole wrapped store.
 *
 * @since 0.14.1
 */
export interface CacheEvictAllEntriesOptions {
  /** The literal `true`: clear the whole cache instance instead of one key. */
  readonly allEntries: true;
  /** Never set on this arm: a declaration names `key` or `allEntries`, not both. */
  readonly key?: never;
  /**
   * A named cache instance: the replacement resolves `cache.<name>` instead
   * of the bare `CAPABILITIES.CACHE` token.
   */
  readonly cache?: string;
}

/**
 * Options for {@linkcode CacheEvict}: the by-key arm or the whole-instance
 * arm, never both.
 *
 * @since 0.14.1
 */
export type CacheEvictOptions<A extends unknown[]> =
  CacheEvictByKeyOptions<A> | CacheEvictAllEntriesOptions;

/**
 * Validates a decorator key function's result before the cache is touched:
 * the key must be a non-empty string, because an empty key would alias every
 * no-argument call onto one entry and a non-string would be stored as a
 * foreign shape.
 *
 * @param key - The application's key function
 * @param args - The decorated method's arguments, passed back in order
 * @param decorator - The decorator's name, for the error
 * @returns The validated key
 * @throws {TypeError} When the key function returns `''` or a non-string
 * @throws The key function's own error, propagated as it is
 */
function cacheKeyOf<A extends unknown[]>(
  key: (...args: A) => string,
  args: A,
  decorator: string,
): string {
  const derived = key(...args);
  if (typeof derived !== 'string' || derived === '') {
    throw new TypeError(
      `${decorator}'s key function must return a non-empty string; it returned ` +
        `${typeof derived === 'string' ? "'' (the empty string)" : `a ${typeof derived}`}. ` +
        "The cache key is never derived — build it from the method's arguments.",
    );
  }
  return derived;
}

/**
 * Declares that a method's result is read through the cache: the first call
 * runs the method and stores its value; a later call with the same key is
 * served from the cache without running it. Everything else is `getOrSet`'s:
 * per-process coalescing, the stale-while-revalidate envelope, the
 * transaction rules (a loader inside a transaction caches only after commit),
 * and `null` results, which read back as a miss so the method runs again
 * (with a stale window they are never stored). An `undefined` result is
 * refused at COMPILE time, because it has no JSON form. In untyped code it is
 * returned without being stored, so the method runs again at the next call.
 * If the cache store is unavailable during the read, the method still runs and its result is
 * returned without caching. Set `whenUnavailable: 'refuse'` on the cache plugin to propagate
 * the read error.
 *
 * @typeParam A - The decorated method's argument tuple, mirrored by `key`
 * @param options - The key function, the TTL and stale window, and the named
 *   cache
 * @returns A standard method decorator; the method must return a `Promise`
 *   whose resolved type excludes `undefined`
 * @throws {Error} At start, when the cache token has no provider or its
 *   provider has no `getOrSet` function — a plain `ICacheStore` is refused
 *   with the custom-store way out; also when `@Cacheable` is applied twice
 *   to one method
 * @throws {TypeError} Per call, as a REJECTION, when the key function returns
 *   `''` or a non-string — before the method runs
 * @throws {DecoratedMethodUnboundError} As a rejection, when the method is
 *   called on an instance `DecoratorPlugin` never built
 * @example
 * ```typescript
 * import { CAPABILITIES } from '@setu-ts/common';
 * import type { IDatabaseService } from '@setu-ts/database-plugin';
 * import { Cacheable, Inject, Injectable } from '@setu-ts/decorator-plugin';
 *
 * interface Report {
 *   readonly id: string;
 * }
 *
 * @Injectable()
 * @Inject(CAPABILITIES.DATABASE)
 * class ReportService {
 *   constructor(readonly db: IDatabaseService) {}
 *
 *   @Cacheable({ key: (id: string) => `report:${id}`, ttlSeconds: 60 })
 *   async read(id: string): Promise<Report | null> {
 *     return this.db.getRepository<Report>('Report').findById(id);
 *   }
 * }
 * ```
 * @since 0.14.1
 */
export function Cacheable<A extends unknown[]>(
  options: CacheableOptions<A>,
): CacheableMethodDecorator<A> {
  checks.required.object('options', options);
  checks.text('cache', options.cache);
  const token =
    options.cache === undefined
      ? CAPABILITIES.CACHE
      : createCapabilityToken(`cache.${options.cache}`);
  const hasTtl = options.ttlSeconds !== undefined;
  const hasStale = options.staleSeconds !== undefined;
  const getOrSetOptions: GetOrSetOptions | undefined =
    hasTtl || hasStale
      ? {
          ...(hasTtl ? { ttlSeconds: options.ttlSeconds } : {}),
          ...(hasStale ? { staleSeconds: options.staleSeconds } : {}),
        }
      : undefined;
  return <This, R extends (undefined extends R ? never : unknown)>(
    original: (this: This, ...args: A) => Promise<R>,
    context: ClassMethodDecoratorContext<This, (this: This, ...args: A) => Promise<R>>,
  ): ((this: This, ...args: A) => Promise<R>) => {
    const handler = String(context.name);
    defer(requireDecoratorMetadata(context), (store, target) => {
      store.mutateMethod(target, handler, (meta) => {
        meta.cacheable = [...(meta.cacheable ?? []), options];
      });
    });
    return function (this: This, ...args: A): Promise<R> {
      // Every refusal is a rejected promise, never a synchronous throw —
      // the checks run inside the promise chain.
      return rejectably((): Promise<R> => {
        const binding = requireBinding(this, handler);
        const key = cacheKeyOf(options.key, args, '@Cacheable');
        const cache = binding.capability(token) as ICacheService;
        return cache.getOrSet(key, (): Promise<R> => original.apply(this, args), getOrSetOptions);
      });
    };
  };
}

/**
 * Declares that a successful method call evicts: after the method's promise
 * resolves, the replacement deletes one key (`key`) or clears the whole cache
 * instance (`allEntries: true`), then returns the method's result. A throwing
 * method evicts nothing — an eviction on failure would drop an entry the
 * failed call never changed. An eviction that fails is logged as one `warn`
 * and does not fail the call, whose work is already done. Inside an open
 * transaction, `CacheService` queues a follow-up delete after the transaction
 * settles, whatever its outcome.
 *
 * @typeParam A - The decorated method's argument tuple, mirrored by `key`
 * @param options - The key arm or the whole-instance arm, never both
 * @returns A standard method decorator; the method must return a `Promise`
 * @throws {Error} At start, when `key` and `allEntries` are both set or both
 *   omitted, when the cache token has no provider, or when its provider lacks
 *   `delete`/`clear`; also when `@CacheEvict` is applied twice to one method
 * @throws {TypeError} As a rejection after a successful call, when the key
 *   function returns `''` or a non-string; or before the method runs, when the
 *   declaration carries both arms or neither, or a `key` that is not a
 *   function, on a bound instance the start walk never saw (JavaScript
 *   callers, where the option type cannot refuse it)
 * @throws {DecoratedMethodUnboundError} As a rejection, when the method is
 *   called on an instance `DecoratorPlugin` never built
 * @example
 * ```typescript
 * import { CAPABILITIES } from '@setu-ts/common';
 * import type { IDatabaseService } from '@setu-ts/database-plugin';
 * import { CacheEvict, Inject, Injectable } from '@setu-ts/decorator-plugin';
 *
 * interface Report {
 *   readonly id: string;
 * }
 *
 * @Injectable()
 * @Inject(CAPABILITIES.DATABASE)
 * class ReportService {
 *   constructor(readonly db: IDatabaseService) {}
 *
 *   @CacheEvict({ key: (id: string, _next: Report) => `report:${id}` })
 *   async rewrite(id: string, next: Report): Promise<Report> {
 *     return this.db.getRepository<Report>('Report').update(id, next);
 *   }
 * }
 * ```
 * @since 0.14.1
 */
export function CacheEvict<A extends unknown[]>(
  options: CacheEvictOptions<A>,
): CacheEvictMethodDecorator<A> {
  checks.required.object('options', options);
  checks.text('cache', options.cache);
  checks.boolean('allEntries', options.allEntries);
  const token =
    options.cache === undefined
      ? CAPABILITIES.CACHE
      : createCapabilityToken(`cache.${options.cache}`);
  const allEntries = 'allEntries' in options && options.allEntries === true;
  const keyFn = 'key' in options ? options.key : undefined;
  return <This, R>(
    original: (this: This, ...args: A) => Promise<R>,
    context: ClassMethodDecoratorContext<This, (this: This, ...args: A) => Promise<R>>,
  ): ((this: This, ...args: A) => Promise<R>) => {
    const handler = String(context.name);
    defer(requireDecoratorMetadata(context), (store, target) => {
      store.mutateMethod(target, handler, (meta) => {
        meta.cacheEvict = [...(meta.cacheEvict ?? []), options];
      });
    });
    return function (this: This, ...args: A): Promise<R> {
      // The binding, capability and key refusals are all rejections.
      return (async (): Promise<R> => {
        const binding = requireBinding(this, handler);
        if (keyFn !== undefined && typeof keyFn !== 'function') {
          // JavaScript only, and only on a bound instance the start walk never
          // saw — an unbound call rejects earlier with
          // DecoratedMethodUnboundError: a non-function key would let the
          // method run and then fail to build the key, leaving the stale
          // entry, so this refusal fires BEFORE the method body runs.
          throw new TypeError(
            `@CacheEvict on ${labelOf(this)}.${handler} declares a 'key' that is not a function.`,
          );
        }
        if (allEntries === (keyFn !== undefined)) {
          // The start-time walk refuses a @CacheEvict declared with both or
          // neither of `key` and `allEntries`; this guard applies the same
          // rule to a bound instance the start walk never saw — NOT to a call
          // with no plugin, which rejects earlier with
          // DecoratedMethodUnboundError — and it fires BEFORE the method body
          // runs.
          throw new TypeError(
            `@CacheEvict on ${labelOf(this)}.${handler} was declared with ` +
              `${allEntries ? "both 'key' and 'allEntries'" : "neither 'key' nor 'allEntries'"}; ` +
              'declare exactly one.',
          );
        }
        const value: R = await original.apply(this, args);
        const cache = binding.capability(token) as ICacheService;
        const cacheKey = keyFn === undefined ? undefined : cacheKeyOf(keyFn, args, '@CacheEvict');
        try {
          await (cacheKey === undefined ? cache.clear() : cache.delete(cacheKey));
        } catch (error) {
          // The method's work is done: rejecting would make the caller repeat
          // it. The key may hold personal data and the error may quote it, so
          // neither is logged.
          try {
            const { name, classifiers } = serializeError(error);
            binding.owner
              .logger?.()
              ?.warn('A cache eviction failed; an old entry may be served until it expires', {
                class: labelOf(this),
                method: handler,
                error: name,
                ...(classifiers?.code === undefined ? {} : { code: classifiers.code }),
              });
          } catch {
            // A logger that throws must not fail the call either.
          }
        }
        return value;
      })();
    };
  };
}
