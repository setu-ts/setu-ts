/**
 * Per-event frame routing and acknowledgement framing for a gateway route.
 *
 * Kept apart from {@linkcode WebSocketService} so both decisions are testable
 * without a socket: which handler a text frame reaches, and how a thrown value
 * becomes the `{ id, error }` reply.
 *
 * @module
 * @since 0.14.0
 */

import type { RealtimeEvent, WebSocketEventHandler } from '@setu-ts/common';
import { httpStatusHintOf, parseEventFrame } from '@setu-ts/common';
import { MASKED_ACK_ERROR, type AckErrorBody } from './reply-frames.ts';

/**
 * What a text frame means for a route whose `events` table is non-empty.
 *
 * @since 0.14.0
 */
export type GatewayFrameRoute =
  | {
      /** A named event the route handles. */
      readonly kind: 'event';
      /** The parsed envelope, including the `id` an acknowledgement answers. */
      readonly request: RealtimeEvent;
      /** The handler registered for that event. */
      readonly handler: WebSocketEventHandler;
    }
  | {
      /**
       * The frame is not an event this route holds: a non-envelope, or an
       * envelope naming an event the route does not declare. The fallback
       * `onMessage` receives it when there is one.
       */
      readonly kind: 'fallback';
      /**
       * The envelope the frame parsed to, when it named an event the route does
       * not hold. Absent for a non-envelope, which is no request at all. A
       * fallback carrying an `id` is what lets the service answer `404` when no
       * fallback handler claims it; without an `id` the frame is dropped.
       */
      readonly request?: RealtimeEvent;
    }
  | {
      /**
       * The frame claims to be an event request but is malformed — an `id`
       * outside the 1–64 printable-ASCII grammar. Dropped: routing it would
       * discard the sender's request for a reply, and answering it would echo
       * an id the protocol does not allow.
       */
      readonly kind: 'invalid';
    };

/**
 * Decides what a text frame means for a routable gateway route.
 *
 * The event lookup runs against the route's `Map`, so an event name such as
 * `toString`, `constructor` or `__proto__` is an unknown event like any other
 * rather than an inherited function.
 *
 * @param frame - The inbound text frame
 * @param events - The route's event table, copied into a `Map` at registration
 * @returns The event to dispatch, the fallback, or a malformed request
 * @example
 * ```typescript
 * const routed = routeEventFrame('{"event":"chat.send"}', events);
 * if (routed.kind === 'event') await routed.handler(conn, routed.request.data);
 * ```
 * @since 0.14.0
 */
export function routeEventFrame(
  frame: string,
  events: ReadonlyMap<string, WebSocketEventHandler>,
): GatewayFrameRoute {
  const parsed = parseEventFrame(frame);
  if (parsed.kind === 'invalid-request') return { kind: 'invalid' };
  if (parsed.kind === 'not-a-request') return { kind: 'fallback' };
  const handler = events.get(parsed.event.event);
  // `Map.get`, never an index on a record: see the module note. `has` is not
  // needed because a handler is a function, and a stored `undefined` is
  // impossible through the public options.
  return handler === undefined
    ? { kind: 'fallback', request: parsed.event }
    : { kind: 'event', request: parsed.event, handler };
}

/**
 * How one thrown value is answered on an event frame's acknowledgement.
 *
 * A value branded with a status hint — a 4xx `HttpError` from
 * `@setu-ts/exceptions` carries one — is answered with its own status and
 * title, exactly as GraphQL masking answers a caller error and `errorHandler`
 * answers a REST one. Everything else is masked as `500 Internal Server Error`:
 * the message and stack of a server fault are written for an operator and may
 * quote anything the process holds.
 *
 * @param error - The thrown value
 * @returns The status and title to disclose
 * @example
 * ```typescript
 * acknowledgementErrorFor(notFound('no such room')); // { status: 404, title: 'Not Found' }
 * acknowledgementErrorFor(new Error('db down'));     // { status: 500, title: 'Internal Server Error' }
 * ```
 * @since 0.14.0
 */
export function acknowledgementErrorFor(error: unknown): AckErrorBody {
  const hint = httpStatusHintOf(error);
  return hint === undefined ? MASKED_ACK_ERROR : { status: hint.status, title: hint.title };
}
