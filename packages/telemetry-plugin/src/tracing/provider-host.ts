import {
  contextToTraceparent,
  extractContextFromHeaders,
  OptionalDependencyUnavailableError,
} from '@setu-ts/common';
import type { SpanContext, TelemetryContext } from '@setu-ts/common';
import type {
  OtelTracerProvider,
  TelemetryPluginOptions,
  TracerHost,
} from '../interfaces/index.ts';
import { normalizeTraceFlags } from './trace-flags.ts';
import { loadAsyncLocalStorageContextManager, registerContextManager } from './context-manager.ts';
import type { ContextManagerOutcome } from './context-manager.ts';

// The OTel API handle shared by wrapped providers.
let _otelApi: OtelApi | null = null;

/**
 * Minimal interface for the @opentelemetry/api module — covers the methods
 * used by the tracer host.
 *
 * @internal
 */
interface OtelApi {
  trace: {
    wrapSpanContext(ctx: {
      traceId: string;
      spanId: string;
      traceFlags: number;
      isRemote?: boolean;
      traceState?: unknown;
    }): unknown;
    setSpan(context: unknown, span: unknown): unknown;
    /**
     * Reads the span the OTel context manager currently holds active — the
     * only way to learn which span is running from outside the `withSpan` call
     * that created it. Returns `undefined` with no context manager
     * registered, which is why `activeSpanContext` below is gated on
     * `contextActivation`.
     */
    getActiveSpan(): { spanContext(): unknown } | undefined;
  };
  context: {
    active(): unknown;
    with<T>(context: unknown, fn: () => Promise<T>): Promise<T>;
    setGlobalContextManager(manager: unknown): boolean;
  };
  /**
   * Mints the context key the request's allowlisted baggage rides.
   * Contexts are immutable key→value maps, so activation scopes the entries
   * without any shared mutable state, and nested spans inherit them exactly as
   * they inherit the active span. Formatting stays `common`'s own codec — this
   * only carries entries between the middleware and the outbound readers.
   */
  createContextKey(description: string): symbol;
  /** Parses a `tracestate` value, dropping what is malformed. */
  createTraceState(raw?: string): unknown;
}

/**
 * Installs the loaded `@opentelemetry/api` module handle.
 *
 * Pass `null` to clear the handle in tests.
 *
 * @param api - The API handle, or `null` to clear it
 * @internal
 */
export function setOtelApi(api: OtelApi | null): void {
  _otelApi = api;
}

function getOtelApi(): OtelApi | null {
  return _otelApi;
}

/**
 * Receives the span-activation outcome so the plugin can report it through its
 * logger.
 *
 * @internal
 */
export type ContextActivationReporter = (outcome: ContextManagerOutcome) => void;

/**
 * The immutable-context surface `activate` and `activeBaggage` use. A value
 * from `context.active()` (or any child context built from it) carries the
 * key→value map; `setSpan` builds children that inherit every entry.
 *
 * @internal
 */
interface OtelContextValue {
  getValue(key: symbol): unknown;
  setValue(key: symbol, value: unknown): OtelContextValue;
  deleteValue(key: symbol): OtelContextValue;
}

/**
 * The context key the request's allowlisted W3C baggage entries are stored
 * under. Minted once from the loaded API module when the tracer host is built.
 *
 * @internal
 */
let BAGGAGE_CONTEXT_KEY: symbol | undefined;

/**
 * Reads the allowlisted baggage entries carried by the given context, or
 * `undefined` when it carries none (the key was never set, or the value is not
 * a record of strings — a foreign writer could have put anything there, and a
 * type guard is cheaper than trusting it).
 *
 * @internal
 */
function baggageOfContext(
  context: OtelContextValue | undefined,
): Record<string, string> | undefined {
  if (context === undefined || BAGGAGE_CONTEXT_KEY === undefined) return undefined;
  const value = context.getValue(BAGGAGE_CONTEXT_KEY);
  if (typeof value !== 'object' || value === null) return undefined;
  const entries: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') entries[key] = entry;
  }
  return entries;
}

/** Loads the API and reports the context manager outcome. @since 0.15.0 */
export async function loadOtelContext(
  options: Pick<TelemetryPluginOptions, 'contextPropagation' | 'contextManagerFactory'>,
  reportActivation?: ContextActivationReporter,
): Promise<boolean> {
  let apiMod: typeof import('@opentelemetry/api');
  try {
    apiMod = await import('@opentelemetry/api');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@opentelemetry/api', {
      requiredBy: '@setu-ts/telemetry-plugin',
      cause: error,
    });
  }
  setOtelApi(apiMod as OtelApi);

  if (options.contextPropagation === false) return false;
  const outcome = await registerContextManager(
    apiMod.context,
    options.contextManagerFactory ?? loadAsyncLocalStorageContextManager,
  );
  reportActivation?.(outcome);
  return outcome.activated;
}

/** Wraps an OpenTelemetry provider for framework spans. @since 0.15.0 */
export function wrapOtelProvider(
  provider: OtelTracerProvider,
  serviceName: string,
  serviceVersion: string | undefined,
  contextActivation: boolean | undefined,
): TracerHost {
  const tracer = provider.getTracer(serviceName, serviceVersion) as {
    startSpan(name: string, options?: Record<string, unknown>, context?: unknown): unknown;
  };

  return {
    startSpan(
      name: string,
      spanOptions?: {
        kind?: number;
        attributes?: Record<string, unknown>;
        parentContext?: TelemetryContext;
        links?: readonly TelemetryContext[];
        root?: boolean;
      },
    ): unknown {
      const otelSpanOptions: Record<string, unknown> = {};
      if (spanOptions?.attributes) {
        otelSpanOptions.attributes = spanOptions.attributes;
      }
      if (spanOptions?.kind !== undefined) {
        otelSpanOptions.kind = spanOptions.kind;
      }
      // Each context becomes a link SpanContext
      // exactly as `parentContext` is below — an invalid context (no trace or
      // span id) is skipped. Links are independent of the parent, so they are
      // attached BEFORE the root branch: a root batch span still links them.
      if (spanOptions?.links !== undefined && spanOptions.links.length > 0) {
        const api = getOtelApi();
        if (api) {
          const otelLinks: Array<{ context: unknown }> = [];
          for (const link of spanOptions.links) {
            if (link.traceId && link.spanId) {
              otelLinks.push({
                context: {
                  traceId: link.traceId,
                  spanId: link.spanId,
                  traceFlags: parseInt(link.traceFlags ?? '01', 16),
                  isRemote: true,
                },
              });
            }
          }
          if (otelLinks.length > 0) otelSpanOptions.links = otelLinks;
        }
      }
      // A root span ignores every parent: OTel's own `SpanOptions.root` drops
      // the ACTIVE span, and no parent context is built from `parentContext`,
      // so the span starts a new trace whatever is running around it.
      if (spanOptions?.root === true) {
        otelSpanOptions.root = true;
        return tracer.startSpan(name, otelSpanOptions);
      }

      // Pass the OTel parent context as the third argument.
      // OTel's `Tracer.startSpan(name, options, context)` reads the parent
      // from `context` via `api.trace.getSpan(context)`, NOT from
      // `options.parentContext`. We keep `parentContext` in `otelSpanOptions`
      // for backward-compat with tests that inspect the 2nd arg, and also
      // pass it as the 3rd arg for real OTel.
      let parentContext: unknown | undefined;
      if (spanOptions?.parentContext) {
        otelSpanOptions.parentContext = spanOptions.parentContext;
        const pc = spanOptions.parentContext;
        if (pc.traceId && pc.spanId) {
          const api = getOtelApi();
          if (api) {
            const traceFlags = parseInt(pc.traceFlags ?? '01', 16);
            const spanContext = {
              traceId: pc.traceId,
              spanId: pc.spanId,
              traceFlags,
              isRemote: true,
              ...(pc.tracestate === undefined
                ? {}
                : { traceState: api.createTraceState(pc.tracestate) }),
            };
            const parentSpan = api.trace.wrapSpanContext(spanContext);
            parentContext = api.trace.setSpan(api.context.active(), parentSpan);
          }
        }
      }

      return tracer.startSpan(name, otelSpanOptions, parentContext);
    },
    ...(contextActivation
      ? {
          activate<T>(
            span: unknown,
            fn: () => Promise<T>,
            baggage?: Readonly<Record<string, string>>,
          ): Promise<T> {
            const api = getOtelApi();
            if (!api) return fn();
            let context = api.trace.setSpan(api.context.active(), span) as OtelContextValue;
            // Each activation installs the baggage selected for this span.
            if (baggage !== undefined && Object.keys(baggage).length > 0) {
              BAGGAGE_CONTEXT_KEY ??= api.createContextKey('setu baggage');
              context = context.setValue(BAGGAGE_CONTEXT_KEY, baggage);
            } else if (BAGGAGE_CONTEXT_KEY !== undefined) {
              context = context.deleteValue(BAGGAGE_CONTEXT_KEY);
            }
            return api.context.with(context, fn);
          },
          activeBaggage(): Readonly<Record<string, string>> {
            const api = getOtelApi();
            const context = api?.context.active() as OtelContextValue | undefined;
            return baggageOfContext(context) ?? {};
          },
          /**
           * Reports the active span's identifiers, or `undefined` when nothing
           * is active.
           *
           * Declared in the SAME conditional block as `activate` on purpose:
           * without a registered context manager nothing is ever active, so a
           * host that cannot activate could only ever answer `undefined`. Omitting
           * the member instead says "this host cannot see", which is the honest
           * answer and the one a consumer can act on.
           */
          activeSpanContext(): SpanContext | undefined {
            const api = getOtelApi();
            const span = api?.trace.getActiveSpan();
            if (span === undefined) {
              return undefined;
            }
            const raw = span.spanContext() as {
              traceId?: unknown;
              spanId?: unknown;
              traceFlags?: unknown;
              traceState?: { serialize(): string };
            };
            const tracestate = raw.traceState?.serialize();
            const candidate: SpanContext = {
              traceId: String(raw.traceId ?? ''),
              spanId: String(raw.spanId ?? ''),
              traceFlags: normalizeTraceFlags(raw.traceFlags),
              ...(tracestate === undefined || tracestate === '' ? {} : { tracestate }),
            };
            // Use the same identifier checks as outgoing propagation.
            return contextToTraceparent(candidate) === null ? undefined : candidate;
          },
        }
      : {}),
    extractContext(headers: Headers): TelemetryContext {
      return extractContextFromHeaders(headers);
    },
    injectContext(context: TelemetryContext): Record<string, string> {
      const header = contextToTraceparent(context);
      if (header) {
        return { traceparent: header };
      }
      return {};
    },
    // Without a shutdown of its own, the provider still sends its last spans.
    shutdown: () => provider.shutdown?.() ?? provider.forceFlush?.() ?? Promise.resolve(),
    forceFlush: () => provider.forceFlush?.() ?? Promise.resolve(),
    get otelProvider() {
      return provider;
    },
  };
}
