/**
 * Internal HttpClient implementation.
 *
 * Composes URL building, query serialization, request/response interceptors,
 * JSON and multipart body serialization, response parsing, retry, circuit breaker, rate limiting, and
 * abort support. Not exported from the barrel — consumers receive `IHttpClient`.
 *
 * @internal
 */

import { callbackAnswers, observeRefusedInput } from '@setu-ts/common/checks';
import { checks, endpoint, readHeaders, requestChecks, suppliedFetch } from './client-checks.ts';
import { createDefaultClientTiming } from './timing.ts';
import type {
  ClientOptions,
  ClientRequest,
  ClientRequestContext,
  ClientResponse,
  ClientRetryPolicy,
  IClientTiming,
  IHttpClient,
} from './contracts.ts';
import type { CircuitBreakerPolicy } from '@setu-ts/common';

import { HttpClientError } from '../errors.ts';
import { encodeMultipart } from './multipart.ts';
import { createCircuitBreaker } from '../circuit-breaker/circuit-breaker.ts';
import { classifyBreakerOutcome } from '../circuit-breaker/classify.ts';
import { breakerPolicyRangeError } from '@setu-ts/common/breaker-window';
import { markExecuted, runWithRetry, validateRetryPolicy } from '../retry/retry-strategy.ts';
import type { ResolvedClientIdempotencyOptions } from './idempotency-key.ts';
import {
  IDEMPOTENCY_KEY_HEADER,
  generateIdempotencyKey,
  resolveClientIdempotencyOptions,
  validateIdempotencyHeaderName,
  validateIdempotencyKey,
} from './idempotency-key.ts';
import { createRateLimiter } from './rate-limiter.ts';
import { createDefaultFetch } from './default-fetch.ts';

/**
 * Matches a path that carries its own scheme (`https:`, `mailto:`) or is
 * scheme-relative (`//host/x`), i.e. anything `new URL(path, baseUrl)` would
 * resolve OFF the configured base origin.
 */
const ABSOLUTE_URL = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/)/;

/** The media type without parameters or case: `text/plain; q=1` → `text/plain`. */
function mediaTypeEssence(contentType: string): string {
  return contentType.split(';', 1)[0]!.trim().toLowerCase();
}

/**
 * Whether a `Content-Type` names a JSON payload.
 *
 * Accepts `application/json` and any structured `+json` suffix
 * (`application/problem+json`, `application/vnd.api+json`), per RFC 6839 — a
 * plain `includes('application/json')` test would silently skip the latter and
 * hand the caller `undefined` data for a perfectly good JSON body.
 */
function isJsonMediaType(contentType: string): boolean {
  const essence = mediaTypeEssence(contentType);
  return essence === 'application/json' || essence.endsWith('+json');
}

/** Whether a `Content-Type` is an event stream, which never ends. */
function isEventStreamMediaType(contentType: string): boolean {
  return mediaTypeEssence(contentType) === 'text/event-stream';
}

/**
 * Reads and parses a JSON response body.
 *
 * @returns The parsed value, or `undefined` for an empty body
 * @throws An executed-marked `Error` when the body is not valid JSON
 */
async function readJsonBody<T>(response: Response): Promise<T | undefined> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    // The server executed; a keyed non-safe method must not repeat it.
    throw markExecuted(new Error('Failed to parse JSON response body.'));
  }
}

/** Serializes the primitive representations accepted for query values. */
function queryValue(value: unknown): string {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    value instanceof Date
  ) {
    return String(value);
  }
  throw new TypeError(
    'ClientRequest.query entries must be strings, numbers, booleans, bigints or dates.',
  );
}

/**
 * Reads each circuit-breaker field once (own or inherited) into a frozen copy,
 * then checks that copy. The copy is what every origin's breaker gets, so a
 * caller mutating its object later — or a getter answering differently on a
 * second read — cannot change a later origin's window or the cooldown the
 * breaker reads on every call, nor make a later origin's first request throw.
 */
function snapshotBreakerPolicy(policy: CircuitBreakerPolicy): CircuitBreakerPolicy {
  const read: Record<string, unknown> = {};
  for (const field of [
    'threshold',
    'failureRateThreshold',
    'minimumCalls',
    'timeout',
    'resetTimeout',
  ] as const) {
    const value = policy[field];
    if (value !== undefined) read[field] = value;
  }
  const copy = Object.freeze(read) as unknown as CircuitBreakerPolicy;
  const refused = breakerPolicyRangeError(copy);
  if (refused !== null) throw refused;
  return copy;
}

// Origin-keyed breaker and limiter maps.
//
// A single client is single-origin in practice: `baseUrl` is fixed and every
// `ClientRequest.path` must be relative, so `new URL(path, baseUrl).origin` is
// invariant and each map holds at most one entry. The keying is kept because the
// policies are DEFINED as per-origin and it is what makes the absolute-path
// rejection meaningful — but no test can demonstrate cross-origin isolation
// through the public surface, so do not read one as proving it.
interface OriginBreaker {
  execute: <T>(fn: () => Promise<T>) => Promise<T>;
}

interface OriginLimiter {
  acquire: (signal?: AbortSignal) => Promise<void>;
}

/** HTTP client options with an explicitly supplied timing seam.
 * @internal
 */
export type ResolvedClientOptions = ClientOptions & { readonly timing: IClientTiming };

/**
 * Internal HTTP client implementing `IHttpClient`.
 *
 * @internal
 */
export class HttpClient implements IHttpClient {
  #baseUrl: URL;
  #defaultHeaders: HeadersInit | undefined;
  /**
   * The fetch used for every request. When none is injected, this is a wrapper
   * that resolves `globalThis.fetch` **at call time** with the global as its
   * receiver — never a bare reference to the global captured at construction.
   * A bare `fetch` stored on an object field loses its receiver when called as
   * `this.#fetch(...)`: browsers enforce the WebIDL receiver rule and throw
   * `Illegal invocation` on the very first request (X11-1). Reading the global
   * at call time also means a `globalThis.fetch` replaced after construction
   * (a mocking library, a polyfill) is picked up by clients built at module
   * scope, which a `fetch.bind(globalThis)` captured at construction would not.
   */
  #fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response>;
  #timing: IClientTiming;
  #retry: Readonly<ClientRetryPolicy> | undefined;
  #circuitBreaker: CircuitBreakerPolicy | undefined;
  #maxRequests: number | undefined;
  #windowMs: number | undefined;
  #requestInterceptors: readonly ((ctx: ClientRequestContext) => void | Promise<void>)[];
  #responseInterceptors: readonly ((
    response: ClientResponse<unknown>,
    request: ClientRequestContext,
  ) => ClientResponse<unknown> | Promise<ClientResponse<unknown>>)[];
  readonly #requestAnswers = callbackAnswers('sdk', 'requestInterceptors');
  readonly #responseAnswers = callbackAnswers('sdk', 'responseInterceptors');
  #idempotency: ResolvedClientIdempotencyOptions | undefined;

  #breakers = new Map<string, OriginBreaker>();
  #limiters = new Map<string, OriginLimiter>();

  constructor(options: ClientOptions) {
    options = checks.required.object('options', options);
    this.#baseUrl = endpoint('baseUrl', options.baseUrl, ['http:', 'https:']).url;
    this.#defaultHeaders = readHeaders(options.headers);
    this.#fetch = suppliedFetch(options.fetch) ?? createDefaultFetch();
    this.#timing = options.timing ?? createDefaultClientTiming();
    if (options.retry !== undefined) this.#retry = validateRetryPolicy(options.retry);
    const breaker: unknown = options.circuitBreaker;
    if (
      breaker !== undefined &&
      breaker !== null &&
      breaker !== false &&
      breaker !== 0 &&
      breaker !== ''
    ) {
      if (typeof breaker !== 'object' || Array.isArray(breaker)) {
        throw new TypeError("sdk: 'circuitBreaker' must be a breaker policy or a disabled value.");
      }
      this.#circuitBreaker = snapshotBreakerPolicy(breaker as CircuitBreakerPolicy);
    }
    const rateLimit = checks.object('rateLimit', options.rateLimit);
    if (rateLimit !== undefined) {
      this.#maxRequests = checks.required.number('rateLimit.maxRequests', rateLimit.maxRequests, {
        min: 1,
        integer: true,
      });
      this.#windowMs = checks.required.timerMs('rateLimit.windowMs', rateLimit.windowMs);
    }
    this.#requestInterceptors =
      checks.functionList('requestInterceptors', options.requestInterceptors) ?? [];
    this.#responseInterceptors =
      checks.functionList('responseInterceptors', options.responseInterceptors) ?? [];
    if (options.idempotency !== undefined) {
      this.#idempotency = resolveClientIdempotencyOptions(options.idempotency);
      // A static default would key every request identically (M109b D20).
      if (new Headers(this.#defaultHeaders).has(this.#idempotency.header)) {
        throw new Error(
          `ClientOptions.headers must not set '${this.#idempotency.header}' while ` +
            'ClientOptions.idempotency is configured',
        );
      }
    }
  }

  async request<TResponse, TBody = unknown>(
    req: ClientRequest<TBody>,
  ): Promise<ClientResponse<TResponse>> {
    // Resolve URL from baseUrl + path. The path must be RELATIVE: a
    // leading-slash path would discard `baseUrl`'s own path prefix, and an
    // absolute URL (`https://elsewhere/x`, or scheme-relative `//elsewhere/x`)
    // would leave `baseUrl`'s origin entirely — which is what makes the
    // per-origin breaker and rate limiter meaningful in the first place.
    const path = req.path;
    if (typeof path !== 'string') {
      // The text says nothing about the value, as in every request refusal.
      observeRefusedInput([req, path]);
      throw new TypeError('ClientRequest.path must be a string.');
    }
    const method = requestChecks.required.text('method', req.method);
    if (!validateIdempotencyHeaderName(method)) {
      throw new TypeError('ClientRequest.method must be an HTTP token.');
    }
    const binaryResponse = requestChecks.boolean('binaryResponse', req.binaryResponse);
    if (path.startsWith('/')) {
      throw new Error('ClientRequest.path must be relative (no leading slash).');
    }
    if (ABSOLUTE_URL.test(path)) {
      throw new Error('ClientRequest.path must be relative (no absolute URL).');
    }
    const originRule =
      "ClientRequest.path must resolve to the base URL's origin without credentials.";
    let url: URL;
    try {
      url = new URL(path, this.#baseUrl);
    } catch {
      throw new TypeError(originRule);
    }
    if (
      url.protocol !== this.#baseUrl.protocol ||
      url.hostname !== this.#baseUrl.hostname ||
      url.port !== this.#baseUrl.port ||
      url.username ||
      url.password
    ) {
      throw new TypeError(originRule);
    }

    // Build the query string from the request values.
    const query = req.query;
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const entry of value) url.searchParams.append(key, queryValue(entry));
      } else {
        url.searchParams.set(key, queryValue(value));
      }
    }

    // Build headers: defaults → request-specific.
    const requestHeaders = readHeaders(req.headers, true);
    const headers = new Headers(this.#defaultHeaders);
    if (requestHeaders !== undefined) {
      for (const [key, value] of requestHeaders) headers.set(key, value);
    }

    // Build request body.
    if (req.json !== undefined && req.multipart !== undefined) {
      throw new TypeError('json and multipart are mutually exclusive');
    }
    let body: string | FormData | undefined;
    if (req.json !== undefined) {
      body = JSON.stringify(req.json);
      headers.set('Content-Type', 'application/json');
    }
    if (req.multipart !== undefined) {
      body = encodeMultipart(req.multipart);
      headers.delete('Content-Type');
    }

    // Idempotency: set ONE key now, before the interceptors and the retry
    // loop, so every attempt re-sends the same header (M109b §3.8).
    let keyed = false;
    const idempotency = this.#idempotency;
    const requiredHeader = req.idempotencyHeader;
    if (requiredHeader !== undefined) {
      // The server requires a key under this header, so EVERY method is keyed.
      if (!validateIdempotencyHeaderName(requiredHeader)) {
        throw new RangeError('ClientRequest.idempotencyHeader must be an HTTP token.');
      }
      // Only the request's own headers may supply the key. A client default
      // under this name is never the key (it would key every request alike),
      // so it is removed for this request.
      const supplied = requestHeaders?.get(requiredHeader) ?? null;
      headers.delete(requiredHeader);
      keyed = true;
      if (req.idempotencyKey !== undefined) {
        if (supplied !== null) throw idempotencyConflict(requiredHeader);
        headers.set(
          requiredHeader,
          validateIdempotencyKey(req.idempotencyKey, 'ClientRequest.idempotencyKey'),
        );
      } else if (supplied !== null) {
        headers.set(
          requiredHeader,
          validateIdempotencyKey(supplied, `ClientRequest.headers['${requiredHeader}']`),
        );
      } else {
        const generateKey = idempotency?.generateKey ?? generateIdempotencyKey;
        headers.set(
          requiredHeader,
          validateIdempotencyKey(await generateKey(), 'idempotency.generateKey()'),
        );
      }
    } else if (req.idempotencyKey !== undefined) {
      keyed = true;
      const headerName = idempotency?.header ?? IDEMPOTENCY_KEY_HEADER;
      setIdempotencyHeader(
        headers,
        headerName,
        validateIdempotencyKey(req.idempotencyKey, 'ClientRequest.idempotencyKey'),
      );
    } else if (idempotency !== undefined && idempotency.methods.has(method.toUpperCase())) {
      keyed = true;
      // A caller's own header is the key — a generated operation whose document
      // declares the header passes it this way — so nothing is generated.
      const supplied = headers.get(idempotency.header);
      if (supplied !== null) {
        validateIdempotencyKey(supplied, `ClientRequest.headers['${idempotency.header}']`);
      } else {
        setIdempotencyHeader(
          headers,
          idempotency.header,
          validateIdempotencyKey(await idempotency.generateKey(), 'idempotency.generateKey()'),
        );
      }
    }

    // Run request interceptors.
    const requestContext: ClientRequestContext = { url, headers };
    for (const interceptor of this.#requestInterceptors) {
      this.#requestAnswers.sync(await interceptor(requestContext));
    }
    // Again after the interceptors: a `Content-Type` one of them sets would
    // reach the wire without the boundary the runtime writes for `FormData`.
    if (body instanceof FormData) headers.delete('Content-Type');

    // Extract origin for per-origin policy gates.
    const origin = url.origin;

    // Get or create origin breaker.
    let breaker = this.#breakers.get(origin);
    if (this.#circuitBreaker && !breaker) {
      breaker = createCircuitBreaker(this.#circuitBreaker, this.#timing, classifyBreakerOutcome);
      this.#breakers.set(origin, breaker);
    }

    // Get or create origin limiter. Explicit `!== undefined` rather than a
    // truthiness test: a `maxRequests` or `windowMs` of 0 is invalid, and a
    // truthy gate silently disabled rate limiting instead of surfacing it
    // (`createClient` rejects those values, so this only guarded the internal
    // construction path).
    let limiter = this.#limiters.get(origin);
    if (this.#maxRequests !== undefined && this.#windowMs !== undefined && !limiter) {
      limiter = createRateLimiter(this.#maxRequests, this.#windowMs, this.#timing);
      this.#limiters.set(origin, limiter);
    }

    // Track the response on this logical request, independently of the thrown
    // value: interceptors may throw primitives and reading the body may fail.
    let successfulResponseReceived = false;
    const execute = async (): Promise<ClientResponse<TResponse>> => {
      // Rate-limit gate. Each retry attempt is a real outbound HTTP request,
      // so acquiring the token here means every attempt consumes one slot.
      // This is intentional - rate limiting applies per actual request.
      if (limiter) {
        await limiter.acquire(req.signal);
      }

      // Fetch.
      const fetchInit: RequestInit = {
        method,
        headers,
      };
      if (body !== undefined) {
        fetchInit.body = body;
      }
      if (req.signal !== undefined) {
        fetchInit.signal = req.signal;
      }
      const response = await this.#fetch(url.toString(), fetchInit);

      // Non-2xx → throw HttpClientError.
      if (response.status < 200 || response.status >= 300) {
        const text = await response.text();
        let errorBody: unknown;
        try {
          errorBody = JSON.parse(text);
        } catch {
          errorBody = text;
        }
        throw new HttpClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          response.headers,
          errorBody,
        );
      }

      successfulResponseReceived = true;

      // Parse response body.
      let data: TResponse | undefined;
      if (binaryResponse === true) {
        const emptyBody =
          response.status === 204 ||
          response.status === 205 ||
          method.toUpperCase() === 'HEAD' ||
          response.headers.get('Content-Length') === '0';
        if (!emptyBody) {
          const ct = response.headers.get('Content-Type');
          if (ct !== null && isJsonMediaType(ct)) {
            data = await readJsonBody<TResponse>(response);
          } else if (ct !== null && isEventStreamMediaType(ct)) {
            // An event stream never ends: never read it whole. Cancel it so
            // the connection is released; `data` stays undefined.
            await response.body?.cancel();
          } else {
            try {
              data = (await response.blob()) as TResponse;
            } catch (error) {
              // The server executed; a keyed non-safe method must not repeat it.
              throw markExecuted(error);
            }
          }
        }
      } else if (response.status !== 204) {
        const ct = response.headers.get('Content-Type');
        if (ct !== null && isJsonMediaType(ct)) {
          data = await readJsonBody<TResponse>(response);
        }
      }

      const clientResponse: ClientResponse<TResponse> = {
        status: response.status,
        headers: response.headers,
        data,
      };

      // Run response interceptors (only on success).
      let result: ClientResponse<TResponse> = clientResponse as ClientResponse<TResponse>;
      for (const interceptor of this.#responseInterceptors) {
        try {
          result = this.#responseAnswers.sync(
            await interceptor(result as ClientResponse<unknown>, requestContext),
          ) as ClientResponse<TResponse>;
        } catch (error) {
          // The server executed; a keyed non-safe method must not repeat it.
          throw markExecuted(error);
        }
      }

      return result;
    };

    // Compose: retry → breaker.
    // Use explicit function references to avoid closure capturing a mutable variable,
    // which would create an infinite loop (breaker → guarded → breaker → ...).

    // Inner: the base execute (HTTP call + interceptors).
    let inner: () => Promise<ClientResponse<TResponse>> = execute;

    // Wrap with retry (retry calls `inner`, which is the base execute).
    if (this.#retry) {
      const retry = this.#retry;
      const timing = this.#timing;
      const signal = req.signal;
      const base = inner;
      inner = () =>
        runWithRetry(base, retry, method, timing, signal, keyed, () => successfulResponseReceived);
    }

    // Wrap with circuit breaker (breaker calls `inner`, which includes retry).
    if (breaker) {
      const b = breaker;
      const withRetry = inner;
      inner = () => b.execute(withRetry);
    }

    return inner();
  }
}

/** The refusal for a request carrying both a caller key and the key header. */
function idempotencyConflict(headerName: string): Error {
  return new Error(
    `ClientRequest must not set both idempotencyKey and the '${headerName}' header.`,
  );
}

/** Sets the key header, refusing a request that already carries it. */
function setIdempotencyHeader(headers: Headers, headerName: string, key: string): void {
  if (headers.has(headerName)) throw idempotencyConflict(headerName);
  headers.set(headerName, key);
}
