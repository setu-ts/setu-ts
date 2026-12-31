/**
 * Interfaces and types for the metrics plugin.
 *
 * Mostly an internal seam used only by metrics-plugin implementation files. Two
 * members are re-exported from `src/index.ts` and are therefore public:
 * `MetricsPluginOptions`, and `NamedMetricConfig` — which its `customMetrics` member is
 * typed as, so without it that option could not be named by a consumer at all.
 * `MetricSnapshot`, `MetricValue` and `SummaryWindowConfig` remain internal.
 *
 * @module
 */
import type { MetricConfig, MetricType, PathPattern } from '@setu-ts/common';

/**
 * Named metric config for declarative registration.
 */
export interface NamedMetricConfig extends MetricConfig {
  /** Metric name. */
  readonly name: string;
}

/**
 * A snapshot of a metric's current state for rendering.
 */
export interface MetricSnapshot {
  /** Metric name. */
  readonly name: string;
  /** Metric type. */
  readonly type: MetricType;
  /** Help text. */
  readonly help: string;
  /** Label names (if any). */
  readonly labels: readonly string[];
  /** Per-label-set values. */
  readonly values: ReadonlyMap<string, MetricValue>;
}

/**
 * A single metric value with optional aggregations.
 */
export interface MetricValue {
  /** The base value (counter/gauge) or sample count (histogram/summary). */
  readonly value: number;
  /** Sum of all observations (histogram/summary). */
  readonly sum?: number;
  /** Bucket counts (histogram). */
  readonly buckets?: ReadonlyMap<number, number>;
  /** Quantile values (summary). */
  readonly quantiles?: ReadonlyMap<number, number>;
  /** The label values for this entry (for rendering - avoids lossy round-trip). */
  readonly labels?: Readonly<Record<string, string>>;
}

/**
 * Summary sample window configuration.
 */
export interface SummaryWindowConfig {
  /** Maximum samples to retain. */
  readonly maxSamples: number;
  /** Quantiles to compute. */
  readonly quantiles: readonly number[];
}

/**
 * Plugin options for MetricsPlugin.
 */
export interface MetricsPluginOptions {
  /**
   * The scrape endpoint path.
   *
   * @default '/metrics'
   */
  readonly endpoint?: string;

  /**
   * Request paths the HTTP metrics middleware skips entirely — no counter,
   * histogram, or gauge is touched for them.
   *
   * When supplied this list REPLACES the default `['/health', '/live',
   * '/ready']` set rather than extending it; the plugin's own
   * {@linkcode endpoint} is always excluded regardless, so `/metrics` can
   * never count its own scrapes.
   *
   * @default ['/health', '/live', '/ready']
   */
  readonly excludePaths?: readonly PathPattern[];

  /**
   * Measure HTTP requests: their number, duration and errors, and how many are
   * running.
   *
   * @default true
   */
  readonly httpMetrics?: boolean;

  /**
   * Put the route's pattern, such as `/users/:id`, on the HTTP metrics as the
   * label `route`. A request that reached no route has the value `unmatched`.
   * With `false` the series have only `method` and `status`.
   *
   * @default true
   * @since 0.15.0
   */
  readonly routeLabel?: boolean;

  /**
   * Declarative metric definitions to pre-register.
   */
  readonly customMetrics?: readonly NamedMetricConfig[];

  /**
   * Default histogram bucket boundaries.
   *
   * @default [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
   */
  readonly defaultBuckets?: readonly number[];

  /**
   * Default summary quantiles.
   *
   * @default [0.5, 0.9, 0.99]
   */
  readonly defaultQuantiles?: readonly number[];

  /**
   * OTLP metrics export. Absent — the default — runs the Prometheus
   * route alone. Present, the plugin exports the same registry over OTLP/HTTP:
   * an internal producer reads the registry snapshot, a
   * `PeriodicExportingMetricReader` pushes it to the collector's endpoint, and
   * the final export runs on the plugin's `onShutdown`.
   *
   * The optional peers (`@opentelemetry/sdk-metrics`,
   * `@opentelemetry/exporter-metrics-otlp-http`, `@opentelemetry/resources`)
   * load lazily; a runtime without them refuses to start with the plugin's
   * named load error.
   *
   * @since 0.14.0
   */
  readonly export?: MetricsExportOptions;

  /**
   * Record OpenMetrics exemplars. Off by default. On, counters and
   * histograms keep the latest SAMPLED trace and span id per series (per
   * bucket for histograms) while they are observed; the OpenMetrics 1.0.0
   * exposition on `/metrics` then carries them on `_total` and `_bucket`
   * sample lines. `/metrics` serves the OpenMetrics text whenever `Accept`
   * prefers it, exemplars on or off — this option only decides whether the
   * exemplar samples are recorded. The telemetry capability is resolved
   * lazily on the first observation; a configuration without one records no
   * exemplars.
   *
   * @default false
   * @since 0.14.0
   */
  readonly exemplars?: boolean;
}

/**
 * The OTLP export configuration.
 *
 * @since 0.14.1
 */
export interface MetricsExportOptions {
  /** Push the registry to a collector over OTLP/HTTP. */
  readonly otlp: OtlpEndpointOptions;
}

/**
 * The collector endpoint configuration.
 *
 * @since 0.14.1
 */
export interface OtlpEndpointOptions {
  /** The collector's OTLP/HTTP metrics endpoint. */
  readonly endpoint: string;
  /** Headers sent with every export (an auth header, typically). */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * The export interval in milliseconds. Construction throws a `RangeError`
   * unless a supplied value is an integer from 1 to 2147483647.
   *
   * @default 60000
   */
  readonly intervalMs?: number;
  /**
   * The `service.name` resource attribute the export carries. Defaults to the
   * name `@setu-ts/telemetry-plugin` exports spans under, so that one
   * application's traces and metrics join; without that plugin to
   * `OTEL_SERVICE_NAME` when it is set, else `unknown_service`.
   */
  readonly serviceName?: string;
}
