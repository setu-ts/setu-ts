/**
 * Server-Sent Events (SSE) contracts — the capability interface the SsePlugin
 * implements under `CAPABILITIES.SSE`.
 *
 * The plugin provides real-time, one-way server-to-client messaging over an
 * HTTP `text/event-stream` connection built on the {@linkcode IResponse.stream}
 * primitive (Milestone 42). A handler opens a connection, the connection stays
 * open after the handler returns (the runtime pumps the stream body lazily),
 * and the connection tears itself down on client disconnect via
 * {@linkcode IRequestContext.signal}.
 *
 * @module
 * @since 0.1.0
 */

import type { HandlerResult, IRequestContext } from '../http.ts';
import type { JsonValue } from '../types.ts';

/**
 * A single SSE event payload.
 *
 * @since 0.1.0
 */
export interface SseMessage {
  /**
   * Unique event identifier — sent as `id:` field; enables `Last-Event-ID` resume.
   *
   * Must be a string without `\r`, `\n` or NUL (`\0`), else `send` and `publish` throw `TypeError`.
   */
  readonly id?: string;
  /**
   * Event type name — sent as `event:` field.
   *
   * Must be a string without `\r` or `\n`, else `send` and `publish` throw `TypeError`.
   */
  readonly event?: string;
  /**
   * Event data. A `string` is written literally (split on `\r\n`, `\r` and
   * `\n` into multiple `data:` lines); any non-string is `JSON.stringify`-ed
   * on one line (JSON escapes line breaks). `undefined` is forbidden — use
   * `{}` or omit the message instead.
   *
   * Typed {@linkcode JsonValue}, so the compiler admits exactly what the
   * encoder can write. A `bigint` makes `JSON.stringify` throw, and a function
   * or symbol value makes it silently drop the key; both are refused here
   * rather than at runtime, where `SseChannel.publish` throws for the message
   * before any delivery happens (nothing is delivered or forwarded) and
   * `ISseConnection.send` throws on an open connection.
   *
   * Three things the type cannot catch: a circular structure throws at runtime;
   * a named `interface` does not assign, because TypeScript grants implicit
   * index signatures only to object-literal types (declare the payload with a
   * `type` alias, or extend `Record<string, JsonValue | undefined>`); and
   * `NaN` / `Infinity` / `-Infinity` reach the wire as `null`, because
   * `JSON.stringify` normalizes them rather than failing.
   */
  readonly data: JsonValue;
  /**
   * Reconnection time in milliseconds — sent as `retry:` field.
   *
   * Must be a non-negative whole number of milliseconds, else `send` and
   * `publish` throw `TypeError`.
   */
  readonly retry?: number;
}

/**
 * A live SSE connection backed by a `ReadableStream`.
 *
 * The connection owns its stream lifecycle (heartbeat interval, controller,
 * abort listener) and exposes `send`, `comment`, and `close`.
 *
 * @since 0.1.0
 */
export interface ISseConnection {
  /** Unique connection ID. */
  readonly id: string;
  /** The client's `Last-Event-ID` header value, if present. */
  readonly lastEventId: string | null;
  /** Whether this connection is still open. */
  readonly isOpen: boolean;
  /**
   * The `HandlerResult` obtained from `ctx.response.stream()`. The handler
   * returns this value so the kernel maps it to the correct web response.
   */
  readonly result: HandlerResult;
  /**
   * Enqueues an encoded SSE frame for the connected client.
   *
   * Once the connection is closed, `send` does nothing — no throw, nothing
   * written; check `isOpen` before sending.
   *
   * @param msg - The message to encode and send
   * @throws {TypeError} If the message cannot be encoded (see SseMessage)
   */
  send(msg: SseMessage): void;
  /**
   * Enqueues a plain-text comment frame (`: <text>\n\n` for a single-line
   * text) — commonly used as a keep-alive heartbeat.
   *
   * The text is split into one comment line per line (one `: <piece>` line per
   * line in the text). Once the connection is closed, `comment` does nothing.
   *
   * @param text - The comment text
   */
  comment(text: string): void;
  /**
   * Closes the connection: clears the heartbeat, closes the stream controller,
   * and marks the connection as closed. Idempotent.
   */
  close(): void;
}

/**
 * A named broadcast channel within the SSE hub.
 *
 * Multiple connections may subscribe to a channel; publishing a message to the
 * channel delivers it to every open member. Closed members are silently skipped
 * during broadcast.
 *
 * @since 0.1.0
 */
export interface SseChannel {
  /** Number of currently open connections in this channel. */
  readonly size: number;
  /**
   * Adds a connection to this channel's membership.
   *
   * @param conn - The connection to add
   */
  add(conn: ISseConnection): void;
  /**
   * Removes a connection from this channel's membership.
   *
   * @param conn - The connection to remove
   */
  remove(conn: ISseConnection): void;
  /**
   * Publishes a message to every open member of this channel, skipping any
   * connection whose {@linkcode ISseConnection.isOpen} is `false`.
   *
   * @param msg - The message to broadcast
   * @throws {TypeError} If the message cannot be encoded; nothing is delivered or forwarded
   */
  publish(msg: SseMessage): void;
  /**
   * Closes the channel: every open member on this server is closed first, then
   * a close frame is published so that every other server holding members of
   * this channel closes its own members. Servers of an older version drop the
   * close frame and keep their members open.
   *
   * A browser `EventSource` connects again by itself once its stream ends, so
   * an application that does not want a client back must refuse its new
   * request.
   *
   * @since 0.15.0
   */
  close(): void;
  /**
   * The open members of this channel on this server, as a copy.
   *
   * @since 0.15.0
   */
  members(): readonly ISseConnection[];
}

/**
 * Service contract for the SSE hub — registered by the SsePlugin under
 * `CAPABILITIES.SSE`.
 *
 * @example
 * ```typescript
 * import { CAPABILITIES } from '@setu-ts/common';
 *
 * const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
 * const conn = sse.open(ctx);
 * conn.send({ data: 'hello' });
 * ```
 * @since 0.1.0
 */
export interface ISseService {
  /**
   * Opens a new SSE connection for the given request context.
   *
   * Constructs a `ReadableStream`, captures its controller, sets the SSE
   * response headers on the context's response builder, calls
   * `ctx.response.stream(rs)` to obtain the `HandlerResult`, and returns a
   * connection the handler can use to send messages after the handler returns.
   *
   * @param ctx - The current request context
   * @returns The SSE connection with its result
   */
  open(ctx: IRequestContext): ISseConnection;
  /**
   * Returns a reusable named channel handle. Membership is allocated on add
   * and reclaimed when the last member leaves. Held handles resolve members
   * by name and remain usable after reclamation.
   *
   * @param name - Channel name
   * @returns The named channel
   */
  channel(name: string): SseChannel;
  /**
   * Returns the named channel when it has members, without creating a handle
   * or membership entry. Empty channels return undefined.
   *
   * @param name - Channel name
   * @returns The channel, or `undefined` when it has no members
   * @example
   * ```typescript
   * const subscribers = sse.peek(`build:${id}`)?.size ?? 0;
   * ```
   * @since 0.4.0
   */
  peek(name: string): SseChannel | undefined;
  /** Current number of open connections. */
  readonly connectionCount: number;
  /**
   * Number of channels with members. Drops when a last member leaves and
   * becomes zero when shutdown clears the registry.
   *
   * @since 0.4.0
   */
  readonly channelCount: number;
}
