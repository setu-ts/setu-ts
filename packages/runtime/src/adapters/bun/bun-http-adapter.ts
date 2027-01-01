/**
 * Bun HTTP server adapter — implements {@linkcode IHttpAdapter} using
 * Bun's `Bun.serve` API.
 *
 * Uses an injectable {@linkcode BunServeHost} interface that exposes only the
 * Bun-specific operations needed, defaulting to the real `Bun` global via a
 * single boundary cast. This allows unit testing on any runtime by passing
 * a fake host.
 *
 * @module
 */

import type {
  IHttpAdapter,
  IRequest,
  IResponse,
  RpcFetchHandler,
  ServerHandle,
  WebSocketUpgradeIntent,
  WebSocketUpgradeRouter,
} from '@setu-ts/common';
import { optionChecks, upgradeIntentOf } from '@setu-ts/common';
import {
  bodyReceived,
  mapSnapshotToWebResponse,
  mapWebRequestToFrameworkRequest,
} from '../shared/fetch-mapping.ts';
import { readAdapterOptions, readListenArgs } from '../shared/adapter-options.ts';
import type { HttpAdapterOptions } from '../shared/adapter-options.ts';
import { closesWithResponse, hasArrived } from '../shared/drain-connection.ts';
import type { DrainedBody } from '../shared/drain-connection.ts';
import { refuseWebHost } from '../shared/host-header.ts';
import { refuseRequest } from '../shared/refused-request.ts';
import { UpgradeRouterStore } from '../shared/upgrade-router-store.ts';
import {
  finishUpgradeRequest,
  refuseWebSocket,
  trackWebSocketUpgrade,
} from '../shared/websocket-upgrade.ts';
import type { BunSocketData, BunWebSocketHandlers } from './bun-ws-upgrader.ts';
import { createBunWebSocketHandlers } from './bun-ws-upgrader.ts';
import { BUN_WS_MAX_MESSAGE_BYTES, WebSocketCeilingReport } from '../shared/websocket-ceiling.ts';

interface IBunWebSocketLimits {
  readonly maxMessageBytes?: number;
  /** @since 0.15.0 */
  readonly maxBufferedBytes?: number;
}

const checks = optionChecks('runtime');
const bufferedBytesChecks = optionChecks('runtime', {
  error: (_message, kind) => {
    const message = 'runtime: maxBufferedBytes must be a whole number from 0 to 2147483647.';
    return kind === 'range' ? new RangeError(message) : new TypeError(message);
  },
});

// ---------------------------------------------------------------------------
// Host seam (existing)
// ---------------------------------------------------------------------------

/**
 * Minimal interface covering the Bun-specific HTTP operations used by this adapter.
 * Inject this interface to test the adapter without real Bun.
 */
export interface BunServeHost {
  /**
   * Starts an HTTP server.
   *
   * The `fetch` callback receives the `BunServer` as its second argument
   * (Bun's own signature) because `server.upgrade()` is the only way to
   * perform a WebSocket handshake, and it may resolve `undefined` to tell Bun
   * that the request was upgraded and needs no response.
   *
   * @param options - Server options
   * @returns The server handle
   */
  serve(options: {
    port: number;
    hostname?: string;
    fetch: (
      request: Request,
      server: BunServer,
    ) => Response | undefined | Promise<Response | undefined>;
    websocket?: BunWebSocketHandlers;
  }): BunServer;
}

/**
 * Bun server handle (from Bun.serve).
 */
export interface BunServer {
  /**
   * Returns the socket peer; older injected hosts may omit this operation.
   * @param request - The native server request
   * @returns The peer address, or null when unavailable
   * @since 0.10.0
   */
  requestIP?(request: Request): { address: string } | null;
  /**
   * Stops the server, optionally forcing active connections closed.
   * @param force - Whether to close active connections immediately
   * @returns Completion of shutdown when the host provides a promise
   */
  stop(force?: boolean): void | Promise<void>;
  /**
   * Upgrades an inbound request to a WebSocket.
   *
   * Optional so a host injected before this seam existed still satisfies the
   * interface; when absent, the adapter refuses upgrades with 501.
   *
   * @param request - The native, undisturbed upgrade request
   * @param options - Per-socket data and response headers for the handshake
   * @returns `true` when the upgrade succeeded and no response should be sent
   */
  upgrade?(request: Request, options: { data: BunSocketData; headers?: Headers }): boolean;
  /**
   * Sets one request's idle timeout in seconds; `0` disables it. Bun closes a
   * response quiet for its default idle timeout (10 s) otherwise.
   * @since 0.14.0
   */
  timeout?(request: Request, seconds: number): void;
}

/**
 * Default Bun host built from the real `Bun` global.
 * Only evaluated when no host is injected.
 *
 * This is the ONE sanctioned boundary cast for this module.
 */
const defaultBunServeHost: BunServeHost = (globalThis as { Bun?: BunServeHost })
  .Bun! as BunServeHost;

/**
 * Wraps a streamed body so a source failure aborts the response without Bun
 * printing it. Bun prints a body stream's error (its `error` hook is not called
 * for one), but a stream errored with `undefined` resets the connection and
 * prints nothing (measured on Bun 1.4.5). The kernel has already logged the
 * failure through the application's logger.
 *
 * @param body - The response body
 * @param onEnd - Called when the body ends, fails or is cancelled
 * @returns The wrapping stream
 * @internal - Not exported from package index
 */
export function abortSilentlyOnSourceError(
  body: ReadableStream<Uint8Array>,
  onEnd: () => void = () => {},
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch {
          onEnd();
          controller.error(undefined);
          return;
        }
        if (next.done) {
          onEnd();
          controller.close();
        } else controller.enqueue(next.value);
      },
      cancel(reason) {
        onEnd();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

// ---------------------------------------------------------------------------
// Handle
// ---------------------------------------------------------------------------

/**
 * Internal handle for a Bun HTTP server.
 *
 * @internal - Not exported from package index
 */
export class BunHttpServerHandle {
  /** The close in progress or done; every later `close()` waits for the same one. */
  closing: Promise<void> | undefined;
  #handler: ((request: IRequest) => IResponse | Promise<IResponse>) | null = null;
  #server: BunServer | null = null;
  #draining = false;
  /** Streamed responses whose body has not ended. */
  #openStreams = 0;
  readonly #upgrades = new UpgradeRouterStore();
  readonly #maxBodyBytes: number | undefined;
  readonly #ceiling: WebSocketCeilingReport;
  #maxMessageBytes: number | undefined;
  #maxBufferedBytes: number | undefined;
  readonly #reportError: ((record: Readonly<Record<string, unknown>>) => void) | undefined;

  /**
   * @param maxBodyBytes - Optional cap on the request-body read
   * @param reportError - The last-resort error channel, for the ceiling report
   */
  constructor(
    maxBodyBytes?: number,
    reportError?: (record: Readonly<Record<string, unknown>>) => void,
  ) {
    this.#maxBodyBytes = maxBodyBytes;
    this.#reportError = reportError;
    this.#ceiling = new WebSocketCeilingReport(BUN_WS_MAX_MESSAGE_BYTES, 'bun', reportError);
  }

  /** Reports a close whose forced stop did not settle within its bound. */
  reportCloseWarning(): void {
    try {
      this.#reportError?.({ level: 'warn', msg: 'Bun server close exceeded its 2000 ms bound' });
    } catch {
      // Reporting must not change shutdown completion.
    }
  }

  /**
   * Stores the handler set by `setHandler`.
   */
  setHandler(handler: (request: IRequest) => IResponse | Promise<IResponse>): void {
    this.#handler = handler;
  }

  /**
   * Stores the WebSocket upgrade router set by `setUpgradeRouter`, and the
   * message limit that comes with it.
   */
  setUpgradeRouter(router: WebSocketUpgradeRouter, options?: IBunWebSocketLimits): void {
    this.#upgrades.set(router);
    this.#maxMessageBytes = options?.maxMessageBytes;
    this.#maxBufferedBytes = options?.maxBufferedBytes;
    if (this.#maxMessageBytes !== undefined) this.#ceiling.honour(this.#maxMessageBytes);
  }

  /** The handlers and message limit for `Bun.serve`. */
  webSocketHandlers(): BunWebSocketHandlers {
    return createBunWebSocketHandlers(this.#maxMessageBytes, this.#maxBufferedBytes);
  }

  /**
   * @deprecated gRPC dispatch now runs through the kernel pipeline.
   * This method is retained for backward compatibility but no longer stores
   * or consults an RPC handler.
   */
  setRpcHandler(_handler: RpcFetchHandler): void {
    // No-op — the handler is no longer used (M70a).
  }

  /** Counts one streamed response as open until its body ends. */
  #countStream(body: ReadableStream<Uint8Array>, method: string): ReadableStream<Uint8Array> {
    // The body of a HEAD answer is never read, so its end would not be seen.
    if (method === 'HEAD') return abortSilentlyOnSourceError(body);
    let open = true;
    this.#openStreams++;
    return abortSilentlyOnSourceError(body, () => {
      if (open) this.#openStreams--;
      open = false;
    });
  }

  /**
   * Waits until no buffered response is left to send, for at most `graceMs`.
   *
   * Bun counts a request as pending until its answer is out and reports no
   * event for it, so the count is read every 10 ms.
   */
  async drainBufferedResponses(server: BunServer, graceMs: number): Promise<void> {
    const counted: BunServer & { readonly pendingRequests?: number } = server;
    const until = performance.now() + graceMs;
    while ((counted.pendingRequests ?? 0) > this.#openStreams) {
      const left = until - performance.now();
      if (!(left > 0)) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(10, left)));
    }
  }

  /** Makes every later response close its connection. */
  beginDrain(): void {
    this.#draining = true;
  }

  /**
   * Gets the underlying Bun server (after listen is called).
   */
  get server(): BunServer | null {
    return this.#server;
  }

  /**
   * Sets the server instance after listen.
   */
  set server(value: BunServer | null) {
    this.#server = value;
  }

  /**
   * Creates the plain HTTP fetch handler — the entry point used by
   * `IHttpAdapter.fetch`, which always answers with a `Response`.
   *
   * The framework handler (kernel pipeline) runs FIRST. After it returns,
   * the adapter checks for an upgrade intent.
   */
  createFetchHandler(): (request: Request) => Response | Promise<Response> {
    return (request: Request): Response | Promise<Response> => {
      const frameworkRequest = mapWebRequestToFrameworkRequest(request, this.#maxBodyBytes);

      if (!this.#handler) {
        return new Response('Handler not set', { status: 500 });
      }

      // Check for upgrade intent written by the kernel terminal handler.
      const finish = (frameworkResponse: IResponse): Response | Promise<Response> => {
        const intent = upgradeIntentOf(frameworkRequest);
        if (intent !== undefined) {
          return this.#performUpgrade(request, intent);
        }
        return mapSnapshotToWebResponse(frameworkResponse.snapshot());
      };

      // Run the framework handler FIRST — middleware pipeline applies
      // uniformly. Deliberately NOT awaited (M87): a hook-free,
      // middleware-free route is answered without yielding, and awaiting
      // would add a microtask hop per request to unwrap a value already held.
      return finishUpgradeRequest(frameworkRequest, this.#handler, finish);
    };
  }

  /**
   * Creates the callback handed to `Bun.serve`. The Bun serve callback
   * invokes the framework handler FIRST (running the full middleware pipeline),
   * then checks for an upgrade intent before calling `server.upgrade()`.
   * This ensures auth, metrics, security headers and the shutdown drain
   * all apply to WebSocket upgrades.
   *
   * May resolve `undefined` to tell Bun the socket was taken over.
   */
  createServeCallback(): (
    request: Request,
    server: BunServer,
  ) => Response | undefined | Promise<Response | undefined> {
    return (
      request: Request,
      server: BunServer,
    ): Response | undefined | Promise<Response | undefined> => {
      const refused = refuseWebHost(request);
      // Bun gives some methods, such as `GET`, no body to read, so one they
      // declare is never seen to arrive.
      const bodyOf = (received: () => boolean): DrainedBody => ({
        transferEncoding: request.headers.get('transfer-encoding'),
        contentLength: request.headers.get('content-length'),
        received: () => request.body !== null && received(),
      });
      if (refused !== undefined) {
        const response = refuseRequest(this.#reportError, refused);
        if (this.#draining && hasArrived(bodyOf(() => false))) {
          response.headers.set('connection', 'close');
        }
        return response;
      }
      // `Bun.serve` is configured without TLS here, so a served request is
      // `http` whatever its request line claims (V12-51).
      const frameworkRequest = mapWebRequestToFrameworkRequest(
        request,
        this.#maxBodyBytes,
        server.requestIP?.(request)?.address,
        { scheme: 'http' },
      );

      if (!this.#handler) {
        return new Response('Handler not set', { status: 500 });
      }

      // Check for upgrade intent written by the kernel terminal handler.
      const finish = (
        frameworkResponse: IResponse,
      ): Response | undefined | Promise<Response | undefined> => {
        const intent = upgradeIntentOf(frameworkRequest);
        if (intent !== undefined) {
          return this.#performBunUpgrade(request, server, intent);
        }
        const snapshot = frameworkResponse.snapshot();
        const respond = (closes: boolean): Response => {
          let response: Response;
          if (snapshot.streaming) {
            // A quiet stream (SSE between heartbeats) is not idle: Bun would close
            // it after 10 s, while Node and Deno never close a response stream.
            server.timeout?.(request, 0);
            response = mapSnapshotToWebResponse(
              snapshot,
              this.#countStream(snapshot.body, request.method),
            );
          } else {
            response = mapSnapshotToWebResponse(snapshot);
          }
          // Bun closes the socket itself once it has sent this header.
          if (closes) response.headers.set('connection', 'close');
          return response;
        };
        if (!this.#draining) return respond(false);
        const closes = closesWithResponse(
          bodyOf(() => bodyReceived(frameworkRequest)),
          frameworkRequest,
          snapshot,
        );
        return typeof closes === 'boolean' ? respond(closes) : closes.then(respond);
      };

      // Run the framework handler FIRST — middleware pipeline applies
      // uniformly. Deliberately NOT awaited, for the same reason as
      // `createFetchHandler`: `Bun.serve`'s `fetch` accepts a plain
      // `Response`, so an `async` callback here would add a promise and a
      // microtask hop per request even when the handler answered
      // synchronously — losing on the socket path exactly what M87 won on
      // the fetch path.
      return finishUpgradeRequest(frameworkRequest, this.#handler, finish);
    };
  }

  /**
   * Performs a WebSocket upgrade on the Bun platform.
   */
  #performUpgrade(_request: Request, intent: WebSocketUpgradeIntent): Response {
    // Plain fetch path has no BunServer, so cannot upgrade.
    refuseWebSocket(intent.sink, 'Upgrade unsupported');
    return new Response(null, { status: 501 });
  }

  /**
   * Performs a WebSocket upgrade inside the Bun.serve callback, which has
   * access to the BunServer for `server.upgrade()`.
   */
  #performBunUpgrade(
    request: Request,
    server: BunServer,
    intent: WebSocketUpgradeIntent,
  ): Response | undefined {
    const upgrade = trackWebSocketUpgrade(intent.sink);
    try {
      const perform = server.upgrade;
      if (perform === undefined) {
        upgrade.refuse('Upgrade unsupported');
        return new Response(null, { status: 501 });
      }
      if (request.signal.aborted) {
        upgrade.refuse('Handshake refused');
        return new Response(null, { status: 400 });
      }
      this.#ceiling.check(intent.sink);
      const headers = new Headers();
      if (intent.protocol !== undefined) {
        headers.set('sec-websocket-protocol', intent.protocol);
      }
      if (perform.call(server, request, { data: { sink: upgrade.events }, headers })) {
        return undefined;
      }
    } catch (error) {
      upgrade.refuse('Handshake failed');
      throw error;
    }
    upgrade.refuse('Handshake refused');
    return new Response(null, { status: 400 });
  }
}

/**
 * Type guard to check if a handle is a BunHttpServerHandle.
 *
 * @param handle - The handle to check
 * @returns True if the handle is a BunHttpServerHandle
 */
export function isBunHttpServerHandle(handle: ServerHandle): handle is BunHttpServerHandle {
  return handle instanceof BunHttpServerHandle;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * Bun HTTP adapter implementation.
 *
 * @param host - Injected Bun serve host (defaults to real Bun global)
 */
export class BunHttpAdapter implements IHttpAdapter {
  /** The bound of `RuntimePlugin({ maxBodyBytes })`; absent when there is none. */
  declare readonly maxBodyBytes?: number;
  #host: BunServeHost;
  #handle: BunHttpServerHandle;

  constructor(host?: BunServeHost, options?: HttpAdapterOptions) {
    this.#host = host ?? defaultBunServeHost;
    const read = readAdapterOptions(options);
    if (read.maxBodyBytes !== undefined) this.maxBodyBytes = read.maxBodyBytes;
    this.#handle = new BunHttpServerHandle(read.maxBodyBytes, read.reportError);
  }

  setHandler(handler: (request: IRequest) => IResponse | Promise<IResponse>): void {
    this.#handle.setHandler(handler);
  }

  setUpgradeRouter(router: WebSocketUpgradeRouter, options?: IBunWebSocketLimits): void {
    const maxMessageBytes = checks.number('maxMessageBytes', options?.maxMessageBytes, {
      min: 0,
      integer: true,
    });
    const maxBufferedBytes = bufferedBytesChecks.number(
      'maxBufferedBytes',
      options?.maxBufferedBytes,
      {
        min: 0,
        max: 2 ** 31 - 1,
        integer: true,
      },
    );
    this.#handle.setUpgradeRouter(router, {
      ...(maxMessageBytes === undefined ? {} : { maxMessageBytes }),
      ...(maxBufferedBytes === undefined ? {} : { maxBufferedBytes }),
    });
  }

  setRpcHandler(handler: RpcFetchHandler): void {
    this.#handle.setRpcHandler(handler);
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.#handle.createFetchHandler()(request);
  }

  // eslint-disable-next-line require-await
  async listen(port: number, hostname?: string): Promise<ServerHandle> {
    const { port: boundPort, hostname: bindHost } = readListenArgs(port, hostname);
    const server = this.#host.serve({
      port: boundPort,
      ...(bindHost === undefined ? {} : { hostname: bindHost }),
      fetch: this.#handle.createServeCallback(),
      websocket: this.#handle.webSocketHandlers(),
    });

    this.#handle.server = server;
    this.#handle.closing = undefined;
    return this.#handle;
  }

  /**
   * Starts the drain (see `IHttpAdapter.beginDrain`): every response from then
   * on closes its connection, so a client opens its next one elsewhere.
   *
   * @param handle - The handle `listen` returned
   * @since 0.15.0
   */
  beginDrain(handle: ServerHandle): void {
    if (!isBunHttpServerHandle(handle)) {
      throw new Error('Invalid server handle for BunHttpAdapter');
    }
    handle.beginDrain();
  }

  /** Closes the listener, giving buffered responses their remaining grace. */
  async close(handle: ServerHandle, options?: { readonly graceMs?: number }): Promise<void> {
    if (!isBunHttpServerHandle(handle)) {
      throw new Error('Invalid server handle for BunHttpAdapter');
    }
    await (handle.closing ??= this.#closeHandle(handle, options));
  }

  async #closeHandle(
    handle: BunHttpServerHandle,
    options?: { readonly graceMs?: number },
  ): Promise<void> {
    const server = handle.server;
    handle.server = null;
    if (server === null) return;
    // Each stop gets its own 1000 ms bound: the graceful stop first, then the
    // forced one, which some Bun releases can leave pending forever (a known
    // Bun issue after a WebSocket close). Past the second bound `close()`
    // resolves anyway and reports a warning, as the Node adapter does.
    const stopped = Promise.resolve().then(() => server.stop());
    if (options?.graceMs !== undefined) {
      // A failing stop is reported by the bounded wait below.
      stopped.catch(() => {});
      await handle.drainBufferedResponses(server, options.graceMs);
    }
    if (await settlesWithin(stopped, 1_000)) return;
    if (
      await settlesWithin(
        Promise.resolve().then(() => server.stop(true)),
        1_000,
      )
    )
      return;
    handle.reportCloseWarning();
  }
}

/** Waits for a promise up to a bounded duration without cancelling it. */
async function settlesWithin(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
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
