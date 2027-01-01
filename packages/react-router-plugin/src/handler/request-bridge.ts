/**
 * Request/Response bridge — maps kernel types to web types and back.
 *
 * @module
 * @since 0.1.0
 */

import type { HandlerResult } from '@setu-ts/common';
import { publicRequestUrl } from '@setu-ts/common';
import type {
  IRequestContext,
  PopulateLoadContext,
  RouterLoadContext,
  SsrRequestHandler,
} from '../interfaces/index.ts';
import { withEqualsSigns } from './form-bytes.ts';
import { applyDefaultLoadContext, sealCspNonce } from './load-context.ts';

/** Statuses whose responses never have a body, and which `Response` refuses one for. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

/**
 * Copies headers with `content-length` set to a rewritten body's new length.
 * The original headers are never mutated.
 */
function headersWithLength(original: Headers, length: number): Headers {
  const copy = new Headers(original);
  copy.set('content-length', String(length));
  return copy;
}

/**
 * Bridges a kernel `IRequestContext` into a web `Request`, invokes the RR
 * handler, and maps the resulting web `Response` back onto `ctx.response`.
 *
 * Returns the `HandlerResult` for the route handler to return.
 *
 * @param ctx - The kernel request context
 * @param handler - The React Router request handler
 * @param createLoadContext - Factory for the per-request context provider
 * @param populateLoadContext - Optional hook adding app values to the context
 * @returns The `HandlerResult` produced by writing the response back
 * @since 0.1.0
 */
export async function bridgeRequestToRR(
  ctx: IRequestContext,
  handler: SsrRequestHandler,
  createLoadContext: () => RouterLoadContext,
  populateLoadContext?: PopulateLoadContext,
): Promise<HandlerResult> {
  // A fresh provider per request — React Router requires a real
  // `RouterContextProvider` instance and rejects anything else with a 500.
  const loadContext = createLoadContext();
  applyDefaultLoadContext(ctx, loadContext);
  await populateLoadContext?.(ctx, loadContext);

  // Buffer the body only for methods that carry one. A web `Request` throws
  // when constructed with a GET/HEAD method and a non-null body, so the body
  // key is omitted entirely for those methods (SSR document loads are GET).
  const method = ctx.request.method.toUpperCase();
  let body: Uint8Array | undefined;
  let headers: Headers = ctx.request.headers;
  if (method !== 'GET' && method !== 'HEAD') {
    const raw = await ctx.request.bytes();
    body = await withEqualsSigns(raw, ctx.request.headers.get('content-type'));
    if (body !== raw && ctx.request.headers.has('content-length')) {
      headers = headersWithLength(ctx.request.headers, body.byteLength);
    }
  }

  const webRequest = new Request(publicRequestUrl(ctx), {
    method: ctx.request.method,
    headers,
    // ctx.signal is always live (M42) — lets RR abort loaders on disconnect.
    signal: ctx.signal,
    // Cast to the web `BodyInit`: a `Uint8Array` is a valid body, but its
    // `ArrayBufferLike` generic does not line up with `BufferSource` directly.
    ...(body !== undefined ? { body: body as BodyInit } : {}),
  });

  // Invoke RR handler.
  const rrResponse = await handler(webRequest, loadContext);
  // The response's headers are now fixed: a later nonce read gets null.
  sealCspNonce(ctx);

  // Map web Response back onto ctx.response.
  return writeRRResponseToContext(ctx, rrResponse);
}

/**
 * Writes a web `Response` back onto the kernel `IRequestContext.response`.
 *
 * Handles status, headers (including `Set-Cookie` via `appendHeader`),
 * and body (streaming or buffered).
 *
 * @param ctx - The kernel request context
 * @param response - The web `Response` from RR
 * @returns The `HandlerResult`
 * @since 0.1.0
 */
async function writeRRResponseToContext(
  ctx: IRequestContext,
  response: Response,
): Promise<HandlerResult> {
  ctx.response.status(response.status);

  // Copy all headers. Set-Cookie uses appendHeader for multi-value;
  // other headers also use appendHeader so repeated header values survive.
  // Cache-Control is the exception: it is SET, so a route's `headers` export
  // replaces the value the session plugin wrote before the route ran instead
  // of merging two directives into one header.
  for (const [key, value] of response.headers.entries()) {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie') {
      // Multiple Set-Cookie values are already combined with `, ` by Headers.entries().
      // Use getSetCookie() for individual cookies below.
    } else if (lower === 'cache-control') {
      ctx.response.header(key, value);
    } else {
      ctx.response.appendHeader(key, value);
    }
  }

  // Use getSetCookie() for individual Set-Cookie values.
  const setCookies = response.headers.getSetCookie();
  for (const cookie of setCookies) {
    ctx.response.appendHeader('Set-Cookie', cookie);
  }

  // Handle body: stream if ReadableStream, else buffer.
  if (response.body instanceof ReadableStream) {
    return ctx.response.stream(response.body);
  }

  if (response.body === null) {
    // `HEAD` asks what `GET` would answer: without a length from React Router,
    // an empty stream keeps the runtime from stating a length of 0.
    if (
      ctx.request.method.toUpperCase() === 'HEAD' &&
      !NULL_BODY_STATUSES.has(response.status) &&
      !response.headers.has('content-length')
    ) {
      return ctx.response.stream(new Blob([]).stream());
    }
    return ctx.response.send();
  }

  // Buffer non-stream bodies.
  const arrayBuffer = await response.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  return ctx.response.send(bytes);
}
