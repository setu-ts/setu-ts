/**
 * Cloudflare Workers HTTP adapter — implements {@linkcode IHttpAdapter} for
 * the CF Workers model where `fetch` is the sole entry point.
 *
 * `fetch` works using the shared web-standard mapping. `listen` throws
 * (CF Workers has no `listen(port)` model). `close` is a no-op. WebSocket
 * upgrades ride the same `fetch` path, short-circuiting before the request is
 * mapped.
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
import { isPromiseLike, isWebSocketUpgradeRequest, upgradeIntentOf } from '@setu-ts/common';
import {
  mapSnapshotToWebResponse,
  mapWebRequestToFrameworkRequest,
} from '../shared/fetch-mapping.ts';
import { readAdapterOptions, readListenArgs } from '../shared/adapter-options.ts';
import type { HttpAdapterOptions } from '../shared/adapter-options.ts';
import { UpgradeRouterStore } from '../shared/upgrade-router-store.ts';
import { ABNORMAL_CLOSURE } from '../shared/web-socket-transport.ts';
import { WebSocketCeilingReport } from '../shared/websocket-ceiling.ts';
import { refuseHandshakeHeaders, WORKERD_VERSION_RULE } from '../shared/handshake-headers.ts';
import type { CloudflareWebSocketHost } from './cf-ws-upgrader.ts';
import {
  bindCloudflareSocketToSink,
  createDefaultCloudflareWebSocketHost,
  WORKERS_WS_MAX_MESSAGE_BYTES,
} from './cf-ws-upgrader.ts';

/**
 * Whether a request is a Worker-to-Worker subrequest: workerd sets `cf` on a
 * request that arrives from the edge and leaves it unset on a service
 * binding's or Durable Object stub's `fetch`. The dashboard preview is the
 * documented exception: its edge requests carry no `cf`, so they are treated as
 * internal (the websocket-plugin README names it).
 */
function isInternalSubrequest(request: Request): boolean {
  return (request as Request & { readonly cf?: unknown }).cf === undefined;
}

/**
 * The request the kernel routes on. Cloudflare's documented Worker-to-Worker
 * socket is `fetch(url, { headers: { Upgrade: 'websocket' } })`, with no
 * `Connection: Upgrade`, which RFC 6455 requires and `isWebSocketUpgradeRequest`
 * reads. For such an internal subrequest only, the routed copy gains
 * `Connection: Upgrade`, so it reaches a WebSocket route; workerd builds that
 * handshake itself. A request carrying `cf` is routed as sent, and the shared
 * rule is unchanged on Node, Bun and Deno, where an Upgrade-only request is no
 * upgrade. `Upgrade` is read first, so an ordinary request costs one header
 * lookup.
 */
function asWorkerToWorkerUpgrade(request: Request): Request {
  const headers = request.headers;
  if (headers.get('upgrade') === null || isWebSocketUpgradeRequest(headers)) return request;
  if (!isInternalSubrequest(request)) return request;
  const routed = new Headers(headers);
  const connection = headers.get('connection');
  routed.set('connection', connection === null ? 'Upgrade' : `${connection}, Upgrade`);
  // The shared rule decides, so an `Upgrade` other than `websocket` stays as sent.
  return isWebSocketUpgradeRequest(routed) ? new Request(request, { headers: routed }) : request;
}

/**
 * Internal handle for a Cloudflare Workers HTTP server.
 *
 * @internal - Not exported from package index
 */
export class CloudflareWorkersServerHandle {
  #handler: ((request: IRequest) => IResponse | Promise<IResponse>) | null = null;
  readonly #upgrades = new UpgradeRouterStore();
  #wsHost: CloudflareWebSocketHost | null;
  readonly #maxBodyBytes: number | undefined;
  readonly #ceiling: WebSocketCeilingReport;

  constructor(
    wsHost?: CloudflareWebSocketHost,
    maxBodyBytes?: number,
    reportError?: (record: Readonly<Record<string, unknown>>) => void,
  ) {
    this.#wsHost = wsHost ?? null;
    this.#maxBodyBytes = maxBodyBytes;
    this.#ceiling = new WebSocketCeilingReport(
      WORKERS_WS_MAX_MESSAGE_BYTES,
      'cloudflare-workers',
      reportError,
    );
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
   * @deprecated gRPC dispatch now runs through the kernel pipeline.
   * This method is retained for backward compatibility but no longer stores
   * or consults an RPC handler.
   */
  setRpcHandler(_handler: RpcFetchHandler): void {
    // No-op — the handler is no longer used (M70a).
  }

  /**
   * Creates the web-standard fetch handler.
   *
   * The framework handler (kernel pipeline) runs FIRST on every request.
   * After it returns, the adapter checks for an upgrade intent written by
   * the kernel terminal handler and performs the WebSocket handshake.
   */
  createFetchHandler(): (request: Request) => Response | Promise<Response> {
    return (request: Request): Response | Promise<Response> => {
      const frameworkRequest = mapWebRequestToFrameworkRequest(
        asWorkerToWorkerUpgrade(request),
        this.#maxBodyBytes,
      );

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
      const frameworkResponse = this.#handler(frameworkRequest);
      return isPromiseLike(frameworkResponse)
        ? Promise.resolve(frameworkResponse).then(finish)
        : finish(frameworkResponse);
    };
  }

  /**
   * Performs the WebSocket handshake using the Cloudflare WebSocketPair.
   */
  #performUpgrade(request: Request, intent: WebSocketUpgradeIntent): Response {
    // workerd checks the handshake only after the Worker accepted the pair,
    // which would run the route's onOpen for a malformed one (V13-278). An
    // internal subrequest (a service binding or Durable Object stub) carries
    // no `cf` and no key: workerd builds that handshake itself, so it is not
    // checked. Edge requests carry `cf`; a gateway that forwards with
    // `new Request(url, request)` keeps it, one that forwards only the
    // headers does not (nor does the dashboard preview, see
    // isInternalSubrequest).
    const refusal = isInternalSubrequest(request)
      ? undefined
      : refuseHandshakeHeaders(request.headers, WORKERD_VERSION_RULE);
    if (refusal !== undefined) {
      intent.sink.onClose({ code: ABNORMAL_CLOSURE, reason: refusal.reason });
      return refusal.header === 'key'
        ? new Response(null, { status: 400 })
        : new Response(null, {
            status: 426,
            headers: { 'sec-websocket-version': '13', upgrade: 'websocket', connection: 'Upgrade' },
          });
    }
    try {
      // Resolved lazily so the Workers-global boundary cast is never evaluated
      // on a runtime that has no WebSocketPair.
      this.#wsHost ??= createDefaultCloudflareWebSocketHost();

      const { client, server } = this.#wsHost.createPair();
      this.#ceiling.check(intent.sink);
      bindCloudflareSocketToSink(server, intent.sink);
      return this.#wsHost.createUpgradeResponse(client, intent.protocol);
    } catch (cause) {
      intent.sink.onClose({
        code: ABNORMAL_CLOSURE,
        reason: cause instanceof Error ? cause.message : 'Handshake failed',
      });
      return new Response(null, { status: 500 });
    }
  }
}

/**
 * Cloudflare Workers HTTP adapter implementation.
 *
 * `fetch` works, `listen` throws (CF Workers has no socket model), `close`
 * is a no-op. Deployers export `export default { fetch: app.fetch }`.
 *
 * @param wsHost - Injected WebSocket host (defaults to the real Workers globals)
 * @param options - Adapter options; `maxBodyBytes` bounds the framework's body readers (not `raw.body`)
 */
export class CloudflareWorkersHttpAdapter implements IHttpAdapter {
  /** The bound of `RuntimePlugin({ maxBodyBytes })`; absent when there is none. */
  declare readonly maxBodyBytes?: number;
  #handle: CloudflareWorkersServerHandle;

  constructor(wsHost?: CloudflareWebSocketHost, options?: HttpAdapterOptions) {
    const read = readAdapterOptions(options);
    if (read.maxBodyBytes !== undefined) this.maxBodyBytes = read.maxBodyBytes;
    this.#handle = new CloudflareWorkersServerHandle(wsHost, read.maxBodyBytes, read.reportError);
  }

  setHandler(handler: (request: IRequest) => IResponse | Promise<IResponse>): void {
    this.#handle.setHandler(handler);
  }

  setUpgradeRouter(router: WebSocketUpgradeRouter): void {
    this.#handle.setUpgradeRouter(router);
  }

  setRpcHandler(handler: RpcFetchHandler): void {
    this.#handle.setRpcHandler(handler);
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.#handle.createFetchHandler()(request);
  }

  listen(port: number, hostname?: string): Promise<ServerHandle> {
    readListenArgs(port, hostname);
    throw new Error(
      'Cloudflare Workers has no listen(port) model — export default { fetch: app.fetch } instead',
    );
  }

  close(_handle: ServerHandle): Promise<void> {
    // No-op: there is no server handle to close on CF Workers.
    return Promise.resolve();
  }
}
