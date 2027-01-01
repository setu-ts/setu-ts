/**
 * {@linkcode WebSocketService} — the hub registered under
 * `CAPABILITIES.WEBSOCKET`.
 *
 * It owns the route table, the live connection registry, the rooms, and the
 * heartbeat, and it is the sole author of the {@linkcode WebSocketUpgradeRouter}
 * the HTTP adapter consults. Everything runtime-specific stays in the adapter;
 * this service only ever sees `Request`, {@linkcode IWebSocketTransport}, and
 * frames.
 *
 * @module
 * @since 0.1.0
 */

import type {
  IIngressBehavior,
  ILogger,
  IngressContext,
  IPrincipal,
  IRealtimeBackplane,
  IRuntimeServices,
  IWebSocketService,
  IWebSocketTransport,
  RealtimeEvent,
  RealtimeFrame,
  WebSocketConnectionContext,
  WebSocketEventHandler,
  WebSocketEventSink,
  WebSocketHandlers,
  WebSocketRoom,
  WebSocketRouteOptions,
  WebSocketUpgradeDecision,
  WebSocketUpgradeGuard,
} from '@setu-ts/common';
import {
  NO_ACKNOWLEDGEMENT,
  composeBehaviorChain,
  decodeFrameData,
  describeError,
  encodeFrameData,
  hasConnectionLinks,
  isPromiseLike,
  isWebSocketUpgradeRequest,
  observeCallback,
  optionChecks,
} from '@setu-ts/common';
import {
  attachConnectionLifecycle,
  WebSocketConnection,
} from '../connection/websocket-connection.ts';
import {
  attachRealtimeObserver,
  realtimeObserverOf,
} from '../diagnostics/realtime-observations.ts';
import { acknowledgementErrorFor, routeEventFrame } from '../events/event-dispatch.ts';
import { MAX_LOGGED_EVENT_LENGTH, logHandlerFailure } from '../events/handler-failure.ts';
import type { HandlerFailure } from '../events/handler-failure.ts';
import { MASKED_ACK_ERROR, sendAck, sendAckError } from '../events/reply-frames.ts';
import { requireRoomName, RoomRegistry } from '../rooms/room-registry.ts';
import { RequestBoundRooms } from '../rooms/request-bound-rooms.ts';
import { PublishOutage } from '../rooms/publish-outage.ts';
import { decodeRoomClose, encodeRoomClose } from '../rooms/room-close.ts';
import type { WsRoute } from '../routing/ws-route-table.ts';
import { resolveRoute, WsRouteTable } from '../routing/ws-route-table.ts';
import {
  HeartbeatSweeper,
  resolveHeartbeatOptions,
  startConnectionHeartbeat,
} from '../heartbeat/heartbeat.ts';
import {
  WebSocketRoomsUnavailableError,
  WebSocketUnavailableError,
} from '../errors/websocket-errors.ts';
import type { WebSocketPluginOptions } from '../interfaces/index.ts';

/** Refused because the server is at its connection limit. */
const STATUS_AT_CAPACITY = 503;
/** Refused because the handshake's `Origin` is not allowed. */
const STATUS_ORIGIN_REFUSED = 403;
/**
 * How many distinct refused origins are logged before refusal logging stops,
 * and how much of each is kept: the header is attacker-chosen, so the set of
 * logged origins is bounded by count and each entry by length.
 */
const MAX_LOGGED_REFUSED_ORIGINS = 256;
const MAX_LOGGED_ORIGIN_LENGTH = 256;
/**
 * Refused because route selection itself threw. Matches the status the
 * adapter-side `UpgradeRouterStore` backstop uses, so a router failure looks
 * the same on the wire wherever it was caught.
 */
const STATUS_ROUTER_FAILED = 500;
/** Close code for a frame that exceeded the configured size limit. */
const CLOSE_MESSAGE_TOO_BIG = 1009;

/** How many messages may wait for one `onOpen`; empty ones add nothing to the byte count. */
const MAX_WAITING_MESSAGES = 10_000;
/** Close code used when the server shuts down. */
const CLOSE_GOING_AWAY = 1001;
/** RFC 6455 abnormal closure: the connection dropped without a close frame. */
const CLOSE_ABNORMAL = 1006;
/** Close code for a connection whose backplane link could not open (RFC 6455 Internal Error). */
const CLOSE_INTERNAL_ERROR = 1011;

/** Resolved options with every default applied. */
interface ResolvedOptions {
  readonly maxConnections: number;
  readonly heartbeatMs: number;
  readonly heartbeatPayload: string | undefined;
  readonly idleTimeoutMs: number;
  readonly maxMessageBytes: number;
  readonly maxBufferedBytes: number;
  readonly checkOrigin: boolean;
  readonly allowedOrigins: readonly string[];
}

/**
 * The largest bound Node's `ws` represents (a signed 32-bit `maxPayload`), and
 * the largest count the service accepts.
 */
const MAX_LIMIT = 2 ** 31 - 1;

/** The default inbound message bound: 1 MiB. */
const DEFAULT_MAX_MESSAGE_BYTES = 1_048_576;
const DEFAULT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

const checks = optionChecks('websocket-plugin');
const bufferedBytesChecks = optionChecks('websocket-plugin', {
  error: (_message, kind) => {
    const message =
      'websocket-plugin: maxBufferedBytes must be a whole number from 0 to 2147483647.';
    return kind === 'range' ? new RangeError(message) : new TypeError(message);
  },
});

/** A frame limit or a connection count: a whole number from 0 to 2^31 - 1, `0` meaning no limit. */
const LIMIT = { min: 0, max: MAX_LIMIT, integer: true } as const;

/**
 * Applies the defaults and refuses an option that is not of its documented
 * type or range.
 *
 * `maxConnections`, `maxMessageBytes` and `maxBufferedBytes` are whole numbers from 0 (no limit)
 * to 2147483647. `heartbeatMs` is a number of milliseconds from 0 (off) to
 * 2147483647, `heartbeatPayload` text with clean edges or `''`, and
 * `idleTimeoutMs` a number of milliseconds from 0 (off); a fraction is
 * accepted for either duration. `checkOrigin` is a boolean and
 * `allowedOrigins` a list of absolute http(s) origins. An idle timeout needs a
 * heartbeat to sweep on.
 *
 * @param options - The caller's options
 * @returns The resolved options
 * @throws {TypeError} When another option is not of its documented type
 * @throws {RangeError} When a number is outside its range
 * @throws {Error} When `checkOrigin` or `allowedOrigins` is refused, or an idle
 *   timeout is set with no heartbeat to sweep on
 */
export function resolveOptions(options?: WebSocketPluginOptions): ResolvedOptions {
  options = checks.object('options', options);
  // The heartbeat rule, shared with HeartbeatSweeper.
  const { heartbeatMs, heartbeatPayload, idleTimeoutMs } = resolveHeartbeatOptions({
    heartbeatMs: options?.heartbeatMs,
    heartbeatPayload: options?.heartbeatPayload,
    idleTimeoutMs: options?.idleTimeoutMs,
  });

  if (idleTimeoutMs > 0 && heartbeatMs <= 0) {
    throw new Error(
      'WebSocketPlugin: idleTimeoutMs requires heartbeatMs to be greater than 0 — ' +
        'the heartbeat tick is what performs the idle sweep.',
    );
  }

  // Validated, not passed through: Node's `ws` coerces its `maxPayload` with
  // `| 0`, so NaN, ±Infinity, a negative or anything from 2^31 becomes 0 —
  // unlimited — and a mis-read environment variable would remove the bound.
  const maxMessageBytes =
    checks.number('maxMessageBytes', options?.maxMessageBytes, LIMIT) ?? DEFAULT_MAX_MESSAGE_BYTES;
  const maxConnections = checks.number('maxConnections', options?.maxConnections, LIMIT) ?? 0;

  return {
    maxConnections,
    heartbeatMs,
    heartbeatPayload,
    idleTimeoutMs,
    maxMessageBytes,
    maxBufferedBytes:
      bufferedBytesChecks.number('maxBufferedBytes', options?.maxBufferedBytes, LIMIT) ??
      DEFAULT_MAX_BUFFERED_BYTES,
    checkOrigin: resolveCheckOrigin(options?.checkOrigin),
    allowedOrigins: resolveAllowedOrigins(options?.allowedOrigins),
  };
}

/**
 * Resolves `checkOrigin`, refusing anything but a boolean: a value read raw
 * from configuration (`'false'`) would otherwise silently keep the check on.
 *
 * @param value - The caller's `checkOrigin`
 * @returns `true` unless explicitly `false`
 * @throws {Error} If the value is neither absent nor a boolean
 */
function resolveCheckOrigin(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') {
    throw new Error('WebSocketPlugin: checkOrigin must be a boolean.');
  }
  return value;
}

/**
 * Validates `allowedOrigins` as mcp-plugin validates its own: every entry an
 * absolute `http:`/`https:` origin serialized exactly as a browser sends it.
 * The error names the entry's index, not its value.
 *
 * @param value - The caller's `allowedOrigins`
 * @returns A frozen copy, `[]` when absent
 * @throws {Error} If the value is not an array of serialized http(s) origins
 */
function resolveAllowedOrigins(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) {
    throw new Error('WebSocketPlugin: allowedOrigins must be an array of origins.');
  }
  value.forEach((entry: unknown, index) => {
    if (!isSerializedHttpOrigin(entry)) {
      throw new Error(
        `WebSocketPlugin: allowedOrigins[${index}] must be an absolute http(s) origin ` +
          'with no path, such as "https://app.example.com".',
      );
    }
  });
  return Object.freeze([...(value as string[])]);
}

/**
 * Whether a value is an `http:`/`https:` origin in its serialized form.
 *
 * @param entry - The candidate
 * @returns `true` when `new URL(entry).origin` reproduces it exactly
 */
function isSerializedHttpOrigin(entry: unknown): boolean {
  if (typeof entry !== 'string') return false;
  try {
    const url = new URL(entry);
    // WHATWG URL accepts `*` in a host, so `https://*.app.example` would be
    // kept literally and match no browser `Origin`: refuse it rather than let
    // it read as a wildcard.
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.origin === entry &&
      !url.hostname.includes('*')
    );
  } catch {
    return false;
  }
}

// Hoisted encoder — avoids a per-message allocation on the hot path, matching
// the shared fetch mapping in packages/runtime (AI_GUIDELINES §14).
const encoder = new TextEncoder();

/**
 * Measures an inbound frame in bytes.
 *
 * Text frames are measured by their UTF-8 encoding rather than their string
 * length, so a multi-byte payload is not undercounted against the limit.
 *
 * @param data - The frame
 * @returns The frame size in bytes
 * @since 0.1.0
 */
export function frameByteLength(data: string | Uint8Array): number {
  return typeof data === 'string' ? encoder.encode(data).byteLength : data.byteLength;
}

/**
 * Whether an inbound frame is the client's heartbeat reply rather than an
 * application message.
 *
 * Every condition exists for its own reason:
 *
 * - `typeof data === 'string'` — the payload is a text frame, so a binary frame
 *   that happens to encode the same bytes is never taken for a reply; binary
 *   messages are the application's own protocol (e.g. msgpack).
 * - `options.heartbeatMs > 0` — a heartbeat is only a protocol when it is
 *   enabled; with the heartbeat off there is no reply to drop.
 * - `options.heartbeatPayload !== ''` — an empty payload would swallow every
 *   empty text frame, making one empty frame invisible to the application;
 *   an empty payload turns the drop off.
 * - `routeHeartbeat` — only a route that takes part in the heartbeat sweep is
 *   one whose inbound frames are replies. A route that registered with
 *   `heartbeat: false` speaks its own protocol (e.g. graphql-transport-ws)
 *   and `'ping'` is a real application frame there.
 * - `data === options.heartbeatPayload` — an exact match is the client's own
 *   reply; anything else is the application's message, however close it is.
 *
 * @param data - The inbound frame
 * @param options - The resolved plugin options
 * @param routeHeartbeat - Whether the matched route takes part in the heartbeat
 * @returns `true` when the frame is a heartbeat reply to drop
 * @since 0.14.1
 */
export function isHeartbeatEcho(
  data: string | Uint8Array,
  options: ResolvedOptions,
  routeHeartbeat: boolean,
): boolean {
  return (
    typeof data === 'string' &&
    options.heartbeatMs > 0 &&
    options.heartbeatPayload !== '' &&
    routeHeartbeat &&
    data === options.heartbeatPayload
  );
}

/**
 * The WebSocket hub.
 *
 * @since 0.1.0
 */
export class WebSocketService implements IWebSocketService {
  readonly #runtime: IRuntimeServices;
  readonly #options: ResolvedOptions;
  readonly #routes = new WsRouteTable();
  readonly #rooms: RoomRegistry;
  readonly #connections = new Set<WebSocketConnection>();
  /** Request-bound mode: each connection's own heartbeat, for `closeAll`. */
  readonly #heartbeatStops = new Map<WebSocketConnection, () => void>();
  readonly #heartbeat: HeartbeatSweeper;
  readonly #available: boolean;
  readonly #logger: ILogger | undefined;
  /**
   * Accepted upgrades that have neither opened nor closed yet — sockets still
   * completing their handshake. Counted alongside `#connections` when enforcing
   * `maxConnections`, because `onOpen` fires only after the adapter finishes the
   * handshake and a burst of overlapping handshakes would otherwise all pass the
   * check and blow through the limit.
   */
  #pending = 0;
  #pendingGeneration = 0;
  /** The cross-replica transport, when one was registered. */
  readonly #backplane: IRealtimeBackplane | undefined;
  /**
   * Whether a backplane connect is in flight.
   *
   * Cleared once it settles, either outcome, so a later join calls `connect()`
   * again (idempotent by contract) and a transport that dropped its socket
   * reopens — see {@linkcode WebSocketService.#openBackplane}.
   */
  #backplaneOpening = false;
  /**
   * Set on Cloudflare Workers, where every socket belongs to the request that
   * accepted it: no code may write to, read the native state of, or close a
   * connection from another request. Rooms then deliver through per-connection
   * links ({@linkcode RequestBoundRooms}) and each connection runs its own
   * heartbeat; `undefined` with {@linkcode WebSocketService.#requestBoundMode}
   * set means no link backplane is registered, so rooms are unavailable.
   */
  readonly #requestBound: RequestBoundRooms | undefined;
  readonly #requestBoundMode: boolean;
  readonly #denoMode: boolean;
  /**
   * Route-scoped upgrade guards, keyed by the exact route path. Kept beside
   * the route table — whose stored `WsRoute` shape predates guards — and safe
   * to key on path because `WsRouteTable.add` refuses a duplicate path.
   */
  readonly #routeGuards = new Map<string, readonly WebSocketUpgradeGuard[]>();

  /**
   * Refused origins already logged, so each distinct origin is reported once.
   * Bounded by {@linkcode MAX_LOGGED_REFUSED_ORIGINS}: the `Origin` header is
   * attacker-chosen, so this set cannot be allowed to grow with it.
   */
  readonly #loggedRefusedOrigins = new Set<string>();
  #refusedOriginLoggingStopped = false;
  /**
   * The plugin-level ingress behaviour chain around `onMessage`. Instances
   * arrive at construction; when factories are configured, the plugin's
   * `onInit` hook replaces this list with the full resolved declared sequence
   * before the application serves. Empty means no chain: dispatch stays the
   * direct, synchronous invoke it has always been.
   */
  readonly #behaviors: IIngressBehavior[];

  /**
   * Creates the service.
   *
   * @param runtime - Runtime services (ids, monotonic clock, timers)
   * @param options - Resolved plugin options
   * @param available - Whether the HTTP adapter can perform upgrades
   * @param logger - Optional logger used to report an upgrade-router failure;
   *   the HTTP adapter that consults the router has no logger of its own
   * @param backplane - Optional cross-replica transport. When present, every
   *   room broadcast is also published to it; when absent, rooms stay purely
   *   in-process, which is the behavior before the backplane existed.
   * @param behaviors - The plugin-level ingress behaviours around `onMessage`,
   *   in declared order. Defaults to none: frame dispatch is then
   *   byte-identical to the pre-chain behaviour.
   */
  constructor(
    runtime: IRuntimeServices,
    options: ResolvedOptions,
    available: boolean,
    logger?: ILogger,
    backplane?: IRealtimeBackplane,
    behaviors?: readonly IIngressBehavior[],
  ) {
    this.#runtime = runtime;
    const platform = runtime.platform();
    this.#requestBoundMode = platform === 'cloudflare-workers';
    this.#denoMode = platform === 'deno';
    this.#options = {
      ...options,
      heartbeatPayload: options.heartbeatPayload ?? (this.#requestBoundMode ? 'ping' : undefined),
    };
    this.#available = available;
    this.#logger = logger;
    this.#backplane = backplane;
    this.#behaviors = [...(behaviors ?? [])];
    const requestBound =
      this.#requestBoundMode && backplane !== undefined && hasConnectionLinks(backplane)
        ? new RequestBoundRooms(backplane, logger)
        : undefined;
    this.#requestBound = requestBound;
    const outage = new PublishOutage(logger);
    this.#rooms = this.#requestBoundMode
      ? new RoomRegistry(
          undefined,
          undefined,
          requestBound === undefined
            ? undefined
            : (room, data, roomOptions): void => {
                requestBound.broadcast(room, data, roomOptions);
              },
          requestBound === undefined
            ? undefined
            : (room, code, reason): void => requestBound.closeRoom(room, code, reason),
        )
      : new RoomRegistry(
          backplane === undefined
            ? undefined
            : (name, data, exceptId): void => {
                const payload = encodeFrameData(data);
                // Assembled rather than spread so `exactOptionalPropertyTypes` never
                // sees an explicit `undefined` on an optional field.
                const frame: RealtimeFrame = {
                  kind: 'ws-room',
                  origin: backplane.origin,
                  name,
                  data: payload.data,
                  ...(payload.binary === true ? { binary: true } : {}),
                  ...(exceptId === undefined ? {} : { exceptId }),
                };
                void outage.publish(name, () => backplane.publish(frame));
              },
          // A local member has just joined, so this replica must be able to
          // RECEIVE — and `subscribe()` alone does not open a transport.
          () => this.#openBackplane(),
          undefined,
          backplane === undefined
            ? undefined
            : (room, code, reason): void => {
                room.closeLocal(code, reason);
                const frame: RealtimeFrame = {
                  kind: 'ws-room-close',
                  origin: backplane.origin,
                  name: room.name,
                  data: encodeRoomClose(code, reason),
                };
                void outage.publish(room.name, () => backplane.publish(frame));
              },
        );
    this.#heartbeat = new HeartbeatSweeper(
      runtime,
      {
        heartbeatMs: options.heartbeatMs,
        heartbeatPayload: this.#options.heartbeatPayload,
        idleTimeoutMs: options.idleTimeoutMs,
      },
      () => this.#connections,
    );
  }

  get available(): boolean {
    return this.#available;
  }

  get connectionCount(): number {
    return this.#connections.size;
  }

  get roomCount(): number {
    return this.#rooms.size;
  }

  /** Number of registered routes — reported by the health indicator. */
  get routeCount(): number {
    return this.#routes.size;
  }

  route(path: string, handlers: WebSocketHandlers, options?: WebSocketRouteOptions): void {
    if (!this.#available) {
      throw new WebSocketUnavailableError();
    }
    const route = resolveRoute(path, handlers, options);
    this.#routes.add(route.path, route.handlers, {
      protocols: route.protocols,
      heartbeat: route.heartbeat,
    });
    // Guards ride beside the route table — see `#routeGuards`.
    if (route.guards !== undefined) {
      this.#routeGuards.set(route.path, route.guards);
    }
    // The first route is what makes the heartbeat worth running. In
    // request-bound mode each connection runs its own instead: one shared
    // interval would write to every socket from one request.
    if (!this.#requestBoundMode) this.#heartbeat.start();
  }

  /**
   * Replaces the plugin-level ingress chain around `onMessage` with the
   * resolved declared sequence.
   *
   * Called once by the plugin's `onInit` hook, after every `RegistryFactory`
   * entry of `WebSocketPlugin({ behaviors })` has been resolved — the first
   * phase at which the registry holds every capability, and still before the
   * application serves, so no frame is ever dispatched without the final
   * chain. With no factory behaviours configured it is never called with a
   * non-empty list, and frame dispatch keeps the direct, synchronous form.
   *
   * @param behaviors - The resolved behaviours, in declared order
   * @since 0.3.0
   */
  replaceIngressBehaviors(behaviors: readonly IIngressBehavior[]): void {
    this.#behaviors.splice(0, this.#behaviors.length, ...behaviors);
  }

  /**
   * The upgrade router the kernel terminal handler consults after the
   * middleware pipeline has run without short-circuiting.
   *
   * Delegates to the shared `#routeReported` reporting wrapper: a routing
   * failure is written to the logger here, at its source, before it becomes a
   * refusal. Calling `#route` directly would make this the one entry point
   * whose failures are invisible — the kernel has no logger to write them to.
   *
   * @param request - The native, undisturbed upgrade request
   * @param principal - The authenticated principal, when the middleware
   *   pipeline produced one (`ctx.request.user`). Absent when the upgrade was
   *   not authenticated; treated as an anonymous connection, never a failure.
   * @param publicOrigin - The request's public origin, passed by the kernel;
   *   the `Origin` check compares against it, else against the request URL
   * @returns The decision, or `null` when this is not a WebSocket route
   * @since 0.3.0
   */
  routeUpgrade(
    request: Request,
    principal?: IPrincipal,
    publicOrigin?: string,
  ): Promise<WebSocketUpgradeDecision | null> {
    return this.#routeReported(request, principal, publicOrigin);
  }

  room(name: string): WebSocketRoom {
    requireRoomName(name);
    this.#assertRoomsAvailable(name);
    return this.#rooms.get(name);
  }

  /**
   * Whether this service runs in request-bound mode (Cloudflare Workers). The
   * plugin reads it to skip the isolate-level backplane subscription, which a
   * request-bound service never uses.
   * @since 0.14.0
   */
  get isRequestBound(): boolean {
    return this.#requestBoundMode;
  }

  /** Throws when rooms cannot work here (Workers without a link backplane). */
  #assertRoomsAvailable(name: string): void {
    if (this.#requestBoundMode && this.#requestBound === undefined) {
      throw new WebSocketRoomsUnavailableError(name);
    }
  }

  /**
   * Returns the named room if one already exists, without creating it.
   *
   * The non-allocating counterpart to {@linkcode WebSocketService.room}. A
   * presence endpoint reading `size` for a request-supplied name must use this:
   * `room()` registers one room per distinct name polled, and a room nobody
   * joined is reclaimed only on the next disconnection.
   *
   * @param name - Room name
   * @returns The room, or `undefined` when no room of that name exists
   * @since 0.4.0
   */
  peek(name: string): WebSocketRoom | undefined {
    requireRoomName(name);
    this.#assertRoomsAvailable(name);
    return this.#rooms.peek(name);
  }

  /**
   * Delivers a frame that arrived from another replica to this replica's local
   * room members.
   *
   * Called only by the plugin's backplane subscription. It uses the room
   * registry's local-only delivery path, so an arriving frame is never
   * re-published — which would echo it around the cluster forever.
   *
   * Frames of another kind, and frames this instance published itself, are
   * ignored: one backplane topic carries both WebSocket rooms and SSE
   * channels, and a room may legitimately share a name with a channel.
   *
   * @param frame - The arriving frame
   * @since 0.2.0
   */
  deliverRemoteFrame(frame: RealtimeFrame): void {
    if (this.#requestBoundMode || frame.origin === this.#backplane?.origin) return;
    if (frame.kind === 'ws-room-close') {
      const args = decodeRoomClose(frame);
      if (args !== undefined) this.#rooms.closeRemote(frame.name, args.code, args.reason);
      return;
    }
    if (frame.kind !== 'ws-room') return;
    // A backplane topic is shared infrastructure: a frame can be well-SHAPED
    // (so the transport's guard admits it) while its payload is not valid
    // base64, and `atob` throws on that. Letting it escape would abort the
    // transport's fan-out and starve the SSE consumer subscribed alongside us.
    // The SSE path guards its own `JSON.parse` for the same reason.
    let data: string | Uint8Array;
    try {
      data = decodeFrameData(frame);
    } catch (error) {
      this.#logger?.warn('websocket: dropping an undecodable backplane frame', {
        room: frame.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.#rooms.deliverRemote(frame.name, data, frame.exceptId, frame.exceptIds);
  }

  /**
   * The router handed to the HTTP adapter. Matches the request against the
   * route table, applies admission control, and builds the sink the adapter
   * binds its native socket into.
   *
   * Kept at its public single-parameter shape: the adapter consults it with
   * the native request alone and has no principal to thread, so an
   * adapter-side call routes the upgrade as anonymous. A failure is reported
   * through the logger before it is turned into a `500` refusal, via the same
   * `#routeReported` wrapper `routeUpgrade` uses, so the logging behavior has
   * one implementation. The adapter-side `UpgradeRouterStore` also catches,
   * but it runs inside `@setu-ts/runtime`, which has no logger and therefore
   * has nowhere to put the cause — so the only place a routing bug can be made
   * visible is here, at its source.
   *
   * @param request - The native upgrade request
   * @returns The decision, or `null` when this is not a WebSocket route
   * @since 0.1.0
   */
  createUpgradeRouter(): (request: Request) => Promise<WebSocketUpgradeDecision | null> {
    return (request: Request): Promise<WebSocketUpgradeDecision | null> =>
      this.#routeReported(request);
  }

  /**
   * The reporting wrapper both entry points call — the public `routeUpgrade`
   * and the adapter-facing router from `createUpgradeRouter`.
   *
   * A routing failure is written to the logger here, at its source, before it
   * becomes a refusal. The HTTP adapter that consults the router has no logger
   * of its own, and the adapter-side `UpgradeRouterStore` backstop runs inside
   * `@setu-ts/runtime`, which has no logger and therefore has nowhere to put
   * the cause — so this is the one place a routing bug can be made visible.
   *
   * @param request - The native upgrade request
   * @param principal - The authenticated principal, when one authenticated the
   *   upgrade; absent for an anonymous upgrade
   * @param publicOrigin - The request's public origin, when the caller has one
   * @returns The decision, or `null` when this is not a WebSocket route
   */
  async #routeReported(
    request: Request,
    principal?: IPrincipal,
    publicOrigin?: string,
  ): Promise<WebSocketUpgradeDecision | null> {
    try {
      return await this.#route(request, principal, publicOrigin);
    } catch (error) {
      this.#logger?.error('WebSocket upgrade routing failed', {
        error,
        url: request.url,
      });
      return { accept: false, status: STATUS_ROUTER_FAILED };
    }
  }

  /**
   * The routing decision itself, separated from the reporting wrapper so the
   * happy path stays readable.
   *
   * Async because a route's upgrade guards may be async: the decision is
   * awaited before any admission slot is claimed, so a guard refusal never
   * consumes capacity. With no guards configured the body runs to completion
   * without awaiting, so routing semantics for existing routes are unchanged.
   *
   * @param request - The native upgrade request
   * @param principal - The authenticated principal, when one authenticated the
   *   upgrade; handed to `buildContext` so `onOpen` can read it as
   *   `context.user`
   * @param publicOrigin - The request's public origin, when the caller has one
   * @returns The decision, or `null` when this is not a WebSocket route
   */
  async #route(
    request: Request,
    principal?: IPrincipal,
    publicOrigin?: string,
  ): Promise<WebSocketUpgradeDecision | null> {
    // Upgrade detection lives here rather than in the caller. Before M70a the
    // adapter's `UpgradeRouterStore` filtered non-upgrade requests out before
    // consulting, and `WsRouteTable.match` keys on PATH ALONE — so without this
    // an ordinary GET on a WebSocket path would be upgraded. Putting it inside
    // `#route` also puts it inside `createUpgradeRouter`'s reporting wrapper,
    // so a header read that throws is logged rather than escaping into the
    // kernel's generic 500 with nothing written anywhere.
    if (!isWebSocketUpgradeRequest(request.headers)) {
      return null;
    }

    const match = this.#routes.match(request);
    if (match === null) {
      return null;
    }
    if (!match.matched) {
      return { accept: false, status: match.status };
    }

    // Origin first, before the context is built, any route guard runs or a
    // slot is claimed: a browser attaches the user's cookies to a cross-site
    // handshake (the CSRF middleware never sees it — a handshake is a GET), so
    // a page on another site must not open a socket. The app's global
    // middleware has already run by now, as for any cross-site GET.
    const refusedOrigin = this.#refusedOrigin(request, publicOrigin);
    if (refusedOrigin !== null) {
      this.#reportRefusedOrigin(refusedOrigin, match.route.path);
      return { accept: false, status: STATUS_ORIGIN_REFUSED };
    }

    // Snapshotted here, while the request is still live (the M46 fix), and
    // BEFORE any admission slot is claimed, so a guard refusal or a context
    // failure never consumes capacity. The sink's onOpen fires only after the
    // adapter has answered the handshake, at which point the runtime has
    // already closed the native request and reading its headers throws.
    const context = buildContext(request, match.protocol, principal);

    // Route-scoped upgrade guards, in declared order, before the handshake is
    // accepted. Only the MATCHED route's guards run — a guard registered on
    // one path is invisible to every other path — and the first non-`true`
    // decision refuses with its status. `routeUpgrade` answers through the
    // kernel's refusal shape, which carries a status only; the status is
    // what the client sees.
    const guards = this.#routeGuards.get(match.route.path);
    if (guards !== undefined) {
      for (const guard of guards) {
        const decision = await guard(context);
        if (decision !== true) {
          return { accept: false, status: decision.status };
        }
      }
    }

    // A slot is claimed the moment the upgrade is accepted, not when onOpen
    // fires — see the #pending field.
    if (
      this.#options.maxConnections > 0 &&
      this.#connections.size + this.#pending >= this.#options.maxConnections
    ) {
      return { accept: false, status: STATUS_AT_CAPACITY };
    }
    this.#pending++;

    try {
      const sink = this.#createSink(context, match.route);
      return match.protocol === undefined
        ? { accept: true, sink }
        : { accept: true, sink, protocol: match.protocol };
    } catch (error) {
      // The slot was claimed a moment ago but no sink escaped, so nothing will
      // ever call onOpen/onClose to settle it. Releasing it here is the only
      // thing standing between a routing bug and a server that slowly starves
      // its own maxConnections limit.
      this.#pending--;
      throw error;
    }
  }

  /**
   * The handshake's `Origin` when it must be refused, else `null`.
   *
   * Admitted: the check is off; no `Origin` header (a non-browser client — a
   * browser always sends one on a handshake); the request's own public origin;
   * or an `allowedOrigins` entry. Exact comparison of serialized origins, so
   * `null`, a differing scheme or port, or any other spelling is refused.
   *
   * @param request - The native upgrade request
   * @param publicOrigin - The kernel-supplied public origin, when present
   * @returns The refused origin, or `null` to admit
   */
  #refusedOrigin(request: Request, publicOrigin: string | undefined): string | null {
    if (!this.#options.checkOrigin) return null;
    const header = request.headers.get('origin');
    if (header === null) return null;
    const origin = header.trim();
    const own = publicOrigin ?? new URL(request.url).origin;
    if (origin === own || this.#options.allowedOrigins.includes(origin)) return null;
    return origin;
  }

  /**
   * Logs a refused origin the first time it is refused, so an operator sees
   * which origin to list. Bounded by count and length, because the value is
   * attacker-chosen; once the bound is reached one final line says so.
   *
   * @param origin - The refused `Origin` value
   * @param path - The route it tried to open
   */
  #reportRefusedOrigin(origin: string, path: string): void {
    if (this.#logger === undefined) return;
    const key = origin.slice(0, MAX_LOGGED_ORIGIN_LENGTH);
    if (this.#loggedRefusedOrigins.has(key)) return;
    if (this.#loggedRefusedOrigins.size >= MAX_LOGGED_REFUSED_ORIGINS) {
      if (!this.#refusedOriginLoggingStopped) {
        this.#refusedOriginLoggingStopped = true;
        this.#logger.warn('websocket: refused-origin logging stopped', {
          distinctOrigins: MAX_LOGGED_REFUSED_ORIGINS,
        });
      }
      return;
    }
    this.#loggedRefusedOrigins.add(key);
    this.#logger.warn('websocket: upgrade refused, origin not allowed', {
      origin: key,
      path,
      allowedOrigins: this.#options.allowedOrigins.length,
    });
  }

  /**
   * Opens the backplane transport on local use; joins while a connect is in
   * flight share it.
   *
   * `IRealtimeBackplane.connect()` is contracted as idempotent, and a
   * subscriber cannot receive anything until it has been called — `subscribe()`
   * only registers a handler. Until this existed the only caller was
   * `RealtimeBackplanePlugin.register()`, so a transport whose provider could
   * not connect at registration (a Cloudflare Durable Object, where
   * `register()` runs at module scope and the platform forbids I/O there) left
   * every listen-only replica silently receiving nothing.
   *
   * Fire-and-forget: an upgrade must not wait on the transport, and a broadcast
   * this replica cannot yet receive is strictly better than a refused
   * connection. The flag is cleared when the connect settles, so the next join
   * asks again.
   */
  #openBackplane(): void {
    if (this.#backplane === undefined || this.#backplaneOpening) {
      return;
    }
    this.#backplaneOpening = true;
    void this.#backplane
      .connect()
      .catch((error: unknown) => {
        this.#logger?.warn('websocket: backplane connect failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        // Cleared once the connect settles either way: a transport that later
        // drops its socket (the Durable Object backplane does) reopens on the
        // next join. `connect()` is idempotent by contract, so a live
        // transport is not opened twice.
        this.#backplaneOpening = false;
      });
  }

  /**
   * Closes every connection and stops the heartbeat. Called from the plugin's
   * shutdown hook (AI_GUIDELINES §14.5).
   */
  closeAll(): void {
    this.#heartbeat.stop();
    this.#requestBound?.closeAll();
    for (const conn of [...this.#connections]) {
      try {
        conn.close(CLOSE_GOING_AWAY, 'Server shutting down');
      } catch {
        // One socket that refuses (on Workers, one owned by another request)
        // must not leave the rest open; its heartbeat is stopped below.
        continue;
      }
    }
    for (const stop of this.#heartbeatStops.values()) {
      try {
        stop();
      } catch {
        // One timer that refuses must not keep the state below.
        continue;
      }
    }
    this.#heartbeatStops.clear();
    this.#connections.clear();
    this.#rooms.clear();
    // In-flight handshakes are abandoned along with everything else.
    this.#pending = 0;
    this.#pendingGeneration++;
  }

  /**
   * Builds the per-connection sink the adapter drives.
   */
  #createSink(context: WebSocketConnectionContext, route: WsRoute): WebSocketEventSink {
    const { handlers } = route;
    let conn: WebSocketConnection | null = null;
    let closed = false;
    let openFailed = false;
    // Set once this side asked to close: no message is handled after that. A
    // close by the peer leaves it unset, so what the peer sent before counts.
    let closeRequested = false;
    let waiting: { readonly data: string | Uint8Array; readonly bytes: number }[] | undefined;
    let waitingBytes = 0;
    const clearWaiting = (): void => {
      if (waiting !== undefined) waiting.length = 0;
      waiting = undefined;
      waitingBytes = 0;
    };

    /**
     * Hands an error to the route's `onError`, or logs it when the route has
     * none — a decorated gateway never does. A reporter that itself fails, by
     * throwing or by rejecting, is logged the way a route without `onError`
     * logs any failure: there is nowhere left to hand it, and letting it
     * escape would break the socket's event dispatch.
     */
    const report = (
      target: WebSocketConnection,
      err: unknown,
      source: Pick<HandlerFailure, 'event' | 'fromSocket'> = {},
    ): void => {
      if (handlers.onError === undefined) {
        logHandlerFailure(this.#logger, this.#runtime, {
          ...source,
          error: err,
          connection: target,
        });
        return;
      }
      const error = toError(err);
      observeCallback(
        () => handlers.onError?.(target, error),
        (failure: unknown) =>
          logHandlerFailure(this.#logger, this.#runtime, {
            ...source,
            error: failure,
            connection: target,
          }),
      );
    };

    /**
     * Reports that the error reply to a failure could not be sent either. The
     * failure itself is reported by the caller, so with no `onError` this adds
     * no second log line.
     */
    const reportUnsentReply = (target: WebSocketConnection, err: unknown): void => {
      if (handlers.onError !== undefined) {
        report(target, err);
      }
    };

    /**
     * Runs a handler call nobody waits for, routing a thrown or rejected error
     * to `onError` so a failing callback never becomes an unhandled rejection
     * (§11.7). The caller invokes the handler on the route's own `handlers`
     * object, so a method that reads `this` keeps working.
     */
    const invoke = (target: WebSocketConnection, call: () => void | Promise<void>): void => {
      observeCallback(call, (err: unknown) => report(target, err));
    };

    // The pending slot claimed at accept time is settled exactly once, by
    // whichever of onOpen / onClose arrives first. An adapter whose handshake
    // fails after the router accepted signals it via onClose, so a refused or
    // malformed upgrade can never leak a slot and starve `maxConnections`.
    let settled = false;
    const pendingGeneration = this.#pendingGeneration;
    // M98l: whether the transport reported an error on this connection. Only
    // this boolean and the close code's 1006 test ever reach the collector —
    // never the error, the code value or the reason.
    let errored = false;
    // Request-bound mode: the connection's own heartbeat, stopped on close.
    let stopHeartbeat = (): void => {};
    // Request-bound mode: whether the connection's link opened.
    let linked = true;
    /** Runs a handler call with `target` marked as the dispatching connection. */
    const dispatch = (target: WebSocketConnection, fn: () => void): void => {
      if (this.#requestBound === undefined) {
        fn();
        return;
      }
      this.#requestBound.dispatching(target, fn);
    };
    const settlePending = (): void => {
      if (!settled) {
        settled = true;
        if (pendingGeneration === this.#pendingGeneration) this.#pending--;
      }
    };

    /**
     * Runs one named event handler through the plugin-level ingress chain and
     * answers the acknowledgement the frame earned.
     *
     * The handler's resolved value is the reply only when the chain REACHED it.
     * A behaviour that answers without calling `next()` means the handler never
     * ran, and its own reply is the only one the client gets — so `ran` gates
     * the acknowledgement, exactly as the queue arm keeps a short-circuiting
     * behaviour's return value from becoming the processor's result.
     *
     * A frame with no `id` is fire-and-forget: its value is discarded and its
     * throw goes through `report`, as a fallback handler's does.
     * A frame with an `id` is answered either way — with the masked error
     * reply. Only a 4xx carries its own message and details.
     */
    const dispatchEvent = (
      target: WebSocketConnection,
      request: RealtimeEvent,
      handler: WebSocketEventHandler,
    ): void => {
      let ran = false;
      let result: unknown;
      const work: IngressContext<unknown> = {
        kind: 'websocket',
        // The event's own name, so a behaviour can tell two events on one
        // route apart; the payload is what the handler receives.
        name: `${route.path}#${request.event}`,
        payload: request.data,
      };
      const terminal = async (): Promise<unknown> => {
        let pending: unknown;
        // Entered again here: a behaviour that awaited before `next()` has
        // left the outer dispatch, and a broadcast the handler makes must
        // still go over this connection's link.
        dispatch(target, () => {
          if (closeRequested) return;
          ran = true;
          pending = handler(target, request.data);
        });
        result = await pending;
        return result;
      };
      void composeBehaviorChain<IngressContext<unknown>, unknown>(
        work,
        this.#behaviors,
        terminal,
      ).then(
        () => {
          if (!ran || result === NO_ACKNOWLEDGEMENT || request.id === undefined) return;
          try {
            sendAck(target, request.id, result);
          } catch (error: unknown) {
            // A value JSON cannot carry — a BigInt, a cycle, a throwing
            // `toJSON` — throws out of the serialization, not the socket.
            // Reporting alone would leave the caller waiting out its whole
            // deadline for a reply that can never come, so the id is answered
            // with the masked failure. A socket that refused the first write
            // has nothing left to write to, and the report is the whole answer.
            report(target, error, { event: request.event });
            if (target.isOpen) {
              try {
                sendAckError(target, request.id, MASKED_ACK_ERROR);
              } catch (replyError: unknown) {
                reportUnsentReply(target, replyError);
              }
            }
          }
        },
        (error: unknown) => {
          if (request.id !== undefined) {
            const body = acknowledgementErrorFor(error);
            try {
              sendAckError(target, request.id, body);
            } catch (sendError: unknown) {
              // The handler's failure is reported below either way; a reply
              // the socket refused is a second, separate fault.
              reportUnsentReply(target, sendError);
            }
          }
          report(target, error, { event: request.event });
        },
      );
    };

    const dispatchMessage = (target: WebSocketConnection, data: string | Uint8Array): void => {
      if (closeRequested || openFailed) return;
      // Per-event routing. Only a route that declares at least one event
      // takes this path, so a route without an `events` table dispatches
      // exactly as it always has. A binary frame is never an envelope (its
      // bytes are the application's own protocol), so it skips the parse
      // entirely — and on a routable route with no fallback it is a dropped
      // frame like any other unclaimed one.
      if (route.events.size > 0 && typeof data !== 'string' && handlers.onMessage === undefined) {
        this.#logger?.debug('websocket: dropped a binary frame no handler claims', {
          path: route.path,
        });
        return;
      }
      if (route.events.size > 0 && typeof data === 'string') {
        const routed = routeEventFrame(data, route.events);
        if (routed.kind === 'invalid') {
          // Malformed by its own claim (an `id` outside the grammar):
          // dropped rather than routed or answered. One line, and never the
          // frame itself — it is untrusted text.
          this.#logger?.debug('websocket: dropped a malformed event frame', {
            path: route.path,
          });
          return;
        }
        if (routed.kind === 'event') {
          dispatch(target, () => {
            dispatchEvent(target, routed.request, routed.handler);
          });
          return;
        }
        if (handlers.onMessage === undefined) {
          const request = routed.request;
          if (request !== undefined && request.id !== undefined) {
            // A request nothing on this route handles is a caller fault the
            // caller asked to hear about — and a probe a throttle or auth
            // behaviour must see exactly as it sees a known event. The same
            // plugin-level chain runs, with the same work shape. As on the
            // known-event path, the terminal step only RECORDS that it was
            // reached; the 404 is written after the chain settles, and only
            // when it settled without a throw — a behaviour that calls
            // `next()` and then fails must not earn the id a second reply.
            // A behaviour that answers without `next()` short-circuits the
            // 404 into the same silence a known event's short-circuit gets.
            const replyId = request.id;
            const work: IngressContext<unknown> = {
              kind: 'websocket',
              name: `${route.path}#${request.event}`,
              payload: request.data,
            };
            let reachedTerminal = false;
            dispatch(target, () => {
              void composeBehaviorChain<IngressContext<unknown>, unknown>(
                work,
                this.#behaviors,
                (): Promise<void> => {
                  reachedTerminal = true;
                  return Promise.resolve();
                },
              ).then(
                () => {
                  if (!reachedTerminal) return;
                  try {
                    sendAckError(target, replyId, { status: 404, title: 'Not Found' });
                  } catch (error: unknown) {
                    report(target, error, { event: request.event });
                  }
                  this.#logger?.debug('websocket: no handler for an event request', {
                    path: route.path,
                    event: request.event.slice(0, MAX_LOGGED_EVENT_LENGTH),
                  });
                },
                (error: unknown) => {
                  // A throwing behaviour is answered as a known event's
                  // throw would be — masked, unless it carries a hint — and
                  // reported, so a probe never reads as a silent fault. The
                  // terminal wrote nothing, so this is the id's only reply.
                  const body = acknowledgementErrorFor(error);
                  try {
                    sendAckError(target, replyId, body);
                  } catch (sendError: unknown) {
                    reportUnsentReply(target, sendError);
                  }
                  report(target, error, { event: request.event });
                },
              );
            });
            return;
          }
          // Neither the event table nor a fallback claims this frame. The
          // event name is diagnostic only: it is truncated, never inspected.
          this.#logger?.debug('websocket: dropped a frame no handler claims', {
            path: route.path,
            ...(request === undefined
              ? {}
              : { event: request.event.slice(0, MAX_LOGGED_EVENT_LENGTH) }),
          });
          return;
        }
      }

      if (this.#behaviors.length === 0) {
        // Zero-configuration dispatch — byte-identical to the pre-chain
        // behaviour: a direct, synchronous invoke with no chain allocated.
        dispatch(target, () => {
          invoke(target, () => handlers.onMessage?.(target, data));
        });
        return;
      }

      // The plugin-level behaviour chain. `invoke` stays the outer call, so
      // a rejection — from a behaviour or from the handler — reaches
      // `onError` through the same `report` path as before. The chain
      // returns a promise, while entirely synchronous behaviours and handler
      // preserve their immediate execution; a behaviour that defers `next()`
      // delays the handler. The envelope is built per frame, and the handler
      // keeps its native `(conn, data)` arguments — only the chain sees it.
      const routePath = route.path;
      const behaviors = this.#behaviors;
      dispatch(target, () =>
        invoke(target, (): Promise<void> =>
          composeBehaviorChain<IngressContext<string | Uint8Array>, void>(
            { kind: 'websocket', name: routePath, payload: data },
            behaviors,
            () => {
              // Entered again here: a behaviour that awaited before
              // next() has left the outer dispatch, and a broadcast the
              // handler makes must still go over this connection's link.
              let result: unknown;
              dispatch(target, () => {
                if (!closeRequested) result = handlers.onMessage?.(target, data);
              });
              return Promise.resolve(result).then(() => undefined);
            },
          ),
        ),
      );
    };

    const failOpen = (target: WebSocketConnection, error: unknown): void => {
      openFailed = true;
      try {
        report(target, error);
      } catch {
        // A failed reporter cannot keep the connection open.
      }
      clearWaiting();
      if (!closed) target.close(CLOSE_INTERNAL_ERROR, 'Internal error');
    };

    const flushWaiting = (target: WebSocketConnection): void => {
      if (waiting === undefined) return;
      try {
        for (const { data, bytes } of waiting) {
          // `closeAll` no longer knows a connection whose client already left.
          if (closeRequested || pendingGeneration !== this.#pendingGeneration) break;
          waitingBytes -= bytes;
          dispatchMessage(target, data);
        }
      } finally {
        clearWaiting();
      }
    };

    const { heartbeatMs, heartbeatPayload, idleTimeoutMs } = this.#options;
    const heartbeat = route.heartbeat && heartbeatMs > 0;
    return {
      ...(heartbeat && this.#denoMode && heartbeatPayload === undefined && idleTimeoutMs > 0
        ? { idleTimeoutMs }
        : {}),
      ...(heartbeat && heartbeatPayload === undefined
        ? {
            onPong: (): void => {
              conn?.touch(this.#runtime.hrtime());
            },
          }
        : {}),
      maxMessageBytes: this.#options.maxMessageBytes,
      onOpen: (transport: IWebSocketTransport): void => {
        if (settled) return;
        settlePending();
        const opened = new WebSocketConnection(
          this.#runtime.uuid(),
          route.path,
          transport,
          this.#runtime.hrtime(),
          route.heartbeat && (!this.#denoMode || heartbeatPayload !== undefined),
        );
        attachConnectionLifecycle(opened, {
          maxBufferedBytes: this.#options.maxBufferedBytes,
          onClosing: () => {
            closeRequested = true;
            clearWaiting();
          },
          onSlowClient: () => {
            const message = 'websocket: client too slow';
            const metadata = { path: route.path, connectionId: opened.id };
            if (this.#logger === undefined) {
              this.#runtime.reportError?.({ level: 'warn', msg: message, ...metadata });
            } else {
              this.#logger.warn(message, metadata);
            }
          },
        });
        conn = opened;
        this.#connections.add(opened);
        const observer = realtimeObserverOf(this);
        if (observer !== undefined) {
          attachRealtimeObserver(opened, observer);
          observer.observe('open', true);
        }
        if (this.#requestBoundMode) {
          // Opened here, in the connection's own request, so the link's
          // socket and the heartbeat's timer belong to it.
          linked =
            this.#requestBound?.open(opened, (name, member) =>
              this.#rooms.isMember(name, member),
            ) ?? true;
          stopHeartbeat = startConnectionHeartbeat(
            this.#runtime,
            {
              heartbeatMs: this.#options.heartbeatMs,
              heartbeatPayload: this.#options.heartbeatPayload,
              idleTimeoutMs: this.#options.idleTimeoutMs,
            },
            opened,
          );
          this.#heartbeatStops.set(opened, stopHeartbeat);
        }
        dispatch(opened, () => {
          try {
            const result = handlers.onOpen?.(opened, context);
            if (isPromiseLike(result)) {
              if (!closeRequested) waiting = [];
              observeCallback(
                () =>
                  Promise.resolve(result).then(
                    () => flushWaiting(opened),
                    (error: unknown) => failOpen(opened, error),
                  ),
                (error: unknown) => report(opened, error),
              );
            }
          } catch (error) {
            failOpen(opened, error);
          }
        });
        if (!linked) {
          // Without its link the connection receives nothing from its rooms:
          // closed, visibly, rather than left a silent member (1011).
          opened.close(CLOSE_INTERNAL_ERROR, 'Backplane link unavailable');
        }
      },

      onMessage: (data: string | Uint8Array): void => {
        const target = conn;
        if (target === null || closeRequested || openFailed) return;
        target.touch(this.#runtime.hrtime());

        const limit = this.#options.maxMessageBytes;
        const bytes = limit === 0 ? 0 : frameByteLength(data);
        if (bytes > limit) {
          clearWaiting();
          target.close(CLOSE_MESSAGE_TOO_BIG, 'Message too large');
          return;
        }

        if (isHeartbeatEcho(data, this.#options, route.heartbeat)) return;

        if (waiting !== undefined) {
          waitingBytes += bytes;
          if (limit !== 0 && (waitingBytes > limit || waiting.length >= MAX_WAITING_MESSAGES)) {
            clearWaiting();
            target.close(CLOSE_MESSAGE_TOO_BIG, 'Message too large');
          } else {
            waiting.push({ data, bytes });
          }
          return;
        }
        dispatchMessage(target, data);
      },

      onClose: (event): void => {
        if (closed) return;
        closed = true;
        // Settled first: a handshake that failed before onOpen still has to
        // release its slot, and that path has no connection to report on.
        settlePending();
        if (conn === null) {
          // The adapter accepted the upgrade and the handshake then failed.
          realtimeObserverOf(this)?.observe('open', false);
          return;
        }
        const closing = conn;
        closing.markClosed();
        try {
          stopHeartbeat();
        } catch (error: unknown) {
          // A runtime whose timer stop throws must not keep a closed peer
          // registered, counted against maxConnections, or holding its link.
          try {
            this.#logger?.warn('websocket: heartbeat stop failed on close', {
              error: describeError(error),
            });
          } catch {
            // The cleanup below still runs.
          }
        }
        this.#heartbeatStops.delete(closing);
        this.#connections.delete(closing);
        this.#rooms.evict(closing);
        realtimeObserverOf(closing)?.observe('close', !errored && event.code !== CLOSE_ABNORMAL);
        dispatch(closing, () => {
          invoke(closing, () => handlers.onClose?.(closing, event));
        });
        // After the handler, so a "member left" broadcast from onClose still
        // travels over this connection's own link, in order.
        this.#requestBound?.close(closing);
      },

      onError: (error: Error): void => {
        if (conn === null) {
          return;
        }
        errored = true;
        report(conn, error, { fromSocket: true });
      },
    };
  }
}

/**
 * Builds the context handed to `onOpen` from the upgrade request.
 *
 * @param request - The upgrade request
 * @param protocol - The negotiated subprotocol, when one was selected
 * @param principal - The authenticated principal, when one authenticated the
 *   upgrade. When absent the `user` key is omitted entirely rather than set to
 *   `undefined`, keeping the context `exactOptionalPropertyTypes`-clean:
 *   `'user' in context` is `false` for an anonymous connection.
 * @returns The connection context
 * @since 0.1.0
 */
export function buildContext(
  request: Request,
  protocol: string | undefined,
  principal?: IPrincipal,
): WebSocketConnectionContext {
  const url = new URL(request.url);
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams) {
    query[key] = value;
  }

  // Assembled with conditional spreads rather than explicit `undefined`
  // values so `exactOptionalPropertyTypes` is never violated: an anonymous
  // upgrade leaves the `user` key ABSENT (`'user' in context === false`), and
  // a protocol-less one leaves `protocol` absent, exactly as before.
  return {
    url: request.url,
    path: url.pathname,
    query,
    headers: new Headers(request.headers),
    ...(protocol === undefined ? {} : { protocol }),
    ...(principal === undefined ? {} : { user: principal }),
  };
}

/** The thrown value as an `Error`. A value that cannot become text is described. */
function toError(thrown: unknown): Error {
  try {
    return thrown instanceof Error ? thrown : new Error(String(thrown));
  } catch {
    return new Error(describeError(thrown));
  }
}
