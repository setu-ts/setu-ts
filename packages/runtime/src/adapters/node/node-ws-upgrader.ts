/**
 * Node WebSocket upgrade — completes an RFC 6455 handshake on the raw
 * `upgrade` event of the `node:http` server that `@hono/node-server`'s
 * `serve()` returns, using `ws`.
 *
 * **Why not `@hono/node-ws`, and why not node-server's built-in `websocket`
 * option.** Both drive the handshake through Hono's request context: the former
 * requires a concrete `Hono` app instance (verified against its shipped types,
 * which declare `createNodeWebSocket({ app: Hono<any, any, any> })`) and
 * peer-depends on `@hono/node-server@^1.19.11` while this package pins `^2`; the
 * latter reaches the application through `c.env` plus private connection
 * symbols. {@linkcode NodeHttpAdapter} hands `serve()` a bare fetch *function*,
 * never a Hono app, so neither path applies. The raw `upgrade` event uses only
 * public Node APIs and stays independent of node-server internals.
 *
 * `ws` is an optional dependency (AI_GUIDELINES §12.2): inject a module through
 * {@linkcode adaptWsModule}, or let {@linkcode loadWsModule} import it lazily on
 * the first upgrade.
 *
 * @module
 * @since 0.2.0
 */

import type {
  IWebSocketTransport,
  ResponseSnapshot,
  WebSocketEventSink,
  WebSocketReadyState,
} from '@setu-ts/common';
import {
  ABNORMAL_CLOSURE,
  closeWebSocket,
  exposeBufferedAmount,
  normalizeFrame,
  toTransportError,
} from '../shared/web-socket-transport.ts';
import { refuseWebSocket } from '../shared/websocket-upgrade.ts';

// Hoisted decoder — avoids a per-message allocation on the hot path, matching
// the shared fetch mapping (AI_GUIDELINES §14).
const decoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Structural facades over `ws`
// ---------------------------------------------------------------------------

/**
 * A `ws` socket, narrowed to what this adapter drives. Declared structurally so
 * the package never takes a type dependency on `@types/ws`.
 *
 * @since 0.2.0
 */
export interface WsSocketLike {
  /** Numeric ready state, matching the web WebSocket API's values. */
  readonly readyState: number;
  /**
   * Bytes waiting to be written.
   * @since 0.15.0
   */
  readonly bufferedAmount?: number;
  /**
   * Sends a protocol ping.
   * @since 0.15.0
   */
  ping?(): void;
  /**
   * Sends a text or binary frame.
   *
   * @param data - The frame payload
   */
  send(data: string | Uint8Array): void;
  /**
   * Closes the socket.
   *
   * @param code - RFC 6455 close code
   * @param reason - Close reason
   */
  close(code?: number, reason?: string): void;
  /**
   * Subscribes to a socket event.
   *
   * @param event - Event name
   * @param listener - Event listener
   */
  on(event: string, listener: (...args: never[]) => void): void;
}

/**
 * A `ws` `WebSocketServer` in `noServer` mode, narrowed to what this adapter
 * drives.
 *
 * @since 0.2.0
 */
export interface WsServerLike {
  /**
   * Completes the handshake over an already-accepted TCP connection.
   *
   * @param request - The Node `IncomingMessage` from the `upgrade` event
   * @param socket - The raw duplex socket from the `upgrade` event
   * @param head - The bytes the HTTP parser already buffered
   * @param callback - Receives the completed socket
   */
  handleUpgrade(
    request: unknown,
    socket: unknown,
    head: unknown,
    callback: (ws: WsSocketLike) => void,
  ): void;
  /** Shuts the server down. */
  close(): void;
  /** The connected clients the adapter must terminate during forced shutdown. */
  readonly clients?: ReadonlySet<{ terminate(): void }>;
}

/**
 * The shape of the `ws` module this adapter uses.
 *
 * @since 0.2.0
 */
export interface WsModuleLike {
  /** The `WebSocketServer` constructor. */
  readonly WebSocketServer: new (options: {
    noServer: boolean;
    /**
     * Maximum inbound message bytes; zero is unlimited, absent uses the ws default.
     * @since 0.13.0
     */
    maxPayload?: number;
    handleProtocols?: (protocols: Set<string>) => string | false;
  }) => WsServerLike;
}

/**
 * The raw socket handed to a Node `upgrade` listener, narrowed to what a
 * refusal needs.
 *
 * @since 0.2.0
 */
export interface RawUpgradeSocket {
  /**
   * Writes to the socket.
   *
   * @param data - The bytes to write; a string is written as UTF-8 (since
   * 0.14.0 a refused upgrade also writes its body as bytes)
   */
  write(data: string | Uint8Array): void;
  /** Closes the socket. */
  destroy(): void;
  /**
   * Ends the socket after what was written has been flushed. Preferred over
   * {@linkcode RawUpgradeSocket.destroy} when present, so a refusal's body is
   * not cut off.
   * @since 0.14.0
   */
  end?(): void;
  /**
   * Runs a listener once. A refusal destroys the socket on `'finish'`, after
   * its bytes are flushed, so a client that never closes its side cannot hold
   * the descriptor open.
   * @since 0.14.0
   */
  once?(event: 'finish', listener: () => void): unknown;
  /**
   * Adds a listener. The adapter adds an `'error'` listener as soon as the
   * upgrade arrives, so a client that resets the connection cannot crash the
   * process with an unhandled `'error'` event.
   * @since 0.14.0
   */
  on?(event: 'error', listener: (error: unknown) => void): unknown;
  /**
   * Calls the listener once the socket has been idle for `ms`. A refusal
   * whose client never reads would otherwise never reach `'finish'`, holding
   * the descriptor and the unsent body.
   * @since 0.14.0
   */
  setTimeout?(ms: number, listener: () => void): unknown;
}

/** How long a refusal's socket may sit idle with bytes unsent before it is destroyed. */
const REFUSAL_IDLE_TIMEOUT_MS = 5_000;

// ---------------------------------------------------------------------------
// Module loading (inject-or-lazy, AI_GUIDELINES §12.2)
// ---------------------------------------------------------------------------

/**
 * Narrows an already-imported module to {@linkcode WsModuleLike}.
 *
 * Split from {@linkcode loadWsModule} so the validation branches are unit-testable
 * with a hand-built fake, leaving only the one `import()` line behind a guarded
 * real-import test.
 *
 * @param module - The imported module namespace
 * @returns The narrowed module
 * @throws {TypeError} If the module does not expose a `WebSocketServer` constructor
 * @example
 * ```typescript
 * import * as ws from 'ws';
 * const adapter = new NodeHttpAdapter(undefined, adaptWsModule(ws));
 * ```
 * @since 0.2.0
 */
export function adaptWsModule(module: unknown): WsModuleLike {
  if (typeof module !== 'object' || module === null) {
    throw new TypeError('The "ws" module did not resolve to a module namespace');
  }

  const candidate = (module as { WebSocketServer?: unknown }).WebSocketServer;
  if (typeof candidate !== 'function') {
    throw new TypeError('The "ws" module does not export a WebSocketServer constructor');
  }

  return { WebSocketServer: candidate as WsModuleLike['WebSocketServer'] };
}

/**
 * Lazily imports `ws` and narrows it.
 *
 * @returns The narrowed `ws` module
 * @throws {Error} If `ws` is not installed, with the install command in the message
 * @since 0.2.0
 */
export async function loadWsModule(): Promise<WsModuleLike> {
  let module: unknown;
  try {
    module = await import('ws');
  } catch (cause) {
    throw new Error(
      'WebSocket support on Node requires the "ws" package. Install it with ' +
        '`npm install ws` (or `deno add npm:ws`).',
      { cause },
    );
  }
  return adaptWsModule(module);
}

// ---------------------------------------------------------------------------
// Transport + binding
// ---------------------------------------------------------------------------

/** Numeric ready states, matching the web WebSocket API's values. */
const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;

/**
 * Maps a `ws` numeric ready state to the framework's named state.
 *
 * @param state - The numeric ready state
 * @returns The named ready state
 * @since 0.2.0
 */
export function toWsReadyState(state: number): WebSocketReadyState {
  switch (state) {
    case WS_CONNECTING:
      return 'connecting';
    case WS_OPEN:
      return 'open';
    case WS_CLOSING:
      return 'closing';
    default:
      return 'closed';
  }
}

/**
 * Wraps a `ws` socket as an {@linkcode IWebSocketTransport}.
 *
 * @param socket - The `ws` socket
 * @returns The normalized transport
 * @since 0.2.0
 */
export function createWsTransport(socket: WsSocketLike): IWebSocketTransport {
  const transport: IWebSocketTransport = {
    // eslint-disable-next-line no-restricted-syntax -- one transport per connection, not per request
    get readyState(): WebSocketReadyState {
      return toWsReadyState(socket.readyState);
    },
    send(data: string | Uint8Array): void {
      socket.send(data);
    },
    close(code?: number, reason?: string): void {
      closeWebSocket(socket, code, reason);
    },
  };
  exposeBufferedAmount(transport, socket);
  if (socket.ping !== undefined) transport.ping = () => socket.ping?.();
  return transport;
}

/**
 * Binds a `ws` socket's events to a sink.
 *
 * `ws` delivers a completed socket already open, so `onOpen` fires immediately
 * rather than waiting for an event that will never arrive. Its `close` reason
 * arrives as a `Buffer`, and binary frames as a `Buffer` too — both are
 * `Uint8Array` subclasses, so the shared frame normalization handles them.
 *
 * @param socket - The `ws` socket
 * @param sink - The sink to drive
 * @since 0.2.0
 */
export function bindWsSocketToSink(socket: WsSocketLike, sink: WebSocketEventSink): void {
  socket.on('message', (...args: never[]): void => {
    const [data, isBinary] = args as unknown as [unknown, boolean | undefined];
    // `ws` hands text frames over as Buffers too, distinguishing them only via
    // the isBinary flag, so a text frame is decoded rather than passed as bytes.
    const frame = normalizeFrame(data);
    if (isBinary === false && frame instanceof Uint8Array) {
      sink.onMessage(decoder.decode(frame));
      return;
    }
    sink.onMessage(frame);
  });

  socket.on('close', (...args: never[]): void => {
    const [code, reason] = args as unknown as [number | undefined, unknown];
    const decoded = reason instanceof Uint8Array ? decoder.decode(reason) : '';
    sink.onClose({ code: code ?? ABNORMAL_CLOSURE, reason: decoded });
  });

  socket.on('error', (...args: never[]): void => {
    sink.onError(toTransportError(args[0]));
  });

  if (sink.onPong !== undefined) {
    socket.on('pong', () => sink.onPong?.());
  }
  sink.onOpen(createWsTransport(socket));
}

/**
 * An event emitter that can report raw HTTP upgrades — the one capability this
 * adapter needs from the `node:http` server that `serve()` returns.
 *
 * @since 0.2.0
 */
export interface UpgradeEmitter {
  /**
   * Subscribes to the raw `upgrade` event.
   *
   * @param event - Always `'upgrade'`
   * @param listener - Receives the incoming message, raw socket, and buffered head
   */
  on(event: 'upgrade', listener: (...args: never[]) => void): unknown;
}

/**
 * Probes a server handle for the raw `upgrade` event.
 *
 * `serve()` returns node-server's `ServerType` union of `node:http` and
 * `node:http2` servers, whose `on` overloads are declared with `any` listeners
 * and so cannot be expressed on {@linkcode NodeServer} without a variance
 * conflict. Probing here keeps the published interface clean and confines the
 * narrowing to one boundary.
 *
 * @param server - The server handle returned by `serve()`
 * @returns The emitter, or `null` when the handle emits no events (e.g. a test fake)
 * @since 0.2.0
 */
export function asUpgradeEmitter(server: unknown): UpgradeEmitter | null {
  if (typeof server !== 'object' || server === null) {
    return null;
  }
  const candidate = server as { on?: unknown };
  if (typeof candidate.on !== 'function') {
    return null;
  }
  return candidate as UpgradeEmitter;
}

/**
 * A Node `IncomingMessage`, narrowed to what building an upgrade `Request`
 * needs.
 *
 * @since 0.2.0
 */
export interface NodeIncomingMessage {
  /** The request target (path plus query), as Node reports it. */
  readonly url?: string | undefined;
  /** The HTTP method. */
  readonly method?: string | undefined;
  /** Raw headers, as Node's lowercase-keyed object. */
  readonly headers: Record<string, string | string[] | undefined>;
  /** Every header as received; both `Host` lines of a request that has two. */
  readonly rawHeaders?: readonly string[];
}

/** A lowercase host name, with a port in the range the fast path accepts. */
const PLAIN_HOST = /^[a-z0-9._-]+(?::(?:[1-5]\d{3,4}|[6-9]\d{3}))?$/;
/** An origin-form target the fast path keeps as written. */
const PLAIN_TARGET = /^\/[!#$&-;=?-[\]_a-z~]*$/;
/** A `.` or `..` path segment, which `URL` would resolve. */
const DOT_SEGMENT = /\/\.\.?(?:[/?#]|$)/;
/** A percent-encoded `.` or `..` path segment, which `URL` would also resolve. */
const ENCODED_DOT_SEGMENT = /\/(?:%2e(?:\.|%2e)?|\.%2e)(?=[/?#]|$)/i;

/**
 * Refuses a target whose path `URL` would rewrite: a backslash, which it reads
 * as `/`, or a percent-encoded dot segment, which it resolves.
 *
 * @param target - The request-target
 */
function validateRequestTarget(target: string): void {
  const query = target.indexOf('?');
  const backslash = target.indexOf('\\');
  if (backslash !== -1 && (query === -1 || backslash < query)) {
    throw new TypeError('Backslash in request path');
  }
  const path = query === -1 ? target : target.slice(0, query);
  if (path.includes('%') && ENCODED_DOT_SEGMENT.test(path)) {
    throw new TypeError('Encoded dot segment in request path');
  }
}

/**
 * Builds an upgrade request's URL from its `Host` and request-target with the
 * rules of `@hono/node-server` 2.1.13's `buildUrl`, so the two entry points
 * agree. It refuses a `Host` whose parsed hostname is not the `Host` itself
 * (one that adds a path, query, fragment or userinfo, or does not parse), a
 * backslash or percent-encoded dot segment in the path, and an origin-form
 * target that does not start with `/`. An empty `Host` is refused too; the
 * plain path reads one as the listen hostname, when the server has one.
 *
 * The copy is of 2.1.13 only: `node-ws-upgrader-upstream.test.ts` fingerprints
 * the installed release's `src/url.ts` block and its WebSocket
 * `createUpgradeRequest`, and fails when a newer release changes either.
 *
 * @param host - The `Host` value
 * @param target - The request-target
 * @returns The URL
 * @throws {TypeError} When the host or target cannot form the URL
 */
function upgradeUrl(host: string, target: string): string {
  if (target[0] !== '/' && (target.startsWith('http://') || target.startsWith('https://'))) {
    validateRequestTarget(target);
    return new URL(target).href;
  }
  const url = `http://${host}${target}`;
  if (!PLAIN_HOST.test(host)) {
    validateRequestTarget(target);
    const parsed = new URL(url);
    const bare = (host.includes(':') ? host.replace(/:\d+$/, '') : host).toLowerCase();
    if (parsed.hostname !== bare) {
      throw new TypeError('Invalid host header');
    }
    return parsed.href;
  }
  if (target.length === 0) return `${url}/`;
  if (target[0] !== '/') throw new TypeError('Invalid URL');
  if (!PLAIN_TARGET.test(target) || DOT_SEGMENT.test(target)) {
    validateRequestTarget(target);
    return new URL(url).href;
  }
  return url;
}

/**
 * Reconstructs a web-standard `Request` from Node's `upgrade` event arguments,
 * so the upgrade router sees the same shape on every runtime.
 *
 * No body is attached, which keeps the request undisturbed for the handshake;
 * the adapter refuses an upgrade that announces one. A missing `Host` reads as
 * `localhost`; an empty one is refused. The URL follows the plain HTTP path's
 * rules (`@hono/node-server` 2.1.13), so a `Host` that adds a path, query or
 * fragment cannot change the path. An absolute-form target is the URL and
 * replaces the `Host` (RFC 9112 §3.2.2), which the adapter has already checked.
 *
 * @param incoming - The Node request from the `upgrade` event
 * @returns The equivalent web-standard request
 * @throws {TypeError} When the `Host`, target or method cannot form a request
 * @since 0.2.0
 */
export function createUpgradeRequest(incoming: NodeIncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }

  const hostHeader = headers.get('host') ?? 'localhost';
  const target = incoming.url ?? '/';
  return new Request(upgradeUrl(hostHeader, target), {
    method: incoming.method ?? 'GET',
    headers,
  });
}

/**
 * Owns the `ws` server for one Node HTTP adapter and performs the handshake.
 *
 * Split out of the adapter so the adapter keeps its single responsibility
 * (mapping HTTP) and so the handshake's branches are measurable in isolation.
 * The `ws` server is created on the first accepted upgrade — a plain HTTP
 * application therefore never loads the optional dependency at all.
 *
 * @since 0.2.0
 */
export class NodeUpgradeCoordinator {
  #module: WsModuleLike | null;
  readonly #servers = new Map<number | undefined, WsServerLike>();
  /** Closed servers retained until their remaining clients are terminated. */
  readonly #closingServers = new Set<WsServerLike>();
  #pendingProtocol: string | undefined;

  /**
   * Creates the coordinator.
   *
   * @param module - An injected `ws` module; omit to load it lazily
   */
  constructor(module?: WsModuleLike) {
    this.#module = module ?? null;
  }

  /**
   * `ws` selects the subprotocol through this callback rather than through
   * `handleUpgrade`, so the already-negotiated choice is handed over via
   * `#pendingProtocol`. `handleUpgrade` resolves protocols synchronously, so no
   * other upgrade can interleave between the assignment and this read.
   */
  readonly #selectProtocol = (): string | false => {
    return this.#pendingProtocol ?? false;
  };

  /** Whether a `ws` server has been created yet. */
  get hasServer(): boolean {
    return this.#servers.size > 0;
  }

  /**
   * Completes the RFC 6455 handshake over an already-accepted TCP connection
   * and binds the resulting socket to the decision's sink.
   *
   * @param incoming - The Node request from the `upgrade` event
   * @param socket - The raw duplex socket
   * @param head - The bytes the HTTP parser already buffered
   * @param sink - The sink to bind the completed socket into
   * @param protocol - The negotiated subprotocol to echo, when one was selected
   * @throws {Error} If `ws` is not installed
   */
  async handshake(
    incoming: NodeIncomingMessage,
    socket: unknown,
    head: unknown,
    sink: WebSocketEventSink,
    protocol?: string,
  ): Promise<void> {
    if (this.#module === null) {
      this.#module = await loadWsModule();
    }
    if (
      typeof socket === 'object' &&
      socket !== null &&
      'destroyed' in socket &&
      socket.destroyed === true
    ) {
      refuseWebSocket(sink, 'Handshake refused');
      return;
    }
    const limit = sink.maxMessageBytes;
    let server = this.#servers.get(limit);
    if (server === undefined) {
      server = new this.#module.WebSocketServer({
        noServer: true,
        handleProtocols: this.#selectProtocol,
        ...(limit === undefined ? {} : { maxPayload: limit }),
      });
      this.#servers.set(limit, server);
    }

    let bound = false;
    this.#pendingProtocol = protocol;
    try {
      server.handleUpgrade(incoming, socket, head, (ws) => {
        bound = true;
        bindWsSocketToSink(ws, sink);
      });
    } finally {
      this.#pendingProtocol = undefined;
    }
    if (!bound) refuseWebSocket(sink, 'Handshake refused');
  }

  /** Shuts down the `ws` server, when one was ever created. */
  close(): void {
    for (const server of this.#servers.values()) {
      server.close();
      this.#closingServers.add(server);
    }
    this.#servers.clear();
  }

  /** Terminates every remaining client across all created WebSocket servers. */
  terminateClients(): void {
    for (const server of [...this.#servers.values(), ...this.#closingServers]) {
      for (const client of server.clients ?? []) client.terminate();
    }
    this.#closingServers.clear();
  }
}

/**
 * Reason phrases for the statuses a refused upgrade can carry. A status not
 * listed is written with an empty reason phrase, which RFC 9112 §4 allows.
 * A table rather than `node:http`'s `STATUS_CODES`: this module is loaded
 * wherever the Node adapter is, and must not pull a `node:http` import in.
 */
const REASON_PHRASES: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  407: 'Proxy Authentication Required',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  414: 'URI Too Long',
  415: 'Unsupported Media Type',
  421: 'Misdirected Request',
  422: 'Unprocessable Entity',
  426: 'Upgrade Required',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
  451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

/** The status line for a status, with its reason phrase where one is known. */
function statusLine(status: number): string {
  return `HTTP/1.1 ${status} ${REASON_PHRASES[status] ?? ''}\r\n`;
}

/**
 * Refuses an upgrade on the raw socket, since there is no `Response` object to
 * return on Node's `upgrade` path. Used for the fixed refusals (no handler, a
 * failed handshake); a refusal the application answered is written whole by
 * {@linkcode writeRawUpgradeResponse}.
 *
 * @param socket - The raw duplex socket
 * @param status - The HTTP status to answer with
 * @since 0.2.0 (reason phrases from a status table since 0.14.0)
 */
export function rejectRawUpgrade(socket: RawUpgradeSocket, status: number): void {
  socket.write(`${statusLine(status)}Connection: close\r\n\r\n`);
  socket.destroy();
}

/** Headers the writer computes itself rather than copying from the snapshot. */
const COMPUTED_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'connection',
  'set-cookie',
]);

/**
 * Writes the framework's response to a refused upgrade onto the raw socket and
 * closes it, so Node sends what Bun and Deno send: the status with its reason
 * phrase, every header (each `Set-Cookie` on its own line), and the body. The
 * snapshot's own framing headers are replaced by a `content-length` of the
 * body and `connection: close`. A streamed body is cancelled and sent empty.
 * A status outside 200–599 is answered as 500. The socket is ended, then
 * destroyed once the bytes are flushed, or once it has been idle for 5 s
 * (a client that never reads a large body).
 *
 * @param socket - The raw duplex socket
 * @param snapshot - The framework response the pipeline produced
 * @internal - Not exported from package index
 */
export function writeRawUpgradeResponse(
  socket: RawUpgradeSocket,
  snapshot: ResponseSnapshot,
): void {
  let body: Uint8Array;
  if (snapshot.streaming) {
    void snapshot.body.cancel().catch(() => undefined);
    body = new Uint8Array(0);
  } else if (snapshot.body === null) {
    body = new Uint8Array(0);
  } else if (typeof snapshot.body === 'string') {
    body = new TextEncoder().encode(snapshot.body);
  } else {
    body = snapshot.body;
  }
  // A `Response` can only carry 200–599; Bun, Deno and Node's own path refuse
  // anything else, so a status no `Response` could hold is answered as 500.
  const status = snapshot.status;
  const valid = Number.isInteger(status) && status >= 200 && status <= 599;
  let head = statusLine(valid ? status : 500);
  snapshot.headers.forEach((value, name) => {
    if (!COMPUTED_HEADERS.has(name)) head += `${name}: ${value}\r\n`;
  });
  for (const cookie of snapshot.headers.getSetCookie()) head += `set-cookie: ${cookie}\r\n`;
  head += `content-length: ${body.length}\r\nconnection: close\r\n\r\n`;
  socket.write(head);
  if (body.length > 0) socket.write(body);
  if (socket.end === undefined) {
    socket.destroy();
    return;
  }
  socket.once?.('finish', () => socket.destroy());
  socket.setTimeout?.(REFUSAL_IDLE_TIMEOUT_MS, () => socket.destroy());
  socket.end();
}
