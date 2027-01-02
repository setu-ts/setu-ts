/**
 * WebSocket route table — exact-path matching plus subprotocol selection.
 *
 * Paths match exactly rather than by pattern. The kernel's pattern matcher is
 * internal to `@setu-ts/kernel` and not exported, so reusing it would
 * mean reaching into another package's internals (AI_GUIDELINES §2.1), and
 * hand-rolling a second matcher would duplicate logic (§11.1). Variable data
 * travels in the query string, which `onOpen` receives.
 *
 * Matching checks the exact pathname first, then compares the encoded spelling
 * when the request path contains an escape or a caret.
 *
 * @module
 * @since 0.1.0
 */

import { optionChecks } from '@setu-ts/common';
import type {
  WebSocketEventHandler,
  WebSocketHandlers,
  WebSocketRouteOptions,
  WebSocketUpgradeGuard,
} from '@setu-ts/common';

const checks = optionChecks('websocket-plugin');

/**
 * One registered WebSocket route.
 *
 * @since 0.1.0
 */
export interface WsRoute {
  /** The exact path this route serves. */
  readonly path: string;
  /** The application's lifecycle callbacks. */
  readonly handlers: WebSocketHandlers;
  /** Subprotocols this route accepts, empty when none are configured. */
  readonly protocols: readonly string[];
  /**
   * Whether this route participates in the shared heartbeat sweep.
   * Defaults to `true` so existing routes are unaffected.
   */
  readonly heartbeat: boolean;
  /**
   * The route's named event handlers, copied from the caller's record at
   * registration.
   *
   * A `Map`, not the record itself: the lookup key is the `event` member of an
   * untrusted frame, and a plain-object lookup would reach `toString`,
   * `constructor` and `__proto__` through the prototype chain. Empty when the
   * route declares none, which leaves frame dispatch exactly as it was.
   *
   * @since 0.14.0
   */
  readonly events: ReadonlyMap<string, WebSocketEventHandler>;
}

/**
 * A route's path, handlers and options after their checks.
 *
 * @since 0.15.0
 */
export interface ResolvedRoute {
  /** The exact path this route serves. */
  readonly path: string;
  /** The application's lifecycle callbacks, as given. */
  readonly handlers: WebSocketHandlers;
  /** Subprotocols this route accepts, empty when none are configured. */
  readonly protocols: readonly string[];
  /** Whether this route participates in the shared heartbeat sweep. */
  readonly heartbeat: boolean;
  /** The route's upgrade guards; `undefined` when the option was left out. */
  readonly guards: readonly WebSocketUpgradeGuard[] | undefined;
}

/** The members of {@linkcode WebSocketHandlers}. */
const HANDLER_MEMBERS: readonly (keyof WebSocketHandlers)[] = [
  'onOpen',
  'onMessage',
  'onClose',
  'onError',
  'events',
];

/**
 * Checks a route's path, handlers and options, and returns the values to
 * register. The service and {@linkcode WsRouteTable} both read a route
 * through here, so the two refuse the same values.
 *
 * `path` is a path starting with `/`. Each of `handlers.onOpen`, `onMessage`,
 * `onClose` and `onError` is a function when given. `handlers.events` is a
 * plain record of functions under non-blank names. `options.protocols` is a
 * list of names, `options.heartbeat` a boolean, and `options.guards` a list of
 * functions whenever the member is present.
 *
 * @param path - The exact path to serve
 * @param handlers - The lifecycle callbacks
 * @param options - Per-route configuration
 * @param where - Where the route was declared, for the refusal messages
 * @returns The checked route
 * @throws {TypeError} When a path, handler or option is not of its documented type
 * @since 0.15.0
 */
export function resolveRoute(
  path: string,
  handlers: WebSocketHandlers,
  options?: WebSocketRouteOptions,
  where = '',
): ResolvedRoute {
  const at = (name: string): string => (where === '' ? name : `${where}.${name}`);
  const route = checks.required.path(at('path'), path);
  if (/\/:[^/]+/.test(route)) {
    throw new TypeError('WebSocket routes match exactly. Pass values in the query string.');
  }
  // Every member is optional, so a function counts only when it carries one of them.
  if (typeof handlers !== 'function' || !HANDLER_MEMBERS.some((name) => name in handlers)) {
    checks.required.object(at('handlers'), handlers);
  }
  options = checks.object(at('options'), options);
  checks.func(at('handlers.onOpen'), handlers.onOpen);
  checks.func(at('handlers.onMessage'), handlers.onMessage);
  checks.func(at('handlers.onClose'), handlers.onClose);
  checks.func(at('handlers.onError'), handlers.onError);
  const events = checks.record(at('handlers.events'), handlers.events);
  for (const [event, handler] of Object.entries(events ?? {})) {
    checks.required.func(`${at('handlers.events')}.${event}`, handler);
  }
  const protocols = checks.textList(at('options.protocols'), options?.protocols) ?? [];
  const heartbeat = checks.boolean(at('options.heartbeat'), options?.heartbeat) ?? true;
  // A `guards` member that is present must hold the list: one left as
  // `undefined` by a mis-built configuration would otherwise drop the guards.
  const guards =
    options !== undefined && 'guards' in options
      ? checks.required.functionList<WebSocketUpgradeGuard>(at('options.guards'), options.guards)
      : undefined;
  return { path: route, handlers, protocols, heartbeat, guards };
}

/**
 * The outcome of matching an upgrade request against the table.
 *
 * @since 0.1.0
 */
export type WsRouteMatch =
  | { readonly matched: true; readonly route: WsRoute; readonly protocol?: string }
  | { readonly matched: false; readonly status: number };

/**
 * Parses a `Sec-WebSocket-Protocol` header into its comma-separated tokens.
 *
 * @param header - The raw header value, or `null` when absent
 * @returns The requested protocol tokens, in client preference order
 * @since 0.1.0
 */
export function parseRequestedProtocols(header: string | null): readonly string[] {
  if (header === null) {
    return [];
  }
  return header
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

/**
 * Selects the subprotocol to echo for a route.
 *
 * With no configured protocols, none is negotiated and none is echoed —
 * echoing a protocol the client did not request breaks conformant clients.
 * With configured protocols, the client's first requested protocol that the
 * route accepts wins; if none match, the handshake is refused.
 *
 * @param configured - The route's accepted protocols
 * @param requested - The protocols the client asked for
 * @returns The selected protocol, `undefined` when none is negotiated, or `false` to refuse
 * @since 0.1.0
 */
export function selectProtocol(
  configured: readonly string[],
  requested: readonly string[],
): string | undefined | false {
  if (configured.length === 0) {
    return undefined;
  }
  const chosen = requested.find((protocol) => configured.includes(protocol));
  return chosen ?? false;
}

/**
 * Writes a route path as a request's URL carries it: text outside ASCII is
 * percent-encoded, everything else stays as declared.
 */
function asRequested(path: string): string {
  return path.replace(/[\u0080-\uffff]+/g, (text) => encodeURIComponent(text.toWellFormed()));
}

/** Compares the escaped spelling the HTTP router uses. */
function asRouterPath(path: string): string {
  return path.replace(/%[0-9a-f]{2}|[ "<>`{}^\u007f]/gi, (text) =>
    text.startsWith('%') ? text.toUpperCase() : encodeURIComponent(text),
  );
}

/**
 * The registered WebSocket routes.
 *
 * @since 0.1.0
 */
export class WsRouteTable {
  readonly #routes = new Map<string, WsRoute>();
  /** The same routes under the escaped spelling the HTTP router uses; the first one keeps it. */
  readonly #encoded = new Map<string, WsRoute>();

  /** Number of registered routes. */
  get size(): number {
    return this.#routes.size;
  }

  /**
   * Registers a route.
   *
   * @param path - The exact path to serve
   * @param handlers - The lifecycle callbacks
   * @param options - Per-route configuration
   * @throws {Error} If the path is already registered
   * @throws {TypeError} If the path, a handler or an option is not of its
   *   documented type; see {@linkcode resolveRoute}
   */
  add(path: string, handlers: WebSocketHandlers, options?: WebSocketRouteOptions): void {
    const route = resolveRoute(path, handlers, options);
    const key = asRequested(route.path);
    if (this.#routes.has(key)) {
      throw new Error(`A WebSocket route is already registered for path "${route.path}"`);
    }
    const events = handlers.events ?? {};
    const added: WsRoute = {
      path: route.path,
      handlers,
      protocols: route.protocols,
      heartbeat: route.heartbeat,
      // Copied into a `Map` here, once, so no frame-time lookup can reach an
      // inherited member — see `WsRoute.events`. `Object.entries` reads only
      // own enumerable keys, so nothing inherited enters the map either. Each
      // handler is bound to the record it was declared on, so a method that
      // reads `this` keeps working.
      events: new Map(
        Object.entries(events).map(([name, handler]): [string, WebSocketEventHandler] => [
          name,
          handler.bind(events),
        ]),
      ),
    };
    this.#routes.set(key, added);
    const encoded = asRouterPath(key);
    if (!this.#encoded.has(encoded)) this.#encoded.set(encoded, added);
  }

  /**
   * Matches an upgrade request.
   *
   * @param request - The upgrade request
   * @returns The match, or a refusal with the status to answer
   * @since 0.1.0
   */
  match(request: Request): WsRouteMatch | null {
    const { pathname } = new URL(request.url);
    const route = this.#routes.get(pathname) ?? this.#matchEncodedPath(pathname);
    if (route === undefined) {
      return null;
    }

    const requested = parseRequestedProtocols(request.headers.get('sec-websocket-protocol'));
    const protocol = selectProtocol(route.protocols, requested);
    if (protocol === false) {
      return { matched: false, status: 400 };
    }

    return protocol === undefined ? { matched: true, route } : { matched: true, route, protocol };
  }

  #matchEncodedPath(pathname: string): WsRoute | undefined {
    if (!pathname.includes('%') && !pathname.includes('^')) return undefined;
    const encoded = asRouterPath(pathname);
    return this.#routes.get(encoded) ?? this.#encoded.get(encoded);
  }
}
