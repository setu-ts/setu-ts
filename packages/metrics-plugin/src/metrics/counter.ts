/**
 * Counter implementation — monotonically increasing values.
 *
 * @module
 */
import type { MetricConfig } from '@setu-ts/common';
import { MetricBase } from './base-metric.ts';
import { readAmount } from './option-checks.ts';

/**
 * A counter metric — monotonically increasing.
 *
 * `inc()` adds a non-negative value (default 1) to the counter.
 */
interface CounterValue {
  value: number;
  labels?: Readonly<Record<string, string>>;
}

export class Counter extends MetricBase {
  readonly #values = new Map<string, CounterValue>();

  /**
   * Creates a new counter.
   *
   * @param name - Metric name
   * @param config - The metric configuration
   */
  constructor(name: string, config: MetricConfig) {
    super(name, config);
  }

  /**
   * Increments the counter.
   *
   * @param value - The value to add (default 1): a finite number of at least 0
   * @param labels - Label values keyed by label name
   * @throws {TypeError} When the value is not a number
   * @throws {RangeError} When the value is negative or not finite
   */
  inc(value: number = 1, labels?: Readonly<Record<string, string>>): void {
    const amount = readAmount(this.name, 'inc', value, 0);
    const snapshot = this.snapshotLabels(labels);
    const key = this.seriesKey(snapshot);
    const current = this.#values.get(key)?.value ?? 0;
    const entry: CounterValue = { value: current + amount };
    if (snapshot) {
      entry.labels = snapshot;
    }
    this.#values.set(key, entry);
    // The latest sampled observation of this series is its exemplar.
    this.exemplars?.counter(this.name, key, amount);
  }

  /**
   * Records an observation — equivalent to `inc()` for counters.
   *
   * @param value - The value to add (default 1)
   * @param labels - Label values keyed by label name
   */
  observe(value: number = 1, labels?: Readonly<Record<string, string>>): void {
    this.inc(value, labels);
  }

  /**
   * Gets the current value for a label set.
   *
   * @param labels - Label values keyed by label name
   * @returns The current value
   */
  getValue(labels?: Readonly<Record<string, string>>): number {
    const key = this.labelKey(this.snapshotLabels(labels));
    return this.#values.get(key)?.value ?? 0;
  }

  /**
   * Gets all values.
   *
   * @returns A map of label keys to values
   */
  get values(): ReadonlyMap<string, number> {
    const result = new Map<string, number>();
    for (const [key, entry] of this.#values.entries()) {
      result.set(key, entry.value);
    }
    return result;
  }

  /**
   * Gets all value entries with labels.
   *
   * @returns A map of label keys to value entries
   */
  get valueEntries(): ReadonlyMap<string, CounterValue> {
    return new Map(this.#values);
  }
}
