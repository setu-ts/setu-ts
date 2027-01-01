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
  ISpan,
  ITelemetryService,
  MiddlewareFunction,
  NextFunction,
  SpanAttributeValue,
  TelemetryContext,
} from '@setu-ts/common';
import { BAGGAGE_HEADER, onResponseEnd, parseBaggage, servedStatusOf } from '@setu-ts/common';
import type { TracerHost } from '../interfaces/index.ts';
import { TELEMETRY_BAGGAGE_STATE_KEY, TELEMETRY_SPAN_KEY } from '../interfaces/index.ts';
import { contextToTraceparent } from '@setu-ts/common';
import { urlAttributes } from '../attributes/url-attributes.ts';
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
  span.setAttribute('http.response.status_code', status);
  if (status >= 500) {
    span.setAttribute('error.type', String(status));
    span.setStatus('error');
  }
}

/** Marks an answer below 400 `ok`. This is final: a later `error` no longer counts. */
function recordSuccess(span: ISpan, status: number): void {
  if (status < 400) span.setStatus('ok');
}

/**
 * Creates the request-span middleware.
 *
 * @param service - The `ITelemetryService` to use for span creation
 * @param tracerHost - The `TracerHost` seam for context extraction/injection
 * @param queryParameters - Whether the span carries `url.query`
 * @param redaction - The service used to redact query parameters and baggage attributes
 * @param baggageAllowlist - The compiled W3C baggage allowlist, or
 *   `undefined` when the option is absent — the header is then never read.
 * @param baggageCopyToSpans - Whether to add accepted baggage as request-span
 *   attributes; it takes effect only when `redaction` is given, and adds
 *   nothing (with no warning) without it
 * @param openStreams - Gets a function per streamed answer still open, which ends its span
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
  openStreams?: Set<() => Promise<void>>,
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

    // A thrown error served below 500, held until the span has ended: letting
    // it pass through withSpan would mark the span as an error.
    let refusal: { readonly error: unknown } | undefined;

    // Resolved by the span callback when a streamed answer is ready: the
    // middleware must not wait for its body.
    let resolveAnswered: (() => void) | undefined;
    const answered = new Promise<void>((resolve) => {
      resolveAnswered = resolve;
    });

    const done = service.withSpan(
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
        // `http.request.method_original`, as the OpenTelemetry conventions ask,
        // so `http.request.method` stays bounded; the raw value keeps only its
        // first METHOD_ORIGINAL_MAX_LENGTH characters.
        span.setAttribute('http.request.method', knownMethod ? request.method : '_OTHER');
        if (!knownMethod) {
          span.setAttribute(
            'http.request.method_original',
            request.method.slice(0, METHOD_ORIGINAL_MAX_LENGTH),
          );
        }
        span.setAttributes(urlAttributes(request.url, queryParameters, redaction));

        let thrown: { readonly error: unknown } | undefined;
        try {
          await next();
        } catch (error) {
          thrown = { error };
        }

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

        // The status the client gets: the one shared rule (`servedStatusOf`).
        // From 500 up a real fault marks the span an error, exactly once —
        // through `recordStatus` here and through withSpan's own catch when
        // the fault is rethrown below.
        const status = servedStatusOf(ctx, thrown);
        recordStatus(span, status);

        // The header goes on the answer this middleware leaves, an error
        // answer included, but never before `next()`: a cached answer would
        // store it.
        const context = span.spanContext();
        if (context.traceId && context.spanId) {
          const traceparent = contextToTraceparent(context as TelemetryContext);
          if (traceparent) ctx.response.header('traceparent', traceparent);
        }

        if (thrown !== undefined) {
          if (status >= 500) {
            // A fault rejects through withSpan, which marks the span as an
            // error and records the exception, exactly once.
            throw thrown.error;
          }
          recordSuccess(span, status);
          refusal = { error: thrown.error };
          return undefined;
        }

        // The span of a streamed answer stays open until its body has ended. A
        // body that broke marks it an error, as a 500 answer is marked above,
        // unless the client caused it, such as one that reads too slowly.
        let broke = false;
        let bodyEnded: (() => void) | undefined;
        const bodyEnd = new Promise<void>((resolve) => {
          bodyEnded = resolve;
        });
        const streamed = onResponseEnd(ctx.response, (end, error) => {
          broke = end === 'failed' && servedStatusOf(ctx, { error }) >= 500;
          bodyEnded?.();
        });
        if (streamed) {
          resolveAnswered?.();
          const endNow = async (): Promise<void> => {
            bodyEnded?.();
            await done;
          };
          openStreams?.add(endNow);
          await bodyEnd;
          openStreams?.delete(endNow);
        }
        if (broke) span.setStatus('error');
        else recordSuccess(span, status);
        // withSpan owns span.end() exactly once — no redundant end() here.
        return context;
      },
      { kind: 'server', parentContext },
    );

    // Only a streamed answer resolves `answered`. Any other request continues
    // when its span has ended: a 5xx rejects through withSpan, a 4xx resolves
    // and rethrows below.
    await Promise.race([answered, done]);
    // The body may still be streaming, so `done` can settle after this point;
    // give its rejection a handler so it can never become an unhandled one.
    done.catch(() => undefined);
    if (refusal !== undefined) throw refusal.error;
  };
}
