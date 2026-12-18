/**
 * The telemetry plugin's documented test seam: a `TracerHost` built over
 * `@opentelemetry/sdk-trace` with an in-memory exporter, supplied to
 * `TelemetryPlugin({ tracerProviderFactory })`. The sampler mirrors the
 * plugin's own composition — a parent-based wrapper around a trace-id ratio —
 * so a test that passes a remote parent sees exactly the production decision
 * with the ratio the member configures.
 *
 * @module
 */
import { context, trace, isSpanContextValid } from '@opentelemetry/api';
import type { Context, Span } from '@opentelemetry/api';
import { contextToTraceparent, extractContextFromHeaders } from '@setu-ts/common';
import type { TelemetryContext } from '@setu-ts/common';
import type { TracerHost } from '@setu-ts/telemetry-plugin';

/** The in-memory exporter's finished span, narrowed to what the tests read. */
export interface FinishedSpan {
  readonly name: string;
  readonly traceId: string;
}

/** The host beside its observation surface, for assertions and shutdown. */
export interface RecordingTelemetry {
  readonly host: TracerHost;
  /** Spans exported so far; the simple processor exports each span as it ends. */
  readonly finishedSpans: readonly FinishedSpan[];
  /** Forces the provider to flush; resolves when every ended span is exported. */
  readonly flush: () => Promise<void>;
  /** Shuts the provider down; call once per application, after `app.stop()`. */
  readonly shutdown: () => Promise<void>;
}

/** One global context manager per process: a second registration is refused. */
let contextManagerReady: Promise<void> | undefined;

/**
 * Registers OTel's async-local-storage context manager once per process, so
 * `activate` keeps the active span across `await`s.
 */
async function ensureContextManager(): Promise<void> {
  contextManagerReady ??= (async () => {
    const hooks = await import('@opentelemetry/context-async-hooks');
    context.setGlobalContextManager(new hooks.AsyncLocalStorageContextManager());
  })();
  await contextManagerReady;
}

/**
 * Builds the recording host: a parent-based sampler over `ratio`, exporting
 * into an in-memory exporter the tests read.
 *
 * @param ratio - The root-span sampling ratio the member configures
 * @returns The host, its finished spans, and its lifecycle
 */
export async function createRecordingTelemetry(ratio: number): Promise<RecordingTelemetry> {
  await ensureContextManager();
  const [sdk, resources] = await Promise.all([
    import('@opentelemetry/sdk-trace'),
    import('@opentelemetry/resources'),
  ]);

  const exporter = new sdk.InMemorySpanExporter();
  const provider = new sdk.TracerProvider({
    resource: resources.resourceFromAttributes({ 'service.name': 'orders-test' }),
    sampler: new sdk.ParentBasedSampler({ root: new sdk.TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [new sdk.SimpleSpanProcessor({ exporter })],
  });
  const tracer = provider.getTracer('orders-test');

  // The key the activated context carries the allowlisted baggage under. This
  // host both installs and reads it, so a module-local Symbol is enough.
  const baggageKey = Symbol('orders-test.baggage');

  const host: TracerHost = {
    startSpan(name, spanOptions) {
      const otelOptions: Record<string, unknown> = {};
      if (spanOptions?.attributes !== undefined) otelOptions.attributes = spanOptions.attributes;
      if (spanOptions?.kind !== undefined) otelOptions.kind = spanOptions.kind;
      if (spanOptions?.root === true) {
        otelOptions.root = true;
        return tracer.startSpan(name, otelOptions);
      }
      const parent = spanOptions?.parentContext;
      let parentContext: Context | undefined;
      if (
        parent?.traceId !== undefined &&
        parent.spanId !== undefined &&
        isSpanContextValid({ traceId: parent.traceId, spanId: parent.spanId, traceFlags: 1 })
      ) {
        const remote = trace.wrapSpanContext({
          traceId: parent.traceId,
          spanId: parent.spanId,
          traceFlags: Number.parseInt(parent.traceFlags ?? '01', 16),
          isRemote: true,
        });
        parentContext = trace.setSpan(context.active(), remote);
      }
      return tracer.startSpan(name, otelOptions, parentContext);
    },
    // eslint-disable-next-line require-await -- TracerHost.activate is async by contract; context.with itself propagates the async fn
    async activate<T>(
      span: unknown,
      fn: () => Promise<T>,
      baggage?: Readonly<Record<string, string>>,
    ): Promise<T> {
      let active: Context = trace.setSpan(context.active(), span as Span);
      if (baggage !== undefined && Object.keys(baggage).length > 0) {
        active = active.setValue(baggageKey, { ...baggage });
      }
      return context.with(active, fn);
    },
    activeSpanContext() {
      const active = trace.getSpanContext(context.active());
      if (active === undefined || !isSpanContextValid(active)) return undefined;
      return {
        traceId: active.traceId,
        spanId: active.spanId,
        traceFlags: active.traceFlags.toString(16).padStart(2, '0'),
      };
    },
    activeBaggage() {
      const carried: unknown = context.active().getValue(baggageKey);
      if (typeof carried !== 'object' || carried === null) return {};
      const entries: Record<string, string> = {};
      for (const [key, value] of Object.entries(carried as Record<string, unknown>)) {
        if (typeof value === 'string') entries[key] = value;
      }
      return entries;
    },
    extractContext(headers: Headers): TelemetryContext {
      // common's parser: traceparent + tracestate, the same codec production reads.
      return extractContextFromHeaders(headers);
    },
    injectContext(context: TelemetryContext): Record<string, string> {
      const header = contextToTraceparent(context);
      return header === null ? {} : { traceparent: header };
    },
    shutdown: () => provider.shutdown(),
    forceFlush: () => provider.forceFlush(),
  };

  return {
    host,
    get finishedSpans() {
      return exporter
        .getFinishedSpans()
        .map((span) => ({ name: span.name, traceId: span.spanContext().traceId }));
    },
    flush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}
