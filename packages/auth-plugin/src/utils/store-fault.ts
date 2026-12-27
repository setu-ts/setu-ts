/**
 * Classifies a TOTP store failure into the HTTP answer it takes.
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
 * Whether `error` is an `HttpError`-shaped error carrying an integer status
 * from 400 to 599.
 *
 * @param error - The value the store threw
 * @returns `true` when its own status says how it is answered
 */
function isShapedHttpError(error: unknown): error is Error {
  if (!(error instanceof Error) || error.name !== 'HttpError') {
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
