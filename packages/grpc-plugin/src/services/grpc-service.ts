/**
 * {@linkcode GrpcService} — the {@linkcode IGrpcService} implementation
 * registered under `CAPABILITIES.GRPC`.
 *
 * It owns the registered service list, builds the Connect router lazily (so
 * services added after `register()` are picked up), and dispatches RPC traffic.
 *
 * @module
 */

import type {
  GrpcClientOptions,
  GrpcServiceDefinition,
  GrpcServiceRegistration,
  IGrpcService,
  IHealthService,
  ILogger,
  RpcCall,
  RpcReply,
  RpcTransport,
} from '@setu-ts/common';
import type { ConnectRuntime, ServiceDescriptorLike } from '../interfaces/connect-runtime.ts';
import type { GrpcClients } from '../client/grpc-client.ts';
import type { GrpcPluginOptions } from '../interfaces/index.ts';
import { DEFAULT_READ_MAX_BYTES } from '../interfaces/index.ts';
import type { DispatchEntry } from '../transports/rpc-dispatcher.ts';
import {
  DEFAULT_BASE_PATH,
  dispatchRpc,
  isWithinBasePath,
  normalizeBasePath,
} from '../transports/rpc-dispatcher.ts';
import { readServiceMiddleware, resolveOptions } from '../plugin/resolve-options.ts';
import { buildConnectRouter, type ServiceEntry } from '../transports/connect-router-builder.ts';
import { callFromRequest, responseFromReply, textReply } from '../transports/rpc-call.ts';
import type { EmbeddedDescriptors } from '../descriptors/embedded-descriptors.ts';
import {
  isNativeGrpcContentType,
  trailersOnlyUnimplemented,
} from '../transports/grpc-binary-refusal.ts';

/**
 * The one-time startup check of each service, installed by the constructor and
 * run by the plugin's bootstrap hook. Module-private: the capability interface
 * carries no startup member, and `isolatedDeclarations` refuses a symbol-keyed
 * class member.
 */
const STARTERS = new WeakMap<GrpcService, () => void>();

/**
 * Runs the one-time startup check for a {@linkcode GrpcService}. The plugin
 * calls this from its `onBootstrap` hook; a second call does nothing.
 *
 * @param service - The service to check
 */
export function startGrpcService(service: GrpcService): void {
  STARTERS.get(service)?.();
}

/** Constructor inputs for {@linkcode GrpcService}. */
export interface GrpcServiceOptions {
  readonly connectRuntime: ConnectRuntime;
  readonly embeddedDescriptors: EmbeddedDescriptors;
  readonly options: GrpcPluginOptions;
  readonly healthService: IHealthService | undefined;
  /**
   * Resolves the logger at RPC-call time (M52b: read per call, not captured at
   * `register()`). Returns `undefined` when no logger is registered. Used to
   * log handler failures (X7-5).
   */
  readonly resolveLogger?: () => ILogger | undefined;
  /**
   * The plugin's clients (§3.12). Absent, `client()` throws: a service built
   * without the plugin has no transports to call with.
   */
  readonly clients?: GrpcClients;
}

/**
 * The gRPC service applications use to register Connect/gRPC services.
 *
 * The default `basePath` is the **root** (`DEFAULT_BASE_PATH`): a gRPC-family
 * client derives its path from the method name alone and has no prefix option,
 * so a prefixed default serves every procedure at an address no such client
 * asks for. At the root, `claims()` reports only registered procedure paths, so
 * the kernel consults this service before route matching without shadowing
 * ordinary routes. Connect and gRPC-Web are then served at their natural
 * addresses; native `application/grpc` is served where the connection carries
 * trailers and refused with a Trailers-Only `UNIMPLEMENTED` elsewhere. Pass
 * `basePath: '/grpc'` to restore the pre-M70i prefix.
 *
 * @example
 * ```typescript
 * const grpc = app.services.get<IGrpcService>(CAPABILITIES.GRPC);
 * grpc.addService(EchoService, { echo: (req) => ({ text: req.text }) });
 * ```
 */
export class GrpcService implements IGrpcService {
  readonly #services: ServiceEntry[] = [];
  readonly #basePath: string;
  readonly #connectRuntime: ConnectRuntime;
  readonly #embeddedDescriptors: EmbeddedDescriptors;
  readonly #options: GrpcPluginOptions;
  readonly #healthService: IHealthService | undefined;
  readonly #resolveLogger: (() => ILogger | undefined) | undefined;
  readonly #clients: GrpcClients | undefined;
  /** `GrpcPluginOptions.serve`: `false` serves nothing and claims nothing (§3.12). */
  readonly #serve: boolean;

  #dispatchMap: Map<string, DispatchEntry> | null = null;
  /** The services {@linkcode GrpcService.#warnMissingMethods} has looked at. */
  readonly #checked = new Set<string>();
  #started = false;
  #closed = false;
  /**
   * Procedure paths the router served before shutdown. Retained so a drained
   * server can answer `503` for its OWN procedures without claiming ordinary
   * application routes, which must keep working while the app drains.
   */
  #servedPaths: ReadonlySet<string> = new Set();

  /**
   * Whether gRPC dispatch is available. Always `true` since the kernel now
   * resolves `IGrpcService` from the service registry and dispatches after
   * the middleware pipeline (M70a). The previous adapter-based seam is retired.
   */
  readonly available = true;

  /**
   * @param init - The runtime, descriptors, options and collaborators
   * @throws {TypeError} When an option of `init.options` is not of its
   *   documented type; see {@linkcode GrpcPluginOptions}
   */
  constructor(init: GrpcServiceOptions) {
    this.#connectRuntime = init.connectRuntime;
    this.#embeddedDescriptors = init.embeddedDescriptors;
    // The same check the plugin runs, so a service built directly refuses the
    // options the plugin refuses.
    this.#options = resolveOptions(init.options);
    this.#healthService = init.healthService;
    this.#resolveLogger = init.resolveLogger;
    this.#clients = init.clients;
    this.#serve = this.#options.serve ?? true;
    this.#basePath = normalizeBasePath(this.#options.basePath ?? DEFAULT_BASE_PATH);

    for (const entry of this.#options.services ?? []) {
      this.addService(
        entry.definition as GrpcServiceDefinition,
        entry.implementation,
        entry.middleware === undefined ? undefined : { middleware: entry.middleware },
      );
    }
    // Idempotent: the plugin calls it once from its bootstrap hook, and a
    // second call must not repeat the check.
    STARTERS.set(this, () => {
      if (this.#started) return;
      this.#started = true;
      this.#warnMissingMethods();
    });
  }

  /** Number of application services registered. Read by the health indicator. */
  get serviceCount(): number {
    return this.#services.length;
  }

  addService<TDef extends GrpcServiceDefinition>(
    definition: TDef,
    implementation?: unknown,
    options?: GrpcServiceRegistration,
  ): void {
    const { typeName } = definition;
    if (this.#services.some((s) => (s.definition as GrpcServiceDefinition).typeName === typeName)) {
      throw new Error(`Service '${typeName}' has already been registered`);
    }
    // Checked where the service is added: a guard that is not a function must
    // not leave the service open.
    const middleware = readServiceMiddleware(`service '${typeName}'`, options?.middleware);
    this.#services.push({
      definition,
      implementation,
      ...(middleware === undefined ? {} : { middleware }),
    });
    // Invalidate the built router so the new service is picked up.
    this.#dispatchMap = null;
    if (this.#started) this.#warnMissingMethods();
  }

  /**
   * Whether this service claims the request's path — that is, whether the path
   * lies inside the configured `basePath`.
   *
   * The kernel calls this before {@linkcode GrpcService.handleRequest}, which
   * answers `404` for a claimed path with no matching procedure and therefore
   * cannot itself be used to tell "not mine" from "mine, but unknown". Without
   * this guard every unmatched route in the application would be answered by
   * gRPC's plain-text `404` instead of the kernel's JSON one.
   *
   * A **root** `basePath` is the exception, and it is load-bearing: `''`
   * contains every path, so a prefix test would claim the entire application.
   * The kernel consults `claims` before route matching, so that would 404 every
   * ordinary route. At the root this therefore claims only paths it can
   * actually serve, mirroring the asymmetry `dispatchRpc` already
   * documents — "not a known procedure" and "an ordinary application route"
   * are indistinguishable there, so both fall through.
   *
   * Inside a non-root base path the prefix IS the claim, so an unknown
   * procedure under `/grpc` answers gRPC's `404` rather than falling through to
   * the application — the M49 behaviour.
   *
   * @param request - The native fetch request
   * @returns `true` when this service will serve the request
   * @since 0.3.0
   */
  claims(request: Request): boolean {
    if (!this.#serve) return false;
    const path = new URL(request.url).pathname;
    if (this.#basePath !== '' && isWithinBasePath(path, this.#basePath)) {
      return true;
    }
    // At the root, where the health service is with a base path too. After `close()` the router is gone and only the
    // paths this server actually served may still be claimed — for their 503.
    if (this.#closed) {
      return this.#servedPaths.has(path);
    }
    return this.#buildDispatchMap().has(path);
  }

  /**
   * Refuses a native `application/grpc` request from its HEADERS alone.
   *
   * The refusal itself is M70i's and unchanged: the fetch `Response` cannot
   * carry the HTTP/2 trailers the native wire format signals completion with,
   * so a Trailers-Only `UNIMPLEMENTED` is the protocol's own way to say so.
   * What changed is WHEN it is reachable.
   *
   * The kernel used to buffer the request body before dispatching, and a
   * client-streaming or bidirectional call holds its request stream OPEN — so
   * that read never resolved and the caller got no frames at all instead of
   * the refusal (V5-5). `grpcurl` opens a bidirectional reflection stream
   * first, which is why it hung on every request while a unary probe with the
   * stream closed received the refusal correctly.
   *
   * Deciding this from headers costs nothing: the content type is all the
   * answer depends on, and the path check is the same `claims` already made.
   *
   * Since M139b a native request is NOT refused when the transport carries
   * trailers (an HTTP/2 connection to an adapter that writes them): it is
   * served, with its status in real trailers.
   *
   * @param request - The native fetch request, body untouched
   * @param transport - What the connection can carry; absent means no trailers
   * @returns The Trailers-Only refusal, or `null` to dispatch normally
   * @since 0.6.0
   */
  refuses(request: Request, transport?: RpcTransport): Response | null {
    if (!isNativeGrpcContentType(request.headers.get('content-type'))) {
      return null;
    }
    // Only a path this service actually serves. A native content type on some
    // other path is not this service's to refuse, and at the root `claims`
    // reports registered procedures only.
    if (!this.claims(request)) {
      return null;
    }
    // A closed service is DRAINING, and that is a different fact from "this
    // method does not exist". `UNIMPLEMENTED` tells a client to stop asking;
    // `503` tells it to retry, which is what a rolling deploy needs it to do.
    // After `close()` the only paths `claims` still accepts are the ones this
    // server served, precisely so their drain answer survives — answering the
    // header-only refusal here would have thrown that away for exactly the
    // clients this milestone exists to serve.
    if (this.#closed) {
      return new Response('Service Unavailable', { status: 503 });
    }
    return transport?.trailers === true ? null : trailersOnlyUnimplemented();
  }

  /**
   * Whether the procedure a request names streams its request messages — a
   * client-streaming or bidirectional method (M139b §3.2). The kernel then
   * hands the dispatch the unread body, so the call progresses while the
   * client is still sending; each message is bounded by `readMaxBytes`.
   *
   * @param request - The native fetch request, body untouched
   * @returns `true` for a client-streaming or bidirectional procedure
   * @since 0.13.0
   */
  streamsRequest(request: Request): boolean {
    if (this.#closed) return false;
    return this.#buildDispatchMap().get(new URL(request.url).pathname)?.streamsRequest === true;
  }

  /**
   * Handles an RPC request directly.
   *
   * Returns a 404 response when the request does not match any registered
   * service path. Callers routing traffic should consult
   * {@linkcode GrpcService.claims} first.
   *
   * The same dispatch as {@linkcode GrpcService.handleRpc} with
   * `{ trailers: false }`: the request becomes an `RpcCall` and the reply a
   * `Response`, so the two entry points cannot disagree.
   */
  handleRequest(request: Request): Promise<Response> {
    return this.#handleFetch(request).then((response) => response ?? notFoundResponse());
  }

  /**
   * Handles an RPC with knowledge of the transport (M139b): the reply says
   * whether its body streams, and carries trailers for a native call on a
   * connection that delivers them.
   *
   * @param call - The call, as the kernel built it from the live request
   * @param transport - What the connection can carry, and the client's signal
   * @returns The reply; a `404` reply for a path no procedure serves
   * @since 0.13.0
   */
  handleRpc(call: RpcCall, transport: RpcTransport): Promise<RpcReply> {
    return Promise.resolve(this.#dispatch(call, transport)).then(
      (reply) => reply ?? textReply(404, 'Not Found'),
    );
  }

  /**
   * A fetch `Request` through the dispatch, with no trailers: `null` when the
   * request falls through. The body is read only for a request that is
   * dispatched, so a fall-through request keeps its body for whoever is next.
   */
  async #handleFetch(request: Request): Promise<Response | null> {
    if (this.#fallsThrough(new URL(request.url).pathname)) {
      return null;
    }
    const call = await callFromRequest(request, this.streamsRequest(request));
    const reply = await this.#dispatch(call, { trailers: false });
    return reply === null ? null : responseFromReply(reply);
  }

  /**
   * Whether `#dispatch` answers `null` for this path, decided without the
   * body: outside the base path, a non-procedure at the root, or — once
   * closed — a path this server never served.
   */
  #fallsThrough(path: string): boolean {
    if (this.#closed) return !this.#servedPaths.has(path);
    if (this.#buildDispatchMap().has(path)) return false;
    return this.#basePath === '' || !isWithinBasePath(path, this.#basePath);
  }

  /**
   * A client for a service another process serves (§3.12). See
   * {@linkcode IGrpcService.client}.
   *
   * @param definition - The service descriptor
   * @param target - An absolute URL, or a service name known to discovery
   * @param options - Overrides for this client
   * @returns The Connect client
   * @throws {TypeError} When an option is out of range, the target is a name
   *   with no discovery registered, or this service was built without clients
   */
  client(definition: GrpcServiceDefinition, target: string, options?: GrpcClientOptions): unknown {
    if (this.#clients === undefined) {
      throw new TypeError(
        'GrpcService: this service was built without clients; register GrpcPlugin',
      );
    }
    return this.#clients.client(definition, target, options);
  }

  /**
   * Releases the built router and its handlers. Afterwards the plugin's own
   * procedures answer `503` instead of rebuilding a router for an application
   * that is shutting down, while every other path falls through untouched.
   * Every client's sessions close too, and later calls are refused.
   */
  close(): void {
    this.#clients?.close();
    if (this.#closed) {
      // Idempotent: a second call must not wipe the served-path set captured by
      // the first, which would silently turn every 503 into a fall-through.
      return;
    }
    this.#closed = true;
    // Build the router if it has not been built yet, rather than reading an
    // unbuilt `#dispatchMap` as "nothing was served". The map is LAZY — it is
    // constructed on the first request or `claims()` — so an application that
    // shuts down before serving a single RPC would otherwise capture an EMPTY
    // set here, and `claims()` would then answer `false` for a procedure this
    // server really does serve, dropping its documented drain `503`.
    //
    // Guarded: `close()` runs during shutdown, where a throw is far worse than
    // a missing 503. If the router cannot be built at this point there is
    // genuinely nothing to serve, so the empty set is the right answer.
    let paths: Iterable<string> = [];
    try {
      paths = this.#buildDispatchMap().keys();
    } catch {
      // Ignored deliberately — see above.
    }
    this.#servedPaths = new Set(paths);
    this.#dispatchMap = null;
  }

  /**
   * The lazily-built router, shared by {@linkcode GrpcService.claims} and
   * `#dispatch` so the two can never disagree about which paths are served.
   * Built on demand because `addService` may be called after `register()`, and
   * cached until the next `addService` invalidates it.
   */
  #buildDispatchMap(): Map<string, DispatchEntry> {
    if (!this.#serve) {
      // Calling only: no procedures, and no health or reflection service.
      this.#dispatchMap ??= new Map();
      return this.#dispatchMap;
    }
    this.#dispatchMap ??= buildConnectRouter({
      connectRuntime: this.#connectRuntime,
      basePath: this.#basePath,
      reflection: this.#options.reflection ?? false,
      health: this.#options.health ?? true,
      services: this.#services,
      embeddedDescriptors: this.#embeddedDescriptors,
      healthService: this.#healthService,
      resolveLogger: this.#resolveLogger,
      interceptors: this.#options.interceptors,
      readMaxBytes: this.#options.readMaxBytes ?? DEFAULT_READ_MAX_BYTES,
    }).dispatchMap;
    return this.#dispatchMap;
  }

  /**
   * Names each declared method an implementation does not have, once: a
   * misspelled one type-checks and would only answer `Unimplemented`.
   */
  #warnMissingMethods(): void {
    const logger = this.#resolveLogger?.();
    if (logger === undefined) return;
    for (const { definition, implementation } of this.#services) {
      const { typeName, methods } = definition as ServiceDescriptorLike;
      if (typeof implementation !== 'object' || implementation === null) continue;
      if (this.#checked.has(typeName)) continue;
      this.#checked.add(typeName);
      const missing = (methods ?? [])
        .map((method) => method.localName ?? method.name)
        .filter((name) => typeof (implementation as Record<string, unknown>)[name] !== 'function');
      if (missing.length > 0) {
        logger.warn('gRPC service has methods without a handler; they answer Unimplemented', {
          service: typeName,
          missing,
        });
      }
    }
  }

  /** Resolves a call against the dispatch map, building the router on demand. */
  #dispatch(call: RpcCall, transport?: RpcTransport): RpcReply | Promise<RpcReply | null> | null {
    if (this.#closed) {
      // Claim only paths this server actually served; ordinary application
      // routes must keep answering while the app drains.
      return this.#servedPaths.has(call.path) ? textReply(503, 'Service Unavailable') : null;
    }
    return dispatchRpc(
      call,
      this.#buildDispatchMap(),
      this.#basePath,
      this.#connectRuntime,
      transport,
    );
  }
}

/** The `404` `handleRequest` answers for a path no procedure serves. */
function notFoundResponse(): Response {
  return new Response('Not Found', { status: 404 });
}
