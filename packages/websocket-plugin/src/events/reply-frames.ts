/**
 * Acknowledgement reply frames for a gateway route's event protocol.
 *
 * Internal to this plugin, and deliberately not on its barrel: a reply is the
 * server's answer to a frame that asked for one, and a public writer would let
 * an application push an unmasked error reply — the one shape whose body is
 * masked precisely so a fault's message and stack never cross the wire. The
 * service is the only caller, so only the service can answer.
 *
 * The shapes are written here rather than imported from `@setu-ts/common`
 * because `common`'s `realtime-events.ts` owns the envelope and the push
 * writer; the replies are this plugin's half of the protocol.
 *
 * @module
 * @since 0.14.0
 */

import type { IWebSocketConnection } from '@setu-ts/common';

/**
 * The status and title an error reply carries. Nothing else from the thrown
 * value is disclosed — no message, no stack.
 *
 * @since 0.14.1
 */
export interface AckErrorBody {
  /** The HTTP status the thrower's status hint names, or `500` when masked. */
  readonly status: number;
  /** The matching reason phrase, or `Internal Server Error` when masked. */
  readonly title: string;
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
 * Only the status and title cross the wire: a thrown value's message and stack
 * are written for an operator and may quote anything the server holds.
 *
 * @param conn - The connection to answer
 * @param id - The request's correlation id, echoed back verbatim
 * @param status - The HTTP status the failure maps to
 * @param title - The reason phrase to disclose
 * @throws {Error} If the connection is no longer open
 * @example
 * ```typescript
 * sendAckError(conn, '7', 404, 'Not Found');
 * // → {"id":"7","error":{"status":404,"title":"Not Found"}}
 * ```
 * @since 0.14.1
 */
export function sendAckError(
  conn: IWebSocketConnection,
  id: string,
  status: number,
  title: string,
): void {
  conn.sendJson({ id, error: { status, title } });
}
