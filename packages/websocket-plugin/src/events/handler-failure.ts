/**
 * The log line for a failure that a route declares no `onError` for.
 *
 * Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */

import type { ILogger, IRuntimeServices, IWebSocketConnection } from '@setu-ts/common';
import {
  describeError,
  fallbackErrorStatus,
  maskUrlUserinfo,
  serializeError,
} from '@setu-ts/common';
import { ConnectionNotOpenError } from '../errors/connection-not-open.ts';

/**
 * How much of an untrusted event name a log line keeps: the name is
 * attacker-chosen, and the log must not grow with it.
 */
export const MAX_LOGGED_EVENT_LENGTH = 64;

/**
 * One failure to log.
 *
 * @since 0.15.0
 */
export interface HandlerFailure {
  /** The thrown or rejected value. */
  readonly error: unknown;
  /** The connection whose callback, behaviour or acknowledgement failed. */
  readonly connection: IWebSocketConnection;
  /** The event the frame named, when the failure belongs to one. */
  readonly event?: string;
  /** Whether the adapter reported it for the socket, instead of a handler failing. */
  readonly fromSocket?: boolean;
}

/**
 * Logs a failure by the rule HTTP errors follow: `warn` without a stack for a
 * caller's mistake, `error` with it for a fault. Two kinds stay at `debug`,
 * because any client can cause them at will: a socket error, and a write to the
 * connection itself after its client left. A write to ANOTHER connection that
 * has closed is a `warn`: the caller is still there and is answered with an
 * error.
 *
 * Never throws. Of the frame the plugin adds only its event name; the error's own message
 * and stack can quote it, as they can for an HTTP error.
 *
 * @param logger - The application's logger, when one is registered
 * @param runtime - The fallback sink for warnings and errors
 * @param failure - What failed, and where
 * @since 0.15.0
 */
export function logHandlerFailure(
  logger: ILogger | undefined,
  runtime: IRuntimeServices,
  failure: HandlerFailure,
): void {
  const { error, connection, event } = failure;
  try {
    const where = {
      path: maskUrlUserinfo(connection.path),
      ...(event === undefined
        ? {}
        : { event: maskUrlUserinfo(event).slice(0, MAX_LOGGED_EVENT_LENGTH) }),
    };
    if (failure.fromSocket === true) {
      logger?.debug('websocket: socket error', { ...where, error: describeError(error) });
      return;
    }
    const notOpen = error instanceof ConnectionNotOpenError;
    if (notOpen && error.isFor(connection)) {
      logger?.debug('websocket: the client left before a handler finished', where);
      return;
    }
    const level = notOpen || fallbackErrorStatus(error) < 500 ? 'warn' : 'error';
    const { stack } = level === 'error' ? serializeError(error) : {};
    const msg = 'websocket: handler failed';
    const fields = {
      ...where,
      error: describeError(error),
      ...(stack === undefined ? {} : { stack: maskUrlUserinfo(stack) }),
    };
    if (logger !== undefined) {
      logger[level](msg, fields);
    } else {
      runtime.reportError?.({ ...fields, level, msg });
    }
  } catch {
    // A logger that throws must not break the socket's event dispatch.
  }
}
