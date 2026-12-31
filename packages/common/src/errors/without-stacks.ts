/**
 * Drops every `stack` from a serialized error, for a log line that must not
 * carry one. Internal; not exported from the package barrel.
 *
 * @module
 */

import type { SerializedError } from './serialize-error.ts';

/**
 * Returns a copy of a serialized error without any `stack`, at every depth of
 * its cause chain and inside every aggregate member. Name, message, the safe
 * driver classifiers and the omitted-member count are kept, so a client
 * error's `warn` line still says what failed and with which `code` — without
 * the kilobytes of frames a stack costs per line.
 *
 * The input is neither mutated nor trusted to be extensible: the copy is built
 * field by field, so a frozen or shared serialization is left as it was.
 *
 * @param error - The serialized error
 * @returns The same shape with no `stack` field anywhere
 */
export function withoutStacks(error: SerializedError): SerializedError {
  return {
    name: error.name,
    message: error.message,
    ...(error.classifiers === undefined ? {} : { classifiers: error.classifiers }),
    ...(error.omittedErrorCount === undefined
      ? {}
      : { omittedErrorCount: error.omittedErrorCount }),
    ...(error.cause === undefined ? {} : { cause: withoutStacks(error.cause) }),
    ...(error.errors === undefined ? {} : { errors: error.errors.map(withoutStacks) }),
  };
}
