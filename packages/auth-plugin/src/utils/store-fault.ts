/**
 * Classifies a failure of an application-owned store or callback into the HTTP answer it takes.
 *
 * Internal: never exported from the package barrel.
 *
 * @module
 */

import { httpStatusHintOf, toBackendFault } from '@setu-ts/common';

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
 * Runs one call to an application-owned store, directory or callback and
 * classifies a failure into the HTTP answer it takes: a failure known to come
 * before anything was sent, such as a refused connection, throws
 * `BackendUnavailableError` (503); any other lost connection or timeout throws
 * `BackendOutcomeUnknownError` (504), because the call may have been applied.
 * An error that carries its own HTTP status, and one that is not recognised,
 * is rethrown as the same reference. The original error is the `cause`.
 *
 * A synchronous throw is classified like a rejection.
 *
 * @param source - The source label for the backend-fault classification
 * @param call - The call to the application's object
 * @returns What the call answered
 * @throws Whatever {@linkcode storeFault} classifies the failure into
 */
export async function callStore<T>(source: string, call: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw storeFault(error, source);
  }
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
