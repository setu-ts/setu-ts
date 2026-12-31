import type {
  FormBody,
  HandlerResult,
  IRequest,
  IRequestContext,
  IResponse,
  IRuntimeServices,
  IServiceRegistry,
  ResponseSnapshot,
  StreamOptions,
  TimerHandle,
} from '@setu-ts/common';
import type { HttpMethod } from '@setu-ts/common';
import type { IPrincipal } from '@setu-ts/common';
import type { ITenant } from '@setu-ts/common';
import {
  cacheControlDirectives,
  encodeRedirectLocation,
  installRequestIdentityGuard,
  parseFormBody,
  parseJsonBody,
  sealRequestIdentity,
} from '@setu-ts/common';

import { bodyTakenError, boundedBodyStream } from '@setu-ts/common/body-stream';
import { MockServiceRegistry } from './mock-registry.ts';

/** The headers an error answer drops; `mock-response-parity.test.ts` holds it to the kernel's set. */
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

/** What an error answer keeps of a header (lowercase name); `undefined` removes it. */
function keptOnError(name: string, value: string): string | undefined {
  if (!name.endsWith('cache-control')) return BODY_HEADER_NAMES.has(name) ? undefined : value;
  const directives = cacheControlDirectives(value);
  if (directives?.includes('no-store')) return value;
  return directives?.includes('private') ? 'private' : undefined;
}

// ---------------------------------------------------------------------------
// Internal default fake runtime (monotonic, never wall-clock time)
// ---------------------------------------------------------------------------

/** Opaque handle returned by the inert default timers. */
const INERT_TIMER_HANDLE: TimerHandle = Symbol('inert-timer');

/**
 * Default fake runtime used by {@linkcode createTestContext} when no
 * `options.runtime` is provided.
 *
 * Provides monotonic defaults (`hrtime: () => 0`) so that duration
 * calculations are never contaminated by wall-clock epoch values
 * (the system clock). Tests that need a controllable clock inject their own
 * `IRuntimeServices` (the established per-package fake-runtime.ts pattern).
 *
 * @internal NOT exported — see decision 3.9
 */
const DEFAULT_TEST_RUNTIME: IRuntimeServices = {
  platform: (): 'node' | 'deno' | 'bun' | 'cloudflare-workers' => 'deno',
  version: () => '0.0.0',
  hostname: () => 'localhost',
  uuid: () => 'test-ctx',
  // Honors the length contract: `randomBytes(n)` returns exactly n bytes
  // (deterministic zeros — a fake must not shorten what it hands back, or
  // code under test that derives a token/IV from it silently gets nothing).
  randomBytes: (length: number): Uint8Array => new Uint8Array(length),
  // An empty SubtleCrypto stand-in rather than `null`: a missing method reads
  // as `undefined` (checkable) instead of throwing on property access.
  subtle: {} as SubtleCrypto,
  now: () => 0,
  hrtime: () => 0,
  // Inert no-op timers. A default fixture must never arm a REAL timer: the
  // callback would fire after the test that created it has finished, leaking
  // an op past the test boundary and polluting whatever runs next.
  setTimeout: (): TimerHandle => INERT_TIMER_HANDLE,
  clearTimeout: (): void => {},
  setInterval: (): TimerHandle => INERT_TIMER_HANDLE,
  clearInterval: (): void => {},
  // A plain object, not a Map: the contract is
  // `Readonly<Record<string, string | undefined>>`, and a Map answers
  // `env['KEY']` with undefined and `Object.keys(env)` with [] no matter what
  // it holds — a double that cannot behave like the thing it stands in for.
  env: {},
  exit: (): never => {
    throw new Error('exit called in test environment');
  },
};

/**
 * Returns the internal default test runtime for direct accessor verification.
 * Exported solely for unit-test coverage of DEFAULT_TEST_RUNTIME's remaining
 * accessors (platform, version, hostname, now, randomBytes, setTimeout,
 * setInterval, exit), and by `test/fixtures/fake-runtime.ts`, which stands this
 * default up as the `runtime` capability a kernel app needs at `start()` rather
 * than declaring another hand-written copy — the copies drift, and this one
 * carries three corrections (length-honouring `randomBytes`, a non-`null`
 * `subtle`, inert timers) that the drifted ones lack. NOT part of the public
 * API.
 * @internal
 */
export function _getDefaults(): typeof DEFAULT_TEST_RUNTIME {
  return DEFAULT_TEST_RUNTIME;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * Options for {@linkcode createTestContext}.
 *
 * @since 0.1.0
 */
export interface TestContextOptions {
  /** Partial `IRequest` overrides (method, url, headers, etc.). */
  request?: Partial<IRequest>;
  /** Body backing `json()`/`text()`/`bytes()` on the mock request. */
  body?: unknown;
  /** Runtime services — when absent, the internal default is used. */
  runtime?: IRuntimeServices;
  /**
   * Service registry — defaults to `new MockServiceRegistry()`.
   *
   * Typed as the `IServiceRegistry` interface (not the concrete
   * `MockServiceRegistry`) so a test may pass any implementation — a custom
   * fake, or a real kernel registry taken from a started app — matching
   * `IRequestContext.services`.
   */
  services?: IServiceRegistry;
  /** Response builder — defaults to `new MockResponse()`. */
  response?: IResponse;
  /** Path parameters — defaults to `{}`. */
  params?: Record<string, string>;
  /** Query string parameters — defaults to parse from the request URL's search params. */
  query?: Record<string, string>;
  /** Request-scoped state — defaults to `new Map()`. */
  state?: Map<string, unknown>;
  /**
   * Abort signal for `ctx.signal`. Precedence is
   * `options.request.signal` > `options.signal` > a live, never-aborting
   * `AbortController().signal` — `request.signal` wins because that is the
   * kernel's own rule (`request.signal ?? NEVER_ABORT_CONTROLLER.signal`).
   */
  signal?: AbortSignal;
  /**
   * Direct `startTime` override — highest precedence:
   * `options.startTime ?? options.runtime?.hrtime() ?? 0`.
   * Must be a monotonic reading, never wall-clock time.
   */
  startTime?: number;
}

// ---------------------------------------------------------------------------
// MockRequest — internal IRequest double
// ---------------------------------------------------------------------------

/**
 * Internal mock `IRequest` used by {@linkcode createTestContext}.
 * Body readers are backed by the `body` field in `TestContextOptions`.
 */
class MockRequest implements IRequest {
  readonly method: HttpMethod;
  readonly url: string;
  readonly path: string;
  readonly headers: Headers;
  readonly ip?: string;
  // `declare`, not class fields: an initialized field would be an own
  // property shadowing the identity guard installed on this prototype.
  declare user?: IPrincipal;
  declare tenant?: ITenant;
  declare locale?: string;
  readonly signal?: AbortSignal;
  /**
   * The body reduced ONCE to its wire form, so `json()`, `text()` and
   * `bytes()` can never disagree about what the request carries.
   *
   * Mirrors the kernel's own synthetic inject request, which stringifies a
   * non-string body and serves all three readers off that one string
   * (`application.ts:376-410`). Deriving each reader from the raw value
   * independently is what let an object body answer `json()` correctly while
   * `text()` returned `''` and `bytes()` returned 0 bytes.
   */
  readonly #bodyText: string;
  /** Retained so `bytes()` returns the caller's exact buffer, not a re-encode. */
  readonly #bodyBytes: Uint8Array | undefined;
  /** The memoized form read — the in-flight promise, never the resolved value. */
  #form: Promise<FormBody> | undefined;
  // A stream takes the body, as it does on a served request.
  #read = false;
  #streamed = false;

  constructor(options: {
    method: string;
    url: string;
    path?: string;
    headers?: Headers;
    body?: unknown;
    signal?: AbortSignal;
    ip?: string;
    user?: IPrincipal;
    tenant?: ITenant;
    locale?: string;
  }) {
    // Guarded on the prototype like the runtime's served request, so a test
    // context's request behaves as a served one: one write per identity field,
    // inherited accessors rather than own properties. First, before the seeded
    // values below are written through the guard.
    installRequestIdentityGuard(MockRequest.prototype);
    this.method = options.method as HttpMethod;
    this.url = options.url;
    this.path = options.path ?? new URL(options.url).pathname;
    this.headers = options.headers ?? new Headers();
    this.#bodyBytes = options.body instanceof Uint8Array ? options.body : undefined;
    this.#bodyText = MockRequest.#toBodyText(options.body);
    if (options.signal !== undefined) {
      this.signal = options.signal;
    }
    if (options.ip !== undefined) {
      this.ip = options.ip;
    }
    if (options.user !== undefined) {
      this.user = options.user;
    }
    if (options.tenant !== undefined) {
      this.tenant = options.tenant;
    }
    if (options.locale !== undefined) {
      this.locale = options.locale;
    }
  }

  /**
   * Reduces any supported body value to the single wire string all three
   * readers serve from.
   */
  static #toBodyText(body: unknown): string {
    if (body === undefined || body === null) {
      return '';
    }
    if (typeof body === 'string') {
      return body;
    }
    if (body instanceof Uint8Array) {
      return new TextDecoder().decode(body);
    }
    // Objects, arrays, numbers, booleans — same treatment the kernel's
    // inject() gives a non-string body.
    return JSON.stringify(body);
  }

  /**
   * Reads and parses the body as JSON through the shared `parseJsonBody`
   * (X37-1), so the double rejects with the same `400`-branded
   * `MalformedRequestBodyError` the served path and `inject()` reject with —
   * a test double that matched the real producers in success but not in
   * failure would let a suite prove the opposite of production. An empty
   * body keeps parsing as `{}`, exactly as before.
   */
  json<T = unknown>(): Promise<T> {
    return this.text().then((text) => parseJsonBody(text === '' ? '{}' : text) as T);
  }

  text(): Promise<string> {
    return this.#take().then(() => this.#bodyText);
  }

  bytes(): Promise<Uint8Array> {
    return this.#take().then(() => this.#wireBytes());
  }

  /** The body as a stream (see `IRequest.bodyStream`); no bound without `maxBytes`. */
  bodyStream(options?: { readonly maxBytes?: number }): ReadableStream<Uint8Array> {
    if (this.#streamed) throw bodyTakenError();
    const stream = boundedBodyStream(
      Promise.resolve(this.#wireBytes()),
      options?.maxBytes === undefined ? {} : { maxBytes: options.maxBytes, limitName: 'maxBytes' },
    );
    this.#streamed = !this.#read;
    return stream;
  }

  /** The body as the bytes a client would have sent. */
  #wireBytes(): Uint8Array {
    return this.#bodyBytes ?? new TextEncoder().encode(this.#bodyText);
  }

  /** Marks a buffered read, refused once a stream has taken the body. */
  #take(): Promise<void> {
    if (this.#streamed) return Promise.reject(bodyTakenError());
    this.#read = true;
    return Promise.resolve();
  }

  /**
   * Reads the body as a form through the shared `parseFormBody`, memoized
   * like the real producers (M94b): the in-flight promise is cached, so two
   * readers observe one parse, and a rejection is cached with it.
   *
   * A non-form content-type rejects with the same `415`-branded
   * `UnsupportedFormEncodingError` the served path rejects with — a double
   * that succeeded where production throws would let a suite prove the
   * opposite of the framework's contract.
   */
  formData(): Promise<FormBody> {
    return (this.#form ??= this.bytes().then((body) =>
      parseFormBody(body, this.headers.get('content-type')),
    ));
  }
}

// ---------------------------------------------------------------------------
// MockResponse — internal IResponse double
// ---------------------------------------------------------------------------

/** Refuses the statuses the kernel's builder refuses. */
function assertStatusCode(code: number): void {
  if (!Number.isInteger(code) || code < 200 || code > 599) {
    throw new RangeError(
      `response.status(): the status must be a whole number from 200 to 599; received ${code}.`,
    );
  }
}

/**
 * In-memory `IResponse` double with `snapshot()` and `ended` getter.
 *
 * Implements the full `IResponse` surface so that middleware tests can
 * inspect `snapshot()` (status, headers, body) and assert short-circuit
 * behavior via the `ended` getter. Chaining methods (`status`, `header`,
 * `appendHeader`) return `this`; terminal methods set `#ended = true` and
 * return a `HandlerResult` brand.
 *
 * @since 0.1.0
 */
export class MockResponse implements IResponse {
  #status = 200;
  #headers = new Headers();
  /** The content type a terminal method wrote or an error writer claimed; it may be replaced. */
  #ownContentType: string | undefined;
  /** The target the last `redirect()` wrote; an error answer does not keep it. */
  #redirectLocation: string | undefined;
  #body: Uint8Array | string | null = null;
  #streaming = false;
  #streamBody: ReadableStream<Uint8Array> | null = null;
  #trailers: Promise<Headers> | undefined;
  #ended = false;

  get ended(): boolean {
    return this.#ended;
  }

  status(code: number): IResponse {
    assertStatusCode(code);
    this.#status = code;
    return this;
  }

  header(name: string, value: string): IResponse {
    this.#headers.set(name, value);
    if (name.toLowerCase() === 'content-type') this.#ownContentType = undefined;
    if (name.toLowerCase() === 'location') this.#redirectLocation = undefined;
    return this;
  }

  appendHeader(name: string, value: string): IResponse {
    this.#headers.append(name, value);
    if (name.toLowerCase() === 'content-type') this.#ownContentType = undefined;
    if (name.toLowerCase() === 'location') this.#redirectLocation = undefined;
    return this;
  }

  /**
   * Sets several headers, one {@linkcode MockResponse.header} call per entry.
   *
   * @param headers - Header names and values
   * @returns This response, for chaining
   */
  setHeaders(headers: Readonly<Record<string, string>>): IResponse {
    for (const name of Object.keys(headers)) {
      this.header(name, headers[name]!);
    }
    return this;
  }

  /** Replaces the response body with JSON, cancelling any prior stream. */
  json<T>(_body: T): HandlerResult {
    this.#replaceStream();
    this.#body = JSON.stringify(_body);
    this.#writeContentType('application/json; charset=utf-8');
    this.#ended = true;
    return { __handlerResult: true };
  }

  /** Replaces the response body with text, cancelling any prior stream. */
  text(_body: string): HandlerResult {
    this.#replaceStream();
    this.#body = _body;
    this.#writeContentType('text/plain; charset=utf-8');
    this.#ended = true;
    return { __handlerResult: true };
  }

  /**
   * Terminal HTML response — mirrors the kernel builder's `html()`, so a test
   * asserting on the double cannot pass where the real builder would fail.
   *
   * @param _body - The HTML document text
   * @returns The handler result brand
   */
  html(_body: string): HandlerResult {
    this.#replaceStream();
    this.#body = _body;
    this.#writeContentType('text/html; charset=utf-8');
    this.#ended = true;
    return { __handlerResult: true };
  }

  /** Replaces the response body with bytes, cancelling any prior stream. */
  send(_body?: Uint8Array): HandlerResult {
    this.#replaceStream();
    this.#body = _body ?? null;
    if (_body !== undefined && !this.#headers.has('content-type')) {
      this.#writeContentType('application/octet-stream');
    }
    this.#ended = true;
    return { __handlerResult: true };
  }

  /** Replaces the response body with a redirect, cancelling any prior stream. */
  redirect(url: string, _status?: number): HandlerResult {
    const location = encodeRedirectLocation(url);
    const status = _status ?? 302;
    assertStatusCode(status);
    this.#replaceStream();
    this.#status = status;
    this.header('Location', location);
    this.#redirectLocation = location;
    this.#body = null;
    this.#ended = true;
    return { __handlerResult: true };
  }

  stream(body: ReadableStream<Uint8Array>, options?: StreamOptions): HandlerResult {
    this.#streaming = true;
    this.#streamBody = body;
    // Recorded as given and observed, as the kernel's builder does, so a test
    // can assert the trailers a middleware or handler attached.
    const trailers = options?.trailers;
    if (trailers !== undefined) trailers.catch(() => undefined);
    this.#trailers = trailers;
    this.#ended = true;
    return { __handlerResult: true };
  }

  snapshot(): ResponseSnapshot {
    if (this.#streaming && this.#streamBody !== null) {
      return {
        streaming: true,
        status: this.#status,
        headers: this.#headers,
        body: this.#streamBody,
        ...(this.#trailers !== undefined ? { trailers: this.#trailers } : {}),
      };
    }
    return {
      streaming: false,
      status: this.#status,
      headers: this.#headers,
      body: this.#body,
    };
  }

  /**
   * Writes an error body, as the kernel's builder does: its JSON content type
   * replaces any other.
   *
   * @internal Called by `writeUnshapedJson` in `@setu-ts/common`.
   */
  writeUnshapedJson(body: unknown, status: number = this.#status): HandlerResult {
    this.#headers.delete('content-type');
    const result = this.json(body);
    this.#status = status;
    return result;
  }

  /**
   * Removes the headers that describe the body an error answer replaces, as
   * the kernel's builder does.
   *
   * @internal Called by the error writers only.
   */
  dropBodyHeaders(): void {
    for (const [name, value] of [...this.#headers]) {
      const redirected = name === 'location' && value === this.#redirectLocation;
      const kept = redirected ? undefined : keptOnError(name, value);
      if (kept === undefined) this.#headers.delete(name);
      else if (kept !== value) this.#headers.set(name, kept);
    }
    if (!this.#headers.has('content-type')) this.#ownContentType = undefined;
  }

  /**
   * Counts the current content type as written by a terminal method, as the
   * kernel's builder does.
   *
   * @internal Called by the error writers only.
   */
  claimContentType(): void {
    this.#ownContentType = this.#headers.get('content-type') ?? undefined;
  }

  /** Writes a content type unless the test set another, as the kernel's builder does. */
  #writeContentType(value: string): void {
    const present = this.#headers.get('content-type');
    if (present !== null && present !== this.#ownContentType) return;
    this.#headers.set('content-type', value);
    this.#ownContentType = value;
  }

  /** Cancels a stream replaced by a buffered terminal call without waiting. */
  #replaceStream(): void {
    if (this.#streaming && this.#streamBody !== null) {
      try {
        void this.#streamBody.cancel().catch(() => undefined);
      } catch {
        // A replacement must complete even when a custom stream throws.
      }
    }
    this.#streaming = false;
    this.#streamBody = null;
    this.#trailers = undefined;
  }
}

// ---------------------------------------------------------------------------
// createTestContext
// ---------------------------------------------------------------------------

/**
 * Builds a contract-faithful `IRequestContext` for unit-testing middleware
 * and handlers in isolation (no started app needed).
 *
 * Replicates the kernel's internal `createRequestContext` construction:
 * `id` from `runtime.uuid()`, `startTime` from `runtime.hrtime()` (monotonic),
 * `signal` from a never-aborting `AbortController`. All fields are
 * overridable via `options`.
 *
 * @example
 * ```typescript
 * import { createTestContext } from '@setu-ts/testing';
 *
 * const ctx = createTestContext();
 * expect(ctx.id).toBe('test-ctx');
 * expect(ctx.startTime).toBe(0); // monotonic, never wall-clock time
 * expect(ctx.signal).toBeInstanceOf(AbortSignal);
 * ```
 *
 * @param options - Context options
 * @returns A test `IRequestContext`
 * @since 0.1.0
 */
export function createTestContext(options?: TestContextOptions): IRequestContext {
  const runtime = options?.runtime ?? DEFAULT_TEST_RUNTIME;

  // Build the mock request first so we can derive signal from request.signal
  const reqOptions = options?.request ?? {};
  const method = reqOptions.method ?? 'GET';
  const url = reqOptions.url ?? 'http://localhost/';
  const resolvedPath = reqOptions.path ?? new URL(url).pathname;
  const headers = reqOptions.headers ?? new Headers();
  const mockRequest = new MockRequest({
    method,
    url,
    path: resolvedPath,
    headers,
    body: options?.body,
    ...(reqOptions.signal !== undefined ? { signal: reqOptions.signal } : {}),
    ...(reqOptions.ip !== undefined ? { ip: reqOptions.ip } : {}),
    ...(reqOptions.user !== undefined ? { user: reqOptions.user } : {}),
    ...(reqOptions.tenant !== undefined ? { tenant: reqOptions.tenant } : {}),
    ...(reqOptions.locale !== undefined ? { locale: reqOptions.locale } : {}),
  });
  sealRequestIdentity(mockRequest);

  // Signal precedence: options.request.signal (propagated via mockRequest) >
  // options.signal (top-level override) > live never-aborting AbortController.
  // Matches the kernel's: request.signal ?? NEVER_ABORT_CONTROLLER.signal
  const signal = reqOptions.signal ?? options?.signal ?? new AbortController().signal;

  // Parse query from URL when not provided
  let query = options?.query;
  const search = query === undefined ? new URL(url).searchParams : new URLSearchParams(query);
  query ??= Object.fromEntries(search.entries());

  const state = options?.state ?? new Map();
  const services = options?.services ?? new MockServiceRegistry();
  const response = options?.response ?? new MockResponse();

  // startTime precedence: direct override > runtime.hrtime() > default 0
  const startTime = options?.startTime ?? runtime.hrtime();

  return {
    id: runtime.uuid(),
    request: mockRequest,
    response,
    services,
    params: options?.params ?? {},
    query,
    queries: (name) => search.getAll(name),
    state,
    startTime,
    signal,
  };
}
