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

/**
 * The label and status hint a log line gives a thrown value.
 *
 * @param error - The thrown value
 * @returns The error's class name, with `status` only when the value carries
 *   an HTTP status hint, and `reason` only for a
 *   `UnitOfWorkUnavailableError`, whose message names no value
 * @internal
 */
export function errorLabelWithStatus(error: unknown): {
  readonly error: string;
  readonly status?: number;
  readonly reason?: string;
} {
  const status = httpStatusHintOf(error)?.status;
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
