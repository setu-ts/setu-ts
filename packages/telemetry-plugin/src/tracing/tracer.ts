/**
 * OTel tracer provider loader and TracerHost seam.
 *
 * @module
 * @since 0.2.0
 */

import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { SpanContext } from '@setu-ts/common';
import type { TelemetryPluginOptions, TracerHost } from '../interfaces/index.ts';
import { UNKNOWN_SERVICE_NAME } from '../interfaces/index.ts';
import { normalizeTraceFlags } from './trace-flags.ts';
import {
  contextToTraceparent,
  extractContextFromHeaders,
  type TelemetryContext,
} from '@setu-ts/common';
import { loadOtlpExporter } from '../exporters/otlp-exporter.ts';
import { loadConsoleExporter } from '../exporters/console-exporter.ts';
import { addressMaskingProcessor } from '../attributes/mask-addresses.ts';
import { mysql2SpanProcessor } from '../instrumentation/mysql2-span-processor.ts';
import { createSpanProcessor } from '../services/span-processor-factory.ts';
import {
  type ExportEnvironment,
  type ExportsSpans,
  reportExports,
} from '../exporters/reporting-exporter.ts';
import { requestFlushProcessor } from './request-flush-processor.ts';
import { loadAsyncLocalStorageContextManager, registerContextManager } from './context-manager.ts';
import type { ContextManagerOutcome } from './context-manager.ts';
import type {
  CompiledTraceDiagnosticsPolicy,
  SpanObservationCollector,
} from '../diagnostics/span-observation-collector.ts';
import { DiagnosticSpanProcessor } from '../diagnostics/diagnostic-span-processor.ts';

// OTel API handle — populated by loadOtelTracerProvider when the SDK is loaded.
let _otelApi: OtelApi | null = null;

/**
 * Minimal interface for the @opentelemetry/api module — covers the methods
 * actually used by buildTracerHost's startSpan() parent-context path.
 *
 * A5 fix: trimmed unused members (`getSpan`, `setGlobalTracerProvider`).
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
     * that created it (X34-2). Returns `undefined` with no context manager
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
 * Called by `loadOtelTracerProvider` after importing the package. Accepts
 * `null` so a test that installs a fake can restore the module's initial state
 * honestly, rather than casting one in.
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
 * logger. Declared as a callback rather than taking an `ILogger` so this module
 * stays free of the logger contract and the branch is unit-testable with a spy.
 *
 * @internal
 */
export type ContextActivationReporter = (outcome: ContextManagerOutcome) => void;

/**
 * Module handle returned by lazy-loading `@opentelemetry/sdk-trace`.
 *
 * @internal
 */
export interface OtelSdkModule {
  TracerProvider: new (config: {
    resource: unknown;
    spanProcessors: unknown[];
    sampler: unknown;
  }) => {
    getTracer(
      name: string,
      version?: string,
    ): {
      startSpan(name: string, options?: Record<string, unknown>, context?: unknown): unknown;
    };
    forceFlush(): Promise<void>;
    shutdown(): Promise<void>;
  };
  SimpleSpanProcessor: new (options: { exporter: unknown }) => unknown;
  BatchSpanProcessor: new (options: { exporter: unknown }) => unknown;
  TraceIdRatioBasedSampler: new (ratio: number) => unknown;
  AlwaysOnSampler: new () => unknown;
  /** The spec-default parent-projecting sampler, `new ParentBasedSampler({ root })`. */
  ParentBasedSampler: new (config: { root: unknown }) => unknown;
}

/**
 * Module handle returned by lazy-loading `@opentelemetry/resources`.
 *
 * @internal
 */
export interface OtelResourcesModule {
  resourceFromAttributes(attrs: Record<string, string>): unknown;
}

/**
 * OTLP exporter constructor type.
 *
 * @internal
 */
export type OtlpExporterCtor = new (args?: {
  url?: string;
  headers?: Record<string, string>;
}) => unknown;

/**
 * Console span exporter constructor type.
 *
 * @internal
 */
export type ConsoleExporterCtor = new () => unknown;

/**
 * Options for building a TracerHost from already-loaded modules.
 *
 * @internal
 */
export interface BuildTracerHostOptions {
  sdkMod: OtelSdkModule;
  resourcesMod: OtelResourcesModule;
  pluginOptions: TelemetryPluginOptions;
  /** OTLP exporter constructor — required when `pluginOptions.exporter === 'otlp'`. */
  otlpExporterCtor?: OtlpExporterCtor;
  /** Console span exporter constructor — required when `pluginOptions.exporter === 'console'`. */
  consoleExporterCtor?: ConsoleExporterCtor;
  /**
   * When `true`, skips re-validating `pluginOptions.exporter` / `pluginOptions.endpoint`
   * because the caller (e.g. {@linkcode loadOtelTracerProvider}) already did so.
   *
   * @internal
   */
  validated?: boolean;
  contextActivation?: boolean;
  /**
   * Attributes from the environment that describe this copy of the service.
   * The plugin's own name and version replace them.
   *
   * @internal
   */
  resourceAttributes?: Readonly<Record<string, string>>;
  /**
   * The compiled M98g trace-observation policy and its collector. When set,
   * a `DiagnosticSpanProcessor` is appended AFTER the configured exporter
   * processor in the SAME `TracerProvider` constructor — the exporter
   * path is untouched and the diagnostic processor never wraps it.
   *
   * @internal
   */
  diagnostics?: {
    readonly policy: CompiledTraceDiagnosticsPolicy;
    readonly collector: SpanObservationCollector;
  };
  /**
   * The application's clock, `waitUntil` and logger. When set, the OTLP
   * exporter reports its outages, and spans outlive the response on Workers.
   *
   * @internal
   */
  environment?: ExportEnvironment;
}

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

/**
 * Builds a `TracerHost` from already-loaded OTel modules.
 *
 * This function isolates all post-import logic so it can be tested
 * with fake modules — the only truly unreachable line is the
 * `await import(...)` in `loadOtelTracerProvider`.
 *
 * The exporter constructor must be provided via `otlpExporterCtor` or
 * `consoleExporterCtor`; lazy-loading fallbacks are handled by
 * [loadOtelTracerProvider][].
 *
 * @internal
 */
export function buildTracerHost(opts: BuildTracerHostOptions): TracerHost {
  const { sdkMod, resourcesMod, pluginOptions } = opts;

  const {
    TracerProvider,
    SimpleSpanProcessor,
    BatchSpanProcessor,
    TraceIdRatioBasedSampler,
    AlwaysOnSampler,
    ParentBasedSampler,
  } = sdkMod;
  const { resourceFromAttributes } = resourcesMod;
  // The peer range admits 1.x so that a library hoisting it does not refuse the
  // install; exporting needs 2.x or later.
  if (typeof resourceFromAttributes !== 'function') {
    throw new Error(
      `TelemetryPlugin: '@opentelemetry/resources' resolved to version 1.x, which cannot export ` +
        `traces. Install '@opentelemetry/resources@^3.1.2' where '@setu-ts/telemetry-plugin' is installed.`,
    );
  }

  const { serviceName = UNKNOWN_SERVICE_NAME, serviceVersion } = pluginOptions;

  // Build resource
  const resourceAttrs: Record<string, string> = {
    ...opts.resourceAttributes,
    'service.name': serviceName,
  };
  if (serviceVersion) {
    resourceAttrs['service.version'] = serviceVersion;
  }
  const resource = resourceFromAttributes(resourceAttrs);

  // Build exporter
  let exporter: unknown;
  const exporterKind = pluginOptions.exporter;
  const processorKind =
    pluginOptions.spanProcessor ?? (exporterKind === 'console' ? 'simple' : 'batch');

  if (exporterKind === 'otlp') {
    const endpoint = opts.validated
      ? pluginOptions.endpoint!
      : // buildTracerHost is sometimes called directly by tests with unvalidated options.
        // When not pre-validated, re-check endpoint here.
        (pluginOptions.endpoint ??
          (() => {
            throw new Error("TelemetryPlugin: 'endpoint' is required when exporter is 'otlp'");
          })())!;
    const OTLPTraceExporterCtor = opts.otlpExporterCtor;
    if (!OTLPTraceExporterCtor) {
      throw new Error('TelemetryPlugin: otlpExporterCtor is required when exporter is "otlp"');
    }

    const exporterArgs: { url: string; headers?: Record<string, string> } = {
      url: endpoint,
    };
    if (pluginOptions.headers) {
      exporterArgs.headers = pluginOptions.headers;
    }
    exporter = new OTLPTraceExporterCtor(exporterArgs);
    if (opts.environment !== undefined) {
      reportExports(exporter as ExportsSpans, endpoint, processorKind, opts.environment);
    }
  } else if (exporterKind === 'console') {
    const ConsoleSpanExporter = opts.consoleExporterCtor;
    if (!ConsoleSpanExporter) {
      throw new Error(
        'TelemetryPlugin: consoleExporterCtor is required when exporter is "console"',
      );
    }
    exporter = new ConsoleSpanExporter();
  } else if (!opts.validated) {
    throw new Error(`TelemetryPlugin: exporter must be 'otlp' or 'console' when using real mode`);
  } else {
    // validated mode but no exporter — should not happen; treat as noop.
    exporter = null;
  }

  // Build the ROOT sampler: a ratio of the trace ids when configured, always-on
  // otherwise. The provider always receives a PARENT-BASED wrapper around
  // that root (the OpenTelemetry spec default) so a span keeps the sampled
  // decision its remote parent made, instead of re-drawing the ratio per span
  // and splitting one trace across services. `sampling.parentBased: false`
  // restores the bare root sampler.
  let rootSampler: unknown;
  if (pluginOptions.sampling?.type === 'traceidratio') {
    rootSampler = new TraceIdRatioBasedSampler(pluginOptions.sampling.ratio ?? 1.0);
  } else {
    rootSampler = new AlwaysOnSampler();
  }
  const sampler =
    pluginOptions.sampling?.parentBased === false
      ? rootSampler
      : new ParentBasedSampler({ root: rootSampler });

  // Build span processor via factory
  const processor = createSpanProcessor(
    processorKind,
    exporter,
    { SimpleSpanProcessor, BatchSpanProcessor } as never,
    pluginOptions.batch,
  );

  const spanProcessors: unknown[] = [];
  const mysql2 = pluginOptions.instrumentations?.mysql2;
  if (mysql2 !== undefined && mysql2 !== false) {
    const options = mysql2 === true ? undefined : mysql2;
    const injected = options?.instrumentation as
      { getConfig?(): Readonly<Record<string, unknown>> } | undefined;
    spanProcessors.push(mysql2SpanProcessor(injected?.getConfig?.() ?? options?.config));
  }
  spanProcessors.push(addressMaskingProcessor(), processor);
  // The simple processor exports each span as it ends, and every export is
  // held; a batch would wait for its timer, which a Worker may never run.
  if (processorKind === 'batch' && opts.environment?.runtime.waitUntil !== undefined) {
    spanProcessors.push(
      requestFlushProcessor(processor as { forceFlush(): Promise<void> }, opts.environment.runtime),
    );
  }
  if (opts.diagnostics !== undefined) {
    spanProcessors.push(
      new DiagnosticSpanProcessor(opts.diagnostics.policy, opts.diagnostics.collector),
    );
  }

  // Build provider via constructor config
  const provider = new TracerProvider({
    resource,
    spanProcessors,
    sampler: sampler as never,
  });

  const tracer = provider.getTracer(serviceName, serviceVersion);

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
    ) {
      const otelSpanOptions: Record<string, unknown> = {};
      if (spanOptions?.attributes) {
        otelSpanOptions.attributes = spanOptions.attributes;
      }
      if (spanOptions?.kind !== undefined) {
        otelSpanOptions.kind = spanOptions.kind;
      }
      // Span links (M149 I5): each context is turned into a link SpanContext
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

      // N1 fix: build an OTel parent context and pass it as the 3rd arg.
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
    ...(opts.contextActivation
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
            // Validity is decided by the SHARED CODEC, not by a rule spelled out
            // again here. `contextToTraceparent` already refuses an id that is
            // empty, malformed, or W3C all-zero (the identifiers OTel uses for an
            // INVALID span context), and it is what the producer side writes with
            // — so reusing it is what stops the read path and the write path from
            // disagreeing about which contexts are real. Checking only for `''`
            // let an all-zero context through here while the queue refused to
            // propagate it, and a log record would then name a trace nothing else
            // could ever carry.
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
    shutdown: () => provider.shutdown(),
    forceFlush: () => provider.forceFlush(),
    get otelProvider() {
      return provider;
    },
  };
}

/**
 * Lazy-loads the OpenTelemetry SDK and builds a `TracerHost`.
 *
 * Uses the constructor-config shape: `TracerProvider` takes the resource,
 * span processors and sampler in its config, and `addSpanProcessor()` does
 * not exist.
 *
 * @param options - Plugin options controlling exporter, sampling, etc.
 * @returns A `TracerHost` wrapping the OTel provider
 * @throws {Error} If the npm package is not installed or required options are missing
 */
export async function loadOtelTracerProvider(
  options: TelemetryPluginOptions,
  reportActivation?: ContextActivationReporter,
  diagnostics?: BuildTracerHostOptions['diagnostics'],
  environment?: ExportEnvironment,
  resourceAttributes?: Readonly<Record<string, string>>,
): Promise<TracerHost> {
  // Validate options BEFORE lazy-loading (fail fast, avoid unnecessary imports)
  if (options.exporter === 'otlp' && !options.endpoint) {
    throw new Error(`TelemetryPlugin: 'endpoint' is required when exporter is 'otlp'`);
  }
  if (options.exporter && options.exporter !== 'otlp' && options.exporter !== 'console') {
    throw new Error(`TelemetryPlugin: exporter must be 'otlp' or 'console' when using real mode`);
  }

  // Lazy-load sdk-trace. Each import is guarded in the SAME function
  // (AI_GUIDELINES §12.2) so a Worker bundling this file does not fail at
  // build time when a package is absent.
  let sdkMod: typeof import('@opentelemetry/sdk-trace');
  try {
    sdkMod = await import('@opentelemetry/sdk-trace');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@opentelemetry/sdk-trace', {
      requiredBy: '@setu-ts/telemetry-plugin',
      cause: error,
    });
  }
  // Lazy-load resources
  let resourcesMod: typeof import('@opentelemetry/resources');
  try {
    resourcesMod = await import('@opentelemetry/resources');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@opentelemetry/resources', {
      requiredBy: '@setu-ts/telemetry-plugin',
      cause: error,
    });
  }
  // Lazy-load the OTel API (transitive dep of sdk-trace) for span parenting.
  // F2 fix: typed import — properly cast to OtelApi interface.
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

  // Span activation is opt-out. When it is attempted the outcome is reported,
  // so a runtime that cannot supply an async-context store degrades to unnested
  // spans loudly rather than silently (the M24b never-throw-but-never-silent
  // policy). `contextPropagation: false` is a deliberate choice, so nothing is
  // reported for it.
  let contextActivation = false;
  if (options.contextPropagation !== false) {
    const outcome = await registerContextManager(
      (apiMod as OtelApi).context,
      options.contextManagerFactory ?? loadAsyncLocalStorageContextManager,
    );
    contextActivation = outcome.activated;
    reportActivation?.(outcome);
  }

  // Build exporter constructors from loaded modules
  let otlpExporterCtor: OtlpExporterCtor | undefined;
  let consoleExporterCtor: ConsoleExporterCtor | undefined;

  if (options.exporter === 'otlp') {
    otlpExporterCtor = (await loadOtlpExporter(options.endpoint!)) as OtlpExporterCtor;
  } else if (options.exporter === 'console') {
    consoleExporterCtor = (await loadConsoleExporter()) as ConsoleExporterCtor;
  }

  // Build and return the TracerHost using the loaded modules.
  const buildOpts: BuildTracerHostOptions = {
    // The real module's constructors are narrowed to the structural subset this
    // plugin calls: the provider config and sampler handles are deliberately
    // opaque at this optional-peer boundary, so the real constructor types
    // cannot be assigned without the cast. The real-import tests exercise the
    // actual constructors (span-processor-real-import.test.ts, otlp-real-import.test.ts).
    sdkMod: sdkMod as OtelSdkModule,
    resourcesMod: resourcesMod as OtelResourcesModule,
    pluginOptions: options,
    validated: true, // loadOtelTracerProvider already validated above
    contextActivation,
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(environment === undefined ? {} : { environment }),
    ...(resourceAttributes === undefined ? {} : { resourceAttributes }),
  };
  if (otlpExporterCtor) {
    buildOpts.otlpExporterCtor = otlpExporterCtor;
  }
  if (consoleExporterCtor) {
    buildOpts.consoleExporterCtor = consoleExporterCtor;
  }
  return buildTracerHost(buildOpts);
}
