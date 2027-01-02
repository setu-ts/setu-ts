/**
 * Node HTTP server adapter — implements {@linkcode IHttpAdapter} using
 * `@hono/node-server` (Hono's platform serve layer).
 *
 * Uses an injectable {@linkcode NodeServeHost} interface that exposes
 * `serve({ fetch, port, hostname })` defaulting to a lazy import of
 * `@hono/node-server` (a regular dependency of this package, so a bare install
 * can serve on Node). This allows unit testing without a real Node
 * server. `serve()` is called with node-server's own defaults, which install
 * its lightweight `Request`/`Response` as globals — see the note on
 * `defaultNodeServeHost`.
 *
 * @module
 */

import { createServer } from 'node:http';
import type { ServerOptions } from 'node:http';
import type { SecureServerOptions } from 'node:http2';
import type {
  IHttpAdapter,
  IRequest,
  IResponse,
  ResponseSnapshot,
  ServerHandle,
  WebSocketUpgradeIntent,
  WebSocketUpgradeRouter,
} from '@setu-ts/common';
import { isWebSocketHandshakeMethod } from '../shared/handshake-headers.ts';
import {
  isWebSocketUpgradeRequest,
  OptionalDependencyUnavailableError,
  serializeError,
  upgradeIntentOf,
} from '@setu-ts/common';
import {
  bodyReceived,
  mapSnapshotToWebResponse,
  mapWebRequestToFrameworkRequest,
} from '../shared/fetch-mapping.ts';
import { readAdapterOptions, readListenArgs } from '../shared/adapter-options.ts';
import type { HttpAdapterOptions, Http2TlsOptions } from '../shared/adapter-options.ts';
import type { PEER_ADDRESS } from './node-peer.ts';
import { peerAddressOf } from './node-peer.ts';
import {
  createRefusalHandler,
  createServeErrorHandler,
  refusal,
  refuseRequest,
} from '../shared/refused-request.ts';
import { refuseNodeHost } from '../shared/host-header.ts';
import { closesWithResponse, hasArrived } from '../shared/drain-connection.ts';
import type { DrainedBody } from '../shared/drain-connection.ts';
import { UpgradeRouterStore } from '../shared/upgrade-router-store.ts';
import {
  finishUpgradeRequest,
  refuseWebSocket,
  trackWebSocketUpgrade,
} from '../shared/websocket-upgrade.ts';
import type { NodeIncomingMessage, RawUpgradeSocket, WsModuleLike } from './node-ws-upgrader.ts';
import {
  asUpgradeEmitter,
  createUpgradeRequest,
  NodeUpgradeCoordinator,
  rejectRawUpgrade,
  writeRawUpgradeResponse,
} from './node-ws-upgrader.ts';

// ---------------------------------------------------------------------------
// Host seam — what the adapter depends on
// ---------------------------------------------------------------------------

/**
 * The writable half of a Node exchange, as far as this adapter touches it:
 * `@hono/node-server` writes every response's status and headers through one
 * `writeHead(status, headers)` call.
 */
export interface NodeOutgoing {
  /**
   * Writes the status line and headers. Typed loosely so Node's own
   * `(status, statusMessage?, headers?)` overloads satisfy it.
   *
   * @param status - The response status
   * @param rest - An optional status message and the header record
   * @returns Whatever the underlying response returns
   */
  writeHead(status: number, ...rest: unknown[]): unknown;
  /**
   * Queues trailers to send after the body. Present on node-server's HTTP/2
   * response (`Http2ServerResponse`); the adapter writes trailers only on an
   * HTTP/2 request, where it is.
   *
   * @param headers - The trailer fields
   */
  addTrailers?(headers: Readonly<Record<string, string>>): void;
  /**
   * Destroys the response's connection. Present on Node's responses; the
   * adapter calls it when a streamed body fails, so the client sees the
   * response cut off rather than ended.
   * @since 0.14.0
   */
  destroy?(): void;
  /**
   * Whether the connection stays open after this response. The adapter clears
   * it during the drain, and Node then writes `Connection: close`.
   * @since 0.15.0
   */
  shouldKeepAlive?: boolean;
  /** `close` fires once the response is out or its connection is gone. */
  once?(event: 'close', listener: () => void): unknown;
  /** Whether the exchange has already closed. */
  readonly destroyed?: boolean;
  /**
   * The HTTP/2 stream behind an `Http2ServerResponse`. A failed body resets
   * it with an error code: `destroy()` sends `RST_STREAM(NO_ERROR)`, which an
   * HTTP/2 client reads as a clean end of a truncated response.
   * @since 0.14.0
   */
  readonly stream?: { close?(code?: number): void; readonly destroyed?: boolean };
}

/** HTTP/2 `INTERNAL_ERROR` (RFC 9113 §7), the reset for a failed response body. */
const HTTP2_INTERNAL_ERROR = 2;

/**
 * How a failed streamed body ends its response: an HTTP/2 stream is reset
 * with `INTERNAL_ERROR`, so the client sees a failure rather than a clean
 * end; an HTTP/1.1 response destroys its connection.
 *
 * @param outgoing - The Node response
 * @returns The function that ends it, or `undefined` when it has neither
 * @internal - Not exported from package index
 */
export function failedBodyEnd(outgoing: NodeOutgoing | undefined): (() => void) | undefined {
  const stream = outgoing?.stream;
  if (typeof stream?.close === 'function') {
    return () => stream.close!(HTTP2_INTERNAL_ERROR);
  }
  return outgoing?.destroy?.bind(outgoing);
}

/**
 * The second argument `@hono/node-server` passes to a fetch callback.
 */
export interface NodeFetchEnv {
  /** The incoming request: its socket peer, its HTTP version, and any peer the listener recorded. */
  readonly incoming?: {
    readonly socket?: { readonly remoteAddress?: string | undefined };
    readonly httpVersion?: string;
    /** Every header as received, for the one `Host` rule. */
    readonly rawHeaders?: readonly string[];
    /** The request-target. */
    readonly url?: string | undefined;
    /** Lowercase-keyed headers, for the framing of a body during the drain. */
    readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
    /** Whether the whole request, body included, has arrived. */
    readonly complete?: boolean;
    /** Present on `node:http2`'s compatibility request only: its stream. */
    readonly stream?: unknown;
    readonly [PEER_ADDRESS]?: string | undefined;
  };
  /** The Node response the reply is written to. */
  readonly outgoing?: NodeOutgoing;
}

/**
 * Whether a request arrived on an HTTP/2 stream, which alone can carry
 * response trailers. Read from the request object `node:http2` builds — its
 * `stream` — never from `httpVersion`, which an HTTP/1.1 request line sets
 * (`POST / HTTP/2.0` parses as version 2.0 on `node:http`).
 *
 * @param incoming - node-server's incoming request, when served by it
 * @returns `true` for an `Http2ServerRequest`
 * @internal Exported for its tests only.
 */
export function isHttp2Stream(incoming: NodeFetchEnv['incoming']): boolean {
  return typeof incoming?.stream === 'object' && incoming.stream !== null;
}

/** The body of a request Node received, for the drain's rule. */
const drainedBody = (incoming: NonNullable<NodeFetchEnv['incoming']>): DrainedBody => ({
  transferEncoding: incoming.headers?.['transfer-encoding'],
  contentLength: incoming.headers?.['content-length'],
  received: () => incoming.complete === true,
});

/**
 * The fetch callback handed to {@linkcode NodeServeHost.serve}.
 *
 * @param request - The web request
 * @param env - node-server's per-request environment, when served by it
 * @returns The web response
 */
export type NodeFetchCallback = (
  request: Request,
  env?: NodeFetchEnv,
) => Response | Promise<Response>;

/**
 * Minimal interface covering the `@hono/node-server` `serve()` operation.
 * Inject this interface to test the adapter without a real Node server.
 */
export interface NodeServeHost {
  /**
   * Starts an HTTP server.
   *
   * @param options - Server options including `fetch`, `port`, `hostname`
   * @returns A promise resolving to the server only once its port is bound
   * @throws The native bind error when the port cannot be bound. Injected hosts
   * must also wait for binding before resolving.
   */
  serve(options: {
    // Spelled out rather than naming the internal NodeFetchCallback, so this
    // published interface references no type the barrel does not export.
    fetch: (
      request: Request,
      env?: {
        readonly incoming?: {
          readonly socket?: { readonly remoteAddress?: string | undefined };
          readonly httpVersion?: string;
        };
        readonly outgoing?: {
          writeHead(status: number, ...rest: unknown[]): unknown;
          addTrailers?(headers: Readonly<Record<string, string>>): void;
        };
      },
    ) => Response | Promise<Response>;
    port: number;
    hostname?: string;
    overrideGlobalObjects?: boolean;
    /**
     * Serve HTTP/2 beside HTTP/1.1 — `true` for cleartext on one port, TLS
     * material for ALPN. An injected host that ignores it serves HTTP/1.1.
     * @since 0.13.0
     */
    http2?: true | Http2TlsOptions;
    /**
     * Answers and reports a request the server refuses before calling `fetch`,
     * such as a path with an encoded dot segment. An injected host that ignores
     * it answers with its own response.
     *
     * @since 0.15.0
     */
    refusalHandler?: (error: Error) => Response;
  }): Promise<NodeServer>;
}

/**
 * Node.js HTTP server handle (returned by `@hono/node-server` `serve()`).
 *
 * `serve()` returns node-server's `ServerType`, which is a `node:http.Server`
 * (or its HTTP/2 equivalents) — so the `upgrade` event this adapter needs for
 * WebSocket support is available on it.
 */
export interface NodeServer {
  /**
   * Stops the server and calls back when it is closed.
   * @param callback - Called with any native close error
   */
  close(callback?: (error?: Error) => void): void;
  /** Closes active HTTP/1 connections after the graceful bound. */
  closeAllConnections?(): void;
  /** Destroys tracked HTTP/2 sessions after the graceful bound. */
  forceCloseSessions?(): void;
  /**
   * Starts the drain: GOAWAY to every HTTP/2 session, in-flight requests left
   * to finish. Present on the HTTP/2 listeners this adapter builds.
   * @since 0.14.0
   */
  drain?(): void;
  /**
   * Closes keep-alive connections with no request in flight (`node:http`).
   * @since 0.14.0
   */
  closeIdleConnections?(): void;
}

/** The connection controls the adapter needs during forced shutdown. */
export interface NodeConnection {
  /** Destroys the underlying TCP connection. */
  destroy(): void;
  /** Removes a closed connection from adapter tracking. */
  once(event: 'close', listener: () => void): unknown;
}

/**
 * Default Node serve host — lazy-loads `@hono/node-server` on first `serve()`
 * call. Throws a clear error if the package is not installed.
 *
 * @internal - Not exported from package index
 */
const defaultNodeServeHost: NodeServeHost = {
  serve: async (options) => {
    // Lazy import — only loads when listen() is actually called. Guarded in
    // the SAME function (AI_GUIDELINES §12.2) so a Worker bundling this file
    // does not fail at build time when the server adapter is absent.
    let mod: typeof import('@hono/node-server');
    try {
      mod = await import('@hono/node-server');
    } catch (error) {
      throw new OptionalDependencyUnavailableError('@hono/node-server', {
        requiredBy: '@setu-ts/runtime',
        cause: error,
      });
    }
    // node-server's own `Request`/`Response` are installed as globals, which
    // is its default and what every Hono-on-Node deployment already runs.
    //
    // This was previously opted out of with `overrideGlobalObjects: false`,
    // on the stated grounds that overriding "would corrupt the shared
    // mapping". That does not survive checking (M87): node-server builds the
    // inbound request with its own `newRequest()` UNCONDITIONALLY, so the
    // mapping receives the same lightweight facade either way. What the flag
    // actually decided was the class backing `new Response(...)` inside
    // `mapSnapshotToWebResponse` — and node-server serves a response through
    // its synchronous fast path only when the object carries that class's
    // internal cache symbol. Opting out therefore forced EVERY response onto
    // the slow path, and made the kernel's synchronous request path
    // unrewarded, since the fast path is gated on both conditions at once.
    const { http2, ...serveOptions } = options;
    if (http2 !== undefined) return serveHttp2(mod, serveOptions, http2);
    return new Promise<NodeServer>((resolve, reject) => {
      const server = mod.serve(
        {
          ...serveOptions,
          createServer: ((serverOptions: ServerOptions) =>
            createServer(
              serverOptions,
              requestListenerFor(mod, serveOptions),
            )) as typeof createServer,
        },
        ready,
      );
      function ready(): void {
        server.removeListener('error', failed);
        resolve(server);
      }
      function failed(error: Error): void {
        // node-server wraps its listening callback. This failed, closing server
        // has no remaining listening consumers, so remove that wrapper too.
        server.removeAllListeners('listening');
        server.close();
        reject(error);
      }
      server.once('error', failed);
    });
  },
};

/** The `serve()` options the default host forwards, without `http2`. */
type ServeOptions = Omit<Parameters<NodeServeHost['serve']>[0], 'http2'>;

/**
 * Builds node-server's request listener with the adapter's `refusalHandler`.
 * `serve()` builds one too but does not forward an `errorHandler`, so each server is
 * created around this listener instead.
 *
 * @param mod - The loaded `@hono/node-server`
 * @param options - The serve options
 * @returns The request listener
 */
function requestListenerFor(
  mod: typeof import('@hono/node-server'),
  options: ServeOptions,
): ReturnType<typeof mod.getRequestListener> {
  return mod.getRequestListener(options.fetch, {
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    ...(options.overrideGlobalObjects === undefined
      ? {}
      : { overrideGlobalObjects: options.overrideGlobalObjects }),
    ...(options.refusalHandler === undefined
      ? {}
      : { errorHandler: createServeErrorHandler(mod.RequestError, options.refusalHandler) }),
  });
}

/**
 * Whether a request's headers announce a body: any `Transfer-Encoding`, or a
 * `Content-Length` other than zero.
 *
 * @param headers - Node's lowercase-keyed request headers
 * @returns `true` when the request carries a body
 */
function hasBody(headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  if (headers['transfer-encoding'] !== undefined) return true;
  const length = headers['content-length'];
  return length !== undefined && !/^\s*0+\s*$/.test(String(length));
}

/**
 * Starts the HTTP/2 listener (M139b §3.4). The listener module, and with it
 * every `node:http2` builtin, is loaded only here — never by a Worker, never
 * by an application that did not ask for HTTP/2.
 *
 * - TLS: node-server's own `serve()` over `http2.createSecureServer` with
 *   `allowHTTP1`, so ALPN picks `h2` or HTTP/1.1 and `upgrade` still fires.
 * - Cleartext: the shared-port listener, running the same request listener
 *   the other two use ({@link requestListenerFor}).
 *
 * @param mod - The loaded `@hono/node-server`
 * @param options - The serve options
 * @param http2 - `true`, or the TLS material
 * @returns The server, once bound
 */
async function serveHttp2(
  mod: typeof import('@hono/node-server'),
  options: ServeOptions,
  http2: true | Http2TlsOptions,
): Promise<NodeServer> {
  const listener = await import('./node-http2-listener.ts');
  if (http2 !== true) {
    return new Promise<NodeServer>((resolve, reject) => {
      const server = mod.serve(
        {
          ...options,
          createServer: ((serverOptions: SecureServerOptions) =>
            listener.createSecureServer(
              serverOptions,
              requestListenerFor(mod, options),
            )) as typeof listener.createSecureServer,
          serverOptions: { key: http2.key, cert: http2.cert, allowHTTP1: true },
        },
        ready,
      );
      // `close()` must also end the HTTP/2 sessions clients keep open, or they
      // hold the listener past shutdown (see `trackHttp2Sessions`).
      const closeSessions = listener.trackHttp2Sessions(
        server as unknown as Parameters<typeof listener.trackHttp2Sessions>[0],
      );
      const closeServer = server.close.bind(server);
      server.close = ((callback?: (error?: Error) => void) => {
        closeSessions();
        return closeServer(callback);
      }) as typeof server.close;
      (server as unknown as NodeServer).drain = () => closeSessions();
      (server as unknown as NodeServer).forceCloseSessions = () => closeSessions.destroy();
      function ready(): void {
        server.removeListener('error', failed);
        resolve(server);
      }
      function failed(error: Error): void {
        server.removeAllListeners('listening');
        server.close();
        reject(error);
      }
      server.once('error', failed);
    });
  }
  const server = listener.createCleartextHttp2Server(requestListenerFor(mod, options));
  return new Promise<NodeServer>((resolve, reject) => {
    const failed = (error: Error): void => {
      server.close();
      reject(error);
    };
    server.net.once('error', failed);
    server.net.listen(options.port, options.hostname, () => {
      server.net.removeListener('error', failed);
      resolve(server);
    });
  });
}

/**
 * Wraps a streaming body so the trailers are queued on the Node response
 * after its last chunk and before node-server ends the stream (M139b §3.3).
 * A rejecting trailers promise errors the stream, which resets it rather than
 * ending it as if it had succeeded.
 *
 * @param body - The response body
 * @param trailers - The trailers, resolving once the body ends
 * @param addTrailers - The Node response's `addTrailers`
 * @param onTrailersFailed - Reports a rejecting trailers promise, which no
 *   kernel guard sees (a body failure is reported by the kernel, not here)
 * @returns The wrapping stream
 */
export function streamWithTrailers(
  body: ReadableStream<Uint8Array>,
  trailers: Promise<Headers>,
  addTrailers: (headers: Readonly<Record<string, string>>) => void,
  onTrailersFailed?: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read();
      if (!next.done) {
        controller.enqueue(next.value);
        return;
      }
      const fields: Record<string, string> = {};
      let resolved: Headers;
      try {
        resolved = await trailers;
      } catch (error) {
        try {
          onTrailersFailed?.(error);
        } catch {
          // Reporting must not replace the failure that resets the stream.
        }
        throw error;
      }
      resolved.forEach((value, name) => {
        fields[name] = value;
      });
      if (Object.keys(fields).length > 0) addTrailers(fields);
      controller.close();
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * Wraps a streamed body so a source failure ends the connection without
 * node-server seeing an error. node-server's `handleResponseError` answers a
 * body error with `console.error(e)` — outside the application's logger and
 * its redaction — and writes `Error: <message>` into a response whose headers
 * are not yet sent. The kernel has already logged the failure through the
 * logger, so here the connection is destroyed and the wrapper ends instead of
 * erroring: node-server's writer finds a destroyed response, and the client
 * sees a cut-off response, never a clean end.
 *
 * @param body - The response body
 * @param destroy - Destroys this response's connection
 * @returns The wrapping stream
 * @internal - Not exported from package index
 */
export function destroyOnSourceError(
  body: ReadableStream<Uint8Array>,
  destroy: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let reading: Promise<void> = Promise.resolve();
  const pump = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    const next = await reader.read().catch(() => undefined);
    if (next === undefined) return;
    if (next.done) controller.close();
    else controller.enqueue(next.value);
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        void reader.closed
          .catch(async () => {
            // A read that already received bytes hands them on first. It rejects
            // when the reader has left by then.
            await reading.catch(() => undefined);
            destroy();
            controller.close();
          })
          .catch(() => {});
      },
      pull: (controller) => (reading = pump(controller)),
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

// ---------------------------------------------------------------------------
// Content-type parity
// ---------------------------------------------------------------------------

/**
 * Reports whether a web `Response` built from this snapshot would carry no
 * `content-type`.
 *
 * The Fetch standard gives only a string body an implied type
 * (`text/plain;charset=UTF-8`); byte and stream bodies get none, and Deno,
 * Bun and Workers send none. `@hono/node-server` instead writes
 * `text/plain; charset=UTF-8` for every body that lacks one, so a streamed or
 * byte response would reach a Node client labelled as text.
 *
 * @param snapshot - The framework response snapshot
 * @returns True when the body is bytes or a stream and no header names a type
 * @internal - Not exported from package index
 */
export function lacksNativeContentType(snapshot: ResponseSnapshot): boolean {
  if (snapshot.body === null || typeof snapshot.body === 'string') {
    return false;
  }
  const init = snapshot.responseInit?.headers;
  if (init === undefined) {
    return !snapshot.headers.has('content-type');
  }
  if (init instanceof Headers) {
    return !init.has('content-type');
  }
  const names = Array.isArray(init) ? init.map(([name]) => name) : Object.keys(init);
  return !names.some((name) => name.toLowerCase() === 'content-type');
}

/**
 * Removes the `content-type` node-server is about to add to one response.
 *
 * Wraps `writeHead` on this exchange only, for one call: node-server writes
 * the head exactly once per response, after it has built the header record
 * with its default type in it.
 *
 * @param outgoing - The Node response for this exchange
 * @internal - Not exported from package index
 */
export function suppressDefaultContentType(outgoing: NodeOutgoing): void {
  const writeHead = outgoing.writeHead;
  outgoing.writeHead = function (status, ...rest) {
    outgoing.writeHead = writeHead;
    for (const arg of rest) {
      if (typeof arg === 'object' && arg !== null && !Array.isArray(arg)) {
        const headers = arg as Record<string, unknown>;
        for (const name of Object.keys(headers)) {
          if (name.toLowerCase() === 'content-type') {
            delete headers[name];
          }
        }
      }
    }
    return writeHead.call(this, status, ...rest);
  };
}

// ---------------------------------------------------------------------------
// Handle
// ---------------------------------------------------------------------------

/**
 * The most distinct handshake-failure messages one handle reports. A missing
 * `ws` produces one; the cap stops a hostile peer that varies the failure from
 * growing the set without bound.
 */
const MAX_REPORTED_HANDSHAKE_ERRORS = 16;

/**
 * Internal handle for a Node HTTP server.
 *
 * @internal - Not exported from package index
 */
export class NodeHttpServerHandle {
  /** The close in progress or done; every later `close()` waits for the same one. */
  closing: Promise<void> | undefined;
  #handler: ((request: IRequest) => IResponse | Promise<IResponse>) | null = null;
  #server: NodeServer | null = null;
  readonly #connections = new Set<NodeConnection>();
  readonly #upgrades = new UpgradeRouterStore();
  readonly #coordinator: NodeUpgradeCoordinator;
  readonly #maxBodyBytes: number | undefined;
  #draining = false;
  readonly #bufferedResponses = new Set<NodeOutgoing>();
  #allSent: PromiseWithResolvers<void> | undefined;
  readonly #reportError: ((record: Readonly<Record<string, unknown>>) => void) | undefined;
  /**
   * The listener's scheme: `https` only when this adapter terminates TLS. A
   * served request's URL is rewritten to it (V12-51).
   */
  readonly #scheme: 'http' | 'https';
  /**
   * Distinct handshake-failure messages already reported through this handle.
   * One `ws`-absent refusal per upgrade is the same fault; a client must not be
   * able to make the log grow by reconnecting, so a message reports once, and
   * the set is bounded.
   */
  readonly #reportedHandshakeErrors = new Set<string>();

  constructor(wsModule?: WsModuleLike, options?: HttpAdapterOptions) {
    this.#coordinator = new NodeUpgradeCoordinator(wsModule);
    this.#maxBodyBytes = options?.maxBodyBytes;
    this.#reportError = options?.reportError;
    const http2 = options?.http2;
    this.#scheme = http2 !== undefined && http2 !== true ? 'https' : 'http';
  }

  /**
   * Stores the handler set by `setHandler`.
   */
  setHandler(handler: (request: IRequest) => IResponse | Promise<IResponse>): void {
    this.#handler = handler;
  }

  /**
   * Stores the WebSocket upgrade router set by `setUpgradeRouter`.
   */
  setUpgradeRouter(router: WebSocketUpgradeRouter): void {
    this.#upgrades.set(router);
  }

  /**
   * Attaches the raw `upgrade` listener to a freshly-created server.
   *
   * A no-op when no upgrade router was installed (so a plain HTTP app never
   * loads `ws`) or when the server handle emits no events. The listener runs
   * the kernel middleware pipeline before performing the handshake (M70a).
   *
   * @param server - The server returned by `serve()`
   */
  attachUpgradeListener(server: NodeServer): void {
    const emitter = this.#upgrades.hasRouter ? asUpgradeEmitter(server) : null;
    if (emitter === null) {
      return;
    }

    emitter.on('upgrade', (...args: never[]): void => {
      const [incoming, socket, head] = args as unknown as [
        NodeIncomingMessage & { readonly socket?: { readonly remoteAddress?: string | undefined } },
        RawUpgradeSocket,
        unknown,
      ];
      // A client that resets the connection emits 'error' on this raw socket;
      // with no listener that event would end the process.
      socket.on?.('error', () => socket.destroy());
      // The listener cannot be async — Node ignores a returned promise — so the
      // rejection is handled here rather than escaping as an unhandled one.
      // `#handleUpgrade` is async, so a synchronous throw inside it also
      // arrives here instead of ending the process.
      void this.#handleUpgrade(incoming, socket, head).catch(() => {
        rejectRawUpgrade(socket, 500);
      });
    });
  }

  /**
   * M70a pipeline-first: run the kernel middleware pipeline BEFORE performing
   * the WebSocket handshake, so auth, metrics, and security headers apply
   * uniformly. The socket is raw here (not a fetch path), so we create the
   * web Request, map it to IRequest (threading raw), call the framework
   * handler, then check for UPGRADE_INTENT.
   *
   * The `Host` and target must form a URL the plain HTTP path would accept, a
   * WebSocket upgrade must be a GET, and no upgrade may carry a body, which
   * the rebuilt request would drop; anything else is refused with 400 before
   * the pipeline runs.
   */
  async #handleUpgrade(
    incoming: NodeIncomingMessage & {
      readonly socket?: { readonly remoteAddress?: string | undefined };
    },
    socket: RawUpgradeSocket,
    head: unknown,
  ): Promise<void> {
    const refused = refuseNodeHost(incoming);
    if (refused !== undefined) {
      const answer = refusal(this.#reportError, refused);
      writeRawUpgradeResponse(socket, { streaming: false, ...answer });
      return;
    }
    let request: Request;
    try {
      request = createUpgradeRequest(incoming);
    } catch {
      rejectRawUpgrade(socket, 400);
      return;
    }
    // A WebSocket handshake is a GET (RFC 6455 §4.1). Another protocol's
    // upgrade (h2c, say) also arrives here once a router is installed, and
    // keeps its method.
    if (!isWebSocketHandshakeMethod(request.method) && isWebSocketUpgradeRequest(request.headers)) {
      rejectRawUpgrade(socket, 400);
      return;
    }
    // The upgrade request carries no body, so one that has a body is refused
    // rather than handed on without it.
    if (hasBody(incoming.headers)) {
      rejectRawUpgrade(socket, 400);
      return;
    }
    const frameworkRequest = mapWebRequestToFrameworkRequest(
      request,
      this.#maxBodyBytes,
      incoming.socket?.remoteAddress,
      { scheme: this.#scheme, rebindAbortReason: true },
    );
    await this.#handleUpgradePipeline(incoming, frameworkRequest, socket, head);
  }

  async #handleUpgradePipeline(
    incoming: NodeIncomingMessage,
    frameworkRequest: IRequest,
    socket: RawUpgradeSocket,
    head: unknown,
  ): Promise<void> {
    if (!this.#handler) {
      rejectRawUpgrade(socket, 500);
      return;
    }

    const frameworkResponse = await finishUpgradeRequest(
      frameworkRequest,
      this.#handler,
      (response) => response,
    );

    // Check for UPGRADE_INTENT written by the kernel terminal handler on the
    // IRequest.
    const intent = upgradeIntentOf(frameworkRequest);

    if (intent === undefined) {
      // No upgrade intent — the handler returned a normal response (e.g. 401
      // from auth middleware). Send that response whole, as Bun and Deno do.
      writeRawUpgradeResponse(socket, frameworkResponse.snapshot());
      return;
    }

    // Upgrade intent found — perform the handshake.
    const upgrade = trackWebSocketUpgrade(intent.sink);
    try {
      await this.#coordinator.handshake(incoming, socket, head, upgrade.events, intent.protocol);
    } catch (cause) {
      // The kernel already accepted, so release whatever the consumer reserved
      // for this socket before refusing on the wire.
      this.#reportHandshakeFailure(cause);
      if (upgrade.refuse('Handshake failed')) rejectRawUpgrade(socket, 500);
    }
  }

  /**
   * Reports a handshake failure at most once per distinct message.
   *
   * Only this catch — a server-side fault (`ws` missing, or `ws` throwing) — is
   * reported. Node's listener catch and the Deno handshake catch are
   * client-triggerable and stay silent (plan §3.8c). The Workers catch is not
   * client-triggerable — the Workers adapter refuses a malformed handshake
   * before it, so it fires only when the platform cannot create the socket
   * pair, and answers 500 as this one does — but it lives in another adapter.
   * The record is
   * `serializeError` of the cause: the load error's message and stack, no
   * request data.
   *
   * @param cause - The thrown handshake failure
   */
  #reportHandshakeFailure(cause: unknown): void {
    const reportError = this.#reportError;
    if (reportError === undefined) return;
    const serialized = serializeError(cause);
    if (this.#reportedHandshakeErrors.has(serialized.message)) return;
    if (this.#reportedHandshakeErrors.size >= MAX_REPORTED_HANDSHAKE_ERRORS) return;
    this.#reportedHandshakeErrors.add(serialized.message);
    try {
      reportError({ level: 'error', msg: 'WebSocket handshake failed', ...serialized });
    } catch {
      // Reporting must never change the refusal that is already happening.
    }
  }

  /** Makes every later HTTP/1.1 response close its connection. */
  beginDrain(): void {
    this.#draining = true;
  }

  /** Shuts down the `ws` server, when one was ever created. */
  closeWebSocketServer(): void {
    this.#coordinator.close();
  }

  /** Tracks an accepted socket until it closes. */
  trackConnection(socket: NodeConnection): void {
    this.#connections.add(socket);
    socket.once('close', () => this.#connections.delete(socket));
  }

  /** Destroys all accepted TCP sockets remaining after graceful shutdown. */
  destroyConnections(): void {
    for (const socket of this.#connections) socket.destroy();
    this.#connections.clear();
  }

  /** Terminates remaining WebSocket clients after the graceful close bound. */
  terminateWebSocketClients(): void {
    this.#coordinator.terminateClients();
  }

  /** Reports a close that exceeded its bounded graceful and forced waits. */
  reportCloseWarning(): void {
    try {
      this.#reportError?.({ level: 'warn', msg: 'Node server close exceeded its 2000 ms bound' });
    } catch {
      // Reporting must not change shutdown completion.
    }
  }

  /**
   * Gets the underlying Node server (after listen is called).
   */
  get server(): NodeServer | null {
    return this.#server;
  }

  /**
   * Sets the server instance after listen.
   */
  set server(value: NodeServer | null) {
    this.#server = value;
  }

  /**
   * Creates the web-standard fetch handler for @hono/node-server.
   *
   * The framework handler (kernel pipeline) runs FIRST on every request.
   * After it returns, the adapter checks for an upgrade intent written by
   * the kernel terminal handler. WebSocket upgrades on Node arrive via the
   * raw `upgrade` event (not the fetch path), but the upgrade listener also
   * runs the framework handler first before handshaking.
   */
  createFetchHandler(): NodeFetchCallback {
    return (request: Request, env?: NodeFetchEnv): Response | Promise<Response> => {
      // Served requests only: an in-process `fetch` (no `env`) owns its URL
      // and has no connection to carry trailers.
      const incoming = env?.incoming;
      const refused = incoming === undefined ? undefined : refuseNodeHost(incoming);
      if (incoming !== undefined && refused !== undefined) {
        const closes =
          this.#draining && !isHttp2Stream(incoming) && hasArrived(drainedBody(incoming));
        if (closes && env?.outgoing !== undefined) env.outgoing.shouldKeepAlive = false;
        return refuseRequest(this.#reportError, refused);
      }
      const frameworkRequest =
        env === undefined
          ? mapWebRequestToFrameworkRequest(request, this.#maxBodyBytes)
          : mapWebRequestToFrameworkRequest(
              request,
              this.#maxBodyBytes,
              peerAddressOf(env.incoming),
              {
                scheme: this.#scheme,
                // A real HTTP/2 stream, never the request line's version: an
                // HTTP/1.1 request can claim `HTTP/2.0` and has no trailers.
                responseTrailers:
                  isHttp2Stream(env.incoming) && typeof env.outgoing?.addTrailers === 'function',
                // node-server aborts the served request with plain text; the
                // bridge raises it again as the platform's AbortError. An
                // in-process request owns its signal and is left alone.
                rebindAbortReason: true,
              },
            );

      if (!this.#handler) {
        return new Response('Handler not set', { status: 500 });
      }

      // Run the framework handler FIRST — middleware pipeline applies uniformly.
      //
      // Deliberately NOT `await`ed (M87). `@hono/node-server` serves a
      // response through its `responseViaCache` fast path only when this
      // callback returns something that is not a promise, so making the
      // callback `async` foreclosed that path on EVERY request, including the
      // ones the kernel can now answer without ever yielding.
      return finishUpgradeRequest(frameworkRequest, this.#handler, (response) =>
        this.#finishFetch(request, frameworkRequest, response, env),
      );
    };
  }

  /**
   * Completes a fetch-path response once the framework handler has produced
   * one, synchronously where possible.
   *
   * @param request - The original web request
   * @param frameworkRequest - The normalized request, carrying any upgrade intent
   * @param frameworkResponse - The framework response to serialize
   * @param env - node-server's per-request environment, when served by it
   * @returns The web response, or a promise of it when an upgrade is performed
   */
  #finishFetch(
    request: Request,
    frameworkRequest: IRequest,
    frameworkResponse: IResponse,
    env: NodeFetchEnv | undefined,
  ): Response | Promise<Response> {
    // Check for upgrade intent (for the rare case an upgrade reaches fetch).
    const intent = upgradeIntentOf(frameworkRequest);
    if (intent !== undefined) {
      return this.#performUpgrade(request, intent);
    }

    const snapshot = frameworkResponse.snapshot();
    const outgoing = env?.outgoing;
    const incoming = env?.incoming;
    if (
      snapshot.status === 413 &&
      incoming !== undefined &&
      !isHttp2Stream(incoming) &&
      request.bodyUsed &&
      !bodyReceived(frameworkRequest)
    ) {
      const response = this.#writeResponse(frameworkRequest, snapshot, outgoing);
      response.headers.set('connection', 'close');
      return response;
    }

    // HTTP/2 clients were told by GOAWAY; an HTTP/1.1 connection must close.
    if (this.#draining && outgoing !== undefined && incoming !== undefined) {
      const closes = isHttp2Stream(incoming)
        ? false
        : closesWithResponse(drainedBody(incoming), frameworkRequest, snapshot);
      if (typeof closes !== 'boolean') {
        return closes.then((close) => {
          if (close) outgoing.shouldKeepAlive = false;
          return this.#writeResponse(frameworkRequest, snapshot, outgoing);
        });
      }
      if (closes) outgoing.shouldKeepAlive = false;
    }
    return this.#writeResponse(frameworkRequest, snapshot, outgoing);
  }

  /**
   * Builds the web response for a snapshot, with its trailers and the
   * connection cut where a streamed body fails.
   *
   * @param frameworkRequest - The normalized request
   * @param snapshot - The framework response
   * @param outgoing - The Node response, when served
   * @returns The web response
   */
  #writeResponse(
    frameworkRequest: IRequest,
    snapshot: ResponseSnapshot,
    outgoing: NodeOutgoing | undefined,
  ): Response {
    if (outgoing !== undefined && lacksNativeContentType(snapshot)) {
      suppressDefaultContentType(outgoing);
    }
    // Trailers only where the request said they reach the client — an HTTP/2
    // stream, whose node-server response is the one with `addTrailers`.
    if (!snapshot.streaming) {
      const response = mapSnapshotToWebResponse(snapshot);
      if (frameworkRequest.method !== 'HEAD' && snapshot.body !== null) {
        this.#trackBufferedResponse(outgoing);
      }
      return response;
    }
    let body = snapshot.body;
    if (
      snapshot.trailers !== undefined &&
      frameworkRequest.responseTrailers === true &&
      outgoing?.addTrailers !== undefined
    ) {
      body = streamWithTrailers(
        body,
        snapshot.trailers,
        outgoing.addTrailers.bind(outgoing),
        (error) => {
          // A request that was aborted has nobody left to read the trailers.
          if (frameworkRequest.signal?.aborted === true) return;
          this.#reportError?.({
            level: 'error',
            msg: 'Response trailers failed',
            ...serializeError(error),
          });
        },
      );
    }
    const end = failedBodyEnd(outgoing);
    if (end !== undefined) {
      body = destroyOnSourceError(body, end);
    }
    return body === snapshot.body
      ? mapSnapshotToWebResponse(snapshot)
      : mapSnapshotToWebResponse(snapshot, body);
  }

  /** Counts one buffered response as unsent until its exchange closes. */
  #trackBufferedResponse(outgoing: NodeOutgoing | undefined): void {
    if (outgoing?.once === undefined || this.#server === null) return;
    // A request its client ended before the answer has already fired `close`.
    // An HTTP/2 response shows that on its stream only.
    if (outgoing.destroyed === true || outgoing.stream?.destroyed === true) return;
    this.#bufferedResponses.add(outgoing);
    outgoing.once('close', () => {
      this.#bufferedResponses.delete(outgoing);
      if (this.#bufferedResponses.size > 0) return;
      this.#allSent?.resolve();
      this.#allSent = undefined;
    });
  }

  /**
   * When every buffered response handed to the native server is out.
   *
   * @returns The wait, or `undefined` when none is left to send
   */
  responsesSent(): Promise<void> | undefined {
    if (this.#bufferedResponses.size === 0) return undefined;
    this.#allSent ??= Promise.withResolvers<void>();
    return this.#allSent.promise;
  }

  /**
   * Performs the WebSocket handshake using the Node ws module.
   */
  #performUpgrade(_request: Request, intent: WebSocketUpgradeIntent): Response {
    // On Node, upgrades normally arrive through the raw `upgrade` event,
    // not the fetch path. If one does reach here, we cannot perform a
    // real handshake (no native socket available), so refuse honestly.
    refuseWebSocket(intent.sink, 'Upgrade unsupported on fetch path');
    return new Response(null, { status: 501 });
  }
}

/**
 * Type guard to check if a handle is a NodeHttpServerHandle.
 *
 * @param handle - The handle to check
 * @returns True if the handle is a NodeHttpServerHandle
 */
export function isNodeHttpServerHandle(handle: ServerHandle): handle is NodeHttpServerHandle {
  return handle instanceof NodeHttpServerHandle;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * Node HTTP adapter implementation.
 *
 * @param host - Injected Node serve host (defaults to lazy @hono/node-server)
 * @param wsModule - Injected `ws` module (defaults to a lazy `ws` import)
 * @param options - Adapter options; `maxBodyBytes` bounds the framework's body readers (not `raw.body`) and
 * `reportError` receives a server-side handshake failure and each request refused before routing
 */
export class NodeHttpAdapter implements IHttpAdapter {
  /** The bound of `RuntimePlugin({ maxBodyBytes })`; absent when there is none. */
  declare readonly maxBodyBytes?: number;
  #host: NodeServeHost;
  #handle: NodeHttpServerHandle;
  readonly #http2: true | Http2TlsOptions | undefined;
  readonly #reportError: HttpAdapterOptions['reportError'];

  constructor(host?: NodeServeHost, wsModule?: WsModuleLike, options?: HttpAdapterOptions) {
    this.#host = host ?? defaultNodeServeHost;
    const read = readAdapterOptions(options);
    if (read.maxBodyBytes !== undefined) this.maxBodyBytes = read.maxBodyBytes;
    this.#handle = new NodeHttpServerHandle(wsModule, read);
    this.#http2 = read.http2;
    this.#reportError = read.reportError;
  }

  setHandler(handler: (request: IRequest) => IResponse | Promise<IResponse>): void {
    this.#handle.setHandler(handler);
  }

  setUpgradeRouter(router: WebSocketUpgradeRouter): void {
    this.#handle.setUpgradeRouter(router);
  }

  async listen(port: number, hostname?: string): Promise<ServerHandle> {
    const { port: boundPort, hostname: bindHost } = readListenArgs(port, hostname);
    const fetchHandler = this.#handle.createFetchHandler();
    const server = await this.#host.serve({
      fetch: fetchHandler,
      port: boundPort,
      ...(bindHost === undefined ? {} : { hostname: bindHost }),
      ...(this.#http2 !== undefined && { http2: this.#http2 }),
      refusalHandler: createRefusalHandler(this.#reportError),
    });
    this.#handle.server = server;
    this.#handle.closing = undefined;
    // Every listener shape (HTTP/1, TLS HTTP/2 with HTTP/1 fallback, h2c) is
    // tracked, so a socket still open after the close bound can be destroyed
    // even where the server has no `closeAllConnections()`.
    const connectionServer = server as NodeServer & {
      on?: (event: 'connection', listener: (socket: NodeConnection) => void) => unknown;
    };
    connectionServer.on?.('connection', (socket) => this.#handle.trackConnection(socket));
    // WebSocket upgrades never reach the fetch callback on Node — they arrive
    // on the server's raw `upgrade` event, which only exists once serve() has
    // produced a server.
    this.#handle.attachUpgradeListener(server);
    return this.#handle;
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.#handle.createFetchHandler()(request);
  }

  /**
   * Starts the drain (see `IHttpAdapter.beginDrain`): GOAWAY to every HTTP/2
   * session, idle HTTP/1.1 keep-alive connections closed, and every HTTP/1.1
   * response from then on closes its connection.
   *
   * @param handle - The handle `listen` returned
   */
  beginDrain(handle: ServerHandle): void {
    if (!isNodeHttpServerHandle(handle)) {
      throw new Error('Invalid server handle for NodeHttpAdapter');
    }
    const server = handle.server;
    if (server === null) return;
    handle.beginDrain();
    server.drain?.();
    // Node counts a connection as idle once its response is written, even when
    // the client has not read it yet, so the responses have to be out first.
    const sent = handle.responsesSent();
    if (sent === undefined) server.closeIdleConnections?.();
    else void sent.then(() => server.closeIdleConnections?.());
  }

  /** Closes the listener, giving buffered responses their remaining grace. */
  async close(
    handle: ServerHandle,
    options?: { readonly graceMs?: number; readonly onCut?: () => void },
  ): Promise<void> {
    if (!isNodeHttpServerHandle(handle)) {
      throw new Error('Invalid server handle for NodeHttpAdapter');
    }
    await (handle.closing ??= this.#closeHandle(handle, options));
  }

  async #closeHandle(
    handle: NodeHttpServerHandle,
    options?: { readonly graceMs?: number; readonly onCut?: () => void },
  ): Promise<void> {
    handle.closeWebSocketServer();
    const server = handle.server;
    handle.server = null;
    if (server === null) return;
    // Before `server.close()`, which ends connections that Node counts as idle.
    // Only buffered answers are counted (`#trackBufferedResponse` never sees a
    // stream body), so a stream the README says does not hold the drain is
    // never reported here.
    const sent = handle.responsesSent();
    if (sent !== undefined && options?.graceMs) {
      if (!(await settlesWithin(sent, options.graceMs))) options.onCut?.();
    } else if (sent !== undefined && options?.graceMs === 0) {
      // No wait was owed, so answers still unsent are cut now.
      options.onCut?.();
    }

    let complete!: () => void;
    let fail!: (error: Error) => void;
    let settled = false;
    const closed = new Promise<void>((resolve, reject) => {
      complete = () => {
        settled = true;
        resolve();
      };
      fail = (error) => {
        settled = true;
        reject(error);
      };
    });
    server.close((error) => {
      if (error !== undefined) fail(error);
      else complete();
    });
    server.closeIdleConnections?.();
    await settlesWithin(closed, 1_000);
    server.closeAllConnections?.();
    handle.destroyConnections();
    server.forceCloseSessions?.();
    handle.terminateWebSocketClients();
    if (settled) return;
    if (await settlesWithin(closed, 1_000)) return;
    if (!settled) handle.reportCloseWarning();
  }
}

/** Waits for a promise up to a bounded duration without cancelling it. */
async function settlesWithin(promise: Promise<void>, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), milliseconds);
  });
  try {
    return await Promise.race([promise.then(() => true as const), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
