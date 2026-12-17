/**
 * The realtime event envelope, its parser, and the writer for server pushes.
 *
 * A per-event gateway route (`WebSocketHandlers.events`) is selected by the
 * `event` member of an inbound text frame:
 *
 * ```json
 * { "event": "chat.send", "data": { "text": "hi" }, "id": "7" }
 * ```
 *
 * `id` is optional. Without one the frame is fire-and-forget; with one it asks
 * for a reply, and the server answers `{ "id": "7", "data": … }` or
 * `{ "id": "7", "error": { "status": 404, "title": "Not Found" } }` — the
 * JSON-RPC rule, with the correlation id the caller chose. The reply frames
 * themselves are written by the WebSocket plugin's internal reply writers, not
 * here: a public writer for the error reply would let an application put an
 * unmasked fault on the wire.
 *
 * What lives here is what more than one side must agree on: the envelope a
 * client sends and a handler receives, the one parser over the untrusted
 * inbound text, and {@linkcode sendEvent} for a server push. One definition is
 * what keeps a client's parser and the server's writer agreeing.
 *
 * `id` is bounded to 1–64 printable ASCII characters because it is echoed back
 * verbatim; the bound is what keeps an untrusted value from being reflected at
 * any length, and printable ASCII keeps the echo free of control characters.
 * The frame as a whole is bounded by the plugin's `maxMessageBytes` — `0`
 * disables that bound — which is enforced before this parser ever runs.
 *
 * This module imports nothing at runtime, so a reader that may not carry
 * `common`'s runtime code can still import it.
 *
 * @module
 * @since 0.14.0
 */

import type { IWebSocketConnection } from './services/websocket.ts';

/**
 * The longest `id` an event frame may carry. The id is echoed back in the
 * reply, so the bound is what keeps an untrusted value from being reflected at
 * any length.
 */
const EVENT_ID_MAX_LENGTH = 64;

/**
 * One application event as it travels a socket: the envelope a client sends,
 * and the value a per-event handler is given.
 *
 * @since 0.14.0
 */
export interface RealtimeEvent {
  /** The event name the frame is addressed to. The parser requires a non-empty name. */
  readonly event: string;
  /** The event payload; any JSON value, absent when the sender omitted it. */
  readonly data?: unknown;
  /**
   * Correlation id, 1–64 printable ASCII characters. Its presence asks for a
   * reply; a frame without one is fire-and-forget.
   */
  readonly id?: string;
}

/**
 * The outcome of reading a text frame as an {@linkcode RealtimeEvent}.
 *
 * Three arms, because the routing decision has three outcomes: a named event to
 * dispatch, a frame that is not an event request at all (and therefore belongs
 * to the fallback `onMessage`), and a frame that claims to be one but is
 * malformed — an `id` outside the grammar — and must be dropped rather than
 * routed.
 *
 * @since 0.14.0
 */
export type ParsedEventFrame =
  | { readonly kind: 'event'; readonly event: RealtimeEvent }
  | { readonly kind: 'invalid-request' }
  | { readonly kind: 'not-a-request' };

/**
 * Reads a text frame as an event envelope.
 *
 * A frame is an event request when it is a JSON object with a NON-EMPTY string
 * `event` member — an empty name addresses no handler any route could hold, so
 * it is a non-request like any other shape. It is an INVALID request, not
 * merely a non-request, when such an object carries an `id` that is not 1–64
 * printable ASCII characters: the sender asked for a reply, and no reply this
 * server could build would be well-formed, so the frame is dropped rather than
 * answered or routed with the id silently discarded.
 *
 * Every other shape — invalid JSON, a JSON scalar or array, an object without a
 * usable `event` — is `not-a-request`, which is the fallback `onMessage`'s
 * business. The parser never throws: the frame is untrusted input.
 *
 * @param text - The inbound text frame
 * @returns The parsed event, a malformed request, or a non-request
 * @example
 * ```typescript
 * parseEventFrame('{"event":"chat.send","data":{"text":"hi"}}'); // kind: 'event'
 * parseEventFrame('{"event":"x","id":"a".repeat(65)}');           // kind: 'invalid-request'
 * parseEventFrame('handshake');                                  // kind: 'not-a-request'
 * ```
 * @since 0.14.0
 */
export function parseEventFrame(text: string): ParsedEventFrame {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'not-a-request' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'not-a-request' };
  }
  const candidate = value as {
    readonly event?: unknown;
    readonly data?: unknown;
    readonly id?: unknown;
  };
  const event = candidate.event;
  if (typeof event !== 'string' || event.length === 0) {
    return { kind: 'not-a-request' };
  }
  const id = candidate.id;
  if (id !== undefined && !isEventId(id)) {
    return { kind: 'invalid-request' };
  }
  return {
    kind: 'event',
    event: {
      event,
      ...('data' in candidate ? { data: candidate.data } : {}),
      ...(id === undefined ? {} : { id }),
    },
  };
}

/**
 * Whether a value is a well-formed {@linkcode RealtimeEvent.id}: a string of
 * 1–`EVENT_ID_MAX_LENGTH` printable ASCII characters.
 *
 * @param value - The candidate
 * @returns `true` when the value may be echoed back as a correlation id
 */
function isEventId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > EVENT_ID_MAX_LENGTH) return false;
  // Printable ASCII is 0x20 (space) to 0x7E (tilde); everything outside it —
  // controls, DEL, and every multi-byte character — is refused.
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Sends one server-initiated event, in the envelope shape
 * {@linkcode parseEventFrame} reads.
 *
 * @param conn - The connection to push to
 * @param event - The event name the client subscribed to
 * @param data - The payload; omitted from the frame when `undefined`
 * @throws {Error} If the connection is no longer open, or the payload cannot be
 *   serialized as JSON
 * @example
 * ```typescript
 * sendEvent(conn, 'chat.message', { from: 'alice', text: 'hi' });
 * // → {"event":"chat.message","data":{"from":"alice","text":"hi"}}
 * ```
 * @since 0.14.0
 */
export function sendEvent(conn: IWebSocketConnection, event: string, data?: unknown): void {
  conn.sendJson({ event, ...(data === undefined ? {} : { data }) });
}

/**
 * Returned by an event handler that answered the request itself — a behaviour
 * that short-circuited, for example — so the server sends no acknowledgement of
 * its own.
 *
 * Returning `undefined` cannot express this: a handler that resolves nothing is
 * still a handler that ran, and its frame's `id` still deserves a reply. The
 * marker is what tells the two apart. An application handler rarely needs it —
 * a method that resolves `undefined` is acknowledged with the bare
 * `{ id }` — but a handler that has already written its own reply and wants
 * nothing sent after it may return this marker, and no reply goes out even when
 * the frame carried an id.
 *
 * @since 0.14.0
 */
export const NO_ACKNOWLEDGEMENT: unique symbol = Symbol.for('setu.realtime.no-acknowledgement');
