/**
 * HTTP client contracts for the SDK runtime.
 *
 * Defines the public interfaces, types, and re-exports that consumers use to
 * configure and interact with the HTTP client.
 *
 * @module
 */

// Re-export resilience policy types from common so consumers don't need a
// separate @setu-ts/common dependency.
import type { BackoffStrategy, CircuitBreakerPolicy, RetryPolicy } from '@setu-ts/common';
import type { ClientIdempotencyOptions } from './idempotency-key.ts';

export type { BackoffStrategy, CircuitBreakerPolicy, RetryPolicy };
export type { ClientIdempotencyOptions };

/**
 * Retry policy for the HTTP client.
 *
 * The backoff fields of common's `RetryPolicy` — `limit`, `delayMs`, `backoff`,
 * `jitter` and `maxDelayMs` — plus the client's own `Retry-After` bound. The
 * client classifies retries by method and status, so the policy's predicate
 * field (`retryOn`) is not part of it.
 *
 * @since 0.9.0
 */
export type ClientRetryPolicy = Omit<RetryPolicy, 'retryOn' | 'backoff'> & {
  /**
   * Backoff applied to `delayMs`. Omitted means `'fixed'`: the delay repeats
   * unchanged at every attempt, which is also how the client behaves at run
   * time when the field is left out.
   */
  readonly backoff?: BackoffStrategy;

  /**
   * Largest `Retry-After` hint the client will honor — delta-seconds or an
   * HTTP-date wait alike — up to the portable JavaScript timer maximum of
   * 2,147,483,647 ms. A larger server hint surfaces the response error
   * immediately instead of sleeping or retrying.
   */
  readonly maxRetryAfterMs?: number;
};

// ---------------------------------------------------------------------------
// Client request / response
// ---------------------------------------------------------------------------

/**
 * An outbound HTTP request described by application or generated code.
 *
 * @since 0.1.0
 */
export interface ClientRequest<TBody = unknown> {
  /** HTTP method. */
  readonly method: string;

  /** Relative path resolved against the client `baseUrl`. Must be relative. */
  readonly path: string;

  /** Query values. Primitives are encoded once; arrays repeat the key. Nullish values are omitted. */
  readonly query?: Record<
    string,
    | string
    | number
    | boolean
    | bigint
    | Date
    | (string | number | boolean | bigint | Date)[]
    | null
    | undefined
  >;

  /** Additional headers merged on top of the client defaults. */
  readonly headers?: HeadersInit;

  /** JSON body. When present, `Content-Type: application/json` is set automatically. */
  readonly json?: TBody;

  /** Flat multipart body; mutually exclusive with json. @since 0.13.0 */
  readonly multipart?: object;

  /**
   * The caller's own idempotency key: 1–255 characters of `0x21`–`0x7E`
   * without `"`, validated before any network call. Its presence makes the
   * request retryable on any method and on `409`.
   */
  readonly idempotencyKey?: string;

  /**
   * The header name under which the server requires an idempotency key.
   *
   * When set, the request is keyed on EVERY method (whether or not
   * `ClientOptions.idempotency` is configured or lists the method), and exactly
   * one header carries the key. The key is, in order: the caller's
   * {@linkcode idempotencyKey}; else the value of this header in `headers`
   * (validated; a value that comes only from `ClientOptions.headers` is never
   * used); else one from `ClientOptions.idempotency.generateKey` or the default
   * generator. An invalid header name throws a `RangeError` before any network
   * call.
   *
   * @since 0.14.0
   */
  readonly idempotencyHeader?: string;

  /**
   * Read a non-JSON 2xx response body as a {@linkcode Blob} and return it as
   * `data`, instead of leaving `data` undefined.
   *
   * JSON content types (`application/json`, any `+json`) are still parsed;
   * `text/event-stream` is never read whole (the body is cancelled and `data`
   * stays undefined). `data` also stays undefined for `204`, `205`, a `HEAD`
   * request, and a `Content-Length: 0` response. A failed read is marked
   * executed, so a keyed non-safe request is not retried.
   *
   * @since 0.14.0
   */
  readonly binaryResponse?: boolean;

  /** Abort signal that cancels fetches and queued waits. */
  readonly signal?: AbortSignal;

  /**
   * Deadline for ONE attempt of this request, in whole milliseconds from `0`
   * to `2_147_483_647`; `0` disables it. It runs from the call of `fetch`
   * until the response headers have arrived, redirects included, and never
   * cuts off reading the body. Waiting for the rate limiter and the retry
   * delay does not count. On expiry the attempt rejects with a
   * `DOMException` named `'TimeoutError'` and is treated as a transport
   * failure: retried like one, and a circuit-breaker failure. The caller's
   * {@linkcode signal} keeps working the whole time, body reading included,
   * and an abort by it is not retried.
   *
   * @since 0.15.0
   */
  readonly timeoutMs?: number;
}

/**
 * Per-call options for a generated API operation, forwarded to {@linkcode ClientRequest}.
 *
 * @since 0.10.0
 */
export interface OperationRequestOptions {
  /**
   * The caller's idempotency key, validated before any network call as in
   * {@linkcode ClientRequest.idempotencyKey}; enables retries on any method and on `409`.
   */
  readonly idempotencyKey?: string;

  /** Abort signal that cancels fetches and queued waits, as in {@linkcode ClientRequest.signal}. */
  readonly signal?: AbortSignal;

  /**
   * Deadline for one attempt, as in {@linkcode ClientRequest.timeoutMs}. A
   * value here wins over {@linkcode ClientOptions.timeoutMs}.
   *
   * @since 0.15.0
   */
  readonly timeoutMs?: number;
}

/**
 * A successful parsed response returned by {@linkcode IHttpClient.request}.
 *
 * @typeParam T - The deserialized response type.
 * @since 0.1.0
 */
export interface ClientResponse<T> {
  /** HTTP status code (always 2xx). */
  readonly status: number;

  /** Response headers. */
  readonly headers: Headers;

  /**
   * Parsed body: JSON for a JSON content type, or a {@linkcode Blob} when
   * {@linkcode ClientRequest.binaryResponse} is set and the content type is
   * neither JSON nor an event stream. `undefined` for `204`/`205`, a `HEAD`
   * request, a `Content-Length: 0` response, an empty JSON body, and any
   * non-JSON content type without `binaryResponse`.
   */
  readonly data: T | undefined;
}

// ---------------------------------------------------------------------------
// Interceptors
// ---------------------------------------------------------------------------

/**
 * Mutable context passed to a {@linkcode ClientRequestInterceptor} so it can
 * inspect and modify the resolved URL and headers before the request executes.
 *
 * @since 0.1.0
 */
export interface ClientRequestContext {
  /** The fully-resolved request URL. */
  url: URL;

  /** The mutable header map for the outbound request. */
  headers: Headers;
}

/**
 * A request interceptor called once (before any retry attempt) in registration
 * order. Receives a mutable {@linkcode ClientRequestContext}.
 *
 * @since 0.1.0
 */
export type ClientRequestInterceptor = (ctx: ClientRequestContext) => void | Promise<void>;

/**
 * A response interceptor called after a successful body read (the JSON parse,
 * or the {@linkcode Blob} of a binary response), in registration order. Skipped
 * entirely when the request throws.
 *
 * @typeParam T - The response data type.
 * @since 0.1.0
 */
export type ClientResponseInterceptor<T> = (
  response: ClientResponse<T>,
  request: ClientRequestContext,
) => ClientResponse<T> | Promise<ClientResponse<T>>;

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

/**
 * Monotonic-time and sleep abstraction used by retry, breaker, and rate-limiter.
 *
 * @since 0.1.0
 */
export interface IClientTiming {
  /** Monotonic timestamp in milliseconds (like `performance.now()`). */
  now(): number;

  /** Sleep for approximately `ms` milliseconds, abortable via `signal`. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

/**
 * Per-origin sliding-window rate-limit configuration.
 *
 * @since 0.1.0
 */
export interface ClientRateLimitPolicy {
  /** Maximum requests allowed within the window. */
  readonly maxRequests: number;

  /** Window size in milliseconds. */
  readonly windowMs: number;
}

// ---------------------------------------------------------------------------
// Client options
// ---------------------------------------------------------------------------

/**
 * Options passed to `createClient()`.
 *
 * @since 0.1.0
 */
export interface ClientOptions {
  /** Required base URL for all requests. */
  readonly baseUrl: string;

  /** Default headers cloned into each request. */
  readonly headers?: HeadersInit;

  /** Injectable fetch seam. Defaults to global `fetch`. */
  readonly fetch?: (input: RequestInfo, init?: RequestInit) => Promise<Response>;

  /** Timing abstraction. Defaults to `createDefaultClientTiming()`. */
  readonly timing?: IClientTiming;

  /**
   * Default deadline for one attempt, in whole milliseconds from `0` to
   * `2_147_483_647`; `0` disables the deadline. Defaults to 30,000 ms. A
   * request's own {@linkcode ClientRequest.timeoutMs} wins over it. See that
   * field for what the deadline covers.
   *
   * @since 0.15.0
   */
  readonly timeoutMs?: number;

  /** Retry policy. Invalid/non-finite counts, delays, and derived backoffs throw at construction. */
  readonly retry?: ClientRetryPolicy;

  /**
   * Per-origin circuit breaker policy: the count arm (`threshold` failures
   * within `windowMs`) or the rate arm (`failureRateThreshold` percent of at
   * least `minimumCalls` calls within `windowMs`). An invalid policy, or one
   * mixing both arms, throws a `RangeError` naming the field at construction.
   * Omit the policy to disable it. JavaScript callers can also use null,
   * false, zero, or an empty string.
   */
  readonly circuitBreaker?: CircuitBreakerPolicy;

  /** Rate-limit policy. Both fields are required positive whole numbers. */
  readonly rateLimit?: ClientRateLimitPolicy;

  /**
   * Generated idempotency keys. Every request whose method is listed and that
   * has no `ClientRequest.idempotencyKey` gets ONE generated key, reused by
   * every retry attempt — which is how a GENERATED client gets one, since its
   * operations take no per-call options. A request that sets
   * `ClientRequest.idempotencyHeader` is keyed on every method, whatever this
   * lists. Omitted: only `ClientRequest.idempotencyKey` (or
   * `ClientRequest.idempotencyHeader`) sets the header.
   */
  readonly idempotency?: ClientIdempotencyOptions;

  /** Request interceptors executed once before resilient execution. */
  readonly requestInterceptors?: ClientRequestInterceptor[];

  /** Response interceptors executed after successful parsing. */
  readonly responseInterceptors?: ClientResponseInterceptor<unknown>[];
}

// ---------------------------------------------------------------------------
// HTTP client interface
// ---------------------------------------------------------------------------

/**
 * The public HTTP client contract returned by `createClient()`.
 *
 * @since 0.1.0
 */
export interface IHttpClient {
  /**
   * Execute an outbound HTTP request.
   *
   * @typeParam TResponse - Expected response type.
   * @typeParam TBody - Optional request body type.
   * @returns Resolved parsed response.
   * @throws {@linkcode HttpClientError} on non-2xx responses.
   * @throws {@linkcode ClientCircuitOpenError} when the circuit is open.
   */
  request<TResponse, TBody = unknown>(
    request: ClientRequest<TBody>,
  ): Promise<ClientResponse<TResponse>>;
}
