/**
 * Response builder — chainable configuration + terminal methods that produce
 * the opaque {@linkcode HandlerResult} brand only the kernel creates.
 *
 * @module
 */
import type {
  HandlerResult,
  IResponse,
  ResponseSnapshot,
  ResponseSnapshotInit,
  StreamOptions,
} from '@setu-ts/common';
import { cacheControlDirectives, encodeRedirectLocation } from '@setu-ts/common';

/** Opaque brand — only the kernel constructs values of this type. */
const HANDLER_RESULT: HandlerResult = { __handlerResult: true };

/**
 * Shapes a route's JSON body for one status, or throws
 * {@linkcode ResponseSchemaError}. `declares` reports whether a status has an
 * enforced (compiled) schema; a documentation-only status reports `false`. A
 * shaper without it is treated as declaring every status.
 *
 * @since 0.14.0
 * @internal
 */
export type ResponseShaper = ((status: number, body: unknown) => unknown) & {
  readonly declares?: (status: number) => boolean;
};

/** Marks a trailers promise's rejection as observed; the adapter that writes it reports it. */
function ignoreRejection(): void {}

/** Internal immutable header sources for the common terminal response shapes. */
const JSON_INIT = responseInit({ 'content-type': 'application/json; charset=utf-8' });
const TEXT_INIT = responseInit({ 'content-type': 'text/plain; charset=utf-8' });
const HTML_INIT = responseInit({ 'content-type': 'text/html; charset=utf-8' });
const BINARY_INIT = responseInit({ 'content-type': 'application/octet-stream' });

/**
 * Validated `Headers` templates for frozen header records, keyed by the record
 * itself, and the frozen records that cannot have one. Both are weak: an entry
 * lives exactly as long as the record a caller holds.
 */
const HEADER_TEMPLATES = new WeakMap<object, Headers | { error: unknown }>();
const UNTEMPLATABLE = new WeakSet<object>();

/**
 * Returns the validated template for a header record, building it on first
 * use, or `undefined` when the record must be applied entry by entry.
 *
 * Only a record that cannot change after it was checked gets a template:
 * frozen, with an ordinary or null prototype, and every string-keyed own
 * property a data property holding a string. Validation is the platform's
 * own — the template is built with `Headers.set`, as `header()` would — and a
 * record it refuses caches the error and rethrows it before any response write.
 */
function headerTemplate(record: Readonly<Record<string, string>>): Headers | undefined {
  const cached = HEADER_TEMPLATES.get(record);
  if (cached !== undefined) {
    if ('error' in cached) throw cached.error;
    return cached;
  }
  if (!Object.isFrozen(record) || UNTEMPLATABLE.has(record)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(record);
  let template: Headers | undefined;
  if (prototype === Object.prototype || prototype === null) {
    const descriptors = Object.getOwnPropertyDescriptors(record);
    template = new Headers();
    try {
      for (const name of Object.keys(record)) {
        const descriptor = descriptors[name]!;
        if (!('value' in descriptor) || typeof descriptor.value !== 'string') {
          template = undefined;
          break;
        }
        template.set(name, descriptor.value);
      }
    } catch (error) {
      HEADER_TEMPLATES.set(record, { error });
      throw error;
    }
  }
  if (template === undefined) {
    UNTEMPLATABLE.add(record);
    return undefined;
  }
  HEADER_TEMPLATES.set(record, template);
  return template;
}

/**
 * Refuses a status no response can carry, before anything on the builder
 * changes. The web `Response` constructor rejects the same numbers later, so
 * refusing here names the call that wrote it instead of failing the serve.
 *
 * @param code - The status a caller asked for
 * @throws {RangeError} When `code` is not a whole number from 200 to 599
 */
function assertStatusCode(code: number): void {
  if (!Number.isInteger(code) || code < 200 || code > 599) {
    throw new RangeError(
      `response.status(): the status must be a whole number from 200 to 599; received ${code}.`,
    );
  }
}

/**
 * The headers that describe a response body, lowercased. An error answer
 * replaces the body, so the error writers remove these before writing: a
 * stale `content-type`, an `etag` naming bytes that never reach the client,
 * or a cache policy meant for the replaced representation would misdescribe
 * the error. Everything else stays — CORS headers, cookies, `vary`, security
 * headers, `retry-after`, `www-authenticate`.
 */
const BODY_HEADER_NAMES: ReadonlySet<string> = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
  'content-disposition',
  'content-range',
  'content-digest',
  'repr-digest',
  'digest',
  'content-md5',
  'accept-ranges',
  'etag',
  'last-modified',
  'expires',
  'age',
]);

/**
 * What an error answer keeps of one header set for the body it replaces. A
 * cache policy (any name ending in `cache-control`) stays when it carries
 * `no-store`, which describes the answer itself rather than its body. One with
 * `private` becomes plain `private`: the answer can carry the same visitor's
 * cookies, and a lifetime was meant for the replaced body. A malformed value
 * is removed.
 *
 * @param name - The header name as set
 * @param value - The header value
 * @returns The value the error answer keeps, or `undefined` to remove the header
 */
function keptOnError(name: string, value: string): string | undefined {
  const lower = name.toLowerCase();
  if (!lower.endsWith('cache-control')) return BODY_HEADER_NAMES.has(lower) ? undefined : value;
  const directives = cacheControlDirectives(value);
  if (directives?.includes('no-store')) return value;
  return directives?.includes('private') ? 'private' : undefined;
}

/**
 * Default implementation of {@linkcode IResponse}. Configuration methods
 * chain; terminal methods mark the builder as ended and return the brand.
 */
export class ResponseBuilder implements IResponse {
  #status = 200;
  #headers: Headers | undefined;
  /** The framework's own content type, which a later body write replaces; `undefined` for none. */
  #builderContentType: string | undefined;
  /** The target the last `redirect()` wrote, which an error answer does not keep. */
  #redirectLocation: string | undefined;
  #responseInit: TerminalResponseInit | undefined;
  #initHeaderName: string | undefined;
  #body: Uint8Array | string | ReadableStream<Uint8Array> | null = null;
  #streaming = false;
  #trailers: Promise<Headers> | undefined;
  #ended = false;
  /** The matched route's precomputed shaper, installed by dispatch. */
  #shapeResponse: ResponseShaper | undefined;
  #statusCheckFailure: { readonly error: unknown } | undefined;
  #pendingJson: { readonly body: unknown; readonly shape: ResponseShaper } | undefined;

  /**
   * Installs the matched route's response shaper, or clears it.
   *
   * @param shaper - The route's precomputed shaper, or `undefined`
   * @since 0.14.0
   * @internal Called by the kernel after a route matches.
   */
  setResponseShaper(shaper: ResponseShaper | undefined): void {
    this.#shapeResponse = shaper;
    if (shaper === undefined) {
      this.#pendingJson = undefined;
      this.#statusCheckFailure = undefined;
    }
  }

  /**
   * Sets the response status.
   *
   * @param code - A whole number from 200 to 599
   * @returns This response, for chaining
   * @throws {RangeError} When `code` is not a whole number from 200 to 599;
   *   the builder is left unchanged
   */
  status(code: number): IResponse {
    assertStatusCode(code);
    const pending = this.#pendingJson;
    // A status with no enforced schema leaves the body (and any failed re-check)
    // as they were, so a field an earlier schema removed never reaches the client.
    if (
      code !== this.#status &&
      pending !== undefined &&
      pending.shape.declares?.(code) !== false
    ) {
      try {
        this.#body = JSON.stringify(pending.shape(code, pending.body));
        this.#statusCheckFailure = undefined;
      } catch (error) {
        // Allow status(...).json(...) to supply a replacement for the new status.
        // An unresolved failure is raised before this request stage returns.
        this.#body = null;
        this.#statusCheckFailure = { error };
      }
    }
    this.#status = code;
    return this;
  }

  /** Raises a failed status check if the stage kept the rejected JSON body. */
  assertResponseShape(): void {
    if (this.#statusCheckFailure !== undefined) throw this.#statusCheckFailure.error;
  }

  header(name: string, value: string): IResponse {
    this.#materializeHeaders().set(name, value);
    this.#callerWrote(name.toLowerCase());
    return this;
  }

  appendHeader(name: string, value: string): IResponse {
    this.#materializeHeaders().append(name, value);
    this.#callerWrote(name.toLowerCase());
    return this;
  }

  /**
   * Sets several headers. A frozen record's validated template is copied in
   * one step when no headers exist yet. Atomic: if any entry is invalid, none
   * is set. Other records are validated in scratch Headers before copying.
   *
   * @param headers - Header names and values
   * @returns This response, for chaining
   */
  setHeaders(headers: Readonly<Record<string, string>>): IResponse {
    const template = headerTemplate(headers);
    if (template !== undefined && this.#headers === undefined && this.#responseInit === undefined) {
      // Each response gets its own copy; the template itself is never exposed.
      this.#headers = new Headers(template);
      for (const name of ['content-type', 'location'])
        if (template.has(name)) this.#callerWrote(name);
      return this;
    }
    const staged = template ?? new Headers();
    if (template === undefined) {
      for (const name of Object.keys(headers)) staged.set(name, headers[name]!);
      // Nothing set yet: the validated staging copy becomes the response's own
      // headers, so the common call allocates one Headers, as it did before.
      if (this.#headers === undefined && this.#responseInit === undefined) {
        this.#headers = staged;
        for (const name of ['content-type', 'location'])
          if (staged.has(name)) this.#callerWrote(name);
        return this;
      }
    }
    const destination = this.#materializeHeaders();
    staged.forEach((value, name) => destination.set(name, value));
    for (const name of ['content-type', 'location']) if (staged.has(name)) this.#callerWrote(name);
    return this;
  }

  /**
   * Replaces the response body with JSON, cancelling any prior stream.
   * Sets `content-type` to `application/json; charset=utf-8` unless you set one.
   */
  json<T>(body: T): HandlerResult {
    return this.#writeJson(body, true);
  }

  /**
   * Writes a JSON body without the route's response shaper.
   *
   * `respondWithError` duck-types this member on the builder (kernel-internal
   * class, not part of `IResponse`), so an error body is never shaped by the
   * route's success schema.
   *
   * @param body - The already-safe error body
   * @param status - The error status, defaulting to the current status
   * @returns The handler result
   * @since 0.14.0
   * @internal Called by `respondWithError` only.
   */
  writeUnshapedJson(body: unknown, status: number = this.#status): HandlerResult {
    const result = this.#writeJson(body, false);
    this.#status = status;
    return result;
  }

  /**
   * Removes the headers that describe the body this builder was holding, so an
   * error answer written over an earlier (or attempted) body cannot keep them.
   * A `private` cache policy is reduced to plain `private`, and the target of a
   * `redirect()` goes too.
   * Kernel-internal: not on `IResponse`; the error writers reach it duck-typed,
   * exactly as they reach {@linkcode ResponseBuilder.writeUnshapedJson}.
   *
   * @since 0.15.0
   * @internal Called by the error writers only.
   */
  dropBodyHeaders(): void {
    if (this.#headers !== undefined) {
      const held: [string, string][] = [];
      this.#headers.forEach((value, name) => held.push([name, value]));
      for (const [name, value] of held) {
        const kept = this.#keptOnError(name, value);
        if (kept === undefined) {
          if (name.toLowerCase() === 'content-type') this.#builderContentType = undefined;
          this.#headers.delete(name);
        } else if (kept !== value) {
          this.#headers.set(name, kept);
        }
      }
      return;
    }
    const init = this.#responseInit;
    if (init === undefined) return;
    for (const [name, value] of Object.entries(init.headers)) {
      // The builder writes only a content type or a location here, never a cache policy.
      if (this.#keptOnError(name, value) === undefined) {
        if (name.toLowerCase() === 'content-type') this.#builderContentType = undefined;
        this.#responseInit = undefined;
        this.#initHeaderName = undefined;
        return;
      }
    }
  }

  /**
   * Counts the current content type as the builder's own, so a later `json()`,
   * `text()` or `html()` replaces it. The error writers set theirs through
   * `header()`, which marks a type as the application's, and call this after.
   * To set a type that a later body write must keep, use `header()`: an equal
   * type set through a snapshot's live headers still counts as the framework's.
   * Kernel-internal and duck-typed, like {@linkcode ResponseBuilder.dropBodyHeaders}.
   *
   * @since 0.15.0
   * @internal Called by the error writers only.
   */
  claimContentType(): void {
    this.#builderContentType = this.#presentContentType();
  }

  /**
   * Hands this buffered answer to a separate builder, so work that is still
   * running cannot change it through `ctx.response`.
   *
   * @returns A builder holding the same status, headers and body
   * @internal Called by the kernel for a request that failed.
   */
  detach(): ResponseBuilder {
    const answer = new ResponseBuilder();
    answer.#status = this.#status;
    answer.#headers = this.#headers === undefined ? undefined : new Headers(this.#headers);
    answer.#builderContentType = this.#builderContentType;
    answer.#redirectLocation = this.#redirectLocation;
    answer.#responseInit = this.#responseInit;
    answer.#initHeaderName = this.#initHeaderName;
    answer.#body = this.#body;
    answer.#ended = this.#ended;
    return answer;
  }

  /** Shapes and serializes before replacing the existing response. */
  #writeJson(body: unknown, shape: boolean): HandlerResult {
    const shaper = shape ? this.#shapeResponse : undefined;
    const serialized = JSON.stringify(shaper === undefined ? body : shaper(this.#status, body));
    this.#replaceStream();
    this.#pendingJson = shaper === undefined ? undefined : { body, shape: shaper };
    this.#body = serialized;
    // An unshaped write is an error body: it always writes the JSON content type.
    this.#writeContentType('application/json; charset=utf-8', JSON_INIT, !shape);
    this.#ended = true;
    return HANDLER_RESULT;
  }

  /**
   * Replaces the response body with text, cancelling any prior stream.
   * Sets `content-type` to `text/plain; charset=utf-8` unless you set one.
   */
  text(body: string): HandlerResult {
    this.#replaceStream();
    this.#body = body;
    this.#writeContentType('text/plain; charset=utf-8', TEXT_INIT);
    this.#ended = true;
    return HANDLER_RESULT;
  }

  /**
   * Sends an HTML response.
   * Sets `content-type` to `text/html; charset=utf-8` unless you set one.
   *
   * @param body - The HTML document text
   * @returns The handler result
   */
  html(body: string): HandlerResult {
    this.#replaceStream();
    this.#body = body;
    this.#writeContentType('text/html; charset=utf-8', HTML_INIT);
    this.#ended = true;
    return HANDLER_RESULT;
  }

  /** Replaces the response body with bytes, cancelling any prior stream. */
  send(body?: Uint8Array): HandlerResult {
    this.#replaceStream();
    this.#body = body ?? null;
    if (body !== undefined && !this.#hasHeader('content-type')) {
      this.#setBuiltInHeader('content-type', 'application/octet-stream', BINARY_INIT);
      this.#builderContentType = 'application/octet-stream';
    }
    this.#ended = true;
    return HANDLER_RESULT;
  }

  /**
   * Replaces the response body with a redirect, cancelling any prior stream.
   * The URL is percent-encoded first (`encodeRedirectLocation`), so any string
   * whose encoded form fits in a JavaScript string is accepted and the value
   * written is always a legal header value.
   *
   * @param url - The redirect target
   * @param status - A whole number from 200 to 599, defaulting to 302
   * @returns The handler result
   * @throws {RangeError} When `status` is not a whole number from 200 to 599;
   *   the builder is left unchanged
   */
  redirect(url: string, status: number = 302): HandlerResult {
    assertStatusCode(status);
    const location = encodeRedirectLocation(url);
    this.#setBuiltInHeader('location', location, responseInit({ location }));
    this.#redirectLocation = location;
    this.#replaceStream();
    this.#status = status;
    this.#body = null;
    this.#ended = true;
    return HANDLER_RESULT;
  }

  /**
   * Sends a streaming response body.
   *
   * Accepts a web-standard {@linkcode ReadableStream} so that a handler can flush
   * bytes progressively over a long-lived connection instead of buffering a
   * whole body before send.
   *
   * Trailers, when given, replace any earlier ones; a call without them clears
   * them. Their rejection is observed here so a producer whose trailers are
   * never written (no adapter on this connection writes them) cannot raise an
   * unhandled rejection.
   *
   * @param body - A `ReadableStream` of `Uint8Array` chunks
   * @param options - Optional trailers sent after the last chunk
   * @returns The handler result
   */
  stream(body: ReadableStream<Uint8Array>, options?: StreamOptions): HandlerResult {
    this.#pendingJson = undefined;
    this.#statusCheckFailure = undefined;
    this.#body = body;
    this.#streaming = true;
    const trailers = options?.trailers;
    if (trailers !== undefined) trailers.catch(ignoreRejection);
    this.#trailers = trailers;
    this.#ended = true;
    return HANDLER_RESULT;
  }

  /**
   * Returns a snapshot of the current response state.
   *
   * @returns The discriminated snapshot (status, headers, and either a buffered
   *   body or a live stream, keyed on `streaming`)
   */
  snapshot(): ResponseSnapshot {
    if (this.#streaming) {
      return new StreamingResponseSnapshot(
        this,
        this.#status,
        this.#body as ReadableStream<Uint8Array>,
        this.#trailers,
      );
    }
    return new BufferedResponseSnapshot(
      this,
      this.#status,
      this.#body as Uint8Array | string | null,
    );
  }

  /** Whether a terminal method has been called (used to detect short-circuits). */
  get ended(): boolean {
    return this.#ended;
  }

  /**
   * Reads the streaming body without allocating a snapshot.
   * @returns The streaming body, or undefined for a buffered response
   * @since 0.11.0
   * @internal
   */
  get streamingBody(): ReadableStream<Uint8Array> | undefined {
    return this.#streaming ? (this.#body as ReadableStream<Uint8Array>) : undefined;
  }

  /**
   * Stream options that reproduce this response's trailers, for kernel code
   * that re-wraps the streaming body through {@linkcode ResponseBuilder.stream}
   * and must not drop them.
   * @returns `{ trailers }`, or `undefined` when there are none
   * @internal
   */
  get streamOptions(): StreamOptions | undefined {
    return this.#trailers === undefined ? undefined : { trailers: this.#trailers };
  }

  /**
   * The response status as currently set, defaulted to 200 — the value a
   * completed request's diagnostics record reports. Read-only by design:
   * status is set through {@linkcode ResponseBuilder.status}.
   * @since 0.8.0
   */
  get statusCode(): number {
    return this.#status;
  }

  /** Returns the native Headers object, creating it only for mutable access. */
  #materializeHeaders(): Headers {
    if (this.#headers === undefined) {
      this.#headers = new Headers(this.#responseInit?.headers);
      this.#responseInit = undefined;
      this.#initHeaderName = undefined;
    }
    return this.#headers;
  }

  /** Cancels a stream replaced by a buffered terminal call without waiting. */
  #replaceStream(): void {
    this.#pendingJson = undefined;
    this.#statusCheckFailure = undefined;
    if (this.#streaming) {
      const stream = this.#body as ReadableStream<Uint8Array>;
      try {
        void stream.cancel().catch(ignoreRejection);
      } catch {
        // A replacement must complete even when a custom stream throws.
      }
    }
    this.#streaming = false;
    this.#trailers = undefined;
  }

  /** Supplies the documented live headers view to an internal snapshot. */
  headersForSnapshot(): Headers {
    return this.#materializeHeaders();
  }

  /** Supplies the current fast-path init to an internal snapshot. */
  responseInitForSnapshot(): ResponseSnapshotInit | undefined {
    const init = this.#responseInit;
    if (init === undefined) return undefined;

    // Native HTTP servers are allowed to add derived headers (for example,
    // Content-Length) to their response initializer. Keep the shared internal
    // source immutable, but give each snapshot consumer a mutable copy.
    return { headers: { ...init.headers } };
  }

  /**
   * Adds the request's id as the finished answer leaves the kernel, unless the
   * application set that header.
   *
   * @internal
   */
  addRequestId(id: string): void {
    if (this.#headers !== undefined) {
      if (!this.#headers.has('x-request-id')) this.#headers.set('x-request-id', id);
      return;
    }
    // Still the plain init a native server takes without a `Headers` object.
    this.#responseInit = { headers: { ...this.#responseInit?.headers, 'x-request-id': id } };
    this.#initHeaderName = undefined;
  }

  /** The content type currently held, without materializing native Headers. */
  #presentContentType(): string | undefined {
    if (this.#headers !== undefined) return this.#headers.get('content-type') ?? undefined;
    return this.#responseInit?.headers['content-type'];
  }

  /**
   * Writes a content type unless an application set one. A present value equal
   * to the framework's own, written here or claimed, is replaced; `force` always
   * writes. A write records the value as the builder's own.
   */
  #writeContentType(value: string, init: TerminalResponseInit, force = false): void {
    const present = this.#presentContentType();
    if (!force && present !== undefined && present !== this.#builderContentType) return;
    this.#setBuiltInHeader('content-type', value, init);
    this.#builderContentType = value;
  }

  /** Records that the application wrote a header, so it no longer counts as the framework's own. */
  #callerWrote(name: string): void {
    if (name === 'content-type') this.#builderContentType = undefined;
    else if (name === 'location') this.#redirectLocation = undefined;
  }

  /** The value a header keeps on an error answer; the target `redirect()` wrote is dropped. */
  #keptOnError(name: string, value: string): string | undefined {
    if (name.toLowerCase() === 'location' && value === this.#redirectLocation) return undefined;
    return keptOnError(name, value);
  }

  /** Writes one built-in header without materializing native Headers where possible. */
  #setBuiltInHeader(name: string, value: string, init: TerminalResponseInit): void {
    if (this.#headers !== undefined) {
      this.#headers.set(name, value);
      return;
    }
    if (this.#responseInit === undefined || this.#initHeaderName === name) {
      this.#responseInit = init;
      this.#initHeaderName = name;
      return;
    }
    this.#materializeHeaders().set(name, value);
  }

  /** Returns whether the current response already holds a named header. */
  #hasHeader(name: string): boolean {
    return this.#headers?.has(name) ?? this.#initHeaderName === name;
  }
}

/** Snapshot object for buffered responses, with prototype-backed accessors. */
class BufferedResponseSnapshot implements Extract<ResponseSnapshot, { readonly streaming: false }> {
  readonly streaming = false;
  readonly #response: ResponseBuilder;
  readonly status: number;
  readonly body: Uint8Array | string | null;

  constructor(response: ResponseBuilder, status: number, body: Uint8Array | string | null) {
    this.#response = response;
    this.status = status;
    this.body = body;
  }

  get responseInit(): ResponseSnapshotInit | undefined {
    return this.#response.responseInitForSnapshot();
  }

  get headers(): Headers {
    return this.#response.headersForSnapshot();
  }
}

/** Snapshot object for streaming responses, with prototype-backed accessors. */
class StreamingResponseSnapshot implements Extract<ResponseSnapshot, { readonly streaming: true }> {
  readonly streaming = true;
  readonly #response: ResponseBuilder;
  readonly status: number;
  readonly body: ReadableStream<Uint8Array>;
  // `declare`: the key must be ABSENT, not `undefined`, when there are no
  // trailers, so a class field initializer must not be emitted for it.
  declare readonly trailers?: Promise<Headers>;

  constructor(
    response: ResponseBuilder,
    status: number,
    body: ReadableStream<Uint8Array>,
    trailers: Promise<Headers> | undefined,
  ) {
    this.#response = response;
    this.status = status;
    this.body = body;
    if (trailers !== undefined) (this as { trailers?: Promise<Headers> }).trailers = trailers;
  }

  get responseInit(): ResponseSnapshotInit | undefined {
    return this.#response.responseInitForSnapshot();
  }

  get headers(): Headers {
    return this.#response.headersForSnapshot();
  }
}

/** Internal shared source for a terminal response's fast-path header init. */
type TerminalResponseInit = {
  readonly headers: Readonly<Record<string, string>>;
};

/** Freezes a terminal response's internal header source before it is copied to a snapshot. */
function responseInit(headers: Record<string, string>): TerminalResponseInit {
  return Object.freeze({ headers: Object.freeze(headers) });
}
