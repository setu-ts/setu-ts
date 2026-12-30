/**
 * The guarded fetch: a `fetch`-compatible outbound request function for URLs a
 * user or tenant supplied.
 *
 * The guard refuses internal addresses at the moment the socket picks its
 * address (inside `lookup`, so a name that rebinds to an internal address
 * after registration is still caught), refuses IP-literal targets before
 * connecting, refuses redirects, bounds every call in time, request size
 * and response size, and lets through only exact trusted origins named in
 * configuration. It is built on `node:http`/`node:https` with a fresh
 * unpooled agent per call and the environment proxy off, so every connection
 * passes `lookup`, and the SAME file serves Node, Deno and Bun, all of which
 * implement those modules. A
 * dispatcher-based guard fails open on Bun; this one cannot: Bun implements
 * `lookup` too, and calls it once per connection.
 *
 * Everything the rules need arrives through `createGuardedFetchWith`'s
 * dependency seam — the request transport, the name lookup and the address
 * policy — so unit tests drive the real guard logic against a recording fake,
 * and the public `createGuardedFetch` wires the real `node:` transports in.
 * Neither this file nor `address-policy.ts` is exported from the package
 * barrel: the only public surface is `IRuntimeServices.createGuardedFetch`.
 *
 * TLS verification is the runtime's default, never relaxed.
 *
 * @module
 */

import * as nodeHttp from 'node:http';
import * as nodeHttps from 'node:https';
import * as nodeDns from 'node:dns';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { OutboundRequestRefusedError, optionChecks } from '@setu-ts/common';
import type { GuardedFetch, GuardedFetchOptions, IDnsResolver } from '@setu-ts/common';
import type { OutgoingHttpHeaders } from 'node:http';
import { addressRangeOf, isPublicAddress } from './address-policy.ts';

const checks = optionChecks('runtime');

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/** The largest delay a runtime timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;

/** The default whole-request bound: request, response headers and body. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** The default response body cap: one mebibyte. */
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;

/** The default request body cap: one mebibyte. */
const DEFAULT_MAX_REQUEST_BYTES = 1_048_576;

/**
 * How long the drain buffers before yielding one macrotask to the timer
 * queue: short enough that a bound or an abort is never more than a slice
 * away from firing, rare enough that a many-chunk body costs a handful of
 * timers rather than one per chunk.
 */
const BUFFER_YIELD_SLICE_MS = 10;

/**
 * The options of the one-shot agent each guarded request runs on: never kept
 * alive, and with the environment proxy off. Built fresh per call, so code
 * that reaches one request's agent cannot change another's `proxyEnv`. A
 * function result rather than a literal at the call: Deno's bundled Node
 * typings omit `proxyEnv` (its runtime honours it), and a non-literal skips
 * the excess-property check while `keepAlive` keeps it assignable to
 * `AgentOptions` in both typings.
 */
function unpooledNoEnvProxy(): { keepAlive: boolean; proxyEnv: Record<string, string> } {
  return { keepAlive: false, proxyEnv: {} };
}

/** The redirect statuses a guarded fetch refuses instead of following. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The statuses whose responses carry no body, like plain `fetch`. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * One resolved address and its family — the shape `node:dns` lookup answers
 * with when asked for all records.
 *
 * @since 0.14.0
 */
export interface IResolvedAddress {
  /** The address literal. */
  readonly address: string;
  /** `4` or `6`. */
  readonly family: number;
}

/**
 * Options a `node:dns`-shaped lookup accepts. Wide on purpose: the seam takes
 * whatever the runtime's own lookup passes, which carries `hints` and string
 * `family` spellings the guard itself never sets.
 *
 * @since 0.14.0
 */
export interface ILookupOptions {
  /** Answer every record as an array instead of one address. */
  readonly all?: boolean | undefined;
  /** The requested family: `4`, `6`, `0` (any), or the `'IPv4'`/`'IPv6'` spellings. */
  readonly family?: number | string | undefined;
}

/**
 * The callback a `node:dns`-shaped lookup settles with. The second parameter
 * is the single address (with `family`) in the single form, or the array of
 * `{ address, family }` records in the `all` form — exactly what `node:dns`
 * lookup hands its caller, so a runtime lookup fits the seam unchanged. A
 * callback that refuses passes an empty record list with the error, and the
 * transport reads only the error.
 *
 * @since 0.14.0
 */
export type IGuardedLookupCallback = (
  error: Error | null,
  address: string | IResolvedAddress[],
  family?: number,
) => void;

/**
 * A name lookup in the `node:dns` shape the guard passes to its transport.
 *
 * @since 0.14.0
 */
export type IGuardedLookup = (
  hostname: string,
  options: ILookupOptions,
  callback: IGuardedLookupCallback,
) => void;

/**
 * One response head plus body, in web-adjacent shape. The guard turns this
 * into a web `Response` after its redirect and size checks.
 *
 * @since 0.14.0
 */
export interface IGuardedResponse {
  /** The HTTP status code. */
  readonly status: number;
  /** The status phrase, as received. */
  readonly statusText: string;
  /** The response headers. */
  readonly headers: Headers;
  /** The body stream, or `null` when the transport read none. */
  readonly body: ReadableStream<Uint8Array> | null;
}

/**
 * One request the transport is asked to issue, after every check passed.
 *
 * @since 0.14.0
 */
export interface IGuardedRequest {
  /** The exact URL to request — the one the guard classified. */
  readonly url: URL;
  /** The normalised request method. */
  readonly method: string;
  /** The normalised headers, without `host`. */
  readonly headers: Headers;
  /** The normalised body bytes, when the request carries one. */
  readonly body?: Uint8Array;
  /**
   * The lookup to resolve names with. For an untrusted origin this VALIDATES:
   * it refuses with `OutboundRequestRefusedError` when any resolved address is
   * not public, and the transport must surface that error as its own failure.
   * For a trusted origin it is the dependency's own lookup, unchecked.
   */
  readonly lookup: IGuardedLookup;
  /** Aborts when the caller aborts or the time bound fires. */
  readonly signal: AbortSignal;
}

/** Issues one request after every check passed. */
export type IGuardedRequestFn = (request: IGuardedRequest) => Promise<IGuardedResponse>;

/**
 * The dependencies `createGuardedFetchWith` runs on: the transport, the raw
 * name lookup and the address policy. The defaults are the real `node:`
 * implementations; tests substitute a recording fake for `request` and
 * `lookup`, and may widen or narrow `isPublicAddress` to prove which layer
 * refused.
 *
 * @since 0.14.0
 */
export interface IGuardedFetchDependencies {
  /** Issues the request once the target passed every check. */
  readonly request: IGuardedRequestFn;
  /** Resolves names, in the `node:dns` shape. */
  readonly lookup: IGuardedLookup;
  /** Answers whether an address literal is reachable. */
  readonly isPublicAddress: (literal: string) => boolean;
  /** Names the range an address sits in, for refusal text. */
  readonly addressRangeOf: (literal: string) => string;
}

/**
 * The validated options a guarded fetch was created with.
 *
 * @since 0.14.0
 */
export interface IResolvedGuardedFetchOptions {
  /** Exact origins the address rule does not apply to. */
  readonly trustedOrigins: readonly string[];
  /** The whole-request bound in milliseconds. */
  readonly timeoutMs: number;
  /** The response body cap in bytes. */
  readonly maxResponseBytes: number;
  /** The request body cap in bytes. */
  readonly maxRequestBytes: number;
  /** The resolver answering the lookup, when one was given. */
  readonly resolver?: IDnsResolver;
}

// ---------------------------------------------------------------------------
// Option validation
// ---------------------------------------------------------------------------

/**
 * Validates guarded-fetch options, filling the defaults. A
 * guarded call is never unbounded: `0`, a negative, a non-integer, `NaN` or
 * (for the timeout) a value past the runtime timer range is refused.
 *
 * @param options - The caller's options
 * @returns The resolved settings
 * @throws {RangeError} Naming the option, for any invalid value
 */
export function resolveGuardedFetchOptions(
  options?: GuardedFetchOptions,
): IResolvedGuardedFetchOptions {
  checks.object('options', options);
  // Only an absent bound takes its default: `null` reaches the check below it.
  const timeoutMs = options?.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw new RangeError(
      `timeoutMs must be a positive integer up to ${MAX_TIMER_MS} milliseconds — ` +
        'a guarded request is never unbounded',
    );
  }
  const maxResponseBytes =
    options?.maxResponseBytes === undefined ? DEFAULT_MAX_RESPONSE_BYTES : options.maxResponseBytes;
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new RangeError('maxResponseBytes must be a positive integer — 0 refuses every response');
  }
  const maxRequestBytes =
    options?.maxRequestBytes === undefined ? DEFAULT_MAX_REQUEST_BYTES : options.maxRequestBytes;
  if (!Number.isInteger(maxRequestBytes) || maxRequestBytes <= 0) {
    throw new RangeError('maxRequestBytes must be a positive integer — 0 refuses every request');
  }
  const trustedOrigins = checks.textList('trustedOrigins', options?.trustedOrigins) ?? [];
  for (const entry of trustedOrigins) {
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new RangeError(`trustedOrigins entry '${entry}' is not a URL`);
    }
    if (parsed.origin !== entry) {
      throw new RangeError(
        `trustedOrigins entry '${entry}' is not an exact origin — ` +
          `trustedOrigins takes origins like '${parsed.origin}', never a path or query`,
      );
    }
  }
  const resolver = checks.object('resolver', options?.resolver);
  if (resolver !== undefined) checks.required.func('resolver.resolveHost', resolver.resolveHost);
  return {
    trustedOrigins: [...trustedOrigins],
    timeoutMs,
    maxResponseBytes,
    maxRequestBytes,
    ...(resolver === undefined ? {} : { resolver }),
  };
}

// ---------------------------------------------------------------------------
// The seam — unit tests drive the guard through here
// ---------------------------------------------------------------------------

/**
 * Builds the guarded fetch on explicit dependencies. The public
 * {@linkcode createGuardedFetch} is this over the real `node:` transports;
 * tests pass a recording fake request function and lookup, and may widen the
 * classifier — which is how a test proves a refusal came from the address
 * rule and not from the network.
 *
 * @param deps - The transport, raw lookup and address policy to run on
 * @param options - Trusted origins and the request bounds; invalid values
 *   throw `RangeError` at creation, before any request
 * @returns A `fetch`-compatible guarded function
 * @throws {RangeError} If an option value is invalid
 */
export function createGuardedFetchWith(
  deps: IGuardedFetchDependencies,
  options?: GuardedFetchOptions,
): GuardedFetch {
  const settings = resolveGuardedFetchOptions(options);
  const trustedOrigins = new Set(settings.trustedOrigins);

  return async (input, init) => {
    // An already-aborted signal rejects without touching anything, like fetch.
    // A Request input carries its own signal, which fetch honours; init.signal
    // wins over it.
    const callerSignal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;
    if (callerSignal?.aborted === true) {
      throw callerSignal.reason;
    }
    // The URL is parsed once and classified once; the transport is handed the
    // same URL object, so the guard and the socket can never disagree about
    // the target (WHATWG canonicalisation folds `127.1`, `0177.0.0.1`,
    // `0x7f.1` and `2130706433` to `127.0.0.1`, and `[::ffff:127.0.0.1]` to
    // `[::ffff:7f00:1]`, before either side reads it).
    const targetUrl = parseTargetUrl(input);
    const origin = targetUrl.origin;
    if (targetUrl.username !== '' || targetUrl.password !== '') {
      // Refused up front, before any lookup or socket, trusted origins
      // included: Node's own fetch refuses credentials in a request URL,
      // while Bun and Deno would send them as a Basic authorization header.
      // The message carries only the origin — never the credentials, path or
      // query.
      throw new OutboundRequestRefusedError('credentials', origin);
    }
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
      throw new OutboundRequestRefusedError('protocol', origin);
    }
    // A caller body whose length is known without reading it (a string,
    // ArrayBuffer, Blob, URLSearchParams, or `formDataLowerBound` for a
    // FormData) is refused here, before anything is constructed or sent;
    // stream bodies are counted while buffering.
    const declaredRequestBody = knownRequestBodyBytes(init?.body);
    if (declaredRequestBody !== null && declaredRequestBody > settings.maxRequestBytes) {
      throw new OutboundRequestRefusedError('request-too-large', origin);
    }
    // A FormData body is converted once, here: the platform encodes the parts
    // (boundary included), the Blob's size is the exact encoded size and goes
    // through the known-length check (part headers can push it over the cap —
    // refused before anything is sent), and the caller's FormData is never
    // read again. Sending it as one buffered multipart body also means no
    // stream of ours can trip undici's FormData encoder, whose detached
    // encoder keeps enqueuing after a cancel and crashes Node with an
    // unhandled `ERR_INVALID_STATE`.
    let requestInit: RequestInit | undefined = init;
    let multipartContentType: string | undefined;
    if (init?.body instanceof FormData) {
      const multipart = new Response(init.body);
      const blob = await multipart.blob();
      // The caller's abort listener is armed only after this await: a caller
      // abort that landed during the conversion still stops the call here,
      // before anything is constructed or sent.
      if (isAborted(callerSignal)) {
        throw callerSignal?.reason;
      }
      if (blob.size > settings.maxRequestBytes) {
        throw new OutboundRequestRefusedError('request-too-large', origin);
      }
      // The Response header carries the generated boundary on Node and Deno;
      // Bun fills that header lazily and reads it as null here, so the Blob's
      // own type, which carries the same boundary, is the fallback.
      const contentType =
        multipart.headers.get('content-type') ?? (blob.type !== '' ? blob.type : null);
      if (contentType !== null) {
        multipartContentType = contentType;
      }
      requestInit = { ...(init ?? {}), body: blob };
    }
    const request = new Request(input, requestInit ?? init);

    const trusted = trustedOrigins.has(origin);
    if (!trusted) {
      const literal = literalHostOf(targetUrl.hostname);
      // A literal target skips the lookup entirely on every runtime (probe 2),
      // so the literal is classified here, before any socket exists.
      if (literal !== null && !deps.isPublicAddress(literal)) {
        throw new OutboundRequestRefusedError('address', origin, {
          address: literal,
          range: deps.addressRangeOf(literal),
        });
      }
    }

    // The bound and the caller-abort listener are armed BEFORE the body is
    // buffered: an abort or a timeout that lands while the body is still being
    // read must reject the call — never send a request the caller cancelled.
    const controller = new AbortController();
    let armedTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectOverrun: ((reason: unknown) => void) | undefined;
    const overrun = new Promise<never>((_resolve, reject) => {
      rejectOverrun = reject;
      armedTimer = setTimeout(() => {
        const error = new DOMException(
          `Outbound request to '${origin}' ran past its ${settings.timeoutMs} ms limit`,
          'TimeoutError',
        );
        controller.abort(error);
        reject(error);
      }, settings.timeoutMs);
    });
    // The race below owns the overrun once it starts, but an abort during the
    // buffering await fires it while nobody is attached yet.
    void overrun.catch(() => {});
    const onCallerAbort = (): void => {
      // The caller's own reason wins: it rejects the operation while the
      // response head is outstanding and errors the body afterwards, and the
      // internal abort stops the socket under both.
      const reason: unknown = callerSignal?.reason;
      controller.abort(reason);
      rejectOverrun?.(reason);
    };
    if (callerSignal !== undefined) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const dispose = (): void => {
      // Clearing an undefined handle is a no-op on every runtime.
      clearTimeout(armedTimer);
      armedTimer = undefined;
      callerSignal?.removeEventListener('abort', onCallerAbort);
    };

    const lookup = trusted ? deps.lookup : createValidatingLookup(deps, settings, origin);
    // A refusal ends the buffering by CANCELLING the body only when the
    // caller handed it over directly (a ReadableStream or an async-iterable
    // `init.body`): the cancel reaches the caller's own stream, which honours
    // it. Every other body — the stream undici derives for a `Request` input
    // or encodes for a FormData or a Blob — has only its reader lock
    // RELEASED, because undici's FormData encoder keeps enqueuing into a
    // cancelled stream and the resulting unhandled `ERR_INVALID_STATE`
    // crashes Node. A refused call was never sent, so the
    // caller's body stays theirs to close.
    const bodyInit = init?.body;
    const cancelBodyOnRefusal =
      bodyInit instanceof ReadableStream ||
      (bodyInit !== null &&
        bodyInit !== undefined &&
        typeof (bodyInit as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator] ===
          'function');

    try {
      const headers = requestHeadersOf(request.headers);
      // The generated multipart content-type wins over anything the caller
      // set: a caller-supplied boundary would not match the encoded parts.
      if (multipartContentType !== undefined) {
        headers.set('content-type', multipartContentType);
      }
      let body: Uint8Array | undefined;
      const bodyStream = request.body;
      if (bodyStream !== null) {
        // The body is buffered under the same bound and abort that cover the
        // request itself: a body that never ends cannot hold the call past
        // the time rule, and a cancelled call sends nothing. The stream is
        // read through this function's OWN reader, so the bound and the
        // abort can cancel through the lock — undici's `arrayBuffer` would
        // hold a reader no one else can reach, and a `cancel` on the locked
        // stream would be refused.
        const reader = bodyStream.getReader();
        const bytes = new Promise<Uint8Array>((resolve, reject) => {
          const chunks: Uint8Array[] = [];
          let total = 0;
          const drain = async (): Promise<void> => {
            try {
              // The last time the drain yielded to the timer queue, on the
              // monotonic clock: chunks buffer without a hop until this slice
              // passes, so a many-chunk body costs one timer per slice rather
              // than one per chunk.
              let lastYield = performance.now();
              for (;;) {
                const next = await reader.read();
                if (next.done) {
                  const all = new Uint8Array(total);
                  let offset = 0;
                  for (const chunk of chunks) {
                    all.set(chunk, offset);
                    offset += chunk.byteLength;
                  }
                  resolve(all);
                  return;
                }
                // Only bytes are a request body: a string chunk would make the
                // running count NaN and slip past the cap, and other views would
                // be sent as the wrong bytes. Deno's fetch refuses such chunks
                // too (Node's and Bun's convert them); the message is undici's.
                const chunk: unknown = next.value;
                if (!(chunk instanceof Uint8Array)) {
                  reject(new TypeError('Received non-Uint8Array chunk'));
                  return;
                }
                // An empty chunk is not kept, but still falls through to the
                // abort check and the yield below: a source that only ever
                // enqueues empty chunks must still settle at the bound.
                if (chunk.byteLength > 0) {
                  chunks.push(chunk);
                  total += chunk.byteLength;
                }
                // The request cap and the abort flag are checked on every
                // chunk, so they land the moment their chunk is read; the time
                // bound fires at the next yield.
                if (total > settings.maxRequestBytes) {
                  reject(new OutboundRequestRefusedError('request-too-large', origin));
                  return;
                }
                if (controller.signal.aborted) {
                  reject(controller.signal.reason);
                  return;
                }
                // A source whose pull enqueues synchronously would otherwise
                // chain microtasks forever and starve the time bound and the
                // abort listener: yield one macrotask whenever the slice has
                // elapsed, so the timer queue runs and the bound still fires.
                const now = performance.now();
                if (now - lastYield >= BUFFER_YIELD_SLICE_MS) {
                  lastYield = performance.now();
                  await new Promise<void>((resolveTask) => setTimeout(resolveTask, 0));
                }
              }
            } catch (error) {
              reject(asError(error));
            }
          };
          void drain();
        });
        // The race below owns the outcome; the losing branch's rejection (the
        // buffering cancelled by the bound or the abort) is never unhandled.
        void bytes.catch(() => {});
        try {
          body = await Promise.race([bytes, overrun]);
        } catch (error) {
          // The bound or the abort won while the body was still open: end the
          // buffering (cancelling the caller's own stream, releasing one
          // undici built) and propagate, sending nothing.
          releaseRequestBodyReader(reader, cancelBodyOnRefusal, error);
          throw error;
        }
        // An abort that landed just as the buffering finished still stops the
        // call: nothing has been sent.
        if (controller.signal.aborted) {
          releaseRequestBodyReader(reader, cancelBodyOnRefusal, controller.signal.reason);
          throw controller.signal.reason;
        }
      }
      // The body is fully buffered, so its length is known: state it from the
      // bytes, whatever the caller declared (fetch does the same, and a stale
      // declared length would hang or truncate the real request).
      headers.delete('content-length');
      if (body !== undefined) {
        headers.set('content-length', String(body.byteLength));
      }
      const transport = deps
        .request({
          url: targetUrl,
          method: request.method,
          headers,
          ...(body === undefined ? {} : { body }),
          lookup,
          signal: controller.signal,
        })
        .catch((error: unknown) => {
          // A refusal keeps its named error: the validating lookup hands it to
          // the transport through the DNS callback, and callers catch it by
          // `instanceof`. Every other transport failure is a NETWORK failure,
          // and rejects the way `fetch` rejects one — a `TypeError` carrying
          // the runtime's error as `cause`, so its `code` (`ECONNREFUSED`,
          // `ENOTFOUND`, a TLS failure) stays readable one level down.
          if (error instanceof OutboundRequestRefusedError) throw error;
          throw new TypeError('fetch failed', { cause: asError(error) });
        });
      void transport.catch(() => {});
      // No post-race "aborted" check: the transport participant of the race is
      // the derived promise above, which settles one microtask AFTER the
      // synchronous overrun rejection — so after an abort (bound or caller)
      // the race always rejects with the abort reason, and a response that
      // still arrives is dropped here. Its socket dies with the signal.
      const response = await Promise.race([transport, overrun]);
      if (REDIRECT_STATUSES.has(response.status)) {
        // The socket is destroyed with the body unread: a redirect target
        // would be classified too late to matter, and the guard never follows.
        discard(response.body);
        throw new OutboundRequestRefusedError('redirect', origin, { status: response.status });
      }
      const statusText = response.statusText;
      const responseHeaders = response.headers;
      // A HEAD response and the null-body statuses state the length of a body
      // they never sent (RFC 9110 §8.6): the declared-length rule does not
      // apply to them, and neither has a body to bound.
      if (
        response.body === null ||
        request.method === 'HEAD' ||
        NULL_BODY_STATUSES.has(response.status)
      ) {
        dispose();
        discard(response.body);
        try {
          return new Response(null, {
            status: response.status,
            statusText,
            headers: responseHeaders,
          });
        } catch (error) {
          throw invalidResponse(origin, response.status, error);
        }
      }
      const declaredLength = declaredContentLength(response.headers);
      if (declaredLength !== null && declaredLength > settings.maxResponseBytes) {
        discard(response.body);
        throw new OutboundRequestRefusedError('response-too-large', origin, {
          status: response.status,
        });
      }
      const guardedBody = guardBody(
        response.body,
        settings.maxResponseBytes,
        origin,
        controller.signal,
        dispose,
        response.status,
      );
      try {
        return new Response(guardedBody, {
          status: response.status,
          statusText,
          headers: responseHeaders,
        });
      } catch (error) {
        void guardedBody.cancel().catch(() => {});
        throw invalidResponse(origin, response.status, error);
      }
    } catch (error) {
      // Destroy the transport BEFORE releasing the bound: a response the
      // guard could not turn into a web Response must not leave its socket
      // open past the time rule.
      controller.abort(error);
      dispose();
      throw error;
    }
  };
}

// ---------------------------------------------------------------------------
// Public path
// ---------------------------------------------------------------------------

/**
 * Builds the guarded fetch on the real `node:http`/`node:https` transports
 * and the `node:dns` lookup — the implementation behind
 * `IRuntimeServices.createGuardedFetch` on Node, Deno and Bun.
 *
 * @param options - Trusted origins and the request bounds
 * @returns A `fetch`-compatible guarded function
 * @throws {RangeError} If an option value is invalid
 */
export function createGuardedFetch(options?: GuardedFetchOptions): GuardedFetch {
  return createGuardedFetchWith(defaultGuardedFetchDependencies(), options);
}

/**
 * The real dependencies: the `node:` transports, the `node:dns` lookup and
 * the address policy of this package.
 *
 * @returns The default dependency set
 */
export function defaultGuardedFetchDependencies(): IGuardedFetchDependencies {
  return {
    request: nodeGuardedRequest,
    lookup: nodeDnsLookup,
    isPublicAddress,
    addressRangeOf,
  };
}

// ---------------------------------------------------------------------------
// Real transports (node:, implemented by Node, Deno and Bun)
// ---------------------------------------------------------------------------

/**
 * The default request transport: one `node:http`/`node:https` request per
 * call on its own unpooled agent with the environment proxy off, so every
 * connection passes the validating `lookup`, and the guard's abort signal destroys the socket. TLS
 * verification is the runtime's default.
 *
 * @param request - The checked request to issue
 * @returns The response head and body
 */
export const nodeGuardedRequest: IGuardedRequestFn = (request) => {
  const transport = request.url.protocol === 'https:' ? nodeHttps : nodeHttp;
  const outgoingHeaders = outgoingHeadersOf(request.headers);
  return new Promise<IGuardedResponse>((resolve, reject) => {
    const client = transport.request(
      request.url,
      {
        method: request.method,
        headers: outgoingHeaders,
        // A one-shot agent, never pooled, with the environment proxy turned
        // off: Deno routes even `agent: false` through `HTTP_PROXY` when
        // `NODE_USE_ENV_PROXY` is set, which connects to the proxy and never
        // runs the validating lookup on the target. `proxyEnv: {}` selects no
        // proxy on Node and Deno, and Bun gives a fresh agent no proxy either.
        agent: new transport.Agent(unpooledNoEnvProxy()),
        lookup: request.lookup,
        signal: request.signal,
      },
      (incoming) => {
        // Node sets both before emitting 'response' for HTTP/1.x.
        resolve({
          status: incoming.statusCode!,
          statusText: incoming.statusMessage!,
          headers: headersOf(incoming),
          body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
        });
      },
    );
    client.on('error', reject);
    if (request.body === undefined) {
      client.end();
    } else {
      client.end(request.body);
    }
  });
};

/**
 * The default name lookup: `node:dns` lookup, answered in the form the caller
 * asked for. The guard's validating lookup always asks for `all: true` so it
 * can classify every address; the single form is kept so any other caller of
 * the transport gets the shape `node:http` may pass (probe 1 recorded
 * `all: true` on all three runtimes).
 *
 * @param hostname - The name to resolve
 * @param options - The requested form
 * @param callback - Settled once, with the records or the error
 */
export const nodeDnsLookup: IGuardedLookup = (hostname, options, callback) => {
  if (options.all === true) {
    nodeDns.lookup(hostname, { all: true }, (error, addresses) => {
      // `addresses` is typed non-optional but arrives undefined on error; the
      // caller reads only the error in that case.
      callback(
        error,
        (addresses ?? []).map((entry) => ({ address: entry.address, family: entry.family })),
      );
    });
    return;
  }
  const wanted = options.family;
  nodeDns.lookup(
    hostname,
    typeof wanted === 'number' ? { family: wanted } : {},
    (error, address, family) => {
      callback(error, address, family);
    },
  );
};

// ---------------------------------------------------------------------------
// Per-call helpers
// ---------------------------------------------------------------------------

/**
 * Builds the validating lookup for one call: every address
 * the answer carries is classified, and ONE refused address refuses the whole
 * request — a refused address inside a public answer is a misconfiguration or
 * an attack, and the lookup pins what the socket may connect to. The callback
 * is answered in the form it asked for, so the transport's `node:http`
 * contract holds on every runtime.
 *
 * @param deps - The raw lookup and address policy
 * @param settings - The resolved creation options, carrying an optional resolver
 * @param origin - The request origin, for the refusal error
 * @returns A `node:dns`-shaped lookup that refuses internal answers
 */
function createValidatingLookup(
  deps: IGuardedFetchDependencies,
  settings: IResolvedGuardedFetchOptions,
  origin: string,
): IGuardedLookup {
  // Async, so a resolver that throws or answers something else than a list of
  // addresses rejects here and reaches the caller as the request's error.
  const resolveAddresses = async (hostname: string): Promise<readonly string[]> => {
    if (settings.resolver === undefined) return lookupAll(deps, hostname);
    const addresses: unknown = await settings.resolver.resolveHost(hostname);
    if (!Array.isArray(addresses) || !addresses.every((entry) => typeof entry === 'string')) {
      throw new TypeError(
        "createGuardedFetch: the 'resolver' must answer a list of address strings.",
      );
    }
    return addresses;
  };

  return (hostname, options, callback) => {
    resolveAddresses(hostname).then(
      (addresses) => {
        const refused = addresses.find((address) => !deps.isPublicAddress(address));
        if (refused !== undefined) {
          callback(
            new OutboundRequestRefusedError('address', origin, {
              address: refused,
              range: deps.addressRangeOf(refused),
            }),
            [],
          );
          return;
        }
        if (addresses.length === 0) {
          callback(
            Object.assign(new Error(`no address resolved for '${hostname}'`), {
              code: 'ENOTFOUND',
            }),
            [],
          );
          return;
        }
        if (options.all === true) {
          callback(
            null,
            addresses.map((address) => ({ address, family: familyOf(address) })),
          );
          return;
        }
        const wanted = options.family;
        const address =
          addresses.find((candidate) => familyOf(candidate) === wanted) ?? addresses[0]!;
        callback(null, address, familyOf(address));
      },
      (error: unknown) => {
        callback(asError(error), []);
      },
    );
  };
}

/**
 * Reads every address the raw lookup answers for a name, in the `all` form.
 *
 * @param deps - The raw lookup
 * @param hostname - The name to resolve
 * @returns The address literals, possibly empty
 */
function lookupAll(deps: IGuardedFetchDependencies, hostname: string): Promise<readonly string[]> {
  return new Promise<readonly string[]>((resolve, reject) => {
    deps.lookup(hostname, { all: true }, (error, address) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(Array.isArray(address) ? address.map((entry) => entry.address) : []);
    });
  });
}

/** The family of an address literal, as `node:dns` numbers it. Every address here passed the classifier, so it is `4` or `6`. */
function familyOf(address: string): number {
  return isIP(address);
}

/**
 * Cancels an unread transport body, destroying its socket. A cancel that
 * rejects is dropped: the refusal that led here is the outcome that matters,
 * and a dead socket surfaces on its own.
 *
 * @param body - The transport body, when the response carries one
 */
function discard(body: ReadableStream<Uint8Array> | null): void {
  if (body !== null) {
    void body.cancel().catch(() => {});
  }
}

/** Narrows an unknown rejection to an `Error` for a lookup callback. */
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Reads a signal's `aborted` through a function boundary: the entry check
 * narrows the property for the rest of the call, and later re-checks (after
 * awaits that can miss the not-yet-armed listener) must see the live value.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Ends the buffering of a request body on a refusal: a body the caller handed
 * over directly (a ReadableStream or an async-iterable `init.body`) is
 * cancelled, so the caller's own stream learns the call was refused; every
 * other body — the stream undici derives for a `Request` input or encodes for
 * a FormData or a Blob — has only its reader lock released, because undici's
 * FormData encoder keeps enqueuing into a cancelled stream and the resulting
 * unhandled `ERR_INVALID_STATE` crashes Node. A refused call
 * was never sent, so the caller's body stays theirs to close.
 *
 * @param reader - The guard's reader over the request body
 * @param cancel - Whether the body may be cancelled
 * @param reason - The abort reason or cancellation cause for the cancellation
 */
function releaseRequestBodyReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  cancel: boolean,
  reason: unknown,
): void {
  if (cancel) {
    void reader.cancel(reason).catch(() => {});
    return;
  }
  // Release the lock instead of cancelling: cancelling a stream undici built
  // for a FormData leaves its detached encoder enqueuing into a closed
  // stream, and the resulting unhandled `ERR_INVALID_STATE` crashes Node.
  // A release with an in-flight read settles that read without touching the
  // stream.
  try {
    reader.releaseLock();
  } catch {
    // The lock is already released — nothing to release.
  }
}

/**
 * The rejection for a response head the guard cannot turn into a web
 * `Response` — a status outside 200–599, or a reason phrase with a control
 * byte. The same `TypeError` shape `fetch` produces for such a response, and
 * NOT a refusal: the endpoint answered, it just answered invalidly.
 *
 * @param origin - The request origin, for the message
 * @param status - The invalid status the endpoint answered
 * @param cause - The `Response` constructor's own RangeError/TypeError
 * @returns The `TypeError` to reject the guarded call with
 */
function invalidResponse(origin: string, status: number, cause: unknown): TypeError {
  return new TypeError(
    `the response from '${origin}' is not a valid HTTP response (status ${status})`,
    { cause },
  );
}

/** Parses the call target, whatever shape the caller passed. */
function parseTargetUrl(input: string | URL | Request): URL {
  try {
    return new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  } catch {
    // The parser's own error names the input (its message carries the whole
    // URL and undici attaches it as `input`): the caller's input must never
    // appear in this rejection's message, cause or fields.
    throw new TypeError('Invalid URL');
  }
}

/**
 * The IP literal a URL hostname names, without its IPv6 brackets, or `null`
 * when the hostname is a name the lookup must answer.
 */
function literalHostOf(hostname: string): string | null {
  const unbracketed =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return isIP(unbracketed) === 0 ? null : unbracketed;
}

/**
 * Copies request headers, dropping `host`, which `fetch` forbids a caller to
 * set, and `accept-encoding`: the guard reads identity encoding, so a caller
 * asking for gzip would get opaque compressed bytes whose size the cap could
 * not meaningfully bound.
 */
function requestHeadersOf(headers: Headers): Headers {
  const requestHeaders = new Headers();
  headers.forEach((value, name) => {
    if (name !== 'host' && name !== 'accept-encoding') {
      requestHeaders.append(name, value);
    }
  });
  return requestHeaders;
}

/**
 * The byte length of a caller body whose length is known without reading it,
 * or `null` when it is not (a stream). Strings and URLSearchParams are UTF-8
 * encoded, ArrayBuffer views carry `byteLength`, a Blob carries `size`, a
 * FormData is sized by {@linkcode formDataLowerBound} (a lower bound on its
 * encoded size), and a missing body is zero bytes.
 *
 * @param body - The caller's `init.body`, when one was given
 * @returns The body's byte length, or `null` when it cannot be known up front
 */
function knownRequestBodyBytes(body: RequestInit['body']): number | null {
  if (body === null || body === undefined) {
    return 0;
  }
  if (typeof body === 'string') {
    return new TextEncoder().encode(body).byteLength;
  }
  if (body instanceof URLSearchParams) {
    return new TextEncoder().encode(body.toString()).byteLength;
  }
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return body.byteLength;
  }
  if (body instanceof Blob) {
    return body.size;
  }
  if (body instanceof FormData) {
    return formDataLowerBound(body);
  }
  return null;
}

/**
 * The fewest bytes the multipart encoders of Node, Bun and Deno add, measured
 * on each: a string part's headers and boundary line (Node and Deno, 81; Bun
 * 103), a file part's less its content type (Node, 97 for an empty filename, which
 * it sends without `; filename=""`, and 110 otherwise; Deno 110; Bun 132),
 * the content type an untyped file is sent with, and the closing boundary
 * (Deno, 36; Node 38; Bun 60). The smallest of each keeps the estimate below
 * the encoded size on every runtime.
 */
const FORM_STRING_PART_MIN_BYTES = 81;
const FORM_FILE_PART_MIN_BYTES = 97;
const FORM_DEFAULT_FILE_TYPE = 'application/octet-stream';
const FORM_CLOSING_MIN_BYTES = 36;

/**
 * A lower bound on a FormData's encoded size: every name, string value,
 * filename and content type as UTF-8 bytes, every file by its `size`, plus
 * the fewest bytes any runtime's encoder adds per part. It is never above the
 * encoded size, so a form that fits is never refused here. What it leaves out
 * is the escaping of quotes and line breaks in names and filenames (a quote
 * becomes three bytes, a line break six) and LF becoming CRLF in string values, so the encoded body
 * can still be larger: the exact size is checked after encoding.
 *
 * @param body - The caller's form
 * @returns Bytes the encoded body has at least
 */
export function formDataLowerBound(body: FormData): number {
  const encoder = new TextEncoder();
  let total = FORM_CLOSING_MIN_BYTES;
  body.forEach((value, name) => {
    total += encoder.encode(name).byteLength;
    if (typeof value === 'string') {
      total += FORM_STRING_PART_MIN_BYTES + encoder.encode(value).byteLength;
      return;
    }
    const type = value.type === '' ? FORM_DEFAULT_FILE_TYPE : value.type;
    total +=
      FORM_FILE_PART_MIN_BYTES +
      encoder.encode(value.name).byteLength +
      encoder.encode(type).byteLength +
      value.size;
  });
  return total;
}

/** The declared `Content-Length`, or `null` when absent or not a byte count. */
function declaredContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length');
  if (raw === null) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Flattens a `Headers` into `node:http` outgoing headers. The normalised
 * request's headers carry one entry per name — undici combines repeated names
 * into one comma-joined value in the Request constructor — so the mapping is
 * direct, with no duplicate arms to maintain.
 */
function outgoingHeadersOf(headers: Headers): OutgoingHttpHeaders {
  const outgoing: OutgoingHttpHeaders = {};
  headers.forEach((value, name) => {
    outgoing[name] = value;
  });
  return outgoing;
}

/** Copies response headers from the incoming message, duplicates included. */
function headersOf(incoming: nodeHttp.IncomingMessage): Headers {
  const headers = new Headers();
  const raw = incoming.rawHeaders;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    headers.append(raw[index]!, raw[index + 1]!);
  }
  return headers;
}

/**
 * The bounded body: one wrapper stream over the transport's body that errors
 * with `'response-too-large'` the moment the count passes the cap — a body exactly at the cap is delivered whole — and errors with
 * the abort reason when the time bound fires mid-read. Every exit (end,
 * error, overflow, cancel, abort) runs `onDone`, which releases the time
 * bound, and cancels the transport's stream, destroying its socket.
 *
 * Exported as an internal seam (never from the package barrel) so a test can
 * drive the already-aborted entry directly.
 *
 * @param source - The transport's body stream
 * @param cap - The maximum number of bytes the caller may read
 * @param origin - The request origin, for the refusal error
 * @param signal - Aborted on timeout or caller abort; the body errors with its reason
 * @param onDone - Runs once when the body settles by any route
 * @param status - The status the server answered with, for the refusal error
 * @returns The capped, abort-aware body stream
 */
export function guardBody(
  source: ReadableStream<Uint8Array>,
  cap: number,
  origin: string,
  signal: AbortSignal,
  onDone: () => void,
  status: number,
): ReadableStream<Uint8Array> {
  // Assigned in `start`, which the constructor runs synchronously — before an
  // abort observable here can exist.
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let settled = false;
  let counted = 0;
  // The reader is acquired once, with the wrapper, and held for the wrapper's
  // whole life: every exit (abort, overflow, cancel) cancels through it, and
  // the lock it holds is what carries those cancels to the transport stream.
  const reader = source.getReader();

  // `finish` is idempotent by construction rather than by a `settled` check:
  // its three steps (the flag, the listener removal, `onDone` → `dispose`)
  // are each safe to repeat, so no caller needs to run guarded.
  const finish = (): void => {
    settled = true;
    signal.removeEventListener('abort', onAbort);
    onDone();
  };
  // Runs at most once: the internal signal aborts once (the platform ignores
  // later aborts), the listener is `once`, and `finish` removes it on every
  // other exit — so no `settled` check is needed here either.
  const onAbort = (): void => {
    settled = true;
    const error: unknown = signal.reason;
    void reader.cancel(error).catch(() => {});
    controller.error(error);
    onDone();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const wrapper = new ReadableStream<Uint8Array>({
    start(underlying) {
      controller = underlying;
    },
    async pull(underlying) {
      // ReadableStream runs one pull at a time, so the reader has one read in
      // flight and this loop always ends: each pass either enqueues a chunk,
      // closes, errors or returns settled.
      try {
        const next = await reader.read();
        if (settled) {
          // An abort or cancel raced the read; the stream is already settled.
          return;
        }
        if (next.done) {
          finish();
          underlying.close();
          return;
        }
        counted += next.value.byteLength;
        if (counted > cap) {
          finish();
          const error = new OutboundRequestRefusedError('response-too-large', origin, { status });
          void reader.cancel(error).catch(() => {});
          underlying.error(error);
          return;
        }
        underlying.enqueue(next.value);
      } catch (error) {
        // No `settled` check: every setter of the flag (cancel, abort,
        // overflow) also cancels the reader, which RESOLVES an in-flight read
        // with `done` — so this catch cannot run after a settle. Should a
        // runtime diverge, `finish` is idempotent and a redundant
        // `underlying.error` throws inside this pull, where the stream
        // machinery treats it as a no-op.
        finish();
        underlying.error(asError(error));
      }
    },
    cancel(reason) {
      finish();
      void reader.cancel(reason).catch(() => {});
      return Promise.resolve();
    },
  });
  // A listener added to an already-aborted signal never fires: if the abort
  // landed between the transport resolving and this wrapper being built, run
  // the abort path at once, so the body errors with the abort's own reason.
  if (signal.aborted) {
    onAbort();
  }
  return wrapper;
}
