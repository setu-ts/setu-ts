/**
 * Request-span middleware for the telemetry plugin.
 *
 * Registers at priority 30 (inside metrics at 20, outside auth at 300).
 * Wraps every inbound HTTP request in a server span with W3C `traceparent`
 * / `tracestate` propagation.
 *
 * @module
 * @since 0.2.0
 */

import type {
  IRedactionService,
  IRequestContext,
  ITelemetryService,
  MiddlewareFunction,
  NextFunction,
  TelemetryContext,
} from '@setu-ts/common';
import type { TracerHost } from '../interfaces/index.ts';
import { TELEMETRY_SPAN_KEY } from '../interfaces/index.ts';
import { contextToTraceparent } from '@setu-ts/common';
import { sanitizeUrl } from '../attributes/sanitize-url.ts';

/**
 * The most characters of an unknown method kept in `http.request.method_original`.
 * A runtime may accept a token method tens of kilobytes long (Deno does), and
 * the attribute is client text, so only its first 64 characters are recorded.
 */
const METHOD_ORIGINAL_MAX_LENGTH = 64;

/**
 * The HTTP methods the OpenTelemetry HTTP semantic conventions recognise for
 * the `{method}` part of a server span name, compared case-sensitively. The
 * runtime does not refuse an arbitrary method name, so a request whose method
 * is not one of these names its span `HTTP`: an unknown method cannot mint an
 * unbounded set of span names. The built-in adapters and `inject()` upper-case
 * the method before middleware runs. `IApplication.dispatch()` keeps the
 * `Request`'s method, which the Fetch standard upper-cases only for DELETE,
 * GET, HEAD, OPTIONS, POST and PUT, and a custom adapter passes its own; so a
 * lower-case `patch` names its span `HTTP`.
 *
 * @internal
 */
const KNOWN_HTTP_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'CONNECT',
  'TRACE',
]);

/**
 * Creates the request-span middleware.
 *
 * @param service - The `ITelemetryService` to use for span creation
 * @param tracerHost - The `TracerHost` seam for context extraction/injection
 * @returns A middleware function
 *
 * @example
 * ```typescript
 * const middleware = telemetryMiddleware(telemetry, tracerHost);
 * ctx.middleware.add(middleware, { priority: 30, name: 'telemetry-middleware' });
 * ```
 */
export function telemetryMiddleware(
  service: ITelemetryService,
  tracerHost: TracerHost,
  queryParameters: 'omit' | 'redact' = 'omit',
  redaction?: IRedactionService,
): MiddlewareFunction {
  return async (ctx: IRequestContext, next: NextFunction): Promise<void> => {
    const request = ctx.request;
    // The span starts as the request method and is renamed
    // `${method} ${route}` below once the kernel has matched a route template:
    // the OpenTelemetry HTTP semantic conventions name a server span
    // `{method} {http.route}` and fall back to `{method}`; instrumentation must
    // not default to the URI path. The `{method}` part is the request method
    // only when it is one of the KNOWN methods, compared case-sensitively;
    // anything else names the span `HTTP` (see KNOWN_HTTP_METHODS).
    const knownMethod = KNOWN_HTTP_METHODS.has(request.method);
    const nameMethod = knownMethod ? request.method : 'HTTP';

    // Extract incoming parent context via TracerHost.
    const parentContext: TelemetryContext = tracerHost.extractContext(request.headers);

    // N4 fix: pass parentContext directly (no bridge).
    // Capture the span's context synchronously by returning it from withSpan.
    const spanContext = await service.withSpan(
      nameMethod,
      async (span) => {
        // Store the span on ctx.state for downstream consumers.
        ctx.state.set(TELEMETRY_SPAN_KEY, span);

        // Set HTTP attributes.
        // An unknown method is recorded as `_OTHER`, with the raw value in
        // `http.request.method_original` — following the OpenTelemetry
        // `http.request.method` rule, applied to the `http.method` key this
        // plugin still emits — so `http.method` stays bounded; the raw value
        // keeps only its first METHOD_ORIGINAL_MAX_LENGTH characters.
        span.setAttribute('http.method', knownMethod ? request.method : '_OTHER');
        if (!knownMethod) {
          span.setAttribute(
            'http.request.method_original',
            request.method.slice(0, METHOD_ORIGINAL_MAX_LENGTH),
          );
        }
        span.setAttribute('http.url', sanitizeUrl(request.url, queryParameters, redaction));

        try {
          await next();
        } finally {
          // The kernel sets `ctx.route` at route dispatch — the terminal of
          // the global pipeline, inside `next()` — so the template is
          // readable only here. The rename runs on the throw path too, before
          // withSpan ends the span; a request answered before dispatch (a 404,
          // or a later global middleware responding) keeps the bare-method
          // name and no `http.route`, the semantic-conventions fallback.
          const route = ctx.route;
          if (route !== undefined && route.length > 0) {
            span.setAttribute('http.route', route);
            span.updateName?.(`${nameMethod} ${route}`);
          }
        }

        // After next(), set the status code from the response snapshot.
        // When next() throws, control propagates out of this callback to
        // TelemetryService.withSpan, which owns the error path (setStatus
        // 'error' + recordException + end) exactly once — so the status-code
        // bookkeeping below is intentionally skipped on the throw path.
        const snapshot = ctx.response.snapshot();
        span.setAttribute('http.status_code', snapshot.status);

        if (snapshot.status >= 400) {
          span.setStatus('error');
        } else {
          span.setStatus('ok');
        }

        // withSpan owns span.end() exactly once — no redundant end() here.
        // Return the span's context for response header injection.
        return span.spanContext();
      },
      { kind: 'server', parentContext },
    );

    // A1 fix: reuse contextToTraceparent instead of hand-building the header.
    // This avoids the duplication that let F7 in (numeric traceFlags never
    // normalized to 2-hex string). OtelSpan.spanContext() already normalizes
    // traceFlags to string, so contextToTraceparent receives a valid context.
    if (spanContext && spanContext.traceId && spanContext.spanId) {
      const traceparent = contextToTraceparent(spanContext as TelemetryContext);
      if (traceparent) {
        ctx.response.header('traceparent', traceparent);
      }
    }
  };
}
