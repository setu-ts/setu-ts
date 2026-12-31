/**
 * Summary implementation — per-quantile observations with bounded window.
 *
 * @module
 */
import type { MetricConfig } from '@setu-ts/common';
import { MetricBase } from './base-metric.ts';
import { checks, QUANTILE_RANGE, readAmount } from './option-checks.ts';

/**
 * Default summary quantiles.
 */
const DEFAULT_QUANTILES = [0.5, 0.9, 0.99];

/**
 * Default maximum samples for the sliding window.
 */
const DEFAULT_MAX_SAMPLES = 512;

/**
 * A summary metric — quantile observations with bounded sample window.
 *
 * `observe()` records a sample; quantiles are computed from the window.
 */
interface SummaryData {
  samples: number[];
  sum: number;
  count: number;
  labels?: Readonly<Record<string, string>>;
}

export class Summary extends MetricBase {
  readonly #quantiles: readonly number[];
  readonly #maxSamples: number;
  readonly #data = new Map<string, SummaryData>();

  /**
   * Creates a new summary.
   *
   * @param name - Metric name
   * @param config - The metric configuration
   * @param quantiles - Quantiles to compute (defaults to [0.5, 0.9, 0.99]):
   *   finite numbers from 0 to 1
   * @param maxSamples - Maximum samples to retain (defaults to 512): a whole
   *   number of at least 1
   * @throws {TypeError} When a quantile or the sample limit is of the wrong kind
   * @throws {RangeError} When a quantile is outside 0–1, or the sample limit
   *   is below 1 or not whole
   */
  constructor(
    name: string,
    config: MetricConfig,
    quantiles?: readonly number[],
    maxSamples?: number,
  ) {
    super(name, config);
    this.#quantiles = checks.required.numberList(
      `${name}.quantiles`,
      quantiles ?? DEFAULT_QUANTILES,
      QUANTILE_RANGE,
    );
    this.#maxSamples =
      checks.number(`${name}.maxSamples`, maxSamples, { min: 1, integer: true }) ??
      DEFAULT_MAX_SAMPLES;
  }

  /**
   * The quantiles.
   */
  get quantiles(): readonly number[] {
    return this.#quantiles;
  }

  /**
   * Records an observation.
   *
   * @param value - The observed value: a finite number
   * @param labels - Label values keyed by label name
   * @throws {TypeError | RangeError} When the value is not a finite number
   */
  observe(value: number, labels?: Readonly<Record<string, string>>): void {
    const sample = readAmount(this.name, 'observe', value);
    const snapshot = this.snapshotLabels(labels);
    const key = this.seriesKey(snapshot);

    // Initialize per-label-set storage
    if (!this.#data.has(key)) {
      const data: SummaryData = { samples: [], sum: 0, count: 0 };
      if (snapshot) {
        data.labels = snapshot;
      }
      this.#data.set(key, data);
    }

    const data = this.#data.get(key)!;
    const samples = data.samples;
    let sum = data.sum;
    let count = data.count;

    // Add sample to window (bounded)
    samples.push(sample);
    if (samples.length > this.#maxSamples) {
      samples.shift(); // Remove oldest sample
    }

    // Update sum and count
    sum += sample;
    count++;

    data.sum = sum;
    data.count = count;
  }

  /**
   * Computes all configured quantiles from a sample window, sorting the
   * window exactly ONCE (not once per quantile).
   *
   * @param samples - The (unsorted) sample window
   * @returns A map of quantile → interpolated value
   */
  #computeQuantiles(samples: readonly number[]): ReadonlyMap<number, number> {
    const result = new Map<number, number>();
    if (samples.length === 0) {
      return result;
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const n = sorted.length;
    for (const quantile of this.#quantiles) {
      // Linear interpolation between the two nearest ranks.
      const pos = quantile * (n - 1);
      const lower = Math.floor(pos);
      const upper = Math.ceil(pos);
      if (lower === upper) {
        result.set(quantile, sorted[lower]);
      } else {
        const fraction = pos - lower;
        result.set(quantile, sorted[lower] + fraction * (sorted[upper] - sorted[lower]));
      }
    }
    return result;
  }

  /**
   * Gets the quantile values for a label set.
   *
   * @param labels - Label values keyed by label name
   * @returns A map of quantiles to values
   */
  getQuantiles(labels?: Readonly<Record<string, string>>): ReadonlyMap<number, number> {
    const key = this.labelKey(this.snapshotLabels(labels));
    const data = this.#data.get(key);

    if (!data || data.samples.length === 0) {
      return new Map();
    }

    return this.#computeQuantiles(data.samples);
  }

  /**
   * Gets the sum for a label set.
   *
   * @param labels - Label values keyed by label name
   * @returns The sum of all observations
   */
  getSum(labels?: Readonly<Record<string, string>>): number {
    const key = this.labelKey(this.snapshotLabels(labels));
    const data = this.#data.get(key);
    return data?.sum ?? 0;
  }

  /**
   * Gets the count for a label set.
   *
   * @param labels - Label values keyed by label name
   * @returns The count of all observations
   */
  getCount(labels?: Readonly<Record<string, string>>): number {
    const key = this.labelKey(this.snapshotLabels(labels));
    const data = this.#data.get(key);
    return data?.count ?? 0;
  }

  /**
   * Gets the current sample window size.
   *
   * @param labels - Label values keyed by label name
   * @returns The number of samples in the window
   */
  getSampleCount(labels?: Readonly<Record<string, string>>): number {
    const key = this.labelKey(this.snapshotLabels(labels));
    const data = this.#data.get(key);
    return data?.samples.length ?? 0;
  }

  /**
   * Gets all quantile data for all observed label sets.
   *
   * @returns A map of label keys to their quantiles, sum, and count
   */
  getAllQuantiles(): ReadonlyMap<
    string,
    {
      quantiles: ReadonlyMap<number, number>;
      sum: number;
      count: number;
      labels?: Readonly<Record<string, string>>;
    }
  > {
    const result = new Map<
      string,
      {
        quantiles: ReadonlyMap<number, number>;
        sum: number;
        count: number;
        labels?: Readonly<Record<string, string>>;
      }
    >();
    for (const [key, data] of this.#data.entries()) {
      if (data.samples.length > 0) {
        const quantiles = this.#computeQuantiles(data.samples);
        const entry: {
          quantiles: ReadonlyMap<number, number>;
          sum: number;
          count: number;
          labels?: Readonly<Record<string, string>>;
        } = {
          quantiles,
          sum: data.sum,
          count: data.count,
        };
        if (data.labels) {
          entry.labels = data.labels;
        }
        result.set(key, entry);
      }
    }
    return result;
  }
}
