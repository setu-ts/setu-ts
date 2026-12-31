/**
 * The gRPC status of an error that a handler threw.
 *
 * The framework's errors, `HttpError` and the ones that carry a status hint,
 * mean the same in an RPC as in a route: without this a `404` would reach the
 * caller as `Internal`, which it can only read as a bug.
 *
 * Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */
import { DuplicateKeyError, httpStatusHintOf } from '@setu-ts/common';

import { GRPC_CODE } from '../client/call-outcome.ts';
import type { ConnectRuntime } from '../interfaces/connect-runtime.ts';

/** The code for an HTTP status; any other status below 500 is an invalid argument. */
const CODE_BY_STATUS: ReadonlyMap<number, number> = new Map([
  [401, GRPC_CODE.Unauthenticated],
  [403, GRPC_CODE.PermissionDenied],
  [404, GRPC_CODE.NotFound],
  [408, GRPC_CODE.DeadlineExceeded],
  [409, GRPC_CODE.Aborted],
  [410, GRPC_CODE.NotFound],
  [412, GRPC_CODE.FailedPrecondition],
  [413, GRPC_CODE.ResourceExhausted],
  [428, GRPC_CODE.FailedPrecondition],
  [429, GRPC_CODE.ResourceExhausted],
  [499, GRPC_CODE.Canceled],
  [501, GRPC_CODE.Unimplemented],
  [502, GRPC_CODE.Unavailable],
  [503, GRPC_CODE.Unavailable],
  [504, GRPC_CODE.DeadlineExceeded],
]);

/** What a caller reads when the error holds no text meant for it. */
const SAFE_TEXT: ReadonlyMap<number, string> = new Map([
  [GRPC_CODE.Unimplemented, 'not implemented'],
  [GRPC_CODE.Unavailable, 'the service is unavailable'],
  [GRPC_CODE.DeadlineExceeded, 'the call took too long'],
]);

/**
 * The code for an HTTP status.
 *
 * @param status - The status
 * @returns The code, or `undefined` for a fault with no closer code than `Internal`
 * @since 0.15.0
 */
export function grpcCodeOfStatus(status: number): number | undefined {
  return (
    CODE_BY_STATUS.get(status) ??
    (status >= 400 && status < 500 ? GRPC_CODE.InvalidArgument : undefined)
  );
}

/**
 * The error a caller gets for what a handler threw. A Connect error is the
 * handler's own answer and is kept. An error with no status is kept too:
 * Connect answers `Internal` without its text.
 *
 * @param error - What was thrown
 * @param runtime - Builds the Connect error
 * @returns The error to answer with, carrying `error` as its cause when it is a new one
 * @since 0.15.0
 */
export function callerError(error: unknown, runtime: ConnectRuntime): unknown {
  try {
    if (runtime.errorCode(error) !== undefined) return error;
    const hint = httpStatusHintOf(error);
    const status = hint?.status ?? serverStatusOf(error);
    const code =
      error instanceof DuplicateKeyError
        ? GRPC_CODE.AlreadyExists
        : status === undefined
          ? undefined
          : grpcCodeOfStatus(status);
    if (code === undefined) return error;
    // A hint's detail is written for the caller. Without one the error is a
    // server fault, whose own text may hold an address or a password.
    const text = hint?.detail ?? SAFE_TEXT.get(code) ?? 'the call failed';
    return runtime.failure(code, text, error);
  } catch {
    // An error that cannot be read is answered as any unknown one.
    return error;
  }
}

/**
 * The status of an `HttpError` of 500 or more, the only one without a hint.
 * Matched by name: the class belongs to a package this one does not import.
 */
function serverStatusOf(error: unknown): number | undefined {
  if (!(error instanceof Error) || error.name !== 'HttpError') return undefined;
  const { statusCode } = error as { readonly statusCode?: unknown };
  return typeof statusCode === 'number' ? statusCode : undefined;
}
