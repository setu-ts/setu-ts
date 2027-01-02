/**
 * Deno HTTP server adapter — implements {@linkcode IHttpAdapter} using
 * `Deno.serve`.
 *
 * Uses an injectable {@linkcode DenoServeHost} interface that exposes only the
 * Deno-specific operations needed, defaulting to the real `Deno.serve` global
 * via a single boundary cast. This allows unit testing on any runtime by
 * passing a fake host.
 *
 * @module
 */

import type {
  IHttpAdapter,
  IRequest,
  IResponse,
  ServerHandle,
  WebSocketUpgradeIntent,
  WebSocketUpgradeRouter,
} from '@setu-ts/common';
import { isWebSocketUpgradeRequest, serializeError, upgradeIntentOf } from '@setu-ts/common';
import {
  mapSnapshotToWebResponse,
  mapWebRequestToFrameworkRequest,
} from '../shared/fetch-mapping.ts';
import { readAdapterOptions, readListenArgs } from '../shared/adapter-options.ts';
import type { HttpAdapterOptions, Http2TlsOptions } from '../shared/adapter-options.ts';
import { refuseWebHost } from '../shared/host-header.ts';
import { refuseRequest } from '../shared/refused-request.ts';
import { UpgradeRouterStore } from '../shared/upgrade-router-store.ts';
import { finishUpgradeRequest, refuseWebSocket } from '../shared/websocket-upgrade.ts';
import {
  isWebSocketHandshakeMethod,
  refuseHandshakeHeaders,
  WS_VERSION_RULE,
} from '../shared/handshake-headers.ts';

import type { DenoWebSocketUpgrade } from './deno-ws-upgrader.ts';
import { bindDenoSocketToSink } from './deno-ws-upgrader.ts';
import { DENO_WS_MAX_MESSAGE_BYTES, WebSocketCeilingReport } from '../shared/websocket-ceiling.ts';

// ---------------------------------------------------------------------------
// Host seam
// ---------------------------------------------------------------------------

/**
 * Minimal interface covering the Deno operations this adapter needs.
 * Inject this interface to test the adapter without real Deno.
 */
export interface DenoServeHost {
  /**
   * Starts an HTTP server.
   *
   * @param options - Server options
   * @returns The Deno HTTP server
   */
  serve(options: {
    port: number;
    hostname?: string;
    fetch: (
      request: Request,
      info?: { remoteAddr?: { hostname?: string } },
    ) => Response | Promise<Response>;
    /**
     * Replaces `Deno.serve`'s own startup banner. Supplied by the local
     * diagnostics listener so its line names the devtool rather than
     * reading as a second, unexplained application listener; omitted by the
     * application adapter, which keeps the default banner.
     */
    onListen?: (address: { hostname: string; port: number }) => void;
    /**
     * TLS material. Given, `Deno.serve` terminates TLS and negotiates `h2` or
     * HTTP/1.1 by ALPN (probed).
     * @since 0.13.0
     */
    cert?: string;
    /** The private key matching {@linkcode cert}. @since 0.13.0 */
    key?: string;
    /**
     * `Deno.serve`'s error hook. Also receives a response body stream's
     * error, which Deno otherwise prints to the console.
     * @since 0.14.0
     */
    onError?: (error: unknown) => Response | Promise<Response>;
  }): DenoServer;
  /**
   * Performs an RFC 6455 handshake on an inbound request.
   *
   * Optional so that a host injected before this seam existed still satisfies
   * the interface; when absent, the adapter refuses upgrades with 501.
   *
   * @param request - The native, undisturbed upgrade request
   * @param options - Negotiated subprotocol and native idle timeout in seconds
   * @returns The server-side socket and the 101 response to return
   */
  upgradeWebSocket?(
    request: Request,
    options?: {
      protocol?: string;
      /**
       * Native idle timeout in seconds.
       * @since 0.15.0
       */
      idleTimeout?: number;
    },
  ): DenoWebSocketUpgrade;
}

/**
 * Deno HTTP server handle (from Deno.serve).
 */
export interface DenoServer {
  /**
   * Shuts down the server.
   */
  shutdown(): Promise<void>;
}

/**
 * Default Deno serve host built from the real `Deno.serve` global.
 * Only evaluated when no host is injected.
 *
 * Reused by the local diagnostics listener (M98b), which owns its own private
 * server through the same seam instead of the application adapter.
 *
 * @internal - Not exported from package index
 */
export const defaultDenoServeHost: DenoServeHost = {
  serve: (options) => {
    const server = Deno.serve(
      {
        port: options.port,
        hostname: options.hostname ?? '0.0.0.0',
        // Passing `onListen` REPLACES Deno's own banner; omitting the key
        // keeps it, so the application adapter is unchanged.
        ...(options.onListen !== undefined ? { onListen: options.onListen } : {}),
        ...(options.cert !== undefined && options.key !== undefined
          ? { cert: options.cert, key: options.key }
          : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      },
      options.fetch,
    );
    return server as unknown as DenoServer;
  },
  upgradeWebSocket: (request, options) => {
    const result = Deno.upgradeWebSocket(request, options);
    return result as unknown as DenoWebSocketUpgrade;
  },
};

// ---------------------------------------------------------------------------
// Handle
// ---------------------------------------------------------------------------

/** Errors a response body stream raised, which the kernel has already logged. */
const sourceErrors = new WeakSet<object>();

/**
 * Whether `Deno.serve`'s `onError` received a body stream's error.
 *
 * @param error - What `onError` received
 * @returns True for an error {@linkcode markSourceErrors} passed through
 * @internal - Not exported from package index
 */
export function isMarkedSourceError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && sourceErrors.has(error);
}

/**
 * Wraps a streamed body so its source error is recognised in `onError` and
 * not printed a second time. A primitive reason is wrapped once in an
 * `Error` so it can be recorded.
 *
 * @param body - The response body
 * @param onEnd - Called when the body ends, fails or is cancelled
 * @returns The wrapping stream
 * @internal - Not exported from package index
 */
export function markSourceErrors(
  body: ReadableStream<Uint8Array>,
  onEnd: () => void = () => {},
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let reading: Promise<void> = Promise.resolve();
  const pump = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    const next = await reader.read().catch(() => undefined);
    if (next === undefined) return;
    if (next.done) {
      onEnd();
      controller.close();
    } else controller.enqueue(next.value);
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        void reader.closed.catch(async (error: unknown) => {
          // A read that already received bytes hands them on first. It rejects
          // when the reader has left by then.
          await reading.catch(() => undefined);
          const marked =
            typeof error === 'object' && error !== null ? error : new Error(String(error));
          sourceErrors.add(marked);
          onEnd();
          controller.error(marked);
        });
      },
      pull: (controller) => (reading = pump(controller)),
      cancel(reason) {
        onEnd();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Internal handle for a Deno HTTP server.
 *
 * @internal - Not exported from package index
 */
export class DenoHttpServerHandle {
  /** The close in progress or done; every later `close()` waits for the same one. */
  closing: Promise<void> | undefined;
  #handler: ((request: IRequest) => IResponse | Promise<IResponse>) | null = null;
  #server: DenoServer | null = null;
  readonly #upgrades = new UpgradeRouterStore();
  #host: DenoServeHost;
  readonly #maxBodyBytes: number | undefined;
  /** The listener's scheme: `https` only when this adapter terminates TLS. */
  readonly #scheme: 'http' | 'https';

  readonly #ceiling: WebSocketCeilingReport;
  #draining = false;
  /** Streamed responses whose body has not ended. */
  #openStreams = 0;
  readonly #reportError: ((record: Readonly<Record<string, unknown>>) => void) | undefined;

  constructor(
    host: DenoServeHost,
    maxBodyBytes?: number,
    scheme: 'http' | 'https' = 'http',
    reportError?: (record: Readonly<Record<string, unknown>>) => void,
  ) {
    this.#host = host;
    this.#maxBodyBytes = maxBodyBytes;
    this.#scheme = scheme;
    this.#reportError = reportError;
    this.#ceiling = new WebSocketCeilingReport(DENO_WS_MAX_MESSAGE_BYTES, 'deno', reportError);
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

  /** Makes every later response ask its client to close the connection. */
  beginDrain(): void {
    this.#draining = true;
  }

  /**
   * Gets the underlying Deno server (after listen is called).
   */
  get server(): DenoServer | null {
    return this.#server;
  }

  /**
   * Sets the server instance after listen.
   */
  set server(value: DenoServer | null) {
    this.#server = value;
  }

  /** Streamed responses whose body has not ended. */
  get openStreams(): number {
    return this.#openStreams;
  }

  /** Counts one streamed response as open until its body ends. */
  #countStream(body: ReadableStream<Uint8Array>, method: string): ReadableStream<Uint8Array> {
    // The body of a HEAD answer is never read, so its end would not be seen.
    if (method === 'HEAD') return markSourceErrors(body);
    let open = true;
    this.#openStreams++;
    return markSourceErrors(body, () => {
      if (open) this.#openStreams--;
      open = false;
    });
  }

  /**
   * Creates the web-standard fetch handler for Deno.serve.
   *
   * The framework handler (kernel pipeline) runs FIRST on every request.
   * After it returns, the adapter checks for an upgrade intent written by
   * the kernel terminal handler on the IRequest and performs the WebSocket
   * handshake. This ensures middleware (auth, metrics, security headers)
   * applies to upgrade requests uniformly.
   */
  createFetchHandler(): (
    request: Request,
    info?: { remoteAddr?: { hostname?: string } },
  ) => Response | Promise<Response> {
    return (
      request: Request,
      info?: { remoteAddr?: { hostname?: string } },
    ): Response | Promise<Response> => {
      // A served request (with `info`) takes the listener's scheme, never the
      // client's `:scheme` or absolute-form target (V12-51); an in-process
      // `fetch` owns its URL. Deno writes no trailers, so none are offered.
      const refused = info === undefined ? undefined : refuseWebHost(request);
      if (refused !== undefined) {
        const response = refuseRequest(this.#reportError, refused);
        if (this.#draining) response.headers.set('connection', 'close');
        return response;
      }
      if (this.#upgrades.hasRouter && isWebSocketUpgradeRequest(request.headers)) {
        if (!isWebSocketHandshakeMethod(request.method)) return new Response(null, { status: 400 });
        // Deno starts tracking disconnection when the signal is first read.
        void request.signal;
      }
      const frameworkRequest =
        info === undefined
          ? mapWebRequestToFrameworkRequest(request, this.#maxBodyBytes)
          : mapWebRequestToFrameworkRequest(
              request,
              this.#maxBodyBytes,
              info.remoteAddr?.hostname,
              { scheme: this.#scheme },
            );

      if (!this.#handler) {
        return new Response('Handler not set', { status: 500 });
      }

      // After the handler returns, check if the kernel requested an upgrade.
      // The kernel writes WebSocketUpgradeIntent on the IRequest keyed by
      // UPGRADE_INTENT so the adapter can read it here.
      const finish = (frameworkResponse: IResponse): Response | Promise<Response> => {
        const intent = upgradeIntentOf(frameworkRequest);
        if (intent !== undefined) {
          return this.#performUpgrade(request, intent);
        }
        const snapshot = frameworkResponse.snapshot();
        const response = snapshot.streaming
          ? mapSnapshotToWebResponse(
              snapshot,
              info === undefined
                ? markSourceErrors(snapshot.body)
                : this.#countStream(snapshot.body, request.method),
            )
          : mapSnapshotToWebResponse(snapshot);
        // Deno sends the header and leaves closing to the client, so a client
        // still sending its body loses nothing.
        if (this.#draining && info !== undefined) response.headers.set('connection', 'close');
        return response;
      };

      // Run the framework handler FIRST — this executes the full middleware
      // pipeline, including auth, metrics, security headers, and shutdown
      // drain. Deliberately NOT awaited (M87): the kernel answers a
      // hook-free, middleware-free route without ever yielding, and
      // `Deno.serve` accepts a plain `Response`, so awaiting here would add a
      // microtask hop to every request purely to unwrap a value we already have.
      return finishUpgradeRequest(frameworkRequest, this.#handler, finish);
    };
  }

  /**
   * Performs the WebSocket handshake using the stored raw Request and the
   * upgrade intent written by the kernel terminal handler.
   */
  #performUpgrade(request: Request, intent: WebSocketUpgradeIntent): Response {
    try {
      if (request.signal.aborted) {
        refuseWebSocket(intent.sink, 'Handshake refused');
        return new Response(null, { status: 400 });
      }

      const upgradeWebSocket = this.#host.upgradeWebSocket;
      if (upgradeWebSocket === undefined) {
        refuseWebSocket(intent.sink, 'Upgrade unsupported');
        return new Response(null, { status: 501 });
      }

      // Deno checks only that a key is present; refuse what Node's `ws` refuses.
      const refusal = refuseHandshakeHeaders(request.headers, WS_VERSION_RULE);
      if (refusal !== undefined) {
        refuseWebSocket(intent.sink, refusal.reason);
        const headers: Record<string, string> =
          refusal.header === 'version' ? { 'sec-websocket-version': '13, 8' } : {};
        return new Response(null, { status: 400, headers });
      }

      this.#ceiling.check(intent.sink);
      const idleTimeoutMs = intent.sink.idleTimeoutMs;
      const { protocol } = intent;
      const options =
        protocol === undefined && idleTimeoutMs === undefined
          ? undefined
          : {
              ...(protocol === undefined ? {} : { protocol }),
              ...(idleTimeoutMs === undefined
                ? {}
                : { idleTimeout: Math.ceil(idleTimeoutMs / 1000) }),
            };
      const { socket, response } = upgradeWebSocket.call(this.#host, request, options);
      bindDenoSocketToSink(socket, intent.sink);
      return response;
    } catch {
      refuseWebSocket(intent.sink, 'Handshake failed');
      return new Response(null, { status: 400 });
    }
  }
}

/**
 * Type guard to check if a handle is a DenoHttpServerHandle.
 *
 * @param handle - The handle to check
 * @returns True if the handle is a DenoHttpServerHandle
 */
export function isDenoHttpServerHandle(handle: ServerHandle): handle is DenoHttpServerHandle {
  return handle instanceof DenoHttpServerHandle;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * Deno HTTP adapter implementation.
 *
 * @param host - Injected Deno serve host (defaults to real Deno global)
 * @param options - Adapter options; `maxBodyBytes` bounds the framework's body readers (not `raw.body`)
 */
export class DenoHttpAdapter implements IHttpAdapter {
  /** The bound of `RuntimePlugin({ maxBodyBytes })`; absent when there is none. */
  declare readonly maxBodyBytes?: number;
  #host: DenoServeHost;
  #handle: DenoHttpServerHandle;

  readonly #tls: Http2TlsOptions | undefined;
  readonly #http2: boolean;
  readonly #reportError: ((record: Readonly<Record<string, unknown>>) => void) | undefined;

  constructor(host?: DenoServeHost, options?: HttpAdapterOptions) {
    this.#host = host ?? defaultDenoServeHost;
    const read = readAdapterOptions(options);
    if (read.maxBodyBytes !== undefined) this.maxBodyBytes = read.maxBodyBytes;
    const http2 = read.http2;
    this.#http2 = http2 !== undefined;
    this.#reportError = read.reportError;
    // `http2: true` changes nothing here: `Deno.serve` already answers h2c
    // and HTTP/1.1 on one port. TLS material is what it can use.
    this.#tls = http2 !== undefined && http2 !== true ? http2 : undefined;
    this.#handle = new DenoHttpServerHandle(
      this.#host,
      read.maxBodyBytes,
      this.#tls === undefined ? 'http' : 'https',
      read.reportError,
    );
  }

  setHandler(handler: (request: IRequest) => IResponse | Promise<IResponse>): void {
    this.#handle.setHandler(handler);
  }

  setUpgradeRouter(router: WebSocketUpgradeRouter): void {
    this.#handle.setUpgradeRouter(router);
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.#handle.createFetchHandler()(request);
  }

  // eslint-disable-next-line require-await
  async listen(port: number, hostname?: string): Promise<ServerHandle> {
    const { port: boundPort, hostname: bindHost } = readListenArgs(port, hostname);
    const fetchHandler = this.#handle.createFetchHandler();
    const server = this.#host.serve({
      port: boundPort,
      ...(bindHost === undefined ? {} : { hostname: bindHost }),
      ...(this.#tls !== undefined && { cert: this.#tls.cert, key: this.#tls.key }),
      fetch: fetchHandler,
      // A body stream's error reaches here once headers are sent; Deno would
      // otherwise print it outside the logger. The kernel has already logged
      // it, and the 500 is discarded because the response has started. Any
      // other error still goes to the adapter's error channel.
      onError: (error) => {
        if (!isMarkedSourceError(error)) {
          try {
            this.#reportError?.({
              level: 'error',
              msg: 'Deno.serve handler failed',
              ...serializeError(error),
            });
          } catch {
            // Reporting must never replace the 500.
          }
        }
        return new Response(null, { status: 500 });
      },
    });
    this.#handle.server = server;
    this.#handle.closing = undefined;
    if (this.#http2) {
      // `Deno.serve` gives no session control, so a draining Deno member
      // cannot send GOAWAY: the difference from Node is stated here, once.
      try {
        this.#reportError?.({
          level: 'warn',
          msg: 'HTTP/2 clients are not sent GOAWAY when this Deno server drains; calls during the drain get 503',
        });
      } catch {
        // Reporting must never fail the listen.
      }
    }
    return this.#handle;
  }

  /**
   * Starts the drain (see `IHttpAdapter.beginDrain`): every response from then
   * on carries `Connection: close`, so a client opens its next connection
   * elsewhere. `Deno.serve` gives no session control, so no HTTP/2 `GOAWAY`.
   *
   * @param handle - The handle `listen` returned
   * @since 0.15.0
   */
  beginDrain(handle: ServerHandle): void {
    if (!isDenoHttpServerHandle(handle)) {
      throw new Error('Invalid server handle for DenoHttpAdapter');
    }
    handle.beginDrain();
  }

  /** Closes the listener, giving buffered responses their remaining grace. */
  async close(handle: ServerHandle, options?: { readonly graceMs?: number }): Promise<void> {
    if (!isDenoHttpServerHandle(handle)) {
      throw new Error('Invalid server handle for DenoHttpAdapter');
    }
    await (handle.closing ??= this.#closeHandle(handle, options));
  }

  async #closeHandle(
    handle: DenoHttpServerHandle,
    options?: { readonly graceMs?: number },
  ): Promise<void> {
    const server = handle.server;
    // First, so a server started during the waits below is not forgotten.
    handle.server = null;
    if (server !== null) {
      // Deno stops accepting at once and lets the requests in flight finish.
      const shutdown = server.shutdown().catch(() => {});
      // Yield until the listener is released, but never let an in-flight
      // request block the lifecycle hooks that can terminate its work.
      const closed = await settlesWithin(shutdown, 1_000);
      // Deno only tells when everything is out, streams included, so an answer
      // still being sent gets its time as long as no stream is open.
      if (!closed && options?.graceMs && handle.openStreams === 0) {
        await settlesWithin(shutdown, options.graceMs);
      }
    }
    return Promise.resolve();
  }
}

/** Waits for completion up to the supplied bound. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
