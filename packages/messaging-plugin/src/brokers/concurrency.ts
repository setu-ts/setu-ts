/** How many handlers one subscription runs at once. @module */

/** Handlers per subscription when `concurrency` is left out. */
const DEFAULT_CONCURRENCY = 32;

/**
 * Resolves a broker's `concurrency` option at both the plugin and direct
 * broker entry points.
 *
 * @param value - The configured number, or undefined for the default
 * @param broker - The broker's name, for the refusal text
 * @returns How many handlers one subscription may run at once
 * @throws {RangeError} When the value is not a whole number from 1 to 10000
 * @since 0.15.0
 */
export function resolveConcurrency(value: number | undefined, broker: string): number {
  const concurrency = value === undefined ? DEFAULT_CONCURRENCY : value;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10_000) {
    throw new RangeError(`${broker} concurrency must be a whole number from 1 to 10000`);
  }
  return concurrency;
}
