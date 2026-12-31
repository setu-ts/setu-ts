/**
 * Plugin options for `GrpcPlugin`.
 *
 * @module
 */

import type { GrpcClientOptions, MiddlewareFunction } from '@setu-ts/common';

import type { ConnectRuntime } from './connect-runtime.ts';

/**
 * Options for the gRPC plugin.
 *
 * Every member is optional, and left out means its default. A member that is
 * present must be of its documented type: `null`, and a text spelling of a
 * boolean (`'false'`), are refused when `GrpcPlugin()` is called.
 *
 * @since 0.3.0
 */
export interface GrpcPluginOptions {
  /**
   * Base path under which gRPC/Connect services are served, as text. A missing
   * leading `/` is added.
   * Defaults to the root (`'/'`, M70i). A gRPC-family client derives its path
   * from the fully-qualified method name alone and has no prefix option, so a
   * prefixed default puts every procedure at an address no such client asks
   * for. At the root, unknown paths fall through to Hono and only registered
   * procedure paths are claimed. This makes Connect and gRPC-Web reachable at
   * their natural addresses; native `application/grpc` is served there too where
   * the connection carries trailers (Node and Bun with `RuntimePlugin({ http2 })`)
   * and refused with a Trailers-Only `UNIMPLEMENTED` elsewhere. Pass
   * `'/grpc'` to restore the pre-M70i prefix.
   */
  basePath?: string;

  /**
   * A boolean: whether to enable server reflection (v1), which lists every
   * service and its messages to anyone who can reach the port. `grpcurl` and
   * `grpcui` need it, or a copy of the `.proto` files.
   * Defaults to `false`.
   */
  reflection?: boolean;

  /**
   * A boolean: whether to enable the gRPC Health v1 service (bridged to M20 health plugin).
   * With a `basePath` it answers at the root as well, where a gRPC probe asks.
   * Defaults to `true`.
   */
  health?: boolean;

  /**
   * A list of initial services to register. Each entry contains a service
   * definition and an optional implementation object. `middleware` runs before
   * each handler of that service, such as `[requireAuth()]`; see
   * `GrpcServiceRegistration`.
   */
  services?: Array<{
    definition: unknown;
    implementation?: unknown;
    middleware?: readonly MiddlewareFunction[];
  }>;

  /**
   * Injected Connect runtime module(s). When provided, avoids the lazy import.
   * Used by tests to avoid network dependencies.
   */
  connectModule?: ConnectRuntime;

  /**
   * A list of functions: application-supplied Connect interceptors, threaded
   * into `createConnectRouter({ interceptors })` (M70f §3.7). The plugin's built-in
   * handler-error logging wraps each application service's implementation
   * (innermost), so a handler throw is logged before an application interceptor
   * observes it. Absent: no application interceptors are installed.
   */
  interceptors?: readonly unknown[];

  /**
   * Application-supplied Connect interceptors for every CLIENT this plugin
   * builds (`grpcClient()` and `IGrpcService.client()`), threaded into the
   * connect-node transports' `interceptors` option. Plugin-wide interceptors
   * run first, then a client's own `GrpcClientOptions.interceptors`. Absent:
   * no plugin-wide client interceptors are installed. They run once per
   * attempt: a unary call resent after a pre-processing refusal or a failed
   * connection runs them twice, but an attempt in which they made several
   * requests is resent only if every one has ended unprocessed. Pass the request's `contextValues` on to `next`, or that request is not counted. On a refused
   * HTTP/2 stream they see connect-node's own error (usually `Internal`),
   * which the plugin turns into `Unavailable` only for the caller.
   *
   * @since 0.14.0
   */
  clientInterceptors?: readonly unknown[];

  /**
   * The largest request message a procedure accepts, in bytes. Defaults to
   * 4 MiB, the default receive limit of
   * grpc-go and grpc-js. Forwarded to Connect's `readMaxBytes`, which applies
   * it per message on enveloped protocols (gRPC, gRPC-Web, Connect streaming)
   * and to the whole body of a unary Connect request; a larger message is
   * refused with `RESOURCE_EXHAUSTED`. The same bound applies to every reply
   * message this plugin's clients receive (`grpcClient()`), where connect-node's
   * own default would be 4 GiB.
   *
   * This is the bound on a client- or bidi-streaming request, whose body the
   * kernel streams to the procedure (M139b): `RuntimePlugin({ maxBodyBytes })`
   * is a total, which would end every long-lived stream, so it bounds only the
   * buffered bodies of unary and server-streaming calls. An integer from 1 to
   * `0xffffffff`; anything else throws at `GrpcPlugin()`.
   *
   * @since 0.13.0
   */
  readMaxBytes?: number;

  /**
   * Whether this plugin serves gRPC (M139b §3.12). Default `true`. `false`
   * registers the capability for calling only: no request is claimed, and no
   * procedure, health or reflection service is served, so a member that only
   * calls others pays nothing per request. `services` must then be empty.
   */
  serve?: boolean;

  /**
   * A plain record of per-target client defaults (M139b §3.12), keyed by the
   * `target` passed to
   * `grpcClient()` or `IGrpcService.client()`: a service name or a URL.
   * Per-call options override an entry; an entry overrides the defaults.
   *
   * @example
   * ```typescript
   * GrpcPlugin({ serve: false, clients: { billing: { basePath: '/grpc' } } });
   * ```
   */
  clients?: Readonly<Record<string, GrpcClientOptions>>;
}

/**
 * The default {@linkcode GrpcPluginOptions.readMaxBytes}: 4 MiB. Internal —
 * not exported from the package barrel.
 */
export const DEFAULT_READ_MAX_BYTES: number = 4 * 1024 * 1024;
