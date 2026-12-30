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
import { httpStatusHintOf, maskUrlUserinfo, parseEventFrame } from '@setu-ts/common';
import { MASKED_ACK_ERROR, type AckErrorBody } from './reply-frames.ts';

/**
 * What a text frame means for a route whose `events` table is non-empty.
 *
 * @since 0.14.1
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
 * @since 0.14.1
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
 * Maps a thrown value to the fields served in an acknowledgement.
 *
 * Only a value with a 4xx status hint shows its text, because that text is
 * written for the caller. The message of any other error is for an operator
 * and never served.
 *
 * @param error - The thrown value
 * @returns The fields to serve
 */
export function acknowledgementErrorFor(error: unknown): AckErrorBody {
  const hint = httpStatusHintOf(error);
  if (hint === undefined) return MASKED_ACK_ERROR;
  const title = maskUrlUserinfo(hint.title);
  if (hint.status >= 500) return { status: hint.status, title };
  const details = serializableDetails(hint.details, error);
  return {
    status: hint.status,
    title,
    detail: maskUrlUserinfo(hint.detail),
    ...(details === undefined ? {} : { details }),
  };
}

/** Takes a JSON snapshot so error getters and formatters run only before sending. */
function serializableDetails(details: unknown, error: unknown): unknown {
  try {
    const value = details ?? (isNamedHttpError(error) ? error.details : undefined);
    const text = JSON.stringify(value);
    return text === undefined ? undefined : JSON.parse(text, maskJson);
  } catch {
    return undefined;
  }
}

/** Recognizes HttpError and subclasses that set their own error name. */
function isNamedHttpError(error: unknown): error is Error & { readonly details?: unknown } {
  if (!(error instanceof Error)) return false;
  if (error.name === 'HttpError') return true;
  let prototype: unknown = Object.getPrototypeOf(error);
  while (typeof prototype === 'object' && prototype !== null) {
    if (prototype.constructor.name === 'HttpError') return true;
    prototype = Object.getPrototypeOf(prototype);
  }
  return false;
}

function maskJson(_key: string, value: unknown): unknown {
  if (typeof value === 'string') return maskUrlUserinfo(value);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]: [string, unknown]) => [maskUrlUserinfo(key), entry]),
  );
}
