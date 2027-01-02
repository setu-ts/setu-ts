/**
 * Shared web-standard request/response mapping — translates between
 * web-standard `Request`/`Response` and the framework's `IRequest`/`IResponse`
 * snapshot.
 *
 * Every runtime adapter's `fetch` composes these two helpers. Body access is
 * **memoized-lazy**: nothing is read until a consumer asks, and the first read
 * is cached so `json()`/`text()`/`bytes()` stay idempotent (several first-party
 * middlewares read the body and then hand it to a handler that reads it again —
 * `session-plugin` CSRF, `validation-plugin`, and the kernel's own upgrade guard
 * followed by its gRPC dispatch).
 *
 * @module
 */

import type { FormBody, HttpMethod, IRequest, ResponseSnapshot } from '@setu-ts/common';
import { detectRuntime } from '../../detector/runtime-detector.ts';
import { installRequestIdentityGuard, parseFormBody, parseJsonBody } from '@setu-ts/common';
import {
  asBodyReadFailure,
  assertBodyChunk,
  bodyTakenError,
  boundedBodyStream,
  isInProcessFormData,
} from '@setu-ts/common/body-stream';
import { RequestBodyTooLargeError } from '@setu-ts/common';

// Hoisted TextDecoder — avoids per-call allocation (A1 — no slice needed).
const decoder = new TextDecoder();

/** What `URL` may rewrite in a path: dot segments, a backslash, and the characters it encodes. */
const REWRITTEN_BY_URL = /\/\.|%2e|[ \\"<>^`{}\u007f-\uffff]/i;

/** Shared empty body — a bodyless request allocates nothing. */
const EMPTY_BODY = new Uint8Array(0);

// Compiled once: mapped IPv4 is the normal peer form on a dual-stack host.
// Testing the full address avoids per-request arrays, callbacks and match objects.
const MAPPED_IPV4_PEER =
  /^::ffff:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[0-9]{1,2})\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[0-9]{1,2})\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[0-9]{1,2})\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[0-9]{1,2})$/i;

/**
 * The framework request, as a class so that every accessor and body method
 * lives on ONE shared prototype.
 *
 * This shape is load-bearing rather than stylistic. The pre-M87 mapping built a
 * fresh object literal per request carrying three closures, which gave every
 * request its own hidden class and made these call sites megamorphic. Defining
 * the same members once on a prototype is the discipline `@hono/node-server`
 * uses for its own per-request objects.
 */
class FrameworkRequest implements IRequest {
  readonly method: HttpMethod;
  readonly url: string;
  readonly path: string;
  readonly ip?: string;
  // Always assigned, so h1 and h2 requests share one hidden class.
  readonly responseTrailers: boolean;

  readonly #raw: Request;
  #body: Promise<Uint8Array> | undefined;
  #json: Promise<unknown> | undefined;
  #form: Promise<FormBody> | undefined;
  #headers: Headers | undefined;
  #received = false;
  #streamed = false;
  readonly #maxBodyBytes: number | undefined;
  // The route's body limit, as the kernel assigned it, and the effective bound
  // the readers use: the route's limit, else the server's. The first assignment
  // replaces the server's bound; a later one can only lower the effective bound.
  #routeLimit: number | undefined;
  #effective: number | undefined;
  #assigned = false;
  // The host asked for the abort reason to be rebound (see ListenerTransport);
  // always assigned, so served and in-process requests share one hidden class.
  readonly #rebindAbortReason: boolean;
  // The bridged signal, created on first read when the reason is rebound.
  #signalBridge: AbortSignal | undefined;

  constructor(
    raw: Request,
    method: HttpMethod,
    url: string,
    path: string,
    maxBodyBytes?: number,
    peerAddress?: string,
    responseTrailers = false,
    rebindAbortReason = false,
  ) {
    // The single-write guard over `user`, `tenant` and `locale` lives on this
    // class's prototype, installed by the first construction (idempotent after
    // that), so the kernel's per-request seal returns at once. Not a static
    // block: that would run at import, an effect the manifests do not list.
    // The three fields must never be class fields: an own property would
    // shadow the guard.
    installRequestIdentityGuard(FrameworkRequest.prototype);
    this.#raw = raw;
    this.method = method;
    this.url = url;
    this.path = path;
    this.#maxBodyBytes = maxBodyBytes;
    this.#effective = maxBodyBytes;
    this.responseTrailers = responseTrailers;
    this.#rebindAbortReason = rebindAbortReason;
    const ip = normalizePeerAddress(peerAddress);
    if (ip !== undefined) this.ip = ip;
  }

  /**
   * Request headers, copied on first read.
   *
   * The copy is NOT about immutability — a `new Headers(...)` is mutable, so it
   * provides the opposite. What it provides is a **writable** headers object on
   * every runtime: a server-received `Request` on Deno THROWS `TypeError` on
   * `headers.set()` (probed), while Node's `@hono/node-server` facade and Bun
   * both allow it. Handing the native object through would make a
   * header-writing middleware work on two runtimes and throw on a third.
   *
   * It is taken lazily because most requests never touch it, and on Node an
   * eager copy also defeats `@hono/node-server`'s lazy raw-header lookup by
   * forcing `materializeHeaders()`.
   */
  get headers(): Headers {
    this.#headers ??= new Headers(this.#raw.headers);
    return this.#headers;
  }

  /**
   * The undisturbed raw Request, for WebSocket upgrade and gRPC dispatch after
   * the middleware pipeline (M70a). Genuinely undisturbed now: the mapping no
   * longer consumes the body, so `bodyUsed` stays `false` until a consumer asks.
   */
  get raw(): Request {
    return this.#raw;
  }

  /** Whether one of this request's readers has read the body to its end. */
  get received(): boolean {
    return this.#received;
  }

  /**
   * The native abort signal, read lazily.
   *
   * On Node, `@hono/node-server`'s lightweight Request creates its
   * `AbortController` on first `signal` access, so reading it eagerly cost one
   * controller per request even for the majority of handlers that never abort.
   * Request logging, HTTP metrics and telemetry read it once per request (the
   * 499 rule), so an application with one of them pays that controller; one
   * without does not.
   *
   * On a host that asks for it ({@linkcode ListenerTransport.rebindAbortReason}),
   * the first read bridges the signal: the host aborts with plain text, so the
   * bridge raises the abort again as the platform's `AbortError`. A request
   * that never reads its signal creates nothing, as before.
   */
  get signal(): AbortSignal {
    const raw = this.#raw.signal;
    if (!this.#rebindAbortReason) return raw;
    const bridged = this.#signalBridge;
    if (bridged !== undefined) return bridged;
    if (raw.aborted) {
      // Already aborted at first read: settle the bridge now, with no listener.
      const settled = new AbortController();
      settled.abort(reboundAbortReason(raw));
      this.#signalBridge = settled.signal;
      return this.#signalBridge;
    }
    const bridge = new AbortController();
    raw.addEventListener(
      'abort',
      () => {
        bridge.abort(reboundAbortReason(raw));
      },
      { once: true },
    );
    this.#signalBridge = bridge.signal;
    return bridge.signal;
  }

  /**
   * The matched route's body limit, or `undefined` when the server's bound
   * applies (no route limit was assigned).
   */
  get routeMaxBodyBytes(): number | undefined {
    return this.#routeLimit;
  }

  /**
   * Records the route's body limit. The first assignment replaces the server's
   * bound; a later one takes the LOWER of the present bound and the incoming
   * one (the new limit, else the server's), so a version change mid-request
   * never widens what the body may be. An absent side counts as infinite.
   */
  set routeMaxBodyBytes(value: number | undefined) {
    const incoming = value ?? this.#maxBodyBytes;
    const current = this.#effective;
    this.#effective = !this.#assigned
      ? incoming
      : current === undefined
        ? incoming
        : incoming === undefined
          ? current
          : Math.min(current, incoming);
    this.#assigned = true;
    this.#routeLimit = value;
  }

  /**
   * Reads the body as raw bytes, once.
   *
   * The cache holds the in-flight PROMISE, not the resolved bytes, and is
   * assigned synchronously before any caller can interleave. Caching the
   * resolved value instead leaves a race: two concurrent readers both see an
   * empty cache, both call `Request.arrayBuffer()`, and because a non-empty
   * fetch body is one-shot the second rejects with `Body already consumed` —
   * so `Promise.all([request.text(), request.bytes()])` threw. Sequential
   * reads never showed it, which is why it shipped.
   *
   * A rejection stays cached deliberately: the body is one-shot, so a retry
   * cannot succeed, and re-reading would report a different failure than the
   * first caller saw.
   */
  bytes(): Promise<Uint8Array> {
    return (this.#body ??= this.#readBody());
  }

  /** Reads the body as UTF-8 text. Idempotent. */
  async text(): Promise<string> {
    return decoder.decode(await this.bytes());
  }

  /**
   * Reads and parses the body as JSON. Idempotent.
   *
   * The parse is the shared `parseJsonBody` (X37-1): a malformed body rejects
   * with the `400`-branded `MalformedRequestBodyError` instead of the bare
   * `SyntaxError` that reached `errorHandler` as a masked `500`. The
   * rejection is cached like any body outcome — the body is one-shot, so a
   * second reader must observe the same failure, not a different one.
   */
  json<T = unknown>(): Promise<T> {
    return (this.#json ??= this.text().then((text) => parseJsonBody(text))) as Promise<T>;
  }

  /**
   * Reads the body as a form (`parseFormBody`, M94b). Idempotent.
   *
   * The cache holds the in-flight PROMISE like every other body reader, and a
   * rejection is cached like `json()`'s: a body that is not a form will not
   * become one on a retry.
   *
   * The content-type is read off `this.headers` — the PUBLIC, writable copy —
   * not off the native request. `#readBody` reads the native headers because
   * framing (`content-length`, `transfer-encoding`) is a property of the wire
   * that no middleware may restate, but the content-type is semantic: it is
   * what a middleware normalizing a client's header is entitled to change, and
   * the other two `formData()` producers (the kernel's `inject()` and
   * `@setu-ts/testing`'s `MockRequest`) both read their public headers. Reading
   * the native object here made the three disagree — a mutation honoured in a
   * test and ignored on the served path, which is the one thing the shared
   * parse exists to prevent (M94b review). The lazy header copy this forces is
   * paid only by a request that actually reads a form.
   */
  formData(): Promise<FormBody> {
    return (this.#form ??= this.bytes().then((body) =>
      parseFormBody(body, this.headers.get('content-type')),
    ));
  }

  /**
   * The body as a stream under a byte bound (see `IRequest.bodyStream`). The
   * bound is `maxBytes`, else the route's limit, else this server's
   * `maxBodyBytes`.
   *
   * On Cloudflare Workers the stream keeps the length the request declares, so
   * a binding that needs a known length (R2) takes it.
   *
   * @param options - `maxBytes` replaces the route's and server's bound for this read
   * @returns The bounded stream
   */
  bodyStream(options?: { readonly maxBytes?: number }): ReadableStream<Uint8Array> {
    if (this.#streamed) throw bodyTakenError();
    const bound =
      options?.maxBytes === undefined
        ? this.#effective === undefined
          ? {}
          : { maxBytes: this.#effective, ...this.#namedLimit() }
        : { maxBytes: options.maxBytes, limitName: 'maxBytes' };
    const declared = this.#raw.headers.get('content-length');
    if (this.#body !== undefined) {
      return withDeclaredLength(boundedBodyStream(this.#body, bound), declared, bound);
    }
    const stream = boundedBodyStream(this.#bodyless() ? null : this.#raw.body, {
      ...bound,
      release: releasesOnRefusal(this.ip, this.#raw.headers.get('content-type')),
      onEnd: () => {
        this.#received = true;
      },
    });
    this.#streamed = true;
    return withDeclaredLength(stream, declared, bound);
  }

  /**
   * Whether the request cannot carry a body, so that no read is needed.
   *
   * The discriminator is the framing headers, NOT `raw.body === null`: reading
   * `.body` is not a cheap null check, because on Node it materializes the full
   * undici `Request` that the lightweight facade exists to avoid — measured at
   * roughly a quarter of the win. It is not the method alone either, because a
   * GET that does carry a body must still be read, or the kernel's
   * upgrade-with-body refusal (M70a §3.6) silently stops working.
   */
  #bodyless(): boolean {
    // Read the framing headers off the NATIVE request, never `this.headers`:
    // the latter would take the lazy copy on every request and undo it.
    const native = this.#raw.headers;
    return (
      (this.method === 'GET' || this.method === 'HEAD') &&
      native.get('content-length') === null &&
      native.get('transfer-encoding') === null
    );
  }

  /** Names the route as the source of the bound, when it is not the server's own. */
  #namedLimit(): { readonly limitName?: string } {
    return this.#effective === this.#maxBodyBytes ? {} : { limitName: "the route's maxBodyBytes" };
  }

  /** Reads the whole body, under the route's bound, else the server's. */
  #readBody(): Promise<Uint8Array> {
    if (this.#streamed) return Promise.reject(bodyTakenError());
    if (this.#bodyless()) return Promise.resolve(EMPTY_BODY);
    const bound = this.#effective;
    if (bound === undefined) {
      // Without a cap, arrayBuffer() is the cheapest read on every runtime.
      // Normalize its rejection without materializing the body stream.
      return this.#raw.arrayBuffer().then(
        (buffer) => {
          this.#received = true;
          return new Uint8Array(buffer);
        },
        (error: unknown) => {
          throw asBodyReadFailure(error);
        },
      );
    }
    const cancelOnRefusal = !releasesOnRefusal(this.ip, this.#raw.headers.get('content-type'));
    return readBounded(this.#raw, bound, cancelOnRefusal, this.#namedLimit().limitName).then(
      (body) => {
        this.#received = true;
        return body;
      },
      (error: unknown) => {
        throw asBodyReadFailure(error, bound);
      },
    );
  }
}

/**
 * Gives a body stream the length its request declares, where the runtime has
 * `FixedLengthStream` (Cloudflare Workers). Elsewhere, and for a request that
 * declares none, the stream is returned as it is.
 */
function withDeclaredLength(
  stream: ReadableStream<Uint8Array>,
  declared: string | null,
  bound: { readonly maxBytes?: number; readonly limitName?: string },
): ReadableStream<Uint8Array> {
  const { FixedLengthStream } = globalThis as {
    readonly FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
  };
  if (FixedLengthStream === undefined || declared === null || !/^\d+$/.test(declared)) {
    return stream;
  }
  const length = Number(declared);
  if (bound.maxBytes !== undefined && length > bound.maxBytes) {
    const error = new RequestBodyTooLargeError(bound.maxBytes, bound.limitName);
    void stream.cancel(error).catch(() => undefined);
    throw error;
  }
  return stream.pipeThrough(new FixedLengthStream(length));
}

/**
 * Reads a request body, refusing past a byte cap.
 *
 * This is the bound that a request header cannot switch off.
 * `requestSizeMiddleware` refuses on a declared `Content-Length` before
 * anything is read, which is cheaper and reports earlier — but a chunked
 * request declares no length, and since M87 made the body lazy the read
 * happens inside the handler, AFTER every middleware has returned. So the only
 * place a chunked body can be bounded is where it is actually consumed.
 *
 * The cap is compared against the running total BEFORE a chunk is retained, so
 * at most one chunk beyond the limit is ever held. The reader is cancelled on
 * refusal rather than merely abandoned: an abandoned `ReadableStream` holds its
 * source open (the M70k HEAD-descriptor-leak class), which on a server means
 * the connection stays draining. The one exception is
 * {@linkcode releasesOnRefusal}: Node's in-memory undici FormData producer can
 * enqueue after cancel and crash the process, so that body releases its lock.
 *
 * `raw.body` is read only on this path. That matters on Node, where touching
 * `.body` materializes the full undici `Request` the lightweight facade exists
 * to avoid (M87) — which is why the uncapped branch above never reaches it.
 *
 * @param raw - The web-standard request
 * @param maxBodyBytes - The cap, in bytes
 * @param cancelOnRefusal - False only where {@linkcode releasesOnRefusal} holds
 * @returns The body bytes
 * @throws {RequestBodyTooLargeError} When the body exceeds the cap
 */
async function readBounded(
  raw: Request,
  maxBodyBytes: number,
  cancelOnRefusal: boolean,
  limitName: string | undefined,
): Promise<Uint8Array> {
  const stream = raw.body;
  if (stream === null) {
    // Framing headers were present but there is no stream: an empty body.
    return EMPTY_BODY;
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      assertBodyChunk(value);
      if (total + value.byteLength > maxBodyBytes) {
        throw new RequestBodyTooLargeError(maxBodyBytes, limitName);
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } catch (error) {
    throw asBodyReadFailure(error, maxBodyBytes);
  } finally {
    // Releasing the lock is not enough — the source stays open until the
    // stream is cancelled. `cancel()` rejects on an already-errored stream,
    // which must not replace the refusal with a different failure.
    if (cancelOnRefusal) await reader.cancel().catch(() => {});
    else {
      // undici's in-memory FormData producer can enqueue after cancel and crash Node.
      // A request with a socket peer, or any request off Node, still cancels, so its
      // socket stops draining on refusal.
      try {
        reader.releaseLock();
      } catch {
        /* Preserve the original body-read result. */
      }
    }
  }

  // One chunk is the overwhelmingly common case; returning it directly avoids
  // a full copy of every uploaded body.
  if (chunks.length === 1) {
    return chunks[0] as Uint8Array;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * Whether a capped read that refuses a body releases its reader instead of cancelling it.
 *
 * Only Node's in-memory undici FormData producer can enqueue after cancel and crash the
 * process (`ERR_INVALID_STATE`), so only a Node host releases. There, a request with no socket
 * peer is in-process (`app.fetch` on any adapter, including one forced by `platform`) or its
 * socket is already closed, where cancelling drains nothing. A served request with a peer, and
 * every request on Bun, Deno or Workers, cancels: their hosts can serve a peer-less request.
 *
 * @param ip - The request's normalized socket peer, if any
 * @param contentType - The request's `content-type` header
 * @param globals - Injectable global scope for host detection
 * @returns True only for a peer-less undici FormData body on a Node host
 * @internal
 */
export function releasesOnRefusal(
  ip: string | undefined,
  contentType: string | null,
  globals: typeof globalThis = globalThis,
): boolean {
  return ip === undefined && isInProcessFormData(contentType) && detectRuntime(globals) === 'node';
}

/**
 * Extracts the path from an absolute request URL without constructing a
 * `URL`, falling back to one on the only inputs where the two could differ.
 *
 * `new URL(u).pathname` was the last full URL parse left on the request path
 * (M87), and it is pure overhead for the overwhelming majority of traffic:
 * the only rewriting `URL` performs on a path is resolving dot-segments
 * (`/a/../b` becomes `/b`, `/a/./b` becomes `/a/b`), turning backslashes into
 * forward slashes, and encoding the characters a URL may not hold, such as
 * `{` or `é`. It does NOT percent-decode and it does NOT collapse
 * empty segments — `/a%2Fb` and `//a` both survive verbatim.
 *
 * The slice is therefore returned as-is unless it contains `/.`, a backslash, a
 * percent-encoded dot (`%2e`/`%2E`) or a character `URL` encodes in a path, where
 * `URL` decides instead. Deno hands such a character over as sent. The encoded
 * dots are load-bearing rather than defensive: WHATWG resolves `%2e%2e` as a
 * dot-segment, so `/%2e%2e/admin` normalizes to `/admin`, and a guard testing
 * only literal dots answered `/%2e%2e/admin` — a routing divergence, found by
 * probing this function against `URL` over a corpus rather than by reading it.
 * The authority scan stops at the first `/`, `?` or `#` for the same reason:
 * scanning for `/` alone let a slash inside a query pose as the path.
 *
 * With those guards this equals `new URL(url).pathname` for every input but a raw
 * control character, which no server passes on, which is what separates it from
 * the string-slicing `getPath` Hono uses: that one stops normalizing
 * dot-segments, so `/foo/../admin` would cease to resolve to `/admin` and would
 * route somewhere else. Nothing here changes routing.
 *
 * An encoded dot-segment (`/a/..%2fb`) trips the guard and takes the fallback
 * although the answer is unchanged — a wasted parse on a rare input, never a
 * wrong result.
 *
 * @param url - An absolute request URL
 * @returns The path, as `new URL(url).pathname` gives it
 */
export function extractPath(url: string): string {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd === -1) {
    return new URL(url).pathname;
  }
  // The authority ends at the first '/', '?' or '#'. Scanning for '/' alone
  // would let a slash inside a query or fragment pose as the path, so
  // `http://host?next=/admin` answered '/admin' where `URL` answers '/'.
  let start = -1;
  for (let i = schemeEnd + 3; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code === 47) {
      start = i;
      break;
    }
    // `URL` reads a backslash (92) here as the '/' that starts the path.
    if (code === 92) {
      return new URL(url).pathname;
    }
    // '?' (63) or '#' (35) before any '/' means there is no path at all.
    if (code === 63 || code === 35) {
      return '/';
    }
  }
  if (start === -1) {
    return '/';
  }
  let end = url.length;
  for (let i = start; i < end; i++) {
    const code = url.charCodeAt(i);
    // '?' (63) or '#' (35) ends the path.
    if (code === 63 || code === 35) {
      end = i;
      break;
    }
  }
  const path = url.slice(start, end);
  if (REWRITTEN_BY_URL.test(path)) {
    return new URL(url).pathname;
  }
  return path;
}

/**
 * What the adapter knows about the connection a request arrived on, and the
 * request itself cannot be trusted to say (M139b §3.4–§3.5).
 */
export interface ListenerTransport {
  /**
   * The scheme of the listener — `https` only when the adapter terminated TLS.
   * The request's own URL is rewritten to it: over cleartext HTTP/2 the scheme
   * comes from the client's `:scheme`, and over HTTP/1.1 an absolute-form
   * request line sets it, so either way a client could claim `https` on a
   * plain connection (V12-51). Omitted, the URL is used as given — the
   * Workers platform and in-process callers own theirs.
   */
  readonly scheme?: 'http' | 'https';
  /** Whether the response to this request can carry trailers. */
  readonly responseTrailers?: boolean;
  /**
   * The host aborts the request's own signal with plain text —
   * `@hono/node-server` aborts with the string its socket error prints — so
   * the first `signal` read raises the abort again as the platform's
   * `AbortError` `DOMException`. A reason that is already a value is forwarded
   * unchanged. Absent, the native signal is handed over as it is.
   *
   * @since 0.15.0
   */
  readonly rebindAbortReason?: boolean;
}

/**
 * Replaces a URL's scheme with the listener's, leaving authority, path and
 * query untouched. The common case — the URL already carries the listener's
 * scheme — is one `startsWith` and no allocation.
 *
 * @param url - An absolute request URL
 * @param scheme - The listener's scheme
 * @returns The URL under the listener's scheme
 */
export function withListenerScheme(url: string, scheme: 'http' | 'https'): string {
  if (url.startsWith(scheme) && url.startsWith('://', scheme.length)) return url;
  const separator = url.indexOf('://');
  return separator === -1 ? url : `${scheme}${url.slice(separator)}`;
}

/**
 * The reason the bridged signal reports: the platform's `AbortError` for the
 * plain text the host aborted with, and any value of its own forwarded
 * unchanged.
 *
 * @param raw - The aborted native signal
 * @returns The reason to abort the bridge with
 */
function reboundAbortReason(raw: AbortSignal): unknown {
  const reason: unknown = raw.reason;
  return typeof reason === 'object' && reason !== null
    ? reason
    : new DOMException('The client closed the connection.', 'AbortError');
}

/**
 * Maps a web-standard `Request` to the framework's `IRequest`.
 *
 * Body access is memoized-lazy — see {@linkcode FrameworkRequest}, so the
 * mapping itself awaits nothing and is SYNCHRONOUS. That matters beyond the
 * saved microtask: `@hono/node-server` reaches its `responseViaCache` fast
 * path only when the fetch callback returns a `Response` rather than a
 * promise, so every eagerly-async link in this chain forecloses it.
 *
 * @param request - A web-standard `Request`
 * @param maxBodyBytes - Optional cap on the body read, in bytes. Omitted, the
 *   body is read unbounded — the released behaviour. Supplied, a body past the
 *   cap rejects with {@linkcode RequestBodyTooLargeError}, which no request
 *   header can disable. `RuntimePlugin({ maxBodyBytes })` is what threads it
 *   here.
 * @param peerAddress - Optional socket peer supplied by the runtime host
 * @param transport - What the adapter knows about the connection
 * @returns The framework request
 */
export function mapWebRequestToFrameworkRequest(
  request: Request,
  maxBodyBytes?: number,
  peerAddress?: string,
  transport?: ListenerTransport,
): IRequest {
  const scheme = transport?.scheme;
  const url = scheme === undefined ? request.url : withListenerScheme(request.url, scheme);
  return new FrameworkRequest(
    request,
    request.method.toUpperCase() as HttpMethod,
    url,
    extractPath(url),
    maxBodyBytes,
    peerAddress,
    transport?.responseTrailers === true,
    transport?.rebindAbortReason === true,
  );
}

/**
 * Maps a body-less diagnostics request while retaining its original target.
 * Unlike `Request.url` and `extractPath`, this path never resolves dot segments
 * or backslashes. The protocol must be able to refuse those aliases itself.
 *
 * @param raw - Native request carrying the method and headers
 * @param url - Absolute URL with the request-target concatenated verbatim
 * @param peerAddress - Optional socket peer supplied by the runtime host
 * @returns A guarded framework request whose URL retains the supplied spelling
 * @internal
 */
export function mapWebRequestWithTarget(raw: Request, url: string, peerAddress?: string): IRequest {
  const target = url.slice(url.indexOf('/', url.indexOf('://') + 3));
  const end = target.search(/[?#]/);
  return new FrameworkRequest(
    raw,
    raw.method.toUpperCase() as HttpMethod,
    url,
    end === -1 ? target : target.slice(0, end),
    undefined,
    peerAddress,
  );
}

/**
 * Whether the readers of a mapped request have read its body to the end. A
 * read through `raw.body` is not seen.
 *
 * @param request - A request this module mapped
 * @returns `true` once the whole body has been read
 * @since 0.15.0
 */
export function bodyReceived(request: IRequest): boolean {
  return request instanceof FrameworkRequest && request.received;
}

/** Normalizes socket peers without changing native IPv6 literals. */
function normalizePeerAddress(address: string | undefined): string | undefined {
  if (address === '') return undefined;
  return address !== undefined && MAPPED_IPV4_PEER.test(address) ? address.slice(7) : address;
}

/**
 * The statuses RFC 9110 defines as carrying no content, which the `Response`
 * constructor enforces by throwing
 * `TypeError: Response with null body status cannot have body`.
 *
 * The framework's own response model does not prevent a handler from writing a
 * body at one of these — `ctx.response.status(204).json(...)` is expressible,
 * and so is the far likelier `status(204).send(new Uint8Array(0))` or
 * `status(204).text('')`, where the body is EMPTY but still present. Before
 * this was handled, every one of those threw out of the adapter, after the
 * pipeline had finished, so no middleware and no `errorHandler` could see it:
 * the request died with an unhandled `TypeError`.
 *
 * The body is therefore dropped rather than the throw being propagated, which
 * is what RFC 9110 §15.3.5 implies — a
 * `204` has no content, so serving it without one is the conformant answer.
 * Headers are left alone: RFC 9110 permits representation metadata on a `204`.
 */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * Maps an `IResponse.snapshot()` to a web-standard `Response`.
 *
 * Accepts the discriminated {@linkcode ResponseSnapshot} union: when
 * `streaming` is `true`, the `ReadableStream` body is passed straight
 * through to `new Response(streamBody, { status, headers })` with zero
 * buffering. On the buffered arm, the existing logic is unchanged.
 *
 * A body written at one of the {@linkcode NULL_BODY_STATUSES} is dropped, and
 * a stream body is CANCELLED rather than merely discarded, so the source it
 * reads from (a file handle, an upstream response) is released instead of
 * leaking.
 *
 * @param snapshot - The response snapshot
 * @param streamBody - A stream to send in place of a streaming snapshot's own
 *   body — an adapter that wraps the body (to write trailers) passes it here
 * @returns A web-standard `Response`
 */
export function mapSnapshotToWebResponse(
  snapshot: ResponseSnapshot,
  streamBody?: ReadableStream<Uint8Array>,
): Response {
  const { status, body, streaming } = snapshot;
  // Consult the kernel's typed init protocol before public `headers`: reading
  // that live view materializes a framework Headers object, while the common
  // terminal-response shapes can hand their snapshot-local init straight to
  // the native Response constructor. Explicit/multi-value headers fall back
  // to the existing Headers path unchanged.
  const headers = snapshot.responseInit?.headers ?? snapshot.headers;

  if (NULL_BODY_STATUSES.has(status)) {
    // Cancelling is not tidiness: an abandoned `ReadableStream` holds its
    // source open (the M70k HEAD-descriptor-leak class). `cancel()` rejects if
    // the stream is already errored or locked, which must not replace a valid
    // response with a throw, so the rejection is swallowed.
    if (streaming && body !== null) {
      void (streamBody ?? body).cancel().catch(() => {});
    }
    return new Response(null, { status, headers });
  }

  if (streaming) {
    // Pass the ReadableStream straight through — the web fetch model pumps it
    // lazily on every platform (Node/Deno/Bun/Workers) with no buffer-then-send.
    // ReadableStream<Uint8Array> is a valid BodyInit, so no cast needed.
    return new Response(streamBody ?? body, { status, headers });
  }

  // Buffered path — unchanged from M23.
  // Uint8Array can be passed directly to Response constructor (A1 — no slice needed).
  // Cast to BlobPart (which Response accepts) to satisfy Deno's stricter ArrayBufferView type.
  const bodyPart: string | BlobPart | null =
    body === null ? null : typeof body === 'string' ? body : (body as unknown as BlobPart);

  // Pass the Headers object directly — preserves multi-valued Set-Cookie headers (C2)
  return new Response(bodyPart, {
    status,
    headers,
  });
}
