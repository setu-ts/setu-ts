/**
 * Which failures of an RPC handler are the caller's.
 *
 * Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */

import { GRPC_CODE } from '../client/call-outcome.ts';

/** The names of the status codes, by number. */
const CODE_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(GRPC_CODE).map(([name, code]) => [code, name]),
);

/** The codes that map to an HTTP status below 500: the caller's to correct. */
const CALLER_CODES: ReadonlySet<number | undefined> = new Set([
  GRPC_CODE.Canceled,
  GRPC_CODE.InvalidArgument,
  GRPC_CODE.NotFound,
  GRPC_CODE.AlreadyExists,
  GRPC_CODE.PermissionDenied,
  GRPC_CODE.Unauthenticated,
  GRPC_CODE.ResourceExhausted,
  GRPC_CODE.FailedPrecondition,
  GRPC_CODE.Aborted,
  GRPC_CODE.OutOfRange,
]);

/** The codes Connect gives an error that a cancelled call ends with. */
const CANCELLATION_CODES: ReadonlySet<number | undefined> = new Set([
  GRPC_CODE.Canceled,
  GRPC_CODE.DeadlineExceeded,
]);

/** `code` of the platform's own abort errors: the web's number and Node's name. */
const PLATFORM_ABORT_CODES: ReadonlySet<unknown> = new Set([20, 'ABORT_ERR']);

/** How many causes are read; a chain this long is no error anybody wrote. */
const MAX_CAUSES = 100;

/**
 * The name of a gRPC status code.
 *
 * @param code - The number
 * @returns Its name, or `undefined` for a number that names no code
 * @since 0.15.0
 */
export function grpcCodeName(code: number | undefined): string | undefined {
  return code === undefined ? undefined : CODE_NAMES.get(code);
}

/**
 * Whether a handler's failure is the caller's rather than the server's: the
 * handler answered with a code that maps below 500, or the client ended the
 * call and the error is that cancellation itself. A different failure after
 * the client left, such as a `TypeError`, stays the server's.
 *
 * @param error - What the handler threw
 * @param signal - The call's own signal, when the handler was given one
 * @param codeOf - Reads the code of a Connect error, `undefined` for any other value
 * @returns `true` when the failure belongs at `warn`
 * @since 0.15.0
 */
export function isCallerFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  codeOf: (error: unknown) => number | undefined,
): boolean {
  try {
    if (CALLER_CODES.has(codeOf(error))) return true;
    if (signal?.aborted !== true) return false;
    const reason: unknown = signal.reason;
    let current = error;
    for (let depth = 0; depth < MAX_CAUSES && current !== undefined; depth++) {
      if (current === reason || CANCELLATION_CODES.has(codeOf(current))) return true;
      if (typeof current !== 'object' || current === null) return false;
      const { name, message, code, cause } = current as {
        name?: unknown;
        message?: unknown;
        code?: unknown;
        cause?: unknown;
      };
      if (name === 'AbortError' && (message === String(reason) || PLATFORM_ABORT_CODES.has(code))) {
        return true;
      }
      current = cause;
    }
  } catch {
    // An error that cannot be read, such as a throwing getter, is nobody's
    // refusal: it is logged as a fault rather than not at all.
  }
  return false;
}
