/**
 * Telemetry contract — framework-owned types for distributed tracing.
 *
 * These interfaces are intentionally NOT re-exports of `@opentelemetry/api`
 * enums; `common` has zero dependencies and must stay importable without the
 * OTel SDK installed. The telemetry-plugin translates these framework types
 * to OTel types at the implementation seam.
 *
 * @module
 * @since 0.2.0
 */

/**
 * Span status — whether the span completed successfully or not.
 *
 * @since 0.2.0
 */
export type SpanStatus = 'ok' | 'error' | 'unset';

/**
 * The kind of span. Maps to OTel `SpanKind` at the implementation boundary.
 *
 * @since 0.2.0
 */
export type SpanKind = 'internal' | 'server' | 'client' | 'producer' | 'consumer';

/**
 * Attribute value — a span attribute can be a primitive or an array of primitives.
 *
 * @since 0.2.0
 */
export type SpanAttributeValue =
  string | number | boolean | ReadonlyArray<string | number | boolean>;

/**
 * Options for span creation.
 *
 * @since 0.2.0
 */
export interface SpanOptions {
  /** The span kind (defaults to `'internal'`). */
  readonly kind?: SpanKind;
  /** Initial attributes to set on the span. */
  readonly attributes?: Readonly<Record<string, SpanAttributeValue>>;
  /**
   * Optional parent context for span parenting.
   *
   * The built-in telemetry service takes baggage from an explicit parent,
   * with no entries when that parent carries none. An implicit child inherits
   * active baggage. A span started with `root: true` starts with empty baggage.
   *
   * @since 0.2.0
   */
  readonly parentContext?: TelemetryContext;
  /**
   * Optional linked contexts, each attached to the started span as an
   * OpenTelemetry span link.
   *
   * Use it for a span that summarizes many causally independent inputs — a
   * batch consumer span linking every message's propagated context, for one —
   * instead of parenting to one of them. The real implementation converts each
   * context exactly as it converts {@linkcode SpanOptions.parentContext} and
   * passes them to the tracer's `startSpan`, skipping an invalid context; an
   * implementation that ignores them starts the span without links. The
   * OpenTelemetry SDK keeps at most `linkCountLimit` links per span (128 by
   * default): each link past the limit drops the OLDEST, so only the last
   * contexts of a longer list stay linked.
   *
   * @since 0.14.0
   */
  readonly links?: readonly TelemetryContext[];
  /**
   * Starts the span as the ROOT of a new trace, ignoring both
   * {@linkcode SpanOptions.parentContext} and whatever span is active.
   *
   * Use it for work that has no causal parent of its own but may run inside
   * an unrelated span — a background sweep started from inside a request,
   * for one — so the span is not attributed to that request.
   *
   * Optional for implementors: an `ITelemetryService` implementation that
   * ignores it starts the span under the ACTIVE span (or under
   * `parentContext` when that carries both ids).
   *
   * @since 0.9.0
   */
  readonly root?: boolean;
}

/**
 * Opaque marker symbol for {@link TelemetryContext}.
 *
 * @since 0.2.0
 */
export const TELEMETRY_CONTEXT_OPAQUE: unique symbol = Symbol.for('he.telemetry.context');

/**
 * Opaque handle representing the parent context for span creation.
 *
 * In the real (OTel-backed) implementation this wraps the OTel `Context`.
 * In noop mode it is unused but still accepted for API parity.
 *
 * Carries the W3C Trace Context fields extracted from incoming `traceparent`
 * / `tracestate` headers so the real `TracerHost` can use them to parent spans.
 *
 * @since 0.2.0
 */
export interface TelemetryContext {
  /** Internal marker — consumers must not inspect this type. */
  readonly _opaque: typeof TELEMETRY_CONTEXT_OPAQUE;
  /** 32-character lowercase hex trace ID (W3C format). */
  readonly traceId?: string;
  /** 16-character lowercase hex parent span ID (W3C format). */
  readonly spanId?: string;
  /** 2-character lowercase hex trace flags (W3C format). */
  readonly traceFlags?: string;
  /** Raw `tracestate` header value, if present. */
  readonly tracestate?: string;
  /**
   * The W3C baggage entries this context carries, decoded, each key inside the
   * telemetry plugin's allowlist. Absent when baggage is not configured, and
   * always empty of any key the allowlist refused — baggage crosses trust
   * boundaries, so only the keys the application allowed are ever kept here
   * (W3C Baggage, security considerations).
   *
   * @since 0.14.0
   */
  readonly baggage?: Readonly<Record<string, string>>;
}

/**
 * A span represents a single operation within a trace.
 *
 * @since 0.2.0
 */
export interface ISpan {
  /**
   * Sets a single attribute on the span.
   *
   * @param key - Attribute name
   * @param value - Attribute value
   * @returns This span, for chaining
   */
  setAttribute(key: string, value: SpanAttributeValue): this;

  /**
   * Sets multiple attributes on the span.
   *
   * @param attributes - Key-value map of attributes
   * @returns This span, for chaining
   */
  setAttributes(attributes: Readonly<Record<string, SpanAttributeValue>>): this;

  /**
   * Renames the span, e.g. once the matched route template is known.
   *
   * Optional: a span without it keeps its start name.
   *
   * @param name - The new span name
   * @returns This span, for chaining
   * @since 0.14.0
   */
  updateName?(name: string): this;

  /**
   * Sets the status of the span.
   *
   * @param status - The span status
   */
  setStatus(status: SpanStatus): void;

  /**
   * Records an exception on this span.
   *
   * @param error - The error to record
   */
  recordException(error: Error): void;

  /**
   * Ends the span. Must be called exactly once.
   */
  end(): void;

  /**
   * Returns the span's context (traceId, spanId, traceFlags).
   *
   * Used by the middleware to inject the span's own `traceparent` into the
   * response header so downstream hops see this server span as the parent.
   *
   * @since 0.2.0
   */
  spanContext(): SpanContext;
}

/**
 * The return type of {@link ISpan.spanContext}.
 *
 * @since 0.2.0
 */
export interface SpanContext {
  /** 32-character lowercase hex trace ID. */
  readonly traceId: string;
  /** 16-character lowercase hex span ID. */
  readonly spanId: string;
  /** 2-character lowercase hex trace flags. */
  readonly traceFlags: string;
  /**
   * The span's `tracestate`, passed on to the next service. Absent when it has none.
   *
   * @since 0.15.0
   */
  readonly tracestate?: string;
}

/**
 * Telemetry service — the primary API for creating spans.
 *
 * The `withSpan` method is the only manual span-creation API; it ensures
 * every span is ended in a `finally` block to prevent leaks.
 *
 * @since 0.2.0
 */
export interface ITelemetryService {
  /**
   * The `service.name` this service exports spans under, so that another
   * exporter can use the same one. Absent when it is not known, for example
   * with an application's own tracer provider.
   *
   * @since 0.15.0
   */
  readonly serviceName?: string;

  /**
   * Creates a span, runs the callback, and ends the span.
   *
   * The span is guaranteed to be ended exactly once, even if the callback
   * throws. The callback receives an {@linkcode ISpan} that it can attach
   * attributes to.
   *
   * @typeParam T - The return type of the callback
   * @param name - The span name
   * @param fn - Callback receiving the span; its return value is forwarded
   * @param options - Optional span options (kind, attributes, parentContext, root)
   * @returns The value returned by `fn`
   *
   * @example
   * ```typescript
   * const telemetry = ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY);
   * const result = await telemetry.withSpan('create-order', async (span) => {
   *   span.setAttribute('order.id', orderId);
   *   return await orderService.create(orderId);
   * });
   * ```
   */
  withSpan<T>(name: string, fn: (span: ISpan) => Promise<T>, options?: SpanOptions): Promise<T>;

  /**
   * Reports the identifiers of the span that is active RIGHT NOW, so a signal
   * emitted outside any span-creating call — a log record, most of all — can
   * name the trace it belongs to.
   *
   * This is the read that joins a log line to a span. {@linkcode withSpan}
   * hands its own span to its callback and nothing else, so without this a
   * consumer that is merely *running inside* a span has no way to ask which
   * one; every signal the framework emits is individually good and mutually
   * unjoinable.
   *
   * Optional, and its ABSENCE is reported rather than substituted. A service
   * that cannot see an active span omits the method, and a consumer then
   * enriches nothing rather than emitting empty identifiers that would join a
   * record to a trace that does not exist. Returning `undefined` from an
   * implemented method is the narrower answer: "I can see, and nothing is
   * running".
   *
   * Implementations must not throw: a caller on the logging path cannot
   * usefully handle a failure to describe the trace, and turning the
   * observability read into an availability fault is strictly worse than
   * emitting an unjoined record. Callers guard anyway (a replaceable
   * capability can be anything), but the contract is no-throw.
   *
   * @returns The active span's identifiers, or `undefined` when no span is
   * active — including when span activation is switched off
   * (`contextPropagation: false`), since nothing is then active to report
   * @since 0.5.0
   */
  activeSpanContext?(): SpanContext | undefined;

  /**
   * Reports the W3C baggage entries carried by the span that is active RIGHT
   * NOW — the entries the telemetry plugin accepted for this request against
   * its allowlist — so an outbound call can propagate them beside its
   * `traceparent` (through `common`'s `traceHeaders`).
   *
   * Like {@linkcode ITelemetryService.activeSpanContext}, this is the read a
   * caller RUNNING INSIDE a span makes from outside the call that created it.
   * Optional, and implemented unconditionally by the built-in service: an
   * answer of `{}` means nothing is carried, an omitted member means the
   * implementation cannot see. Entries were already filtered through the
   * allowlist when they were accepted inbound; this read never re-checks and
   * never throws.
   *
   * @returns The active, allowlisted baggage entries, or `{}` when none is
   * active
   * @since 0.14.0
   */
  activeBaggage?(): Readonly<Record<string, string>>;

  /**
   * Applies the SAME W3C baggage allowlist that gates inbound HTTP to entries
   * delivered out of band (a queue job's headers, a Workers envelope, an
   * outbox row) — the one path the framework's consumer hops share, so a key
   * refused on HTTP is refused here too. When the baggage option is absent the
   * answer is `{}`: delivered baggage is not restored at all.
   *
   * The entries are `{ [key]: value }` as parsed from the delivered header;
   * the answer keeps only the accepted keys, ready to attach to a parent
   * context or forward on a re-publish. No-throw by contract.
   *
   * @param entries - The delivered baggage entries to filter
   * @returns The accepted entries, or `{}` when baggage is off or nothing is
   * accepted
   * @since 0.14.0
   */
  filterDeliveredBaggage?(
    entries: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>>;
}
