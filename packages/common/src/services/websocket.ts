/**
 * WebSocket contracts — the capability interface the WebSocketPlugin
 * implements under `CAPABILITIES.WEBSOCKET`, plus the upgrade seam the HTTP
 * adapters in `@setu-ts/runtime` implement.
 *
 * The plugin provides full-duplex, bidirectional messaging, completing the
 * real-time story that Server-Sent Events (Milestone 43) covers one-way.
 *
 * **Why the upgrade does not ride the normal request pipeline.** A WebSocket
 * handshake needs the *native* `Request` and answers with a 101 that carries a
 * socket. {@linkcode IRequest} deliberately carries no native request, and the
 * runtime's shared request mapping pre-reads the body — which *disturbs* it and
 * makes `Deno.upgradeWebSocket` fail outright. The handshake is therefore
 * intercepted inside the HTTP adapter, the one component holding the native
 * request and owning the runtime's serve loop (AI_GUIDELINES §4.3), reached
 * through {@linkcode IHttpAdapter.setUpgradeRouter}.
 *
 * @module
 * @since 0.2.0
 */

import type { IPrincipal } from './auth.ts';

/**
 * Lifecycle state of a WebSocket, normalized across runtimes to names rather
 * than the numeric codes the web API uses.
 *
 * @since 0.2.0
 */
export type WebSocketReadyState = 'connecting' | 'open' | 'closing' | 'closed';

/**
 * Payload of a WebSocket close, normalized across runtimes.
 *
 * @since 0.2.0
 */
export interface WebSocketCloseEvent {
  /** The RFC 6455 close code (e.g. `1000` normal, `1001` going away). */
  readonly code: number;
  /** The close reason; an empty string when the peer supplied none. */
  readonly reason: string;
}

/**
 * The runtime-native socket, normalized to the two operations the framework
 * needs. Implemented by each HTTP adapter's upgrader over its platform socket
 * (`Deno.upgradeWebSocket`'s `WebSocket`, a `ws` socket on Node, Bun's
 * `ServerWebSocket`, the server half of a Workers `WebSocketPair`).
 *
 * @since 0.2.0
 */
export interface IWebSocketTransport {
  /** Current lifecycle state of the underlying socket. */
  readonly readyState: WebSocketReadyState;
  /**
   * Bytes accepted by send and still waiting to be written.
   * @since 0.15.0
   */
  readonly bufferedAmount?: number;
  /**
   * Sends a frame to the peer. A `string` is sent as a text frame, a
   * `Uint8Array` as a binary frame.
   *
   * @param data - The frame payload
   */
  send(data: string | Uint8Array): void;
  /**
   * Sends a protocol ping when supported.
   * @since 0.15.0
   */
  ping?(): void;
  /**
   * Closes the socket.
   *
   * @param code - RFC 6455 close code (defaults to `1000`)
   * @param reason - Human-readable close reason
   */
  close(code?: number, reason?: string): void;
}

/**
 * The callbacks an HTTP adapter drives once it has completed a handshake. The
 * WebSocket plugin builds one sink per accepted upgrade and hands it to the
 * adapter inside the accept decision; the adapter binds its native socket
 * events to these methods.
 *
 * This is the inversion that keeps runtime differences out of the plugin: the
 * adapter knows how to listen, the sink knows what to do.
 *
 * @since 0.2.0
 */
export interface WebSocketEventSink {
  /**
   * Maximum inbound message bytes. Node enforces this while reading through `ws`.
   * `0` means unlimited; absent leaves the transport's default in place.
   * @since 0.13.0
   */
  readonly maxMessageBytes?: number;
  /**
   * Idle timeout in milliseconds for a runtime that manages protocol pings.
   * @since 0.15.0
   */
  readonly idleTimeoutMs?: number;
  /**
   * Records a received protocol pong.
   * @since 0.15.0
   */
  onPong?(): void;
  /**
   * Called once, when the socket is live and writable.
   *
   * @param transport - The normalized socket
   */
  onOpen(transport: IWebSocketTransport): void;
  /**
   * Called for every inbound frame.
   *
   * @param data - Text frames arrive as `string`, binary frames as `Uint8Array`
   */
  onMessage(data: string | Uint8Array): void;
  /**
   * Called once, when the socket closes for any reason.
   *
   * @param event - The close code and reason
   */
  onClose(event: WebSocketCloseEvent): void;
  /**
   * Called when the socket reports a transport-level error. A socket that
   * errors is also expected to close, so implementations must tolerate
   * {@linkcode WebSocketEventSink.onClose} arriving afterwards.
   *
   * @param error - The normalized error
   */
  onError(error: Error): void;
}

/**
 * What an HTTP adapter should do with an inbound upgrade request, as decided
 * by the {@linkcode WebSocketUpgradeRouter}.
 *
 * Discriminated on `accept`, so an adapter narrows with a single check.
 *
 * @since 0.2.0
 */
export type WebSocketUpgradeDecision =
  | {
      /** Complete the handshake. */
      readonly accept: true;
      /** The sink the adapter binds its native socket events into. */
      readonly sink: WebSocketEventSink;
      /**
       * The negotiated subprotocol to echo back, when one was selected. Omit to
       * echo none — never echo a protocol the client did not request.
       */
      readonly protocol?: string;
    }
  | {
      /** Refuse the handshake. */
      readonly accept: false;
      /** The HTTP status to answer with (e.g. `503` at capacity, `400` on a bad subprotocol). */
      readonly status: number;
    };

/**
 * Consulted by an HTTP adapter for every inbound WebSocket upgrade request.
 *
 * After M70a, the upgrade router is called through the kernel middleware
 * pipeline (via {@linkcode UPGRADE_INTENT}), not before it. Returning `null`
 * means "this is not a WebSocket route" and the adapter falls through to
 * normal HTTP handling, so registering a router never changes the behavior
 * of non-WebSocket traffic.
 *
 * @param request - The native, undisturbed upgrade request
 * @returns The decision, or `null` to fall through to the HTTP pipeline
 * @since 0.2.0
 */
export type WebSocketUpgradeRouter = (request: Request) => Promise<WebSocketUpgradeDecision | null>;

/**
 * A live WebSocket connection, as seen by application code.
 *
 * @since 0.2.0
 */
export interface IWebSocketConnection {
  /** Unique connection ID (from `runtime.uuid()`). */
  readonly id: string;
  /** The path this connection was opened on. */
  readonly path: string;
  /** Current lifecycle state. */
  readonly readyState: WebSocketReadyState;
  /**
   * Bytes accepted by send and still waiting to be written.
   * @since 0.15.0
   */
  readonly bufferedAmount?: number;
  /** Whether the connection is still writable. */
  readonly isOpen: boolean;
  /**
   * Per-connection application state, the socket-lifetime analogue of
   * {@linkcode IRequestContext.state}. Use it to attach an authenticated user
   * id, a tenant, or any value later handlers and broadcasts need.
   */
  readonly data: Map<string, unknown>;
  /**
   * Sends a frame to this peer.
   *
   * @param data - Text as `string`, binary as `Uint8Array`
   * @throws {Error} If the connection is no longer open
   */
  send(data: string | Uint8Array): void;
  /**
   * Serializes a value to JSON and sends it as a text frame.
   *
   * @typeParam T - The payload type
   * @param payload - The value to serialize
   * @throws {Error} If the connection is no longer open
   * @throws {TypeError} If JSON serialization produces no text
   */
  sendJson<T>(payload: T): void;
  /**
   * Closes the connection. Idempotent.
   *
   * @param code - RFC 6455 close code (defaults to `1000`)
   * @param reason - Human-readable close reason
   */
  close(code?: number, reason?: string): void;
}

/**
 * Options for a room broadcast.
 *
 * @since 0.2.0
 */
export interface RoomBroadcastOptions {
  /** A member to skip — typically the sender, so it does not echo to itself. */
  readonly except?: IWebSocketConnection;
}

/**
 * A named broadcast group of connections — the bidirectional analogue of the
 * SSE plugin's channels.
 *
 * Connections are removed automatically when they close, so a room never
 * broadcasts to a dead peer.
 *
 * @since 0.2.0
 */
export interface WebSocketRoom {
  /** The room name. */
  readonly name: string;
  /** Number of currently open members. */
  readonly size: number;
  /**
   * Adds an open connection to this room. Closed connections are ignored.
   *
   * @param conn - The connection to add
   */
  add(conn: IWebSocketConnection): void;
  /**
   * Removes a connection from this room.
   *
   * @param conn - The connection to remove
   */
  remove(conn: IWebSocketConnection): void;
  /**
   * Sends a frame to every open member, skipping any closed member and any
   * member named by `options.except`.
   *
   * @param data - Text as `string`, binary as `Uint8Array`
   * @param options - Broadcast options
   */
  broadcast(data: string | Uint8Array, options?: RoomBroadcastOptions): void;
  /**
   * Serializes a value to JSON once and broadcasts it as a text frame.
   *
   * @typeParam T - The payload type
   * @param payload - The value to serialize
   * @param options - Broadcast options
   * @throws {TypeError} If JSON serialization produces no text
   */
  broadcastJson<T>(payload: T, options?: RoomBroadcastOptions): void;
  /**
   * Closes the room's local members and those on replicas connected by the backplane.
   *
   * @param code - WebSocket close code
   * @param reason - WebSocket close reason
   * @since 0.15.0
   */
  close(code?: number, reason?: string): void;
  /**
   * Returns a snapshot of the open members on this server.
   *
   * @since 0.15.0
   */
  members(): readonly IWebSocketConnection[];
}

/**
 * Details of the upgrade request that opened a connection, handed to
 * {@linkcode WebSocketHandlers.onOpen}.
 *
 * Because WebSocket routes match on exact path, variable data travels in the
 * query string and is exposed through {@linkcode WebSocketConnectionContext.query}.
 *
 * @since 0.2.0
 */
export interface WebSocketConnectionContext {
  /** The full upgrade request URL. */
  readonly url: string;
  /** The URL path component (no query string). */
  readonly path: string;
  /** Query string parameters. */
  readonly query: Readonly<Record<string, string>>;
  /** The upgrade request headers — read these to authenticate the peer. */
  readonly headers: Headers;
  /** The negotiated subprotocol, when one was selected. */
  readonly protocol?: string;
  /**
   * The authenticated principal, when one authenticated the upgrade. Populated
   * by threading `ctx.request.user` through
   * {@linkcode IWebSocketService.routeUpgrade}; omitted when the upgrade was
   * not authenticated. Read this in `onOpen` to identify the peer rather than
   * re-deriving it from the headers.
   *
   * @since 0.3.0
   */
  readonly user?: IPrincipal;
}

/**
 * The result of a route-scoped WebSocket upgrade guard.
 *
 * Return `true` to accept the upgrade. Return the refusal object to reject it
 * before the handshake with the supplied HTTP status, which the client sees
 * as the upgrade response.
 *
 * @since 0.3.0
 */
export type WebSocketGuardDecision =
  | true
  | {
      /** The HTTP status to answer with when refusing the upgrade. */
      readonly status: number;
    };

/**
 * A route-scoped predicate evaluated before a WebSocket handshake is accepted.
 *
 * Guards receive the complete upgrade context, including the principal when
 * middleware authenticated it. A route evaluates its guards in declared order;
 * the first refusal prevents the handshake.
 *
 * @since 0.3.0
 */
export type WebSocketUpgradeGuard = (
  context: WebSocketConnectionContext,
) => WebSocketGuardDecision | Promise<WebSocketGuardDecision>;

/**
 * One named-event handler of a routable gateway route.
 *
 * It is invoked for a text frame whose `event` member names it, with the
 * frame's `data` member — `undefined` when the sender omitted it. The resolved
 * value is sent back as the acknowledgement when the frame carried an `id`; a
 * throw is answered as `{ id, error: { status, title } }`, masked unless the
 * thrown value carries a status hint.
 *
 * Returning {@linkcode NO_ACKNOWLEDGEMENT} tells the server the handler
 * answered the request itself — a short-circuiting behaviour did the replying,
 * or the handler wrote its own reply — so NO acknowledgement is sent for the
 * frame, even though it carried an id. An application handler that resolves
 * `undefined` without the marker still gets the bare `{ id }` reply.
 *
 * @since 0.14.0
 */
export type WebSocketEventHandler = (
  conn: IWebSocketConnection,
  data: unknown,
) => unknown | Promise<unknown>;

/**
 * The lifecycle callbacks an application supplies per WebSocket route.
 *
 * Every callback may be async; a rejected promise is routed to
 * {@linkcode WebSocketHandlers.onError} rather than becoming an unhandled
 * rejection. Without that callback the plugin logs the failure.
 *
 * @since 0.2.0
 */
export interface WebSocketHandlers {
  /**
   * Called once per connection, after the handshake completes.
   *
   * @param conn - The new connection
   * @param context - Details of the upgrade request
   */
  onOpen?(conn: IWebSocketConnection, context: WebSocketConnectionContext): void | Promise<void>;
  /**
   * Fallback for binary and unmatched text frames after heartbeat and size checks.
   *
   * With no {@linkcode WebSocketHandlers.events} table this is every frame, as
   * before. With one, it receives exactly:
   *
   * - each binary frame (its bytes are the application's own protocol, never
   *   an envelope);
   * - each text frame that is not an event envelope;
   * - each envelope naming an event the table does not hold.
   *
   * Omitting it on a routable route drops what would have reached it, and
   * answers what asked for an answer — through the plugin-level ingress
   * behaviours, exactly as a known event dispatches, so a throttle or auth
   * behaviour sees unknown-event probes too:
   *
   * - a non-envelope or an envelope WITHOUT an `id` is dropped with one
   *   `debug` log — no behaviour chain runs for it, because nothing is
   *   replied, so nothing leaks;
   * - an envelope WITH a valid `id` runs the plugin-level behaviour chain,
   *   which answers `{ id, error: { status: 404, title: 'Not Found' } }` and
   *   logs once at `debug` — the caller asked for a reply, and "nothing
   *   handles this" is one. At most one reply goes out per id: a behaviour
   *   that answers without `next()` short-circuits the 404 (the same silence
   *   a known event's short-circuit gets), and one that throws after
   *   `next()` earns the masked error reply (or the status its error hints)
   *   instead of a 404 followed by another reply. The chain here is the plugin-level one — a decorator
   *   gateway's own ingress behaviours are bound to its handlers, so they see
   *   no unknown-event frames;
   * - a binary frame is dropped with one `debug` log.
   *
   * An envelope whose `id` is outside the 1–64 printable-ASCII grammar is
   * dropped either way — with `onMessage` or without — never routed and never
   * answered.
   *
   * @param conn - The connection that received the frame
   * @param data - Text as `string`, binary as `Uint8Array`
   */
  onMessage?(conn: IWebSocketConnection, data: string | Uint8Array): void | Promise<void>;
  /**
   * Named event handlers, selected by the `event` member of an inbound
   * `{ event, data, id? }` text frame.
   *
   * The table is copied into a `Map` at registration, so an event name is
   * matched only against the names that were declared: a name that happens to
   * spell an inherited member — `toString`, `constructor`, `__proto__` — is an
   * ordinary event name when declared, and an unknown event when not. No
   * lookup ever consults a prototype. Declare such a name with a COMPUTED key
   * — `{ ['__proto__']: handler }` — or build the record with
   * `Object.fromEntries(map)` from a `Map`: a bare `{ __proto__: handler }` key in an
   * object literal writes the prototype instead of the property, registering
   * nothing. An empty name is refused at registration for the same reachability
   * reason: the parser refuses an empty `event` member, so no frame could
   * address it.
   *
   * A frame's `id` (1–64 printable ASCII characters) asks for a reply — the
   * handler's resolved value as `{ id, data }`, or `{ id, error: { status,
   * title } }` when it throws. No `id` means no reply, ever; the server keeps no
   * acknowledgement state.
   *
   * @since 0.14.0
   */
  events?: Readonly<Record<string, WebSocketEventHandler>>;
  /**
   * Called once, when the connection closes for any reason.
   *
   * @param conn - The closed connection
   * @param event - The close code and reason
   */
  onClose?(conn: IWebSocketConnection, event: WebSocketCloseEvent): void | Promise<void>;
  /**
   * Called on a transport error, and on a throw or a rejected promise from any
   * other callback. Declaring it replaces the plugin's own log line.
   *
   * @param conn - The affected connection
   * @param error - The error
   */
  onError?(conn: IWebSocketConnection, error: Error): void | Promise<void>;
}

/**
 * Per-route configuration supplied alongside the handlers.
 *
 * @since 0.2.0
 */
export interface WebSocketRouteOptions {
  /**
   * Subprotocols this route accepts. When non-empty, the first client-requested
   * protocol appearing in this list is echoed back and any request whose
   * `Sec-WebSocket-Protocol` matches none of them is rejected with 400. When
   * omitted, no protocol is negotiated and none is echoed.
   */
  readonly protocols?: readonly string[];

  /**
   * Guards evaluated before this route's WebSocket handshake is accepted.
   *
   * They run in declared order. The first guard that returns a refusal object
   * rejects the upgrade; when omitted, the matching route accepts upgrades as
   * it did before route-scoped guards existed.
   *
   * @since 0.3.0
   */
  readonly guards?: readonly WebSocketUpgradeGuard[];

  /**
   * Whether this route participates in the shared heartbeat sweep.
   *
   * When `false`, the {@linkcode HeartbeatSweeper} skips this route's connections
   * for both the payload send and the idle eviction. Use this when the route
   * speaks its own liveness protocol (e.g. `graphql-transport-ws` `ping`/`pong`)
   * that would be corrupted by a generic text heartbeat.
   *
   * Defaults to `true` so existing routes are unaffected.
   *
   * @since 0.3.0
   */
  readonly heartbeat?: boolean;
}

/**
 * Service contract for the WebSocket hub — registered by the WebSocketPlugin
 * under `CAPABILITIES.WEBSOCKET`.
 *
 * @example
 * ```typescript
 * import { CAPABILITIES } from '@setu-ts/common';
 *
 * const ws = ctx.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
 *
 * ws.route('/ws/chat', {
 *   onOpen: (conn, { query }) => {
 *     conn.data.set('room', query.room ?? 'lobby');
 *     ws.room(query.room ?? 'lobby').add(conn);
 *   },
 *   onMessage: (conn, data) => {
 *     const room = conn.data.get('room');
 *     if (typeof room === 'string') {
 *       ws.room(room).broadcast(data, { except: conn });
 *     }
 *   },
 * });
 * ```
 * @since 0.2.0
 */
export interface IWebSocketService {
  /**
   * Registers a WebSocket route. Paths match exactly; the query string is
   * ignored for matching and exposed to `onOpen` instead.
   *
   * @param path - The exact URL path to accept upgrades on (e.g. `/ws/chat`)
   * @param handlers - The lifecycle callbacks
   * @param options - Per-route configuration
   * @throws {Error} If the HTTP adapter provides no upgrade seam, or if the path is already registered
   * @throws {TypeError} If the path declares a parameter
   */
  route(path: string, handlers: WebSocketHandlers, options?: WebSocketRouteOptions): void;
  /**
   * Returns the named room, creating it on first use.
   *
   * Creating is the point: the first call for a name registers a room. Use
   * {@linkcode IWebSocketService.peek} to read a caller-supplied name without
   * registering anything.
   *
   * @param name - Room name
   * @returns The room
   */
  room(name: string): WebSocketRoom;
  /**
   * Returns the named room if one already exists, without creating it.
   *
   * The non-allocating counterpart to {@linkcode IWebSocketService.room}. A
   * presence or dashboard endpoint that reports `size` for a name taken from a
   * request must use this: `room(name)` registers one room per distinct name
   * polled, and a room nobody has joined is reclaimed only when some other
   * connection disconnects — so an idle application never reclaims them.
   *
   * @param name - Room name
   * @returns The room, or `undefined` when no room of that name exists
   * @example
   * ```typescript
   * const present = ws.peek(`board:${boardId}`)?.size ?? 0;
   * ```
   * @since 0.4.0
   */
  peek(name: string): WebSocketRoom | undefined;
  /**
   * Consults the internal upgrade router for an inbound request. Used by the
   * kernel terminal handler to decide whether to upgrade after the middleware
   * pipeline runs.
   *
   * @param request - The native, undisturbed upgrade request
   * @param principal - The authenticated principal, when the middleware pipeline
   *   produced one (`ctx.request.user`). Absent when the upgrade was not
   *   authenticated; implementations must treat a missing principal as
   *   anonymous and must not throw on its absence.
   * @param publicOrigin - The request's public origin as the browser saw it
   *   (`requestOriginOf(ctx).origin`, which honours an origin a trusted proxy
   *   published), passed by the kernel so an implementation can refuse a
   *   cross-site handshake. Absent when the request is not a WebSocket upgrade
   *   (`isWebSocketUpgradeRequest`; the kernel skips the URL parse there) and
   *   from a caller with no request context; an implementation then falls back
   *   to the request URL's origin.
   * @returns The decision, or `null` to fall through
   * @since 0.3.0
   */
  routeUpgrade?(
    request: Request,
    principal?: IPrincipal,
    publicOrigin?: string,
  ): Promise<WebSocketUpgradeDecision | null>;
  /** Whether the underlying HTTP adapter can perform WebSocket upgrades. */
  readonly available: boolean;
  /** Current number of open connections across all routes. */
  readonly connectionCount: number;
  /** Current number of live rooms. */
  readonly roomCount: number;
}
