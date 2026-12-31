/**
 * The OTLP metrics export path.
 *
 * One registry, two exits: the Prometheus route stays untouched, and this file
 * is the WHOLE second exit — an internal `MetricProducer` translating the
 * registry snapshot into OpenTelemetry metric data, handed to a
 * `PeriodicExportingMetricReader` whose `metricProducers` option carries it,
 * inside a `MeterProvider` that shuts the export down.
 *
 * `metricProducers` is an EXPERIMENTAL `@opentelemetry/sdk-metrics` option
 * (`PeriodicExportingMetricReaderOptions`, not `MeterProviderOptions`), so this
 * file is the only place that names it: `test/unit/otlp-producer.test.ts` pins
 * the option shape against the installed package and fails when it moves.
 *
 * The translated shapes are the sdk-metrics `MetricData` shapes its OTLP
 * serializer consumes — points carry `startTime`/`endTime` hrtime tuples,
 * histograms carry `value.buckets.{counts,boundaries}`, and the
 * `dataPointType`/temporality values are the RUNTIME enum values taken from the
 * loaded module, never re-declared here.
 *
 * The optional peers are loaded by guarded, awaited, literal imports in
 * {@linkcode createOtlpMetricsExport} — the only entry point — so a runtime
 * without them gets the plugin's named load error and a Worker bundler sees
 * nothing at build time.
 *
 * @module
 * @since 0.14.0
 */

import { OptionalDependencyUnavailableError, parseBaggage } from '@setu-ts/common';
import type { ITelemetryService } from '@setu-ts/common';
import { type ExportsMetrics, type PushReportEnvironment, reportPushes } from './push-report.ts';
import type { MetricSnapshot } from '../interfaces/index.ts';

/** The resolved `export.otlp` options. @internal */
export interface OtlpExportOptions {
  /** The collector's OTLP/HTTP metrics endpoint. */
  readonly endpoint: string;
  /** Headers sent with every export. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The export interval in milliseconds: an integer from 1 to 2147483647 (default 60000). */
  readonly intervalMs?: number;
  /** The `service.name` resource attribute, from {@linkcode resolveServiceName}. */
  readonly serviceName: string;
  /** Tells this running copy of the application from the others. */
  readonly instanceId: string;
  /** What `OTEL_RESOURCE_ATTRIBUTES` holds; may name another instance id. */
  readonly resourceAttributes: Readonly<Record<string, string>>;
}

/** The registry snapshot source, satisfied by `MetricsService`. @internal */
export interface MetricSnapshotSource {
  /** The current snapshot of every registered metric. */
  snapshot(): readonly MetricSnapshot[];
}

/**
 * The loaded `@opentelemetry/sdk-metrics` surface this file calls.
 *
 * Structural, because the module is optional: the real constructors are
 * narrowed to this subset at the optional-peer boundary, and the real-import
 * test exercises the actual constructors. The two enums are the RUNTIME values
 * the translated points carry, typed literally so a value change in the SDK
 * fails the seam test instead of silently mislabelling points.
 *
 * @internal
 */
export interface SdkMetricsModule {
  MeterProvider: new (options: { resource?: unknown; readers?: unknown[] }) => {
    shutdown(options?: { timeoutMillis?: number }): Promise<void>;
  };
  PeriodicExportingMetricReader: new (options: {
    exporter: unknown;
    exportIntervalMillis?: number;
    /** The experimental seam this file owns. */
    metricProducers?: MetricProducerLike[];
  }) => unknown;
  DataPointType: {
    readonly HISTOGRAM: 0;
    readonly EXPONENTIAL_HISTOGRAM: 1;
    readonly GAUGE: 2;
    readonly SUM: 3;
  };
  AggregationTemporality: {
    readonly DELTA: 0;
    readonly CUMULATIVE: 1;
  };
  /** Present from 2.x on, where the OTLP exporter reads it. */
  AggregationType: unknown;
}

/** The loaded `@opentelemetry/exporter-metrics-otlp-http` surface. @internal */
export interface OtlpMetricsExporterModule {
  OTLPMetricExporter: new (options?: { url?: string; headers?: Record<string, string> }) => unknown;
}

/** The loaded `@opentelemetry/resources` surface. @internal */
export interface OtlpResourcesModule {
  resourceFromAttributes(attrs: Record<string, string>): unknown;
}

/**
 * The `service.name` of the exported metrics: the option, else the name the
 * telemetry service exports spans under, so that both signals join; else
 * `OTEL_SERVICE_NAME`, else the name in `OTEL_RESOURCE_ATTRIBUTES`, else the
 * OpenTelemetry fallback. An empty string names
 * nothing, as an unset variable does.
 *
 * @param option - `export.otlp.serviceName`
 * @param telemetry - The telemetry service, when one is registered
 * @param env - The runtime environment
 * @returns The service name
 * @internal
 */
export function resolveServiceName(
  option: string | undefined,
  telemetry: Pick<ITelemetryService, 'serviceName'> | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (
    option ||
    telemetry?.serviceName ||
    env.OTEL_SERVICE_NAME ||
    parseBaggage(env.OTEL_RESOURCE_ATTRIBUTES)['service.name'] ||
    'unknown_service'
  );
}

/**
 * The `MetricProducer` contract, structural like every optional-peer seam.
 * Matches sdk-metrics' `MetricProducer.collect(options?)`.
 *
 * @internal
 */
export interface MetricProducerLike {
  collect(options?: { timeoutMillis?: number }): Promise<CollectionResultLike>;
}

/** The `CollectionResult` shape, structural. @internal */
export interface CollectionResultLike {
  resourceMetrics: {
    resource: unknown;
    scopeMetrics: readonly {
      scope: { name: string; version?: string };
      metrics: readonly unknown[];
    }[];
  };
  errors: unknown[];
}

/**
 * The sdk-metrics enum values the translated points carry, taken from the
 * loaded module at construction.
 *
 * @internal
 */
export interface OtelEnums {
  readonly dataPointType: SdkMetricsModule['DataPointType'];
  readonly temporality: SdkMetricsModule['AggregationTemporality'];
}

/**
 * The two clocks the exported points carry: both epoch wall clock, from
 * `runtime.now()` — never the monotonic `hrtime`, which OTLP readers would
 * read as 1970. `startMs` is the plugin's registration instant — the series
 * start the cumulative temporality needs — and `readNowMs` is CALLED on every
 * collect, so each export's `endTime` is that collection's own time and no
 * later export ever repeats an earlier one.
 *
 * @internal
 */
export interface MetricClocks {
  /** The registry's start, epoch milliseconds. */
  readonly startMs: number;
  /** Reads the current epoch milliseconds; called once per collect. */
  readonly readNowMs: () => number;
}

/** The sdk-metrics `ValueType.DOUBLE` (api's `ValueType`, DOUBLE = 1) the descriptors carry. */
const VALUE_TYPE_DOUBLE = 1;

/** The scope every exported point names. */
const SCOPE_NAME = '@setu-ts/metrics-plugin';

/** An epoch millisecond reading as an OTel HrTime tuple ([s, ns]). */
function hrTimeOf(ms: number): [number, number] {
  const seconds = Math.floor(ms / 1000);
  return [seconds, Math.round((ms - seconds * 1000) * 1e6)];
}

/**
 * Translates one registry snapshot into an OTLP-exportable metric list.
 *
 * Counters export as monotonic cumulative sums, gauges as gauges and histograms
 * as explicit-bucket histograms with PER-BUCKET counts including the overflow
 * bucket (`bucketCounts.length === explicitBounds.length + 1`) — the registry's
 * counts are cumulative by boundary, so each per-bucket count is the delta
 * against the previous boundary, and the overflow is the remainder. `min`/`max`
 * are omitted: the registry does not track them, and fabricating them from the
 * sum would invent observations. Summaries are NOT exported: OpenTelemetry JS
 * has no summary data point, and inventing one from quantiles would fabricate
 * aggregations the registry never computed.
 *
 * Every call reads the wall clock afresh: `endTime` is the time of THIS
 * translation, `startTime` stays the series start the cumulative temporality
 * needs.
 *
 * @param snapshots - The registry snapshot
 * @param enums - The loaded module's runtime enum values
 * @param clocks - The epoch clocks: the series start, and the wall-clock
 *   reader called once per translation for the end time
 * @returns The metric list of one scope
 * @since 0.14.1
 */
export function translateSnapshots(
  snapshots: readonly MetricSnapshot[],
  enums: OtelEnums,
  clocks: MetricClocks,
): unknown[] {
  const metrics: unknown[] = [];
  const startTime = hrTimeOf(clocks.startMs);
  const endTime = hrTimeOf(clocks.readNowMs());
  for (const snapshot of snapshots) {
    if (snapshot.type === 'summary') continue;
    const descriptor = {
      name: snapshot.name,
      description: snapshot.help,
      unit: '',
      valueType: VALUE_TYPE_DOUBLE,
    };
    if (snapshot.type === 'counter') {
      metrics.push({
        descriptor,
        aggregationTemporality: enums.temporality.CUMULATIVE,
        dataPointType: enums.dataPointType.SUM,
        dataPoints: pointsOf(snapshot, startTime, endTime),
        isMonotonic: true,
      });
    } else if (snapshot.type === 'gauge') {
      metrics.push({
        descriptor,
        dataPointType: enums.dataPointType.GAUGE,
        dataPoints: pointsOf(snapshot, startTime, endTime),
      });
    } else {
      metrics.push({
        descriptor,
        aggregationTemporality: enums.temporality.CUMULATIVE,
        dataPointType: enums.dataPointType.HISTOGRAM,
        dataPoints: histogramPointsOf(snapshot, startTime, endTime),
      });
    }
  }
  return metrics;
}

/** The data points of a scalar instrument, one per label set. */
function pointsOf(
  snapshot: MetricSnapshot,
  startTime: [number, number],
  endTime: [number, number],
): unknown[] {
  const points: unknown[] = [];
  for (const value of snapshot.values.values()) {
    if (!Number.isFinite(value.value)) continue;
    points.push({
      attributes: value.labels ?? {},
      startTime,
      endTime,
      value: value.value,
    });
  }
  return points;
}

/** The histogram data points: per-bucket counts (overflow included), no min/max. */
function histogramPointsOf(
  snapshot: MetricSnapshot,
  startTime: [number, number],
  endTime: [number, number],
): unknown[] {
  const points: unknown[] = [];
  for (const value of snapshot.values.values()) {
    const sum = value.sum ?? 0;
    if (!Number.isFinite(value.value) || !Number.isFinite(sum)) continue;
    const buckets = value.buckets ?? new Map<number, number>();
    if (
      [...buckets].some(
        ([bound, count]) =>
          (bound !== Number.POSITIVE_INFINITY && !Number.isFinite(bound)) ||
          !Number.isFinite(count),
      )
    )
      continue;
    const bounds = [...buckets.keys()]
      .filter((b) => b !== Number.POSITIVE_INFINITY)
      .sort((a, b) => a - b);
    // The registry counts are CUMULATIVE by boundary (le semantics); OTLP
    // wants the count IN each bucket. Bucket i = cum[i] - cum[i-1], and the
    // overflow bucket (+Inf, always present in the registry as the total) is
    // the remainder — so `bucketCounts.length === bounds.length + 1`.
    const cumulative = bounds.map((b) => Math.max(buckets.get(b) ?? 0, 0));
    const overflowTotal = Math.max(buckets.get(Number.POSITIVE_INFINITY) ?? 0, 0);
    const counts = cumulative.map((c, i) => c - (i > 0 ? cumulative[i - 1]! : 0));
    const counted = counts.reduce((sum, c) => sum + c, 0);
    counts.push(Math.max(overflowTotal - counted, 0));
    points.push({
      attributes: value.labels ?? {},
      startTime,
      endTime,
      value: {
        count: value.value,
        sum,
        buckets: {
          counts,
          boundaries: bounds,
        },
      },
    });
  }
  return points;
}

/**
 * Builds the internal `MetricProducer` that reads the registry snapshot AND
 * the wall clock on every collection, so each export carries its own
 * collection's `endTime`.
 *
 * @param source - The metrics service whose snapshot is read
 * @param enums - The loaded module's runtime enum values
 * @param clocks - The epoch clocks: the series start, and the wall-clock
 *   reader called once per collect for the point's end time
 * @returns A producer shaped exactly like sdk-metrics' `MetricProducer`
 * @since 0.14.1
 */
export function createRegistryMetricProducer(
  source: MetricSnapshotSource,
  enums: OtelEnums,
  clocks: MetricClocks,
): MetricProducerLike {
  return {
    // Synchronously built (the snapshot read is sync); the promise shape is
    // what sdk-metrics' `MetricProducer.collect` contract declares.
    collect(): Promise<CollectionResultLike> {
      return Promise.resolve({
        resourceMetrics: {
          resource: {},
          scopeMetrics: [
            {
              scope: { name: SCOPE_NAME },
              metrics: translateSnapshots(source.snapshot(), enums, clocks),
            },
          ],
        },
        errors: [],
      });
    },
  };
}

/** What the OTLP export path hands back to the plugin. @internal */
export interface OtlpMetricsExport {
  /** Shuts the provider down: a final export, bounded by the reader. */
  shutdown(): Promise<void>;
}

/**
 * Creates the OTLP metrics export: the producer, the reader carrying it under
 * the experimental `metricProducers` option, and the `MeterProvider` that
 * binds the reader (a reader whose provider never binds it refuses `collect`).
 *
 * The optional peers load here, once, through guarded awaited literal imports
 * in this function — the shape the repository's lazily-loaded optional
 * dependency rule requires.
 *
 * @param source - The metrics service whose snapshot is exported
 * @param options - The resolved `export.otlp` options
 * @param startMs - The registry's start, epoch milliseconds
 * @param readNowMs - The runtime's epoch wall-clock reader, consulted on
 *   every collect for the point's end time
 * @returns The export handle; `shutdown()` runs the final export
 * @throws {OptionalDependencyUnavailableError} When a peer is not installed
 * @since 0.14.1
 */
export async function createOtlpMetricsExport(
  source: MetricSnapshotSource,
  options: OtlpExportOptions,
  startMs: number,
  readNowMs: () => number,
  environment: PushReportEnvironment,
): Promise<OtlpMetricsExport> {
  let sdk: typeof import('@opentelemetry/sdk-metrics');
  try {
    sdk = await import('@opentelemetry/sdk-metrics');
  } catch (cause) {
    throw new OptionalDependencyUnavailableError('@opentelemetry/sdk-metrics', {
      requiredBy: '@setu-ts/metrics-plugin',
      cause,
    });
  }
  let exporterMod: typeof import('@opentelemetry/exporter-metrics-otlp-http');
  try {
    exporterMod = await import('@opentelemetry/exporter-metrics-otlp-http');
  } catch (cause) {
    throw new OptionalDependencyUnavailableError('@opentelemetry/exporter-metrics-otlp-http', {
      requiredBy: '@setu-ts/metrics-plugin',
      cause,
    });
  }
  let resources: typeof import('@opentelemetry/resources');
  try {
    resources = await import('@opentelemetry/resources');
  } catch (cause) {
    throw new OptionalDependencyUnavailableError('@opentelemetry/resources', {
      requiredBy: '@setu-ts/metrics-plugin',
      cause,
    });
  }

  return buildOtlpMetricsExport(
    source,
    options,
    { startMs, readNowMs },
    sdk as unknown as SdkMetricsModule,
    exporterMod as unknown as OtlpMetricsExporterModule,
    resources as unknown as OtlpResourcesModule,
    environment,
  );
}

/** The error for a loaded 1.x package, naming the version to install. */
function unsupportedSdkError(dependency: string): Error {
  return new Error(
    `MetricsPlugin: '${dependency}' resolved to version 1.x, which cannot export metrics. ` +
      `Install '${dependency}@^3.1.2' where '@setu-ts/metrics-plugin' is installed.`,
  );
}

/**
 * The seam-isolated constructor: loaded modules in, export handle out. The
 * experimental `metricProducers` reader option is named HERE and nowhere else.
 *
 * @throws {Error} When the loaded SDK is 1.x, naming the package and the version to install
 * @internal
 */
export function buildOtlpMetricsExport(
  source: MetricSnapshotSource,
  options: OtlpExportOptions,
  clocks: MetricClocks,
  sdk: SdkMetricsModule,
  exporterMod: OtlpMetricsExporterModule,
  resources: OtlpResourcesModule,
  environment: PushReportEnvironment,
): OtlpMetricsExport {
  // The peer ranges admit 1.x so that a library hoisting it does not refuse
  // the install; exporting needs 2.x or later.
  if (sdk.AggregationType === undefined) throw unsupportedSdkError('@opentelemetry/sdk-metrics');
  if (typeof resources.resourceFromAttributes !== 'function') {
    throw unsupportedSdkError('@opentelemetry/resources');
  }
  const producer = createRegistryMetricProducer(
    source,
    { dataPointType: sdk.DataPointType, temporality: sdk.AggregationTemporality },
    clocks,
  );
  const exporter = new exporterMod.OTLPMetricExporter({
    url: options.endpoint,
    ...(options.headers !== undefined ? { headers: { ...options.headers } } : {}),
  });
  reportPushes(exporter as ExportsMetrics, options.endpoint, environment);
  const reader = new sdk.PeriodicExportingMetricReader({
    exporter,
    ...(options.intervalMs !== undefined ? { exportIntervalMillis: options.intervalMs } : {}),
    metricProducers: [producer],
  });
  const provider = new sdk.MeterProvider({
    resource: resources.resourceFromAttributes({
      // Each running copy needs its own identity: a collector keeps one value
      // for series that look the same, so copies would overwrite each other.
      'service.instance.id': options.instanceId,
      ...options.resourceAttributes,
      'service.name': options.serviceName,
    }),
    readers: [reader],
  });
  return {
    async shutdown(): Promise<void> {
      // The reader's shutdown runs a final collect + export (its onForceFlush)
      // and then stops the interval, bounded by its own export timeout.
      await provider.shutdown();
    },
  };
}
