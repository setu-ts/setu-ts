import { httpStatusHintOf } from '@setu-ts/common';
import { UnitOfWorkUnavailableError } from '../loop/unit-of-work-unavailable.ts';

/**
 * The value-free label a log line gives a thrown value: its class name.
 * @module
 */

/**
 * Names a thrown value for a log line without carrying its content.
 *
 * The value may be application code's own (a model or middleware error), so
 * `name` is read once, inside a `try`: a getter that throws, or returns a
 * different value on a second read, cannot put anything but a string into the
 * log or escape the caller's error path.
 *
 * @param error - The thrown value
 * @returns The error's string `name`, otherwise its `typeof`
 * @internal
 */
export function errorLabel(error: unknown): string {
  try {
    // `instanceof` runs a Proxy's `getPrototypeOf` trap, so it is inside too.
    if (!(error instanceof Error)) return typeof error;
    const name: unknown = error.name;
    return typeof name === 'string' ? name : typeof name;
  } catch {
    return 'object';
  }
}

/** A `statusCode` from 400 to 599, as an error of a model provider carries. */
function ownStatusCode(value: unknown): number | undefined {
  const code = (value as { readonly statusCode?: unknown } | null | undefined)?.statusCode;
  return typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599
    ? code
    : undefined;
}

/**
 * The status code of the thrown value, or of the `lastError` of a retry error.
 * A getter that throws gives no status.
 */
function statusCodeOf(error: unknown): number | undefined {
  try {
    return (
      ownStatusCode(error) ??
      ownStatusCode((error as { readonly lastError?: unknown } | null | undefined)?.lastError)
    );
  } catch {
    return undefined;
  }
}

/**
 * The label and status hint a log line gives a thrown value.
 *
 * @param error - The thrown value
 * @returns The error's class name, with `status` from the HTTP status hint,
 *   else from a whole-number `statusCode` (400–599) on the value or its
 *   `lastError`, and `reason` only for a `UnitOfWorkUnavailableError`, whose
 *   message names no value
 * @internal
 */
export function errorLabelWithStatus(error: unknown): {
  readonly error: string;
  readonly status?: number;
  readonly reason?: string;
} {
  const status = httpStatusHintOf(error)?.status ?? statusCodeOf(error);
  const label =
    status === undefined ? { error: errorLabel(error) } : { error: errorLabel(error), status };
  try {
    return error instanceof UnitOfWorkUnavailableError
      ? { ...label, reason: error.message }
      : label;
  } catch {
    return label;
  }
}
