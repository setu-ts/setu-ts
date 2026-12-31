/**
 * OTel tracer provider loader and TracerHost seam.
 *
 * @module
 * @since 0.2.0
 */

import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { TelemetryPluginOptions, TracerHost } from '../interfaces/index.ts';
import { UNKNOWN_SERVICE_NAME } from '../interfaces/index.ts';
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
import type {
  CompiledTraceDiagnosticsPolicy,
  SpanObservationCollector,
} from '../diagnostics/span-observation-collector.ts';
import { DiagnosticSpanProcessor } from '../diagnostics/diagnostic-span-processor.ts';

import { loadOtelContext, wrapOtelProvider } from './provider-host.ts';
import type { ContextActivationReporter } from './provider-host.ts';

/** Installs the OTel API handle for internal callers. @since 0.15.0 */
export { setOtelApi } from './provider-host.ts';
/** Reports the context activation outcome. @since 0.15.0 */
export type { ContextActivationReporter } from './provider-host.ts';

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

  return wrapOtelProvider(provider, serviceName, serviceVersion, opts.contextActivation);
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
  const contextActivation = await loadOtelContext(options, reportActivation);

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
