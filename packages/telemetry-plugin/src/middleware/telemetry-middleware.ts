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
  IErrorResponder,
  IRedactionService,
  IRequestContext,
  ISpan,
  ITelemetryService,
  MiddlewareFunction,
  NextFunction,
  SpanAttributeValue,
  TelemetryContext,
} from '@setu-ts/common';
import {
  BAGGAGE_HEADER,
  ERROR_RESPONDER_STATE_KEY,
  fallbackErrorStatus,
  parseBaggage,
} from '@setu-ts/common';
import type { TracerHost } from '../interfaces/index.ts';
import { TELEMETRY_BAGGAGE_STATE_KEY, TELEMETRY_SPAN_KEY } from '../interfaces/index.ts';
import { contextToTraceparent } from '@setu-ts/common';
import { sanitizeUrl } from '../attributes/sanitize-url.ts';
import { filterBaggage } from '../services/filter-baggage.ts';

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
 * The parent context the request span is created under: the extracted trace
 * fields, plus the allowlisted baggage entries when there are any. Baggage a
 * tracer host extracted on its own is dropped.
 *
 * @param extracted - The context the tracer host extracted from the headers
 * @param baggage - The allowlisted request baggage, or `undefined` for none
 * @returns The parent context, never carrying the host's own baggage
 */
function parentContextOf(
  extracted: TelemetryContext,
  baggage: Readonly<Record<string, string>> | undefined,
): TelemetryContext {
  return {
    _opaque: extracted._opaque,
    ...(extracted.traceId !== undefined ? { traceId: extracted.traceId } : {}),
    ...(extracted.spanId !== undefined ? { spanId: extracted.spanId } : {}),
    ...(extracted.traceFlags !== undefined ? { traceFlags: extracted.traceFlags } : {}),
    ...(extracted.tracestate !== undefined ? { tracestate: extracted.tracestate } : {}),
    ...(baggage !== undefined ? { baggage } : {}),
  };
}

/**
 * Records the status a request is served with. The span is an error from 500
 * up and `ok` below 400; a 4xx leaves it unset, because the caller was refused
 * and the service did not fail (the OpenTelemetry HTTP rule for a server span).
 */
function recordStatus(span: ISpan, status: number): void {
  span.setAttribute('http.status_code', status);
  if (status >= 500) {
    span.setStatus('error');
  } else if (status < 400) {
    span.setStatus('ok');
  }
}

/**
 * Creates the request-span middleware.
 *
 * @param service - The `ITelemetryService` to use for span creation
 * @param tracerHost - The `TracerHost` seam for context extraction/injection
 * @param queryParameters - Query-string handling for `http.url`
 * @param redaction - The service used to redact query parameters and baggage attributes
 * @param baggageAllowlist - The compiled W3C baggage allowlist, or
 *   `undefined` when the option is absent — the header is then never read.
 * @param baggageCopyToSpans - Whether to add accepted baggage as request-span
 *   attributes; it takes effect only when `redaction` is given, and adds
 *   nothing (with no warning) without it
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
  baggageAllowlist?: (key: string) => boolean,
  baggageCopyToSpans = false,
): MiddlewareFunction {
  return async (ctx: IRequestContext, next: NextFunction): Promise<void> => {
    const request = ctx.request;
    // The span starts as the request method and is renamed
    // `${method} ${route}` below once the kernel has matched a route template:
    // the OpenTelemetry HTTP semantic conventions name a server span
    // `{method} {http.route}` and fall back to `{method}`; instrumentation must
    // not default to the URI path. The `{method}` part is the request method
    // only when it is one of the KNOWN methods, compared case-sensitively;
    // anything else names its span `HTTP` (see KNOWN_HTTP_METHODS).
    const knownMethod = KNOWN_HTTP_METHODS.has(request.method);
    const nameMethod = knownMethod ? request.method : 'HTTP';

    // Baggage is opt-in. With the option configured, the header is parsed
    // with `common`'s codec (malformed members dropped by the codec, never
    // here) and filtered through the allowlist BEFORE anything is kept or
    // recorded — a key the application did not allow is never stored on the
    // request, never carried on the telemetry context, and never copied to a
    // span. The surviving entries are kept on the request under
    // `TELEMETRY_BAGGAGE_STATE_KEY` and on the extracted context, which the
    // service carries into span activation.
    let allowedBaggage: Readonly<Record<string, string>> | undefined;
    if (baggageAllowlist !== undefined) {
      const accepted = filterBaggage(
        baggageAllowlist,
        parseBaggage(request.headers.get(BAGGAGE_HEADER)),
      );
      ctx.state.set(TELEMETRY_BAGGAGE_STATE_KEY, accepted);
      if (Object.keys(accepted).length > 0) {
        allowedBaggage = accepted;
      }
    }

    // Extract incoming parent context via TracerHost.
    const extractedContext: TelemetryContext = tracerHost.extractContext(request.headers);
    // Baggage on the parent context comes only from the allowlisted header
    // entries: whatever a tracer host extracted itself is never carried.
    const parentContext = parentContextOf(extractedContext, allowedBaggage);

    // A thrown error served as a 4xx, held until the span has ended: letting
    // it pass through withSpan would mark the span as an error.
    let refusal: { readonly error: unknown } | undefined;

    // N4 fix: pass parentContext directly (no bridge).
    // Capture the span's context synchronously by returning it from withSpan.
    const spanContext = await service.withSpan(
      nameMethod,
      async (span) => {
        // Store the span on ctx.state for downstream consumers.
        ctx.state.set(TELEMETRY_SPAN_KEY, span);

        // Apply the configured redaction service before recording accepted baggage.
        if (baggageCopyToSpans && redaction !== undefined && allowedBaggage !== undefined) {
          const redacted = redaction.redactRecord(allowedBaggage);
          const attributes: Record<string, SpanAttributeValue> = {};
          for (const [key, value] of Object.entries(redacted)) {
            if (
              typeof value === 'string' ||
              typeof value === 'number' ||
              typeof value === 'boolean'
            ) {
              attributes[key] = value;
            }
          }
          span.setAttributes(attributes);
        }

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
        } catch (error) {
          // The status the client gets: the error handler's when one is
          // installed, else the kernel's fallback rule. From 500 up, withSpan
          // marks the span and records the exception, exactly once.
          const responder = ctx.state.get(ERROR_RESPONDER_STATE_KEY) as IErrorResponder | undefined;
          const status = responder?.statusFor?.(error) ?? fallbackErrorStatus(error);
          if (status >= 500) {
            span.setAttribute('http.status_code', status);
            throw error;
          }
          recordStatus(span, status);
          refusal = { error };
          return undefined;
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

        recordStatus(span, ctx.response.snapshot().status);

        // withSpan owns span.end() exactly once — no redundant end() here.
        // Return the span's context for response header injection.
        return span.spanContext();
      },
      { kind: 'server', parentContext },
    );
    if (refusal !== undefined) throw refusal.error;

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
