/**
 * Per-shape coercion of an {@linkcode InjectRequest} body (M95c §3.9).
 *
 * `inject()` used to JSON-stringify every non-string body, so a
 * `Uint8Array` arrived as `{"0":97,…}` and an `ArrayBuffer`, a `Blob` and a
 * `URLSearchParams` each arrived as the two bytes `{}` — destroying the input
 * while reporting status 200. The coercion is now explicit per shape, and any
 * shape OUTSIDE the union is refused by name rather than silently stringified,
 * because `InjectRequest.body` is reachable from JavaScript and from an
 * `unknown`-typed caller, where the type alone would not hold.
 *
 * Internal to the kernel — deliberately NOT exported from the barrel. The
 * union itself has ONE home, the published `InjectRequest.body`; this module
 * derives its alias from it so the two cannot drift.
 *
 * @module
 */
import type { FormBody, HttpMethod, IPrincipal, IRequest, ITenant } from '@setu-ts/common';
import {
  installRequestIdentityGuard,
  parseFormBody,
  parseJsonBody,
  RequestBodyTooLargeError,
} from '@setu-ts/common';
import { bodyTakenError, boundedBodyStream } from '@setu-ts/common/body-stream';
import { lowerBound, ROUTE_LIMIT_NAME } from './body-bound.ts';

import type { InjectRequest } from './application.ts';

/**
 * The body shapes {@linkcode InjectRequest} carries — derived from the
 * published interface, which owns the literal union.
 *
 * @since 0.7.0
 */
export type InjectBody = NonNullable<InjectRequest['body']>;

/** What {@linkcode coerceInjectBody} resolves with. */
export interface CoercedInjectBody {
  /** The body's bytes; `undefined` when the caller sent no body. */
  readonly bytes: Uint8Array | undefined;
  /**
   * The content type to default to when the caller supplied none:
   * `application/x-www-form-urlencoded` for a `URLSearchParams`,
   * `text/plain;charset=UTF-8` for a string, `application/json` for a plain
   * object, a `Blob`'s own `type`
   * when that string is non-empty (matching the platform, whose
   * `new Request(url, { body: blob })` sets the header from it and omits it
   * when the blob has none), and NONE for a `Uint8Array` or an `ArrayBuffer`
   * — those bytes carry no declared type, and guessing would make the form
   * parse refuse them.
   */
  readonly defaultContentType: string | undefined;
}

/**
 * Coerces an injected body to the bytes the synthetic request carries.
 *
 * Bytes pass through with their exact contents — copied, never aliased to the
 * caller's `Uint8Array` or `ArrayBuffer`, since `bytes()` hands the result
 * straight to the handler — a `Blob` is awaited to bytes, a `URLSearchParams`
 * is serialised with its own `toString()`, and only a plain object reaches
 * `JSON.stringify`. An array, a `Date`, a class instance or any other shape
 * rejects with a `TypeError` naming the received type.
 *
 * @param body - The caller-supplied body, if any
 * @returns The coerced bytes and the content-type default for the shape
 * @throws {TypeError} When the body is outside the {@linkcode InjectBody} union
 * @since 0.7.0
 */
export async function coerceInjectBody(body: InjectBody | undefined): Promise<CoercedInjectBody> {
  if (body === undefined) {
    return { bytes: undefined, defaultContentType: undefined };
  }
  if (typeof body === 'string') {
    // As the platform sends it: text is not JSON unless the caller says so.
    return {
      bytes: new TextEncoder().encode(body),
      defaultContentType: 'text/plain;charset=UTF-8',
    };
  }
  if (body instanceof URLSearchParams) {
    return {
      bytes: new TextEncoder().encode(body.toString()),
      defaultContentType: 'application/x-www-form-urlencoded',
    };
  }
  if (body instanceof Uint8Array) {
    // A COPY, not the caller's array. `bytes()` hands this straight to the
    // handler, so aliasing would let a handler that mutates the body it read
    // corrupt the fixture the test passed in — and a fixture reused across two
    // injected requests would carry the first request's mutation into the
    // second. `new Uint8Array(body)` always copies into a plain ArrayBuffer,
    // which `BodyInit` requires; `slice()` on a Node `Buffer` shares its memory.
    return { bytes: new Uint8Array(body), defaultContentType: undefined };
  }
  if (body instanceof ArrayBuffer) {
    // `new Uint8Array(buffer)` is a VIEW over the caller's buffer, not a copy —
    // same aliasing hazard as above, one indirection further out.
    return { bytes: new Uint8Array(body.slice(0)), defaultContentType: undefined };
  }
  if (body instanceof Blob) {
    // A Blob DECLARES its type in `.type`, so it contributes that as the
    // content-type default — exactly what the platform does for
    // `new Request(url, { body: blob })`, header omitted when the type is
    // empty. The bare byte shapes stay default-free: bytes alone say nothing
    // about their encoding, which is why an injected multipart Blob used to
    // answer 500 (`UnsupportedFormEncodingError`) where the same Blob through
    // `fetch()` answered 200.
    return {
      bytes: new Uint8Array(await body.arrayBuffer()),
      defaultContentType: body.type.length > 0 ? body.type : undefined,
    };
  }
  if (typeof body === 'object' && body !== null && isPlainObject(body)) {
    return {
      bytes: new TextEncoder().encode(JSON.stringify(body)),
      defaultContentType: 'application/json',
    };
  }
  throw new TypeError(refusalMessage(body));
}

/** A plain object: `Object.prototype` (or `null`) is its prototype. */
function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Names the received value in the refusal, so the caller sees what was wrong. */
function refusalMessage(value: unknown): string {
  const received =
    value === null
      ? 'null'
      : typeof value === 'object'
        ? ((Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null)?.constructor
            ?.name ?? 'object')
        : typeof value;
  return (
    `inject() body must be a string, Uint8Array, ArrayBuffer, Blob, URLSearchParams, or a ` +
    `plain object; received ${received}. The previous behaviour silently JSON-stringified ` +
    `every other shape, which destroyed the value — pass bytes for a binary or multipart ` +
    `body, or a plain object for JSON.`
  );
}

/**
 * The {@linkcode IRequest} an `inject()` call dispatches. A class rather than
 * an object literal so the identity guard sits on its prototype, as on the
 * runtime's served request: an injected request and a served one guard
 * `user`, `tenant` and `locale` the same way.
 *
 * @since 0.11.0
 * @internal
 */
export class InjectedRequest implements IRequest {
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers: Headers;
  // `declare`: absent, not `undefined`, when the caller supplied none — the
  // shape the object literal this replaced had.
  declare readonly ip?: string;
  declare readonly raw?: Request;
  /** Injected request cancellation signal, when supplied by the caller. */
  declare readonly signal?: AbortSignal;
  // `declare`, never class fields: an own property would shadow the guard.
  declare user?: IPrincipal;
  declare tenant?: ITenant;
  declare locale?: string;
  readonly #bodyBytes: Uint8Array | undefined;
  readonly #maxBodyBytes: number | undefined;
  // The form read is memoized like `json()`'s: the in-flight promise is
  // cached (a rejection with it), so two middleware reading the same
  // injected body trigger one parse, and a body that is not a form keeps
  // rejecting identically on a retry.
  #form: Promise<FormBody> | undefined;
  // The first buffered read, kept as a served request keeps the body it read.
  #taken: Promise<Uint8Array | undefined> | undefined;
  // A stream takes the body, as it does on a served request.
  #streamed = false;
  // The body limit as a served request keeps it: the first assignment replaces the
  // adapter's bound with the route's, a later one can only lower it.
  #routeLimit: number | undefined;
  #effective: number | undefined;
  #assigned = false;

  /**
   * @param method - The request method
   * @param url - The absolute request URL
   * @param headers - The request headers (already the inject's own copy)
   * @param bodyBytes - The coerced body, or `undefined` when none was sent
   * @param ip - The caller-supplied client address, if any
   * @param raw - The web `Request` the handler may inspect, if it could be built
   * @param signal - The request cancellation signal, when supplied
   * @param maxBodyBytes - The bound the HTTP adapter puts on a served body
   */
  constructor(
    method: HttpMethod,
    url: string,
    headers: Headers,
    bodyBytes: Uint8Array | undefined,
    ip: string | undefined,
    raw: Request | undefined,
    signal?: AbortSignal,
    maxBodyBytes?: number,
  ) {
    // Guarded on the prototype like the runtime's served request, so an
    // injected and a served request guard identity the same way. Installed by
    // the first construction (idempotent after that), not at import.
    installRequestIdentityGuard(InjectedRequest.prototype);
    this.method = method;
    this.url = url;
    this.headers = headers;
    this.#bodyBytes = bodyBytes;
    this.#maxBodyBytes = maxBodyBytes;
    this.#effective = maxBodyBytes;
    if (ip !== undefined) (this as { ip?: string }).ip = ip;
    if (raw !== undefined) (this as { raw?: Request }).raw = raw;
    if (signal !== undefined) (this as { signal?: AbortSignal }).signal = signal;
  }

  get path(): string {
    return new URL(this.url).pathname;
  }

  /** The matched route's body limit, or `undefined` when none was assigned. */
  get routeMaxBodyBytes(): number | undefined {
    return this.#routeLimit;
  }

  /**
   * Records the route's body limit. The first assignment replaces the adapter's
   * bound; a later one can only lower it, so a version change mid-request never
   * widens what the body may be.
   */
  set routeMaxBodyBytes(value: number | undefined) {
    const incoming = value ?? this.#maxBodyBytes;
    this.#effective = this.#assigned ? lowerBound(this.#effective, incoming) : incoming;
    this.#assigned = true;
    this.#routeLimit = value;
  }

  json<T>(): Promise<T> {
    // The shared parse (X37-1): a malformed body rejects with the
    // `400`-branded MalformedRequestBodyError, so `inject()` observes the
    // same failure the served path produces. The empty-body arm keeps its
    // `{}` default — an in-process inject that sent no body is not a
    // malformed body.
    return this.#take().then(
      (bodyBytes) =>
        parseJsonBody(bodyBytes === undefined ? '{}' : new TextDecoder().decode(bodyBytes)) as T,
    );
  }

  text(): Promise<string> {
    return this.#take().then((bodyBytes) =>
      bodyBytes === undefined ? '' : new TextDecoder().decode(bodyBytes),
    );
  }

  bytes(): Promise<Uint8Array> {
    return this.#take().then((bodyBytes) => bodyBytes ?? new Uint8Array(0));
  }

  /**
   * The body as a stream (see `IRequest.bodyStream`), bounded by `maxBytes`, else
   * by the route's limit, else by the adapter's.
   */
  bodyStream(options?: { readonly maxBytes?: number }): ReadableStream<Uint8Array> {
    if (this.#streamed) throw bodyTakenError();
    const bound =
      options?.maxBytes !== undefined
        ? { maxBytes: options.maxBytes, limitName: 'maxBytes' }
        : this.#effective === undefined
          ? {}
          : { maxBytes: this.#effective, ...this.#namedLimit() };
    // After a buffered read the stream has that read's outcome, a refusal included.
    const source = (this.#taken ?? Promise.resolve(this.#bodyBytes)).then(
      (bytes) => bytes ?? new Uint8Array(0),
    );
    // The stream reports the refusal when it is read; on a stream nobody reads it
    // would be an unhandled rejection.
    source.catch(() => {});
    const stream = boundedBodyStream(source, bound);
    this.#streamed = this.#taken === undefined;
    return stream;
  }

  /** The body for a buffered read, refused once a stream has taken it or past the adapter's bound. */
  #take(): Promise<Uint8Array | undefined> {
    if (this.#streamed) return Promise.reject(bodyTakenError());
    this.#taken ??= this.#checked();
    return this.#taken;
  }

  /** Names the route as the source of the bound, when it is not the adapter's own. */
  #namedLimit(): { readonly limitName?: string } {
    return this.#effective === this.#maxBodyBytes ? {} : { limitName: ROUTE_LIMIT_NAME };
  }

  /** The body under the bound in force at the first read, as when a socket is read. */
  #checked(): Promise<Uint8Array | undefined> {
    const bound = this.#effective;
    if (bound !== undefined && (this.#bodyBytes?.byteLength ?? 0) > bound) {
      return Promise.reject(new RequestBodyTooLargeError(bound, this.#namedLimit().limitName));
    }
    return Promise.resolve(this.#bodyBytes);
  }

  formData(): Promise<FormBody> {
    // The shared parse (M94b): a non-form content-type rejects with the
    // `415`-branded UnsupportedFormEncodingError, so an injected request
    // observes what a served request observes. A `Uint8Array` or an
    // `ArrayBuffer` sets NO default content type (M95c §3.9), so an
    // injected multipart in those shapes must supply its own — exactly
    // what a served request requires. A `Blob` supplies it from `.type`
    // (M99c), as the platform does.
    this.#form ??= this.bytes().then((bodyBytes) =>
      parseFormBody(bodyBytes, this.headers.get('content-type')),
    );
    return this.#form;
  }
}
