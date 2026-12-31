/**
 * HTTP abstractions — request, response, request context, and middleware.
 *
 * These interfaces normalize HTTP handling across runtimes; the runtime
 * plugin's HTTP adapters translate native requests/responses to and from
 * them.
 *
 * @module
 */
import type { HttpMethod } from './types.ts';
import type { IServiceRegistry } from './registry.ts';
import type { ILogger } from './services/logger.ts';
import type { IPrincipal } from './services/auth.ts';
import type { ITenant } from './services/tenancy.ts';
import type { ValidationTarget } from './services/validation.ts';
import { MalformedRequestBodyError } from './errors/malformed-body.ts';
import type { FormBody } from './form/form-body.ts';

/**
 * Opaque marker returned by {@linkcode IResponse} terminal methods and
 * expected back from route handlers. It exists purely so the type system can
 * verify a handler produced a response; only the kernel creates values of
 * this type.
 *
 * @since 0.1.0
 */
export interface HandlerResult {
  /** Brand preventing accidental structural matches. */
  readonly __handlerResult: true;
}

/**
 * Runtime-agnostic view of an incoming HTTP request.
 *
 * @since 0.1.0
 */
export interface IRequest {
  /** The HTTP method. */
  readonly method: HttpMethod;
  /** The full request URL. */
  readonly url: string;
  /** The URL path component (no query string). */
  readonly path: string;
  /** Request headers (web-standard `Headers`). */
  readonly headers: Headers;
  /**
   * Socket peer on Node, Deno and Bun; absent on Workers and plain fetch calls.
   * Behind a proxy this is the proxy. Read `CLIENT_IP_STATE_KEY` for the resolved client.
   */
  readonly ip?: string;
  /**
   * The authenticated principal, populated by authentication middleware.
   * Absent when the request is unauthenticated.
   *
   * It accepts one implicit write per request; a second assignment throws so
   * independent identity writers fail loudly. Use {@linkcode replacePrincipal}
   * for an intentional replacement such as step-up authentication. This is
   * not an authorization control: a write before authentication is still the
   * first write and is allowed.
   */
  user?: IPrincipal;
  /**
   * The resolved tenant, populated by the multi-tenancy middleware.
   * Absent when no tenant could be resolved or multi-tenancy is not enabled.
   *
   * It accepts one implicit write per request; use {@linkcode replaceTenant}
   * for an intentional replacement. Like `user`, this detects late accidental
   * overwrites and is not an authorization control.
   */
  tenant?: ITenant;
  /**
   * The resolved locale — a BCP 47 tag from the application's supported set —
   * populated by the localization plugin's middleware (priority 45). Absent
   * when no localization plugin is registered, or on a path its middleware
   * excludes.
   *
   * Like `tenant`, it accepts one implicit write per request; use
   * {@linkcode replaceLocale} for an intentional replacement, such as
   * applying a signed-in user's saved preference once authentication (300)
   * has run. Three things to keep in mind: a reader running at a LOWER
   * middleware priority than 45 sees `undefined` (the priority table orders
   * them, exactly as for `tenant` at 40); a response cache keys on the value
   * present when the cache runs, so an override must precede the cache
   * lookup to be reflected in it; and this is a preference, never an
   * authorization input — any client can choose any supported locale.
   *
   * @since 0.9.0
   */
  locale?: string;
  /**
   * An abort signal that fires when the underlying HTTP connection is
   * severed (client disconnect, timeout). Populated by the HTTP adapter
   * from the native `Request.signal`; optional because injected / test
   * requests may not carry one.
   *
   * When absent, the kernel's request-context factory falls back to a
   * non-aborting sentinel so that producers reading
   * {@linkcode IRequestContext.signal} always have a live signal to listen on.
   */
  signal?: AbortSignal;
  /**
   * The undisturbed web-standard `Request`, preserved for WebSocket upgrade
   * and gRPC dispatch after the middleware pipeline.
   *
   * Populated by the HTTP adapter before the body is consumed by the
   * framework mapping. Optional because injected or test requests may not
   * carry one.
   *
   * Its `body` is the undisturbed request stream and is NOT bounded by the
   * runtime's `maxBodyBytes`. For a bounded stream use `bodyStream()`, and for
   * a bounded buffered read `bytes()`, `text()`, `json()` or `formData()`.
   *
   * @since 0.3.0
   */
  readonly raw?: Request;
  /**
   * Whether the connection this request arrived on can carry HTTP trailers on
   * its response.
   *
   * Set by the HTTP adapter, never from request input: `true` only for an
   * HTTP/2 request served by an adapter that writes trailers (the Node
   * adapter, and Bun with `RuntimePlugin({ http2 })`). Absent everywhere else —
   * HTTP/1.1, Deno, Workers, `inject()` — which means trailers would be lost,
   * so a producer that needs them (native `application/grpc`) must refuse.
   *
   * @since 0.13.0
   */
  readonly responseTrailers?: boolean;
  /**
   * The matched route's body-size limit in bytes, set by the kernel before
   * global middleware runs. Absent when the matched route sets no
   * {@linkcode RouteDefinition.maxBodyBytes} (or no route
   * matched, or the gRPC service answers the request).
   *
   * It REPLACES the application's limits for that route — the runtime's
   * `maxBodyBytes` and http-security-plugin's `requestSize.maxBodySize` — up or
   * down. A custom `IRequest` that bounds its reads should honour it.
   *
   * @since 0.15.0
   */
  readonly routeMaxBodyBytes?: number | undefined;
  /**
   * Reads and parses the body as JSON.
   *
   * @typeParam T - The expected body shape (validate before trusting)
   * @returns The parsed body
   * @throws {MalformedRequestBodyError} If the body is not valid JSON. The
   * error carries a `400` HTTP status hint, so an application running
   * `errorHandler` answers the malformed body with `400 Bad Request` in its
   * configured format rather than a masked `500` (X37-1). A handler that
   * catches the rejection keeps full control of what is served.
   */
  json<T = unknown>(): Promise<T>;
  /**
   * Reads the body as text.
   *
   * @returns The body text
   */
  text(): Promise<string>;
  /**
   * Reads the body as raw bytes.
   *
   * @returns The body bytes
   */
  bytes(): Promise<Uint8Array>;
  /**
   * Reads the body as a stream that errors past a byte bound, so an upload can
   * go to storage without being held in memory. Nothing is read before the
   * consumer asks. A request without a body gives an empty stream.
   *
   * `maxBytes` is the bound for this read, above or below the route's
   * {@linkcode IRequest.routeMaxBodyBytes} and the server's
   * `RuntimePlugin({ maxBodyBytes })`; without it the route's bound applies,
   * else the server's. `inject()` and `dispatch()` do not know the server's
   * bound, so there a read without `maxBytes` is bounded only by the route. On
   * Bun the server's own `maxRequestBodySize` applies above any `maxBytes`.
   *
   * An unread body can be taken as a stream once: a second call, and a buffered
   * read after it, fail. After a buffered read, every call gives the bytes it read.
   *
   * Optional, as `formData()` is: a custom `IRequest` implementer may omit it,
   * or build it from `boundedBodyStream` in `@setu-ts/common/body-stream`.
   *
   * @param options - The largest body in bytes; `0` refuses any byte
   * @returns The stream. It errors with `RequestBodyTooLargeError` (`413`) past
   * the bound, and with `RequestBodyReadError` (`400`) when the client leaves
   * before the body has arrived or an in-process request holds a chunk that
   * is not a `Uint8Array`.
   * @throws {RangeError} When `maxBytes` is not a whole number of bytes from 0
   * @throws {Error} When the body was already taken as a stream
   * @example
   * ```typescript
   * const upload = ctx.request.bodyStream!({ maxBytes: 100 * 1024 * 1024 });
   * await storage.putStream!('uploads/report.csv', upload);
   * ```
   * @since 0.15.0
   */
  bodyStream?(options?: { readonly maxBytes?: number }): ReadableStream<Uint8Array>;
  /**
   * Reads the body as a form, for both `application/x-www-form-urlencoded`
   * and `multipart/form-data` requests.
   *
   * The parse is the shared `parseFormBody`, memoized exactly as `json()` is —
   * the in-flight promise is cached (a rejection with it), so two middleware
   * reading the same body trigger one parse, not two.
   *
   * Optional on the `signal?` / `fs?` / `raw?` precedent: a custom `IRequest`
   * implementor may omit it. Such a caller falls back to
   * `parseFormBody(await request.bytes(), request.headers.get('content-type'))`,
   * the same `common` function the producers call — what the accessor adds
   * over the fallback is the memoization.
   *
   * @returns The parsed form. A multipart body the parser cannot make sense
   * of yields an EMPTY form rather than a rejection: the promoted parser's
   * released behaviour, kept so the accessor changes where parsing happens,
   * never what a parse yields.
   * @throws {UnsupportedFormEncodingError} If the content-type is neither form
   * encoding — a JSON body, a missing content-type, or a multipart type with
   * no `boundary=`. Branded `415`, so an application running `errorHandler`
   * answers `415 Unsupported Media Type` in its configured format rather than
   * a masked `500`.
   * @since 0.5.0
   */
  formData?(): Promise<FormBody>;
}

/**
 * Parses one request-body text as JSON, the ONE parse all three `IRequest`
 * `json()` implementations share (X37-1, M90f).
 *
 * The served HTTP path (`@setu-ts/runtime`), the kernel's `inject()`, and
 * `@setu-ts/testing`'s `MockRequest` each used to run their own
 * `JSON.parse`, so fixing the malformed-body status at one of them left the
 * other two answering a different status for the same request — and fixing
 * only the kernel's would have made every **served** request answer `500`
 * while the in-process test path answered `400`. One shared parse keeps the
 * `@throws` contract on {@linkcode IRequest.json} true at every producer.
 *
 * @param text - The body text to parse
 * @returns The parsed JSON value
 * @throws {MalformedRequestBodyError} When `text` is not valid JSON; the
 * platform `SyntaxError` is carried as `cause`
 * @since 0.5.0
 */
export function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new MalformedRequestBodyError(cause);
  }
}

/**
 * Runtime-agnostic response builder. Configuration methods (`status`,
 * `header`) chain; terminal methods (`json`, `text`, `send`, `redirect`)
 * produce the {@linkcode HandlerResult} a route handler returns. The last
 * terminal call decides the response body; when it replaces a stream, that
 * stream is cancelled without delaying the replacement.
 *
 * @example
 * ```typescript
 * app.router.get('/users/:id', (ctx) => {
 *   return ctx.response.status(200).json({ id: ctx.params.id });
 * });
 * ```
 * @since 0.1.0
 */
export interface IResponse {
  /**
   * Sets the response status code.
   *
   * @param code - HTTP status code, a whole number from 200 to 599
   * @returns This response, for chaining
   * @throws {RangeError} When `code` is any other value
   */
  status(code: number): IResponse;
  /**
   * Sets a response header.
   *
   * @param name - Header name
   * @param value - Header value
   * @returns This response, for chaining
   */
  header(name: string, value: string): IResponse;
  /**
   * Appends a response header, preserving any existing values for the same
   * name rather than replacing them (unlike {@linkcode IResponse.header},
   * which overwrites). This is the correct way to emit multiple headers of the
   * same name — most notably several `Set-Cookie` headers (e.g. an access
   * cookie plus a refresh cookie, or deleting several cookies at once).
   *
   * @param name - Header name
   * @param value - Header value to add
   * @returns This response, for chaining
   */
  appendHeader(name: string, value: string): IResponse;
  /**
   * Sets several response headers at once — the same as calling
   * {@linkcode IResponse.header} for each own enumerable string-keyed entry,
   * with the same validation and errors. Atomic: when any entry is invalid,
   * none is set.
   *
   * For a header set a middleware sends on every response, pass the SAME
   * frozen object each time: the kernel validates it once and then copies it
   * into each response in one step (measured at 941 → 358 ns per response on
   * Bun). Any other object is staged before applying. A frozen object is the
   * contract for the shortcut because it cannot change after it was checked.
   *
   * @param headers - Header names and values
   * @returns This response, for chaining
   * @example
   * ```typescript
   * const SECURITY_HEADERS = Object.freeze({ 'x-content-type-options': 'nosniff' });
   * app.middleware.add(async (ctx, next) => {
   *   ctx.response.setHeaders(SECURITY_HEADERS);
   *   await next();
   * });
   * ```
   * @since 0.11.0
   */
  setHeaders(headers: Readonly<Record<string, string>>): IResponse;
  /**
   * Sends a JSON response.
   * Sets `content-type` to `application/json; charset=utf-8` unless you set one.
   *
   * @typeParam T - The body type
   * @param body - Value serialized to JSON
   * @returns The handler result
   */
  json<T>(body: T): HandlerResult;
  /**
   * Sends a plain-text response.
   * Sets `content-type` to `text/plain; charset=utf-8` unless you set one.
   *
   * @param body - The response text
   * @returns The handler result
   */
  text(body: string): HandlerResult;
  /**
   * Sends an HTML response.
   * Sets `content-type` to `text/html; charset=utf-8` unless you set one.
   * The `text/html; charset=utf-8` media type is set explicitly — a bare
   * `text/html` lets a browser sniff the encoding.
   *
   * @param body - The HTML document text
   * @returns The handler result
   * @since 0.2.0
   */
  html(body: string): HandlerResult;
  /**
   * Sends a raw byte response.
   *
   * @param body - The response bytes; omit for an empty body
   * @returns The handler result
   */
  send(body?: Uint8Array): HandlerResult;
  /**
   * Sends a redirect response.
   *
   * The target is percent-encoded before it becomes the `Location` header.
   * Tabs, line breaks and spaces at either end are dropped first, as `Headers`
   * drops them; then valid `%XX` escapes and URL punctuation are kept, and spaces, control
   * characters, non-ASCII text and a `%` that starts no escape are UTF-8
   * percent-encoded. An already-encoded URL is unchanged. Where the target
   * points is not checked; validate a request-supplied one first.
   *
   * @param url - Redirect target
   * @param status - Redirect status code (defaults to 302)
   * @returns The handler result
   * @throws {RangeError} When `status` is not a whole number from 200 to 599
   */
  redirect(url: string, status?: number): HandlerResult;
  /**
   * Sends a streaming response body.
   *
   * Accepts a web-standard {@linkcode ReadableStream} so that a handler can flush
   * bytes progressively over a long-lived connection instead of buffering a
   * whole body before send. This is the shared foundation for Server-Sent Events
   * (Milestone 43), React SSR streaming (Milestone 44), large file downloads
   * (storage-plugin, Milestone 28), and export / report responses.
   *
   * Because the runtime maps the response to a web-standard
   * `new Response(streamBody, { status, headers })`, streaming is free on every
   * platform (Node via Hono, Deno, Bun, Cloudflare Workers) with no buffer-then-send.
   *
   * Trailers are written only where {@linkcode IRequest.responseTrailers} is
   * `true`; elsewhere an adapter drops them, so check that flag before relying
   * on them.
   *
   * @param body - A `ReadableStream` of `Uint8Array` chunks
   * @param options - Optional trailers, sent after the last chunk (since 0.13.0)
   * @returns The handler result
   * @since 0.2.0
   */
  stream(body: ReadableStream<Uint8Array>, options?: StreamOptions): HandlerResult;
  /**
   * Returns a snapshot of the current response state (status, headers, body).
   * Enables middleware to inspect the response after `next()` returns —
   * required for transparent response caching.
   *
   * The returned object is a READ view, not a defensive copy: `headers` is the
   * live `Headers` instance backing the response. Treat it as read-only —
   * mutating it mutates the response. (No copy is taken deliberately: cloning a
   * `Headers` collapses repeated `Set-Cookie` values into one comma-joined
   * header, which would corrupt multi-cookie responses.)
   *
   * Returns a **discriminated union** keyed on `streaming`: when `false`,
   * `body` is `Uint8Array | string | null` (buffered); when `true`,
   * `body` is a `ReadableStream<Uint8Array>` (live stream). Middleware that
   * reads the body (e.g. cache middleware) must check `streaming` first to
   * avoid draining a live stream.
   *
   * @returns The status code, headers, and either a buffered body or a live stream
   * @since 0.1.0
   */
  snapshot(): ResponseSnapshot;
}

/**
 * Per-request context passed to middleware and route handlers. Each request
 * gets a fresh context; request-scoped data lives here, never in globals.
 *
 * @since 0.1.0
 */
export interface IRequestContext<Params = Readonly<Record<string, string>>> {
  /**
   * Returns this request's value for an owner key, creating it on first use.
   * Keys compare by object identity. Entries cannot be enumerated or deleted
   * and live only as long as this context; calls after completion work alike.
   * A throwing factory stores nothing, so a later call can retry.
   * `create` must not call `slot` with its own key.
   *
   * @typeParam T - The stored value type
   * @param key - A private object identifying the owner of the value
   * @param create - Factory called only when this key has no stored value
   * @returns The cached or newly created value, including undefined
   * @throws {Error} If the factory throws; its error propagates unchanged
   * @example
   * ```typescript
   * const value = ctx.slot?.(ownerKey, () => createRequestResource());
   * ```
   * @since 0.11.0
   */
  slot?<T>(key: object, create: () => T): T;
  /**
   * Registers cleanup in reverse registration order, after the handler settles.
   * Buffered responses normally wait for cleanup; an early middleware response
   * is sent immediately and cleanup waits for the running handler — even past
   * shutdown: a handler still running when `stop()`'s drain bound expires has
   * its cleanup run when it settles, after `stop()` returned. Streaming
   * responses also wait for end, error, or cancellation, or for the request's
   * own `AbortSignal` aborting, whichever comes first: a client that leaves a
   * stream the runtime never cancels still runs them once (on Cloudflare
   * Workers the signal needs the `enable_request_signal` compatibility flag
   * before the 2026-11-17 compatibility date). On that abort the body is
   * cancelled first and the cleanups run once its `cancel()` settles, with no
   * time limit, so a `cancel()` that never settles keeps the request's
   * resources. The kernel waits for the source's `cancel()`, not for its
   * `pull` or any pump it started, which no reader can see: a source that
   * does work of its own (in `pull`, or a pump it started) must make its
   * `cancel()` wait for that work, and a source with no `cancel()` gets no
   * wait, so a limit released through `defer` does not cover work in its
   * `pull`. With a logger registered, a wait still pending after 30 s logs
   * one `warn` line (`Request cleanup still waiting for the response stream
   * to stop; its resources are still held`, with `requestId`, `method`,
   * `path` and `waitedMs`); it releases nothing.
   * An abort never runs cleanups under a running handler: they wait for it to
   * settle, so a handler that never settles keeps what it holds.
   * Calls after completion run immediately. Failures are reported at warn.
   * Each asynchronous cleanup is bounded at 5000 ms; expiry warns once and
   * continues with the next cleanup. Later settlement is ignored. Synchronous
   * cleanups stay synchronous and are not timed.
   *
   * @param cleanup - Work to run at completion
   *
   * @returns Nothing
   *
   * @since 0.11.0
   */
  defer?(cleanup: () => void | Promise<void>): void;
  /**
   * Unique request ID, a fresh UUID per request; an inbound `x-request-id` is
   * not read. The answer carries it as `X-Request-Id`.
   */
  readonly id: string;
  /**
   * The application's logger with this request's `requestId` on every line.
   * Absent when no logger is registered: write `ctx.logger?.info(…)`.
   *
   * @since 0.15.0
   */
  readonly logger?: ILogger | undefined;
  /** The incoming request. */
  readonly request: IRequest;
  /** The response builder. */
  readonly response: IResponse;
  /** Service resolution (application-scoped plus request-scoped services). */
  readonly services: IServiceRegistry;
  /** Path parameters extracted by the router (e.g. `:id`). */
  readonly params: Params;
  /**
   * The matched route template, including any group prefix; undefined before routing or on a 404.
   * @since 0.14.0
   */
  readonly route?: string | undefined;
  /** Query string parameters. A name the request does not have is `undefined`. */
  readonly query: Readonly<Record<string, string | undefined>>;
  /**
   * Returns every value the query string sends under one name, in the order sent, and an empty
   * list for a name it does not send. `query` holds the last of them.
   *
   * @param name - The query parameter's name
   * @returns The values sent
   * @example
   * ```typescript
   * ctx.queries?.('tag'); // ['a', 'b'] for ?tag=a&tag=b
   * ```
   * @since 0.15.0
   */
  queries?(name: string): readonly string[];
  /** Request-scoped state for passing data between middleware and handlers. */
  readonly state: Map<string, unknown>;
  /** High-resolution timestamp captured when the context was created. */
  readonly startTime: number;
  /**
   * An abort signal that fires when the underlying HTTP connection is severed
   * (client disconnect, timeout). Populated by the kernel's request-context
   * factory from the native `Request.signal`; falls back to a non-aborting
   * sentinel so handlers always have a live signal to listen on.
   *
   * Used by streaming producers (SSE heartbeats, channel cleanup) to stop
   * work on client disconnect and avoid leaking producers.
   *
   * @since 0.2.0
   */
  readonly signal: AbortSignal;
  /**
   * The undisturbed web-standard `Request`, preserved for WebSocket upgrade
   * and gRPC dispatch after the middleware pipeline.
   *
   * Threaded from {@linkcode IRequest.raw} by the kernel's request-context
   * factory. Absent when the adapter did not provide one (injected or test
   * requests).
   *
   * Its `body` is the undisturbed request stream and is NOT bounded by the
   * runtime's `maxBodyBytes`. For a bounded stream use `bodyStream()`, and for
   * a bounded buffered read `bytes()`, `text()`, `json()` or `formData()`.
   *
   * @since 0.3.0
   */
  readonly raw?: Request;
}

/**
 * Continues the middleware pipeline. Not calling it short-circuits the
 * pipeline (the caller must have produced a response).
 *
 * @since 0.1.0
 */
export type NextFunction = () => Promise<void>;

/**
 * A middleware function: pre-process, call `next()`, post-process. May
 * short-circuit by returning a response without calling `next()`.
 *
 * @example
 * ```typescript
 * const timing: MiddlewareFunction = async (ctx, next) => {
 *   const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
 *   await next();
 *   // ctx.startTime is a monotonic runtime.hrtime() reading; subtract it from
 *   // another monotonic reading — never from a wall-clock epoch.
 *   ctx.response.header('X-Duration', String(runtime.hrtime() - ctx.startTime));
 * };
 * ```
 * @since 0.1.0
 */
export type MiddlewareFunction = (
  ctx: IRequestContext,
  next: NextFunction,
) => void | HandlerResult | Promise<void | HandlerResult>;

/**
 * Object form of middleware, for implementations that carry state.
 *
 * @since 0.1.0
 */
export interface IMiddleware {
  /**
   * Handles the request.
   *
   * @param ctx - The request context
   * @param next - Continues the pipeline
   * @returns Optionally a handler result when short-circuiting
   */
  handle(
    ctx: IRequestContext,
    next: NextFunction,
  ): void | HandlerResult | Promise<void | HandlerResult>;
}

/**
 * A route handler: receives the request context and returns a response via
 * the context's response builder.
 *
 * @since 0.1.0
 */
export type RouteHandler<Params = Readonly<Record<string, string>>> = (
  ctx: IRequestContext<Params>,
) => HandlerResult | Promise<HandlerResult>;

/**
 * Reports whether a value is thenable, by the same duck-typed test the
 * platform serve layers use rather than `instanceof Promise`.
 *
 * The distinction is load-bearing on the request path (M87). `instanceof`
 * asks whether a value was built by *this realm's* `Promise` constructor, and
 * answers `false` for a promise from another realm (a `vm` context, a worker)
 * and for every userland promise library. Those values satisfy
 * {@linkcode RouteHandler}'s declared `Promise<HandlerResult>` structurally,
 * so TypeScript accepts them and only the runtime check can tell them apart —
 * and a request path that treats one as "already finished" sends the response
 * while the handler is still running, with no error anywhere.
 *
 * Both `@setu-ts/kernel` and `@setu-ts/runtime` decide "did this need
 * awaiting?" on the hot path, so the rule lives here and neither can drift
 * from the other about what counts as asynchronous.
 *
 * @typeParam T - The value the thenable resolves to, preserved by the guard so
 * the narrowed branch keeps its type rather than widening to `unknown`
 * @param value - Any value a handler or framework layer produced
 * @returns `true` when the value exposes a callable `then`
 * @example
 * ```typescript
 * const result = handler(ctx);
 * // `Promise.resolve` returns a native promise unchanged, and adopts a
 * // foreign thenable, so the fast path allocates nothing.
 * return isPromiseLike(result) ? Promise.resolve(result) : undefined;
 * ```
 * @since 0.3.0
 */
export function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function';
}

/**
 * Validation/documentation schemas attached to a route. Schema values are
 * intentionally `unknown` here — the validation plugin narrows them (Zod
 * schemas by default) so `common` stays dependency-free.
 *
 * @since 0.1.0
 */
export interface RouteSchema {
  /** Request body schema. */
  readonly body?: unknown;
  /** Query parameter schema. */
  readonly query?: unknown;
  /** Path parameter schema. */
  readonly params?: unknown;
  /** Header schema. */
  readonly headers?: unknown;
  /**
   * Response declarations keyed by status code. Parseable schemas require a
   * response schema provider. If the route declares a 2xx status and has an
   * enforced schema, declare every 2xx status it serves with `json()`.
   * `json()` shapes at the current status. Changing `status()` afterward
   * re-checks the original body at an enforced status and rejects a missing
   * 2xx declaration when required.
   * A failed re-check surfaces when the handler, middleware, or `onResponse`
   * hook returns with the rejected body still in place. A new body replaces it.
   * Branded JSON Schema and metadata-only declarations document the response.
   * Framework error writers, raw responses, and streams bypass shaping.
   */
  readonly response?: Readonly<Record<number, unknown>>;
  /** OpenAPI tags. */
  readonly tags?: readonly string[];
  /** OpenAPI operation summary. */
  readonly summary?: string;
  /**
   * Declared OpenAPI operation identifier, used verbatim instead of a derived id.
   * Must be nonblank and unique among routes included in the document.
   *
   * @since 0.10.0
   */
  readonly operationId?: string;
  /**
   * Longer OpenAPI operation description.
   *
   * @since 0.10.0
   */
  readonly description?: string;
  /**
   * Marks the OpenAPI operation deprecated when true. Documentation only;
   * does not change route handling or emit Deprecation/Sunset headers.
   * @since 0.13.0
   */
  readonly deprecated?: boolean;
  /**
   * Omits this operation from the OpenAPI document when true. The route stays
   * registered, served and listed by the router, and remains an MCP tool when
   * marked as one. This flag does not enforce access control.
   * @since 0.13.0
   */
  readonly excludeFromDocument?: boolean;
  /**
   * OpenAPI security requirements for this operation, overriding any
   * document-level default. Each entry names a scheme declared in the
   * document's `components.securitySchemes` and lists the scopes it needs
   * (empty for non-OAuth2 schemes such as HTTP bearer or API key).
   *
   * An empty array is meaningful and is NOT the same as omitting the field:
   * per the OpenAPI specification it declares the operation **public**, which
   * is how a route opts out of a document-level requirement. Omitting the
   * field leaves the operation inheriting whatever the document declares.
   *
   * Declaring this does not enforce anything — authentication is enforced by
   * middleware and guards. This describes the route for documentation and
   * client generation.
   *
   * Declaring is not the only way a document learns about authentication: a
   * requirement can instead be DERIVED from guards branded with
   * {@linkcode RouteSecurityMetadata}, which is what `@setu-ts/auth-plugin`'s
   * guards carry. A value declared here always wins over a derived one.
   *
   * @example
   * ```typescript
   * // Requires the `bearerAuth` scheme:
   * app.router.get('/todos/:id', {
   *   schema: { security: [{ bearerAuth: [] }] },
   *   handler,
   * });
   *
   * // Explicitly public, even when the document requires auth by default:
   * app.router.post('/login', { schema: { security: [] }, handler });
   * ```
   *
   * @since 0.2.0
   */
  readonly security?: readonly SecurityRequirement[];
}

/**
 * A single OpenAPI security requirement: a map of security-scheme name to the
 * scopes that scheme must grant. Scopes are meaningful only for OAuth2 and
 * OpenID Connect schemes; every other scheme type takes an empty array.
 *
 * Multiple entries in a requirement object are ANDed (all must be satisfied);
 * multiple requirement objects in a list are ORed (any one satisfies).
 *
 * @example
 * ```typescript
 * const bearer: SecurityRequirement = { bearerAuth: [] };
 * const scoped: SecurityRequirement = { oauth2: ['read:todos', 'write:todos'] };
 * ```
 *
 * @since 0.2.0
 */
export type SecurityRequirement = Readonly<Record<string, readonly string[]>>;

/**
 * Key under which a {@linkcode MiddlewareFunction} carries its
 * {@linkcode RouteSecurityMetadata}.
 *
 * Created with `Symbol.for`, not `Symbol()`, so two copies of this package in
 * one process resolve the same key — the failure mode a locally-constructed
 * symbol would produce silently, since every read would simply miss.
 *
 * Prefer {@linkcode withSecurityMetadata} and {@linkcode securityMetadataOf}
 * over touching this directly; the symbol is exported so a guard outside
 * `@setu-ts/auth-plugin` can be branded too.
 *
 * @since 0.2.0
 */
export const SECURITY_METADATA: unique symbol = Symbol.for('setu.security.metadata');

/**
 * Key under which the kernel terminal handler brands an {@linkcode IRequest}
 * with a WebSocket upgrade intent.
 *
 * Created with `Symbol.for`, not `Symbol()`, so two copies of this package in
 * one process resolve the same key — the {@linkcode SECURITY_METADATA}
 * precedent.
 *
 * The `IRequest` is the channel rather than `IRequestContext.state`, and that
 * is a correctness requirement rather than a preference: the HTTP adapter
 * holds the `IRequest` it built and hands to the framework handler, and never
 * sees the `IRequestContext` — the kernel creates the context internally and
 * discards it when the handler returns. There is no path by which a value
 * written to `ctx.state` could reach the adapter that must perform the
 * handshake.
 *
 * Prefer {@linkcode setUpgradeIntent} and {@linkcode upgradeIntentOf} over
 * touching this directly; the symbol is exported so a custom adapter outside
 * `@setu-ts/runtime` can read the brand.
 *
 * @since 0.3.0
 */
export const UPGRADE_INTENT: unique symbol = Symbol.for('setu.upgrade.intent');

/**
 * The WebSocket upgrade intent the kernel terminal handler brands onto an
 * {@linkcode IRequest} under {@linkcode UPGRADE_INTENT}, for the HTTP adapter
 * to act on once the middleware pipeline has run without short-circuiting.
 *
 * @since 0.3.0
 */
export interface WebSocketUpgradeIntent {
  /** The sink the adapter binds its native socket events into. */
  readonly sink: import('./services/websocket.ts').WebSocketEventSink;
  /** The negotiated subprotocol to echo back, when one was selected. */
  readonly protocol?: string | undefined;
}

/** The private brand shape carried on an {@linkcode IRequest}. */
type UpgradeBranded = { [UPGRADE_INTENT]?: WebSocketUpgradeIntent };

/**
 * Brands a request with a WebSocket upgrade intent for the HTTP adapter to
 * act on after the framework handler returns.
 *
 * Called by the kernel terminal handler once the pipeline has run without
 * short-circuiting and the upgrade router has accepted.
 *
 * @param request - The framework request the adapter built
 * @param intent - The sink and negotiated subprotocol
 * @since 0.3.0
 */
export function setUpgradeIntent(request: IRequest, intent: WebSocketUpgradeIntent): void {
  (request as IRequest & UpgradeBranded)[UPGRADE_INTENT] = intent;
}

/**
 * Reads the WebSocket upgrade intent an adapter should act on, or `undefined`
 * when the pipeline did not ask for an upgrade.
 *
 * @param request - The framework request the adapter passed to the handler
 * @returns The intent, or `undefined` when none was recorded
 * @since 0.3.0
 */
export function upgradeIntentOf(request: IRequest): WebSocketUpgradeIntent | undefined {
  return (request as IRequest & UpgradeBranded)[UPGRADE_INTENT];
}

/**
 * Reports whether a set of request headers describes an RFC 6455 WebSocket
 * upgrade.
 *
 * Both conditions are required, per RFC 6455 §4.2.1: `Upgrade` must equal
 * `websocket` (case-insensitively), and `Connection` must contain the
 * `upgrade` token. `Connection` is a comma-separated list — proxies routinely
 * send `keep-alive, Upgrade` — so it is matched token-wise rather than by
 * substring, which would also match a header value such as `no-upgrade`.
 *
 * Lives here rather than in `@setu-ts/runtime` because the kernel decides
 * whether a request is an upgrade (after the pipeline runs) while the adapters
 * still need the identical rule, and the kernel does not depend on the runtime
 * package. A pure predicate is exactly what `common` is for (AI_GUIDELINES
 * §2.1); `@setu-ts/runtime` re-exports this one rather than keeping a second
 * copy (§11.1).
 *
 * @param headers - The request headers
 * @returns `true` when the request asks for a WebSocket upgrade
 * @example
 * ```typescript
 * if (isWebSocketUpgradeRequest(request.headers)) {
 *   // consult the upgrade router
 * }
 * ```
 * @since 0.3.0
 */
export function isWebSocketUpgradeRequest(headers: Headers): boolean {
  const upgrade = headers.get('upgrade');
  if (upgrade === null || upgrade.trim().toLowerCase() !== 'websocket') {
    return false;
  }

  const connection = headers.get('connection');
  if (connection === null) {
    return false;
  }

  return connection.split(',').some((token) => token.trim().toLowerCase() === 'upgrade');
}

/**
 * What a middleware function enforces, for documentation generators and start-up checks.
 *
 * This is a **description**, not a mechanism: the middleware still performs the
 * enforcement, and removing the metadata changes no runtime behaviour.
 *
 * It carries authentication presence and, when the middleware enforces OAuth
 * scopes, the scopes it requires. Scopes are part of an OAuth security
 * requirement, which an OpenAPI document can name. Roles, permissions and
 * strategy names are not: they are carried so the plugin that defines them can
 * check at start-up that the names exist, and an OpenAPI document does not show
 * them — see `@setu-ts/openapi-plugin` for what a generated document can and
 * cannot say.
 *
 * @since 0.2.0
 */
export interface RouteSecurityMetadata {
  /**
   * `true` when the middleware requires an authenticated principal; `false`
   * when it explicitly marks the route public.
   */
  readonly authenticated: boolean;
  /**
   * OAuth 2.0 scopes the middleware requires (RFC 6749 §3.3). Present only on
   * a middleware that enforces scopes; `authenticated` is `true` on such a
   * guard. Not the tenant grants `@setu-ts/auth-plugin`'s scoped RBAC calls
   * "scopes".
   */
  readonly scopes?: readonly string[];
  /**
   * Role names the middleware checks, whether it needs all of them or any.
   * For start-up checks that the names are configured; an OpenAPI document
   * does not show them.
   * @since 0.15.0
   */
  readonly roles?: readonly string[];
  /**
   * Permission names the middleware checks, whether it needs all of them or any.
   * For start-up checks that a role grants the names; an OpenAPI document does
   * not show them.
   * @since 0.15.0
   */
  readonly permissions?: readonly string[];
  /**
   * Names of the authentication strategies whose principal the middleware
   * accepts. For start-up checks that a strategy of that name is configured;
   * an OpenAPI document does not show them.
   * @since 0.15.0
   */
  readonly strategies?: readonly string[];
  /**
   * `true` when the middleware can refuse an authenticated caller with `403`
   * (a role, permission, scope, policy or second-factor check, or a delegation
   * rule). Absent on a guard that only authenticates, such as `requireAuth()`,
   * so a document lists `403` only where one can occur.
   * @since 0.13.0
   */
  readonly forbids?: true;
}

/**
 * Brands a middleware function with the security it enforces, so a
 * documentation generator can read it without importing the plugin that
 * produced it.
 *
 * The function is branded in place and returned, so identity is preserved and
 * the brand costs no wrapper frame per request. The property is symbol-keyed
 * and non-enumerable, so it is invisible to `Object.keys`, `JSON.stringify`
 * and spread, and the middleware behaves exactly as it did.
 *
 * @param middleware - The middleware to brand
 * @param metadata - What the middleware enforces
 * @returns The same `middleware` reference, branded
 *
 * @example
 * ```typescript
 * import {
 *   authenticationFailureInit,
 *   respondWithError,
 *   withSecurityMetadata,
 * } from '@setu-ts/common';
 * import type { MiddlewareFunction } from '@setu-ts/common';
 *
 * export function requireAuth(): MiddlewareFunction {
 *   return withSecurityMetadata(async (ctx, next) => {
 *     if (!ctx.request.user) {
 *       const failure = authenticationFailureInit(ctx);
 *       respondWithError(ctx, failure ?? { status: 401, title: 'Unauthorized' });
 *       return;
 *     }
 *     await next();
 *   }, { authenticated: true });
 * }
 * ```
 *
 * @since 0.2.0
 */
export function withSecurityMetadata<T extends MiddlewareFunction>(
  middleware: T,
  metadata: RouteSecurityMetadata,
): T {
  Object.defineProperty(middleware, SECURITY_METADATA, {
    value: metadata,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return middleware;
}

/**
 * Reads the security metadata a middleware function was branded with.
 *
 * @param middleware - The middleware to inspect
 * @returns The metadata, or `undefined` when the middleware carries none
 *
 * @example
 * ```typescript
 * const guarded = (route.definition.middleware ?? []).some(
 *   (fn) => securityMetadataOf(fn)?.authenticated === true,
 * );
 * ```
 *
 * @since 0.2.0
 */
export function securityMetadataOf(
  middleware: MiddlewareFunction,
): RouteSecurityMetadata | undefined {
  const carrier = middleware as MiddlewareFunction & {
    readonly [SECURITY_METADATA]?: unknown;
  };
  const value = carrier[SECURITY_METADATA];
  return isRouteSecurityMetadata(value) ? value : undefined;
}

/**
 * Narrows an unknown branded value. A foreign value under the same global
 * symbol is treated as absent rather than trusted.
 */
function isRouteSecurityMetadata(value: unknown): value is RouteSecurityMetadata {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as {
    authenticated?: unknown;
    scopes?: unknown;
    roles?: unknown;
    permissions?: unknown;
    strategies?: unknown;
    forbids?: unknown;
  };
  if (typeof candidate.authenticated !== 'boolean') {
    return false;
  }
  if (candidate.forbids !== undefined && candidate.forbids !== true) {
    return false;
  }
  return (
    isNameList(candidate.scopes) &&
    isNameList(candidate.roles) &&
    isNameList(candidate.permissions) &&
    isNameList(candidate.strategies)
  );
}

/** Whether an optional list of names is absent, or an array of nothing but strings. */
function isNameList(list: unknown): boolean {
  return (
    list === undefined || (Array.isArray(list) && list.every((name) => typeof name === 'string'))
  );
}

/**
 * Key under which a {@linkcode MiddlewareFunction} carries its
 * {@linkcode RouteValidationMetadata}.
 *
 * Created with `Symbol.for`, not `Symbol()`, so two copies of this package in
 * one process resolve the same key — the {@linkcode SECURITY_METADATA}
 * precedent, and for the same reason: a locally-created symbol would simply
 * miss on every read, silently.
 *
 * Prefer {@linkcode withValidationMetadata} and {@linkcode validationMetadataOf}
 * over touching this directly; the symbol is exported so a validating
 * middleware outside `@setu-ts/validation-plugin` can be branded too.
 *
 * @since 0.3.0
 */
export const VALIDATION_METADATA: unique symbol = Symbol.for('setu.validation.metadata');

/**
 * What a validating middleware checks, branded onto the middleware function
 * so a documentation generator can describe the route without importing the
 * plugin that produced it.
 *
 * This is a **description**, not a mechanism: the middleware still performs
 * the validation, and removing the metadata changes no runtime behaviour.
 *
 * The `schema` is carried verbatim — the same object the caller passed — so a
 * reader transforms it with whatever schema support it already has. It is
 * typed `unknown` rather than a Zod type because `@setu-ts/common` depends on
 * nothing and the validation contract accepts any object exposing `safeParse`.
 *
 * @since 0.3.0
 */
export interface RouteValidationMetadata {
  /** Which part of the request the middleware validates. */
  readonly target: ValidationTarget;
  /** The schema it validates against, exactly as the caller supplied it. */
  readonly schema: unknown;
  /** Whether this body validator also accepts form encodings. @since 0.13.0 */
  readonly forms?: true;
}

/**
 * Brands a middleware function with the request part and schema it validates,
 * so a documentation generator can read it without importing the plugin that
 * produced it.
 *
 * The function is branded in place and returned, so identity is preserved and
 * the brand costs no wrapper frame per request. The property is symbol-keyed
 * and non-enumerable, so it is invisible to `Object.keys`, `JSON.stringify`
 * and spread, and the middleware behaves exactly as it did.
 *
 * @param middleware - The middleware to brand
 * @param metadata - The request part it validates, and against what
 * @returns The same `middleware` reference, branded
 *
 * @example
 * ```typescript
 * export function validateBody(schema: unknown): MiddlewareFunction {
 *   return withValidationMetadata(async (ctx, next) => {
 *     // ... validate ctx.request body against `schema` ...
 *     await next();
 *   }, { target: 'body', schema });
 * }
 * ```
 *
 * @since 0.3.0
 */
export function withValidationMetadata<T extends MiddlewareFunction>(
  middleware: T,
  metadata: RouteValidationMetadata,
): T {
  Object.defineProperty(middleware, VALIDATION_METADATA, {
    value: metadata,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return middleware;
}

/**
 * Reads the validation metadata a middleware function was branded with.
 *
 * @param middleware - The middleware to inspect
 * @returns The metadata, or `undefined` when the middleware carries none
 *
 * @example
 * ```typescript
 * for (const fn of route.definition.middleware ?? []) {
 *   const meta = validationMetadataOf(fn);
 *   if (meta?.target === 'body') documentRequestBody(meta.schema);
 * }
 * ```
 *
 * @since 0.3.0
 */
export function validationMetadataOf(
  middleware: MiddlewareFunction,
): RouteValidationMetadata | undefined {
  const carrier = middleware as MiddlewareFunction & {
    readonly [VALIDATION_METADATA]?: unknown;
  };
  const value = carrier[VALIDATION_METADATA];
  return isRouteValidationMetadata(value) ? value : undefined;
}

/**
 * Narrows an unknown branded value. A foreign value under the same global
 * symbol is treated as absent rather than trusted.
 *
 * `schema` is deliberately NOT checked beyond presence: it is `unknown` by
 * contract, and any object may legitimately appear there.
 */
function isRouteValidationMetadata(value: unknown): value is RouteValidationMetadata {
  if (typeof value !== 'object' || value === null) return false;
  // `schema` must be PRESENT, not merely declared by the type. A foreign value
  // branded under the same `Symbol.for` key with only a `target` otherwise read
  // back as valid metadata, and the OpenAPI generator counted that as a
  // derivation — adding a `400` response to an operation from which nothing was
  // actually derived.
  if (!('schema' in value)) return false;
  if ('forms' in value && value.forms !== true) return false;
  const target = (value as { target?: unknown }).target;
  return (
    target === 'body' ||
    target === 'query' ||
    target === 'params' ||
    target === 'headers' ||
    target === 'cookies'
  );
}

/**
 * Key under which a {@linkcode RouteHandler} carries its
 * {@linkcode RouteResponseMetadata}.
 *
 * Created with `Symbol.for`, not `Symbol()`, so two copies of this package in
 * one process resolve the same key — the {@linkcode SECURITY_METADATA}
 * precedent, and for the same reason: a locally-created symbol would simply
 * miss on every read, silently.
 *
 * The HANDLER is the carrier rather than a middleware function, unlike
 * {@linkcode SECURITY_METADATA} and {@linkcode VALIDATION_METADATA}. Those two
 * brand middleware because a guard and a validator ARE middleware; a success
 * status is a property of the handler, and a route may carry no middleware at
 * all — branding a synthetic middleware purely to carry it would add a pipeline
 * entry that does nothing.
 *
 * Prefer {@linkcode withResponseMetadata} and {@linkcode responseMetadataOf}
 * over touching this directly; the symbol is exported so a handler produced
 * outside `@setu-ts/decorator-plugin` can be branded too.
 *
 * @since 0.7.0
 */
export const RESPONSE_METADATA: unique symbol = Symbol.for('setu.response.metadata');

/**
 * The success status a {@linkcode RouteHandler} answers with when it returns a
 * plain value, branded onto the handler so a documentation generator can
 * describe the route without importing the plugin that produced it.
 *
 * This is a **description**, not a mechanism: the handler still sets the status
 * on `ctx.response`, and removing the metadata changes no runtime behaviour.
 *
 * It carries the STATUS only. A response header is deliberately not
 * represented: an OpenAPI response-header entry needs a schema and a
 * description that a `@ResponseHeader('X-Total', '42')` declaration does not
 * carry, so deriving one would put an under-specified `headers` object into
 * every document that used the decorator.
 *
 * @since 0.7.0
 */
export interface RouteResponseMetadata {
  /**
   * The HTTP status the handler answers with on success — an integer in
   * `[200, 599]`, the range the web `Response` constructor accepts.
   */
  readonly status: number;
}

/**
 * Brands a route handler with the success status it answers with, so a
 * documentation generator can read it without importing the plugin that
 * produced it.
 *
 * The function is branded in place and returned, so identity is preserved and
 * the brand costs no wrapper frame per request. The property is symbol-keyed
 * and non-enumerable, so it is invisible to `Object.keys`, `JSON.stringify`
 * and spread, and the handler behaves exactly as it did.
 *
 * @param handler - The handler to brand
 * @param metadata - The success status it answers with
 * @returns The same `handler` reference, branded
 *
 * @example
 * ```typescript
 * const handler = withResponseMetadata(
 *   (ctx) => ctx.response.status(201).json({ created: true }),
 *   { status: 201 },
 * );
 * ```
 *
 * @since 0.7.0
 */
export function withResponseMetadata<T extends RouteHandler>(
  handler: T,
  metadata: RouteResponseMetadata,
): T {
  Object.defineProperty(handler, RESPONSE_METADATA, {
    value: metadata,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return handler;
}

/**
 * Reads the success status a route handler was branded with.
 *
 * @param handler - The handler to inspect
 * @returns The metadata, or `undefined` when the handler carries none
 *
 * @example
 * ```typescript
 * const status = responseMetadataOf(route.definition.handler)?.status ?? 200;
 * ```
 *
 * @since 0.7.0
 */
export function responseMetadataOf(handler: RouteHandler): RouteResponseMetadata | undefined {
  const carrier = handler as RouteHandler & {
    readonly [RESPONSE_METADATA]?: unknown;
  };
  const value = carrier[RESPONSE_METADATA];
  return isRouteResponseMetadata(value) ? value : undefined;
}

/**
 * Narrows an unknown branded value. A foreign value under the same global
 * symbol is treated as absent rather than trusted.
 *
 * The range is checked, not merely the type: a status outside `[200, 599]` is
 * one the web `Response` constructor refuses with `RangeError`, so a brand
 * carrying one could never be honoured by any runtime and reading it as a
 * documented status would put an unreachable response into the document.
 */
function isRouteResponseMetadata(value: unknown): value is RouteResponseMetadata {
  if (typeof value !== 'object' || value === null) return false;
  const status = (value as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 200 && status <= 599;
}

/**
 * Full route definition, used when a route needs middleware or schemas in
 * addition to its handler.
 *
 * @since 0.1.0
 */
export interface RouteDefinition<Params = Readonly<Record<string, string>>> {
  /** The route handler. */
  readonly handler: RouteHandler<Params>;
  /**
   * Route-level middleware, executed before the handler. The list is copied at
   * registration; a later change to it has no effect.
   */
  readonly middleware?: readonly MiddlewareFunction[];
  /**
   * Middleware selected after the static chain. A custom dispatcher must run
   * these groups as well, or route guards fail open.
   * @since 0.13.0
   */
  readonly middlewareGroups?: RouteMiddlewareGroups;
  /** Validation and OpenAPI schemas. */
  readonly schema?: RouteSchema;
  /**
   * Stable name for URL generation through {@linkcode IRouterApi.urlFor}. Two
   * routes under one kernel may not share a name; a duplicate is refused at
   * registration, naming both owners.
   *
   * @since 0.14.0
   */
  readonly name?: string;
  /**
   * The route's API version.
   *
   * Under the default `'uri'` strategy the kernel registers the route at
   * `/<version><path>` (the same join `@Version` used: `'v1'` → `/v1/...`,
   * `'api/v1'` → `/api/v1/...`) and `urlFor` builds that prefixed path; the
   * value is not token-checked there. Inside a route group the version goes
   * after the group prefix: `/api` group + `/users` + `v1` → `/api/v1/users`
   * (nested groups likewise). Under `'header'` and `'media-type'` it is a
   * route dimension instead: the path stays as written and one method and
   * path may answer several versions.
   *
   * Under `'header'` and `'media-type'`, letters, digits, `.`, `_` and `-`
   * only; anything else is refused at registration with
   * `RouteRegistrationError` reason `'invalid-version'`.
   *
   * @since 0.14.0
   */
  readonly version?: string;
  /**
   * The largest request body this route accepts, in bytes — a whole number
   * from 1 (a safe integer). It REPLACES the application's limits for this
   * route, up or down: the runtime's `maxBodyBytes` and http-security-plugin's
   * `requestSize.maxBodySize`. Any other value is refused at registration.
   *
   * Anyone who can reach the route can send a body of this size before sign-in
   * is checked, and middleware such as a CSRF check may read it. Set it no
   * larger than the route genuinely needs.
   *
   * @since 0.15.0
   */
  readonly maxBodyBytes?: number;
}

/**
 * Declared route middleware groups, selected per request in the returned order.
 * @since 0.13.0
 */
export interface RouteMiddlewareGroups {
  /** Every selectable group, also visible to startup scans. */
  readonly groups: Readonly<Record<string, readonly MiddlewareFunction[]>>;
  /** Selects declared keys after the static route middleware has continued. */
  readonly select: (ctx: IRequestContext) => readonly string[] | Promise<readonly string[]>;
}

/**
 * Options for {@linkcode IResponse.stream}.
 * @since 0.13.0
 */
export interface StreamOptions {
  /**
   * HTTP trailers to send after the body's last chunk. A promise, because a
   * streaming producer (a gRPC call above all) knows its trailers only once
   * the body ends; it should resolve no later than the body closes. A
   * rejection aborts the response.
   *
   * Sent only where {@linkcode IRequest.responseTrailers} is `true`; dropped
   * elsewhere.
   */
  readonly trailers?: Promise<Headers>;
}

/**
 * Discriminated union representing the possible shapes of an {@linkcode IResponse} snapshot.
 * When `streaming` is `false`, `body` is a buffered `Uint8Array | string | null`.
 * When `streaming` is `true`, `body` is a live `ReadableStream<Uint8Array>`.
 *
 * @since 0.2.0
 */
export type ResponseSnapshot =
  | {
      readonly streaming: false;
      readonly status: number;
      readonly headers: Headers;
      readonly body: Uint8Array | string | null;
      /**
       * Snapshot-local header input the runtime may pass to a native response
       * before it reads the lazy {@linkcode headers} view.
       *
       * @internal
       */
      readonly responseInit?: ResponseSnapshotInit | undefined;
    }
  | {
      readonly streaming: true;
      readonly status: number;
      readonly headers: Headers;
      readonly body: ReadableStream<Uint8Array>;
      /**
       * Trailers to send after the last chunk, from
       * {@linkcode StreamOptions.trailers}. Absent when the producer supplied
       * none. Written only by an adapter whose request carried
       * {@linkcode IRequest.responseTrailers}.
       * @since 0.13.0
       */
      readonly trailers?: Promise<Headers>;
      /**
       * Snapshot-local header input the runtime may pass to a native response
       * before it reads the lazy {@linkcode headers} view.
       *
       * @internal
       */
      readonly responseInit?: ResponseSnapshotInit | undefined;
    };

/**
 * Native-response initialization data attached to a snapshot by the kernel
 * when its headers have not needed a mutable {@linkcode Headers} instance.
 *
 * HTTP adapters consume this private-by-convention protocol before reading
 * {@linkcode ResponseSnapshot.headers}. The supplied input is snapshot-local
 * so a native server may safely derive or add headers. Application and
 * middleware code should continue to use `snapshot.headers`, which remains
 * the documented live view.
 *
 * @since 0.4.0
 */
export type ResponseSnapshotInit = {
  /** Header input accepted directly by the web-standard `Response` constructor. */
  readonly headers: Headers | [string, string][] | Record<string, string>;
};

/** Route idempotency marker shared by producers and tool compilers.
 * @since 0.12.0
 */
export const IDEMPOTENCY_METADATA: unique symbol = Symbol.for('setu.idempotency.metadata');

/** Describes a route protected by idempotency middleware.
 * @since 0.12.0
 */
export interface RouteIdempotencyMetadata {
  /** The middleware deduplicates repeated calls. */
  readonly idempotent: true;
  /**
   * The request header the middleware reads its key from (`Idempotency-Key`
   * unless configured otherwise). Absent when the key comes from a body field
   * or a function, which an in-process caller such as mcp-plugin cannot supply.
   */
  readonly keyHeader?: string;
  /**
   * Whether a request without a key is refused (`true`) or passed through
   * unprotected (`false`). Absent means required, the middleware default.
   */
  readonly required?: boolean;
  /**
   * Whether the middleware refuses an anonymous request with `401` (`true`,
   * the `principal: 'required'` default) or accepts it (`false`). Absent
   * means required.
   * @since 0.13.0
   */
  readonly principalRequired?: boolean;
}

/** Brands a middleware in place, preserving its behavior and identity.
 * @param middleware - Middleware to brand
 * @param metadata - Idempotency description
 * @returns The same middleware
 * @since 0.12.0
 */
export function withIdempotencyMetadata<T extends MiddlewareFunction>(
  middleware: T,
  metadata: RouteIdempotencyMetadata,
): T {
  Object.defineProperty(middleware, IDEMPOTENCY_METADATA, {
    value: metadata,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return middleware;
}

/** Reads a valid idempotency brand; foreign values are treated as absent.
 * @param middleware - Middleware to inspect
 * @returns Its metadata, when valid
 * @since 0.12.0
 */
export function idempotencyMetadataOf(
  middleware: MiddlewareFunction,
): RouteIdempotencyMetadata | undefined {
  const value: unknown = (
    middleware as MiddlewareFunction & {
      readonly [IDEMPOTENCY_METADATA]?: unknown;
    }
  )[IDEMPOTENCY_METADATA];
  return typeof value === 'object' &&
    value !== null &&
    'idempotent' in value &&
    value.idempotent === true &&
    (!('keyHeader' in value) || typeof value.keyHeader === 'string') &&
    (!('required' in value) || typeof value.required === 'boolean') &&
    (!('principalRequired' in value) || typeof value.principalRequired === 'boolean')
    ? (value as RouteIdempotencyMetadata)
    : undefined;
}

/**
 * Key under which a rate-limiting {@linkcode MiddlewareFunction} carries its
 * {@linkcode RouteRateLimitMetadata}. `Symbol.for`, like
 * {@linkcode SECURITY_METADATA}, so two copies of this package agree; exported
 * so a limiter outside `@setu-ts/auth-plugin` can be branded too.
 * @since 0.13.0
 */
export const RATE_LIMIT_METADATA: unique symbol = Symbol.for('setu.rate-limit.metadata');

/**
 * What a rate-limiting middleware sends, for documentation generators. A
 * description, not a mechanism: removing it changes no runtime behaviour.
 * @since 0.13.0
 */
export interface RouteRateLimitMetadata {
  /**
   * `true` when the limiter writes the `RateLimit` and `RateLimit-Policy`
   * fields on every response it governs; it always writes `Retry-After` on
   * its `429`.
   */
  readonly standardHeaders: boolean;
}

/**
 * Brands a rate-limiting middleware in place, preserving its identity and
 * behaviour. The property is symbol-keyed and non-enumerable.
 * @param middleware - The limiter to brand
 * @param metadata - What the limiter sends
 * @returns The same `middleware` reference, branded
 * @example
 * ```typescript
 * const limiter = withRateLimitMetadata((ctx, next) => inner(ctx, next), {
 *   standardHeaders: true,
 * });
 * ```
 * @since 0.13.0
 */
export function withRateLimitMetadata<T extends MiddlewareFunction>(
  middleware: T,
  metadata: RouteRateLimitMetadata,
): T {
  Object.defineProperty(middleware, RATE_LIMIT_METADATA, {
    value: metadata,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return middleware;
}

/**
 * Reads a valid rate-limit brand; a foreign value is treated as absent.
 * @param middleware - The middleware to inspect
 * @returns Its metadata, or `undefined`
 * @since 0.13.0
 */
export function rateLimitMetadataOf(
  middleware: MiddlewareFunction,
): RouteRateLimitMetadata | undefined {
  const value: unknown = (
    middleware as MiddlewareFunction & { readonly [RATE_LIMIT_METADATA]?: unknown }
  )[RATE_LIMIT_METADATA];
  return typeof value === 'object' &&
    value !== null &&
    'standardHeaders' in value &&
    typeof value.standardHeaders === 'boolean'
    ? (value as RouteRateLimitMetadata)
    : undefined;
}

/**
 * One documented response header, for {@linkcode RouteResponseDocumentation}
 * and `@ApiResponse({ headers })`.
 * @since 0.13.0
 */
export interface RouteResponseHeader {
  /** The header value's schema (a Zod schema by default); a string when absent. */
  readonly schema?: unknown;
  /** What the header carries. */
  readonly description?: string;
  /** Whether the header is always present on this response. */
  readonly required?: boolean;
}

/**
 * One documented media type of a response, an entry of
 * {@linkcode RouteResponseDocumentation.content}. An entry with no `schema` is the
 * OpenAPI 3.1 form for raw bytes (e.g. `application/pdf`).
 * @example
 * ```typescript
 * const file: RouteMediaTypeDocumentation = {}; // raw bytes, no schema
 * ```
 * @since 0.14.0
 */
export interface RouteMediaTypeDocumentation {
  /** The media type's body schema. */
  readonly schema?: unknown;
}

/**
 * Response metadata that a route can declare for one status in
 * {@linkcode RouteSchema.response} instead of a bare schema.
 * @example
 * ```typescript
 * const created: RouteResponseDocumentation = {
 *   schema: Item,
 *   description: 'Created',
 *   headers: { Location: { description: 'The new item URL', required: true } },
 *   content: { 'application/pdf': {} },
 * };
 * app.router.post('/items', { schema: { response: { 201: created } }, handler });
 * ```
 * @since 0.13.0
 */
export interface RouteResponseDocumentation {
  /** The response body schema. */
  readonly schema?: unknown;
  /** The response description. */
  readonly description?: string;
  /** Response headers keyed by header name. */
  readonly headers?: Readonly<Record<string, RouteResponseHeader>>;
  /** The response's media types, keyed by media type. */
  readonly content?: Readonly<Record<string, RouteMediaTypeDocumentation>>;
}

/** Route tool marker shared by functional and decorated routes.
 * @since 0.12.0
 */
export const MCP_TOOL_METADATA: unique symbol = Symbol.for('setu.mcp-tool.metadata');

/** Describes an explicitly exposed MCP tool; missing identity comes from the route schema.
 * @since 0.12.0
 */
export interface RouteMcpToolMetadata {
  /** Case-sensitive tool name (1–64 ASCII letters, digits, underscores, dots or hyphens). */
  readonly name?: string;
  /** Model-facing description. */
  readonly description?: string;
  /** Optional display title. */
  readonly title?: string;
  /** Declares the operation safe to repeat without idempotency middleware. */
  readonly repeatable?: true;
  /**
   * Hint for the model that the tool only reads and changes nothing. It
   * restricts nothing, and `true` lets a POST or PATCH route be a tool without
   * `repeatable` or idempotency middleware. When omitted, the hint defaults to true for GET tools
   * whose `destructive` is not true, and to false otherwise.
   * @since 0.15.0
   */
  readonly readOnly?: boolean;
  /**
   * Hint for the model that the tool may destroy or irreversibly change data.
   * It enforces nothing. When omitted, the hint is not advertised.
   * @since 0.15.0
   */
  readonly destructive?: boolean;
}

/** Brands a middleware in place, preserving its behavior and identity.
 * @param middleware - Middleware to brand
 * @param metadata - Tool description
 * @returns The same middleware
 * @since 0.12.0
 */
export function withMcpToolMetadata<T extends MiddlewareFunction>(
  middleware: T,
  metadata: RouteMcpToolMetadata,
): T {
  Object.defineProperty(middleware, MCP_TOOL_METADATA, {
    value: metadata,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return middleware;
}

/** Reads a valid tool brand; foreign or ill-typed values are treated as absent.
 * @param middleware - Middleware to inspect
 * @returns Its metadata, when valid
 * @since 0.12.0
 */
export function mcpToolMetadataOf(
  middleware: MiddlewareFunction,
): RouteMcpToolMetadata | undefined {
  const value: unknown = (
    middleware as MiddlewareFunction & { readonly [MCP_TOOL_METADATA]?: unknown }
  )[MCP_TOOL_METADATA];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const meta = value as Record<string, unknown>;
  return (meta.name === undefined || typeof meta.name === 'string') &&
    (meta.description === undefined || typeof meta.description === 'string') &&
    (meta.title === undefined || typeof meta.title === 'string') &&
    (meta.repeatable === undefined || meta.repeatable === true) &&
    (meta.readOnly === undefined || typeof meta.readOnly === 'boolean') &&
    (meta.destructive === undefined || typeof meta.destructive === 'boolean')
    ? (value as RouteMcpToolMetadata)
    : undefined;
}
