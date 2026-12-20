import { CAPABILITIES } from '@setu-ts/common';
import type { HandlerResult, IRequestContext, ISseService } from '@setu-ts/common';
import { Injectable } from '@setu-ts/decorator-plugin';

/** The DI token `EventsService` is registered under. */
export const EVENTS_SERVICE = 'events-service';

/**
 * How long one stream stays open, in milliseconds. Closing the stream is what
 * makes the SDK client reconnect, so the value is deliberately short.
 */
const STREAM_LIFETIME_MS = 25;

/**
 * Streams the `/events` feed and remembers what the latest reconnect resumed
 * with. The functional twin keeps this state in route-closure variables; the
 * class-based twin keeps it on the instance's fields.
 */
@Injectable({ token: EVENTS_SERVICE })
export class EventsService {
  /** Events sent since startup; each stream's event id. */
  #eventCount = 0;

  /** The `Last-Event-ID` header the most recent stream carried. */
  #resumedWith: string | null = null;

  /** The `Last-Event-ID` header the most recent stream carried. */
  get resumedWith(): string | null {
    return this.#resumedWith;
  }

  /**
   * Opens one event stream: counts the event, records the reconnect's
   * `Last-Event-ID`, sends one event, then closes the stream.
   *
   * @param ctx - The request context
   * @returns The streaming response the kernel maps to the wire
   */
  stream(ctx: IRequestContext): HandlerResult {
    this.#eventCount += 1;
    this.#resumedWith = ctx.request.headers.get('last-event-id');
    const connection = ctx.services.get<ISseService>(CAPABILITIES.SSE).open(ctx);
    connection.send({
      id: String(this.#eventCount),
      event: 'score',
      data: { eventCount: this.#eventCount },
    });
    // Closing the stream makes the client reconnect, carrying the last event id.
    setTimeout(() => connection.close(), STREAM_LIFETIME_MS);
    return connection.result;
  }
}
