/**
 * Metrics service — the main entry point for recording and exposing metrics.
 *
 * @module
 */
import type {
  ICounter,
  IGauge,
  IHistogram,
  IMetric,
  IMetricsService,
  ISummary,
  MetricConfig,
  MetricOptions,
} from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import { Counter } from '../metrics/counter.ts';
import { Gauge } from '../metrics/gauge.ts';
import { Histogram } from '../metrics/histogram.ts';
import { Summary } from '../metrics/summary.ts';
import { MetricsRegistry } from '../registry/metrics-registry.ts';
import type { MetricSnapshot, MetricValue } from '../interfaces/index.ts';
import { BUCKET_RANGE, checks, QUANTILE_RANGE } from '../metrics/option-checks.ts';
import { renderPrometheus } from '../renderers/prometheus-renderer.ts';
import { renderOpenMetrics } from '../renderers/openmetrics-renderer.ts';
import { ExemplarStore, type ExemplarLookup } from '../services/exemplar-store.ts';
import type { ITelemetryService } from '@setu-ts/common';

/**
 * Default histogram buckets.
 */
const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/**
 * Default summary quantiles.
 */
const DEFAULT_QUANTILES = [0.5, 0.9, 0.99];

/**
 * Options for MetricsService.
 */
export interface MetricsServiceOptions {
  /** Default histogram buckets. */
  readonly defaultBuckets?: readonly number[];
  /** Default summary quantiles. */
  readonly defaultQuantiles?: readonly number[];
}

/**
 * The metrics service — provides factory methods for creating metrics
 * and rendering them in Prometheus format.
 */
export class MetricsService implements IMetricsService {
  readonly #registry = new MetricsRegistry();
  readonly #defaultBuckets: readonly number[];
  readonly #defaultQuantiles: readonly number[];
  /** The exemplar store, built when {@linkcode enableExemplars} runs. */
  #exemplarStore: ExemplarLookup | undefined;

  /**
   * @param options - Default histogram buckets and summary quantiles
   * @throws {TypeError} When a list or one of its entries is of the wrong kind
   * @throws {RangeError} When a bucket is negative, or a quantile is outside 0–1
   */
  constructor(options?: MetricsServiceOptions) {
    const config = checks.object('options', options);
    this.#defaultBuckets =
      checks.numberList('defaultBuckets', config?.defaultBuckets, BUCKET_RANGE) ?? DEFAULT_BUCKETS;
    this.#defaultQuantiles =
      checks.numberList('defaultQuantiles', config?.defaultQuantiles, QUANTILE_RANGE) ??
      DEFAULT_QUANTILES;
  }

  /**
   * Turns exemplar recording on, resolving the telemetry
   * capability through the given read — on every observation until it is
   * found, then never again, per {@linkcode ExemplarStore}.
   * Instruments created AFTER this call record exemplars; instruments created
   * before it do not, which is why the plugin enables before any metric
   * registers.
   *
   * @param resolveService - Finds the telemetry capability, or answers
   *   `undefined` when it is absent
   * @since 0.14.0
   */
  enableExemplars(resolveService: () => ITelemetryService | undefined): void {
    this.#exemplarStore = new ExemplarStore(resolveService);
  }

  /** The exemplar lookup the instruments and the OpenMetrics renderer share. */
  get exemplars(): ExemplarLookup | undefined {
    return this.#exemplarStore;
  }

  /** Attaches the store to a freshly created instrument, when exemplars are on. */
  #attach<T extends IMetric>(metric: T): T {
    if (this.#exemplarStore !== undefined) {
      (metric as { attachExemplars?: (store: ExemplarLookup) => void }).attachExemplars?.(
        this.#exemplarStore,
      );
    }
    return metric;
  }

  /**
   * Gets or creates a counter.
   *
   * @param name - Metric name
   * @param options - Optional configuration
   * @returns The counter instance
   */
  counter(name: string, options?: MetricOptions): ICounter {
    const existing = this.#registry.get(name);
    if (existing) {
      if (existing.config.type !== 'counter') {
        throw new Error(
          `Metric "${name}" already registered as "${existing.config.type}", ` +
            `cannot register as counter`,
        );
      }
      return existing.instance as ICounter;
    }

    const config: MetricConfig = {
      type: 'counter',
      help: options?.help ?? name,
      labels: options?.labels,
    } as MetricConfig;

    const counter = this.#attach(new Counter(name, config));
    this.#registry.insert(name, config, counter);
    return counter;
  }

  /**
   * Gets or creates a gauge.
   *
   * @param name - Metric name
   * @param options - Optional configuration
   * @returns The gauge instance
   */
  gauge(name: string, options?: MetricOptions): IGauge {
    const existing = this.#registry.get(name);
    if (existing) {
      if (existing.config.type !== 'gauge') {
        throw new Error(
          `Metric "${name}" already registered as "${existing.config.type}", ` +
            `cannot register as gauge`,
        );
      }
      return existing.instance as IGauge;
    }

    const config: MetricConfig = {
      type: 'gauge',
      help: options?.help ?? name,
      labels: options?.labels,
    } as MetricConfig;

    const gauge = this.#attach(new Gauge(name, config));
    this.#registry.insert(name, config, gauge);
    return gauge;
  }

  /**
   * Gets or creates a histogram.
   *
   * @param name - Metric name
   * @param options - Optional configuration
   * @returns The histogram instance
   */
  histogram(name: string, options?: MetricOptions): IHistogram {
    const existing = this.#registry.get(name);
    if (existing) {
      if (existing.config.type !== 'histogram') {
        throw new Error(
          `Metric "${name}" already registered as "${existing.config.type}", ` +
            `cannot register as histogram`,
        );
      }
      return existing.instance as IHistogram;
    }

    const buckets = options?.buckets ?? this.#defaultBuckets;
    const config: MetricConfig = {
      type: 'histogram',
      help: options?.help ?? name,
      labels: options?.labels,
      buckets,
    } as MetricConfig;

    const histogram = this.#attach(new Histogram(name, config, buckets));
    this.#registry.insert(name, config, histogram);
    return histogram;
  }

  /**
   * Gets or creates a summary.
   *
   * @param name - Metric name
   * @param options - Optional configuration
   * @returns The summary instance
   */
  summary(name: string, options?: MetricOptions): ISummary {
    const existing = this.#registry.get(name);
    if (existing) {
      if (existing.config.type !== 'summary') {
        throw new Error(
          `Metric "${name}" already registered as "${existing.config.type}", ` +
            `cannot register as summary`,
        );
      }
      return existing.instance as ISummary;
    }

    const quantiles = options?.quantiles ?? this.#defaultQuantiles;
    const maxSamples = options?.maxSamples;
    const config: MetricConfig = {
      type: 'summary',
      help: options?.help ?? name,
      labels: options?.labels,
    } as MetricConfig;

    const summary = this.#attach(new Summary(name, config, quantiles, maxSamples));
    this.#registry.insert(name, config, summary);
    return summary;
  }

  /**
   * Gets a metric by name.
   *
   * @param name - Metric name
   * @returns The metric, or undefined if not found
   */
  get(name: string): IMetric | undefined {
    const entry = this.#registry.get(name);
    return entry?.instance as IMetric | undefined;
  }

  /**
   * Registers a metric directly (for declarative registration).
   *
   * @param name - Metric name
   * @param config - Metric configuration
   * @returns The created metric
   */
  register(name: string, config: MetricConfig): IMetric {
    const existing = this.#registry.get(name);
    if (existing) {
      if (existing.config.type !== config.type) {
        throw new Error(
          `Metric "${name}" already registered as "${existing.config.type}", ` +
            `cannot register as "${config.type}"`,
        );
      }
      return existing.instance as IMetric;
    }

    let metric: IMetric;
    switch (config.type) {
      case 'counter':
        metric = this.#attach(new Counter(name, config));
        break;
      case 'gauge':
        metric = this.#attach(new Gauge(name, config));
        break;
      case 'histogram':
        // Honor the service-configured defaultBuckets when the declarative
        // config omits buckets — same rule as the histogram() factory, so
        // both entry points respect the plugin's defaultBuckets (plan §4.1).
        metric = this.#attach(new Histogram(name, config, config.buckets ?? this.#defaultBuckets));
        break;
      case 'summary':
        // MetricConfig cannot carry quantiles, so a declarative summary always
        // takes the service-configured defaultQuantiles (matching summary()).
        metric = this.#attach(new Summary(name, config, this.#defaultQuantiles, undefined));
        break;
      default: {
        // A wrong type shows its kind rather than its contents; a string or a
        // number still shows as itself.
        const shownType =
          typeof config.type === 'string' || typeof config.type === 'number'
            ? String(config.type)
            : describeValueKind(config.type);
        throw new Error(`Unknown metric type: ${shownType}`);
      }
    }

    this.#registry.insert(name, config, metric);
    return metric;
  }

  /**
   * Gets all registered metric names.
   *
   * @returns Array of metric names
   */
  get names(): readonly string[] {
    return this.#registry.names;
  }

  /**
   * Takes a snapshot of all metrics for rendering.
   *
   * @returns Array of metric snapshots
   */
  snapshot(): readonly MetricSnapshot[] {
    const snapshots: MetricSnapshot[] = [];

    for (const entry of this.#registry.entries()) {
      const metric = entry.instance as IMetric;
      const labelNames = entry.config.labels ?? [];

      let values: ReadonlyMap<string, MetricValue>;

      if (metric instanceof Counter || metric instanceof Gauge) {
        // Counters and gauges share the same scalar value-entry shape.
        values = MetricsService.#snapshotScalar(metric);
      } else if (metric instanceof Histogram) {
        values = this.#snapshotHistogram(metric);
      } else if (metric instanceof Summary) {
        values = this.#snapshotSummary(metric);
      } else {
        values = new Map();
      }

      snapshots.push({
        name: metric.name,
        type: metric.type,
        help: metric.help,
        labels: labelNames,
        values,
      });
    }

    return snapshots;
  }

  /**
   * Snapshots a scalar instrument (counter or gauge) into MetricValues.
   */
  static #snapshotScalar(metric: Counter | Gauge): ReadonlyMap<string, MetricValue> {
    const map = new Map<string, MetricValue>();
    for (const [key, entry] of metric.valueEntries.entries()) {
      if (entry.labels) {
        map.set(key, { value: entry.value, labels: entry.labels });
      } else {
        map.set(key, { value: entry.value });
      }
    }
    return map;
  }

  /**
   * Creates a snapshot for a histogram metric.
   */
  #snapshotHistogram(histogram: Histogram): ReadonlyMap<string, MetricValue> {
    const result = new Map<string, MetricValue>();
    const allData = histogram.getAllBucketCounts();
    for (const [key, data] of allData.entries()) {
      if (data.labels) {
        result.set(key, {
          value: data.count,
          sum: data.sum,
          buckets: data.buckets,
          labels: data.labels,
        });
      } else {
        result.set(key, {
          value: data.count,
          sum: data.sum,
          buckets: data.buckets,
        });
      }
    }

    return result;
  }

  /**
   * Creates a snapshot for a summary metric.
   */
  #snapshotSummary(summary: Summary): ReadonlyMap<string, MetricValue> {
    const result = new Map<string, MetricValue>();
    const allData = summary.getAllQuantiles();
    for (const [key, data] of allData.entries()) {
      if (data.labels) {
        result.set(key, {
          value: data.count,
          sum: data.sum,
          quantiles: data.quantiles,
          labels: data.labels,
        });
      } else {
        result.set(key, {
          value: data.count,
          sum: data.sum,
          quantiles: data.quantiles,
        });
      }
    }

    return result;
  }

  /**
   * Renders all metrics in Prometheus text format (0.0.4).
   *
   * @returns The Prometheus exposition format string
   */
  render(): string {
    return renderPrometheus(this.snapshot());
  }

  /**
   * Renders all metrics in OpenMetrics text format 1.0.0, with
   * exemplars when the `exemplars` option is on. The body ends with `# EOF`;
   * the content type is the plugin's to set.
   *
   * @returns The OpenMetrics exposition format string
   * @since 0.14.0
   */
  renderOpenMetrics(): string {
    return renderOpenMetrics(this.snapshot(), this.#exemplarStore);
  }
}
