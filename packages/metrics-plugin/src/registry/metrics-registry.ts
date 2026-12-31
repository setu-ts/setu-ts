/**
 * Metrics registry — the central store for all metric instances.
 *
 * @module
 */
import type { MetricConfig } from '@setu-ts/common';

/**
 * A metric instance in the registry.
 */
export interface RegisteredMetric {
  /** The metric name. */
  readonly name: string;
  /** The metric config. */
  readonly config: MetricConfig;
  /** The metric instance. */
  readonly instance: unknown;
}

/** The endings of the lines an instrument writes besides its own name. */
const SAMPLE_SUFFIXES: Partial<Record<MetricConfig['type'], readonly string[]>> = {
  counter: ['_total'],
  histogram: ['_bucket', '_count', '_sum'],
  summary: ['_count', '_sum'],
};

/**
 * The metrics registry — a name-keyed store for metric instances.
 *
 * Provides insert / get / iterate operations with duplicate-name validation.
 */
export class MetricsRegistry {
  readonly #metrics = new Map<string, RegisteredMetric>();
  readonly #families = new Map<string, string>();

  /**
   * Inserts a metric into the registry.
   *
   * @param name - The metric name
   * @param config - The metric config
   * @param instance - The metric instance
   * @throws {Error} If the name has a conflicting type or its OpenMetrics family or sample name is already registered
   */
  insert(name: string, config: MetricConfig, instance: unknown): void {
    const existing = this.#metrics.get(name);
    if (existing) {
      if (existing.config.type !== config.type) {
        throw new Error(
          `Metric "${name}" already registered with type "${existing.config.type}", ` +
            `cannot register with type "${config.type}"`,
        );
      }
      // Same name + same type is idempotent — no-op
      return;
    }
    const family = config.type === 'counter' ? counterFamilyOf(name) : name;
    const names = [family, ...(SAMPLE_SUFFIXES[config.type] ?? []).map((end) => family + end)];
    for (const exportedName of names) {
      const owner = this.#families.get(exportedName);
      if (owner !== undefined) {
        throw new Error(
          `Metric "${name}" cannot register family or sample "${exportedName}": already registered by "${owner}"`,
        );
      }
    }
    this.#metrics.set(name, { name, config, instance });
    for (const exportedName of names) this.#families.set(exportedName, name);
  }

  /**
   * Gets a metric by name.
   *
   * @param name - The metric name
   * @returns The registered metric, or undefined if not found
   */
  get(name: string): RegisteredMetric | undefined {
    return this.#metrics.get(name);
  }

  /**
   * Checks if a metric exists.
   *
   * @param name - The metric name
   * @returns True if the metric exists
   */
  has(name: string): boolean {
    return this.#metrics.has(name);
  }

  /**
   * Iterates over all registered metrics.
   *
   * @yields Each registered metric
   */
  *entries(): IterableIterator<RegisteredMetric> {
    yield* this.#metrics.values();
  }

  /**
   * Returns all metric names.
   *
   * @returns Array of metric names
   */
  get names(): readonly string[] {
    return Array.from(this.#metrics.keys());
  }

  /**
   * Returns the metric count.
   *
   * @returns The number of registered metrics
   */
  get size(): number {
    return this.#metrics.size;
  }

  /**
   * Clears all metrics from the registry.
   */
  clear(): void {
    this.#metrics.clear();
    this.#families.clear();
  }
}

/**
 * The family name of a counter in OpenMetrics: the registered name without its
 * `_total` suffix, since the SAMPLE carries the suffix. A counter registered
 * without the suffix keeps its name as the family, and its sample gains the
 * suffix — OpenMetrics requires counter samples to end in `_total`.
 *
 * @param name - The registered counter name
 * @returns The family name
 * @since 0.14.1
 */
export function counterFamilyOf(name: string): string {
  return name.endsWith('_total') ? name.slice(0, -'_total'.length) : name;
}
