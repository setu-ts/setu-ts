/**
 * Gauge implementation — arbitrary set/inc/dec values.
 *
 * @module
 */
import type { MetricConfig } from '@setu-ts/common';
import { MetricBase } from './base-metric.ts';
import { readAmount } from './option-checks.ts';

/**
 * A gauge metric — arbitrary values that can go up or down.
 *
 * `set()` sets the value, `inc()`/`dec()` adjust it.
 */
interface GaugeValue {
  value: number;
  labels?: Readonly<Record<string, string>>;
}

export class Gauge extends MetricBase {
  readonly #values = new Map<string, GaugeValue>();

  /**
   * Creates a new gauge.
   *
   * @param name - Metric name
   * @param config - The metric configuration
   */
  constructor(name: string, config: MetricConfig) {
    super(name, config);
  }

  /**
   * Sets the gauge to a specific value.
   *
   * @param value - The new value: a finite number
   * @param labels - Label values keyed by label name
   * @throws {TypeError | RangeError} When the value is not a finite number
   */
  set(value: number, labels?: Readonly<Record<string, string>>): void {
    const amount = readAmount(this.name, 'set', value);
    const snapshot = this.snapshotLabels(labels);
    const key = this.seriesKey(snapshot);
    const entry: GaugeValue = { value: amount };
    if (snapshot) {
      entry.labels = snapshot;
    }
    this.#values.set(key, entry);
  }

  /**
   * Increments the gauge.
   *
   * @param value - The value to add (default 1): a finite number
   * @param labels - Label values keyed by label name
   * @throws {TypeError | RangeError} When the value is not a finite number
   */
  inc(value: number = 1, labels?: Readonly<Record<string, string>>): void {
    const amount = readAmount(this.name, 'inc', value);
    const snapshot = this.snapshotLabels(labels);
    const key = this.seriesKey(snapshot);
    const current = this.#values.get(key)?.value ?? 0;
    const entry: GaugeValue = { value: current + amount };
    if (snapshot) {
      entry.labels = snapshot;
    }
    this.#values.set(key, entry);
  }

  /**
   * Decrements the gauge.
   *
   * @param value - The value to subtract (default 1): a finite number
   * @param labels - Label values keyed by label name
   * @throws {TypeError | RangeError} When the value is not a finite number
   */
  dec(value: number = 1, labels?: Readonly<Record<string, string>>): void {
    const amount = readAmount(this.name, 'dec', value);
    const snapshot = this.snapshotLabels(labels);
    const key = this.seriesKey(snapshot);
    const current = this.#values.get(key)?.value ?? 0;
    const entry: GaugeValue = { value: current - amount };
    if (snapshot) {
      entry.labels = snapshot;
    }
    this.#values.set(key, entry);
  }

  /**
   * Records an observation — equivalent to `set()` for gauges.
   *
   * @param value - The new value: a finite number
   * @param labels - Label values keyed by label name
   * @throws {TypeError | RangeError} When the value is not a finite number
   */
  observe(value: number, labels?: Readonly<Record<string, string>>): void {
    this.set(value, labels);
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
  get valueEntries(): ReadonlyMap<string, GaugeValue> {
    return new Map(this.#values);
  }
}
