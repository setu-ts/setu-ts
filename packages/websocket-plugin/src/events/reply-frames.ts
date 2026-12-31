/**
 * Acknowledgement reply frames for a gateway route's event protocol.
 *
 * @module
 * @since 0.14.0
 */

import type { IWebSocketConnection } from '@setu-ts/common';

/**
 * The public fields of an error acknowledgement.
 *
 * @since 0.14.1
 */
export interface AckErrorBody {
  /** The HTTP status the thrower's status hint names, or `500` when masked. */
  readonly status: number;
  /** The matching reason phrase, or `Internal Server Error` when masked. */
  readonly title: string;
  /** Caller-facing detail from a 4xx hint. */
  readonly detail?: string;
  /** JSON field details from a 4xx error. */
  readonly details?: unknown;
}

/**
 * The answer for a failure with nothing to disclose: a masked throw, or a
 * reply value that could not be serialized.
 *
 * @since 0.14.1
 */
export const MASKED_ACK_ERROR: AckErrorBody = { status: 500, title: 'Internal Server Error' };

/**
 * Sends the acknowledgement for an event frame that carried an `id`.
 *
 * @param conn - The connection to answer
 * @param id - The request's correlation id, echoed back verbatim
 * @param data - The handler's resolved value; omitted from the frame when `undefined`
 * @throws {Error} If the connection is no longer open, or the value cannot be
 *   serialized as JSON
 * @example
 * ```typescript
 * sendAck(conn, '7', { accepted: true });
 * // → {"id":"7","data":{"accepted":true}}
 * ```
 * @since 0.14.1
 */
export function sendAck(conn: IWebSocketConnection, id: string, data?: unknown): void {
  conn.sendJson({ id, ...(data === undefined ? {} : { data }) });
}

/**
 * Sends the error acknowledgement for an event frame whose handler threw, or
 * whose reply could not be delivered.
 *
 * @param conn - The connection to answer
 * @param id - The request's correlation id, echoed back verbatim
 * @param error - The fields to disclose
 * @throws {Error} If the connection is no longer open
 * @example
 * ```typescript
 * sendAckError(conn, '7', { status: 404, title: 'Not Found' });
 * // → {"id":"7","error":{"status":404,"title":"Not Found"}}
 * ```
 * @since 0.14.1
 */
export function sendAckError(conn: IWebSocketConnection, id: string, error: AckErrorBody): void {
  conn.sendJson({ id, error });
}
