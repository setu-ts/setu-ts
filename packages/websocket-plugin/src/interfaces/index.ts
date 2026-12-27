/**
 * Public option types for the WebSocket plugin.
 *
 * @module
 * @since 0.1.0
 */

import type {
  IIngressBehavior,
  RealtimeDiagnosticsOptions,
  RegistryFactory,
  WebSocketHandlers,
  WebSocketRouteOptions,
} from '@setu-ts/common';

/**
 * Configuration for {@linkcode WebSocketPlugin}.
 *
 * Every option defaults to the inert value, so `WebSocketPlugin()` with no
 * arguments enables no limits and no timers. Every option is optional, and
 * left out means its default. A member that is present must be of its
 * documented type: `null`, and a text spelling of a number or boolean
 * (`'60'`, `'true'`), are refused when `WebSocketPlugin()` is called.
 *
 * @since 0.1.0
 */
export interface WebSocketPluginOptions {
  /**
   * Browser origins, besides the app's own, allowed to open a WebSocket. Each
   * entry is an absolute `http:`/`https:` origin exactly as a browser sends it
   * (`'https://app.example.com'`, no path, trailing slash or `*` wildcard); an
   * invalid entry throws when the plugin is constructed.
   *
   * Every handshake whose `Origin` header is neither the request's public origin
   * nor in this list is refused with `403`, before route guards run and before
   * a connection slot is claimed: a page on another site cannot open a socket
   * that carries the user's cookies. A handshake with no `Origin` header — a
   * non-browser client — is admitted. Defaults to `[]`.
   *
   * @since 0.12.0
   */
  readonly allowedOrigins?: readonly string[];
  /**
   * Whether to check the `Origin` header of every handshake (see
   * {@linkcode WebSocketPluginOptions.allowedOrigins}). Default `true`; `false`
   * admits every origin, for a deployment that must accept any page.
   *
   * @since 0.12.0
   */
  readonly checkOrigin?: boolean;
  /**
   * Maximum number of simultaneously open connections across all routes: a
   * whole number from 0 to 2147483647. `0` (the default) means unlimited. At
   * the limit, further upgrade requests are refused with HTTP 503 before any
   * socket is created.
   */
  readonly maxConnections?: number;
  /**
   * Interval in milliseconds at which {@linkcode WebSocketPluginOptions.heartbeatPayload}
   * is sent to every open connection: a number of milliseconds from `0` (the
   * default, which disables the heartbeat entirely and creates no timer) to
   * 2147483647 (the largest timer delay). A fractional value is accepted.
   *
   * The heartbeat is an application-level message, not an RFC 6455 ping frame:
   * the web `WebSocket` API exposed by Deno and Cloudflare Workers has no
   * `ping()`, so a protocol ping would silently no-op on half the supported
   * runtimes.
   */
  readonly heartbeatMs?: number;
  /**
   * The text frame sent on each heartbeat tick: text with clean edges, or `''`.
   * Defaults to `'ping'`. Read only when
   * {@linkcode WebSocketPluginOptions.heartbeatMs} is above `0`.
   *
   * An inbound text frame exactly equal to it, on a route that takes part in
   * the heartbeat, is treated as the client's heartbeat reply: it counts as
   * activity and is not passed to `onMessage` or ingress behaviours. An empty
   * payload turns this off.
   */
  readonly heartbeatPayload?: string;
  /**
   * Milliseconds of inbound silence after which a connection is closed with
   * code `1001`: a number from `0` (the default, which disables idle closing).
   * A fractional value is accepted.
   *
   * Requires {@linkcode WebSocketPluginOptions.heartbeatMs} above `0`, since the
   * heartbeat tick is what performs the sweep. Configuring an idle timeout
   * without a heartbeat makes `WebSocketPlugin()` throw rather than silently doing
   * nothing.
   */
  readonly idleTimeoutMs?: number;
  /**
   * Maximum size in bytes of a single inbound message: a whole number of bytes
   * from 0 to 2147483647. Defaults to 1 MiB; `0` means unlimited. Node and Bun
   * enforce the bound while reading; Deno enforces it after buffering. A larger message closes with code `1009`
   * (message too big) and is never delivered to `onMessage`. On Node and Bun
   * `onClose` then gets `1006`.
   */
  readonly maxMessageBytes?: number;
  /**
   * A boolean. Whether to log one `info` line at registration when no realtime
   * backplane is registered, stating that rooms broadcast in-process only.
   * Defaults to `true`.
   *
   * Set `false` to silence it — appropriate when you have decided single-replica
   * fan-out is correct for this deployment and do not want the line on every
   * startup. It suppresses only the message: room delivery is unaffected either
   * way, and the notice never appears once a backplane is registered.
   *
   * @since 0.2.0
   */
  readonly scalingNotice?: boolean;
  /**
   * Routes registered declaratively, as an alternative to calling
   * `service.route(...)` imperatively after `start()`. Each entry — instance
   * or `RegistryFactory` — produces one `route()` call, so a route can be
   * declared where the plugin is composed instead of after the application
   * has started.
   *
   * A list; left out is empty. A definition's `path` starts with `/`, each of
   * its `handlers` callbacks is a function, and its `options` are checked the
   * way {@linkcode IWebSocketService.route} checks them, when
   * `WebSocketPlugin()` is called.
   *
   * Instance entries register during the plugin's `register()` phase,
   * identical to the imperative timing. Factory entries are resolved in the
   * `onInit` phase — the first at which the registry holds every capability —
   * so a factory can build its handlers from a resolved capability. A factory
   * that throws rejects `start()` with an error naming
   * `WebSocketPlugin({ routes })` and the entry's index in THIS declared
   * array, not its position among the factories.
   *
   * Duplicate paths throw exactly as two imperative `route()` calls with the
   * same path would.
   *
   * @since 0.3.0
   */
  readonly routes?: readonly WebSocketRouteEntry[];
  /**
   * Plugin-level ingress behaviours wrapped around every route's `onMessage`
   * — the WebSocket arm of the transport-neutral behaviour chain shared with
   * the queue, scheduler, and messaging plugins (`IIngressBehavior` in
   * `@setu-ts/common`).
   *
   * Each behaviour observes an `IngressContext` carrying `kind: 'websocket'`,
   * the route path as `name`, and the frame as `payload`, and runs in declared
   * order ahead of the handler. A behaviour that returns without calling
   * `next()` short-circuits: the handler never sees the frame. A behaviour
   * that throws is routed to the route's `onError`, exactly as a failing
   * handler is. Behaviours are plugin-level by design; there is no
   * route-level `behaviors` arm (guards are the per-route mechanism).
   *
   * Configuring a behaviour makes the dispatch result promise-mediated while
   * preserving immediate execution for entirely synchronous behaviours. A
   * behaviour that defers `next()` delays the wrapped handler. With no
   * behaviours configured, dispatch is byte-identical to the pre-chain
   * behaviour: a direct, synchronous invoke.
   *
   * A list; left out is empty.
   *
   * No startup gate is needed here, unlike the queue, scheduler, and
   * messaging arms: a frame cannot arrive before its socket is open, and the
   * application does not serve until after `onInit` has resolved the chain.
   *
   * Instance entries are handed to the service at `register()`; factory
   * entries are resolved in the `onInit` phase and a throwing factory rejects
   * `start()` naming `WebSocketPlugin({ behaviors })` and the entry's index
   * in THIS declared array.
   *
   * @since 0.3.0
   */
  readonly behaviors?: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[];
  /**
   * Opt-in realtime lifecycle observations for the local diagnostics
   * connector (M98l). Absent (the default) registers an inert `disabled`
   * source and observes nothing.
   *
   * When set, the plugin counts, under the one approved `alias`, how many
   * connections opened and closed (and how many of each failed) and how many
   * frames `send` wrote or refused, and reads the service's current
   * connection and room counts when a paired devtool asks. No frame, message,
   * close reason, connection id, room name, header, query or principal is
   * ever observed. Validated when `WebSocketPlugin(...)` is called.
   *
   * @since 0.8.0
   */
  readonly diagnostics?: RealtimeDiagnosticsOptions;
}

/**
 * The declarative form of one `IWebSocketService.route()` call — the entry
 * an application writes instead of calling `route()` imperatively after
 * `start()`.
 *
 * @since 0.3.0
 */
export interface WebSocketRouteDefinition {
  /** A path starting with `/`: the exact URL path to accept upgrades on (e.g. `/ws/chat`). */
  readonly path: string;
  /** The lifecycle callbacks, exactly as the imperative `route()` accepts. */
  readonly handlers: WebSocketHandlers;
  /** Per-route configuration, including the route's upgrade guards. */
  readonly options?: WebSocketRouteOptions;
}

/**
 * One entry of {@linkcode WebSocketPluginOptions.routes}: a route definition,
 * or a {@linkcode RegistryFactory} producing one when the handlers need a
 * resolved capability.
 *
 * @since 0.3.0
 */
export type WebSocketRouteEntry =
  WebSocketRouteDefinition | RegistryFactory<WebSocketRouteDefinition>;
