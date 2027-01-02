/**
 * Classifies session-store failures and wraps a store so that `read`, `write`
 * and `destroy` failures are classified.
 *
 * Internal: never exported from the package barrel.
 *
 * @module
 */

import type { ISessionStore } from '@setu-ts/common';
import { httpStatusHintOf, toBackendFault } from '@setu-ts/common';

/** The source label for a session-store failure. */
const STORE_SOURCE = 'session-plugin: session store';

/**
 * Keeps an error that already says how it is answered, otherwise wraps a
 * recognised backend failure and returns an unrecognised one unchanged.
 *
 * @param error - The value the store threw
 * @param source - The source label for the backend-fault classification
 * @returns The error to throw
 */
export function storeFault(error: unknown, source: string): unknown {
  if (httpStatusHintOf(error) !== undefined || isShapedHttpError(error)) {
    return error;
  }
  return toBackendFault(error, source) ?? error;
}

/**
 * Whether `error` is an `HttpError`-shaped error carrying an integer status
 * from 400 to 599.
 *
 * @param error - The value the store threw
 * @returns `true` when its own status says how it is answered
 */
function isShapedHttpError(error: unknown): error is Error {
  if (!(error instanceof Error) || !isNamedHttpError(error)) {
    return false;
  }
  const statusCode = (error as Error & { readonly statusCode?: unknown }).statusCode;
  return (
    typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 400 &&
    statusCode <= 599
  );
}

/**
 * Wraps a session store so a recognised backend failure of `read`, `write` or
 * `destroy` is thrown as a backend fault. Every other error, and every error of
 * `isHealthy` and `close`, is unchanged. Each method is called on the original
 * store.
 *
 * @param store - The store to wrap
 * @returns A store with the same optional methods and classified failures
 */
export function withStoreFaults(store: ISessionStore): ISessionStore {
  // `null` reads as left out: a store written in JavaScript may set it.
  const isHealthy = store.isHealthy ?? undefined;
  const close = store.close ?? undefined;
  return {
    async read(id) {
      try {
        return await store.read(id);
      } catch (error) {
        throw storeFault(error, STORE_SOURCE);
      }
    },
    async write(id, data, ttlMs, options) {
      try {
        await store.write(id, data, ttlMs, ...(options === undefined ? [] : [options]));
      } catch (error) {
        throw storeFault(error, STORE_SOURCE);
      }
    },
    async destroy(id) {
      try {
        return await store.destroy(id);
      } catch (error) {
        throw storeFault(error, STORE_SOURCE);
      }
    },
    ...(isHealthy === undefined ? {} : { isHealthy: () => isHealthy.call(store) }),
    ...(close === undefined ? {} : { close: () => close.call(store) }),
  };
}

/**
 * Whether `error` is named `HttpError`, or extends a class of that name and
 * renamed itself. An error that throws while it is read is not one: that must
 * not replace the store's own error.
 */
function isNamedHttpError(error: Error): boolean {
  try {
    if (error.name === 'HttpError') return true;
    let prototype: unknown = Object.getPrototypeOf(error);
    while (typeof prototype === 'object' && prototype !== null) {
      if (prototype.constructor.name === 'HttpError') return true;
      prototype = Object.getPrototypeOf(prototype);
    }
  } catch {
    // A null or throwing `constructor` or `name`.
  }
  return false;
}
