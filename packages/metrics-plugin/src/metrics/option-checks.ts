/**
 * The shared option checks of the metrics plugin, labelled with the plugin's
 * name, and the instrument kinds a metric definition may name.
 *
 * @module
 * @since 0.15.0
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { MetricType } from '@setu-ts/common';

/** Checks every option and observed value of this plugin goes through. */
export const checks: ReturnType<typeof optionChecks> = optionChecks('metrics-plugin');

/** Every {@linkcode MetricType}, in the order a definition may name them. */
export const METRIC_TYPES: readonly MetricType[] = Object.freeze([
  'counter',
  'gauge',
  'histogram',
  'summary',
]);

/** A finite value; positive Infinity is also a legal bucket boundary. */
export const BUCKET_RANGE = { min: 0, infinity: true } as const;

/** A quantile, between 0 and 1 inclusive. */
export const QUANTILE_RANGE = { min: 0, max: 1 } as const;

/**
 * Checks a value an instrument is given. The usual case is decided without
 * building the message's name, because this runs for every recorded value.
 *
 * @param metric - The metric's name, named in the message
 * @param method - The instrument method that received the value
 * @param value - The value as given
 * @param min - The smallest accepted value, when there is one
 * @returns The value
 * @throws {TypeError} When the value is not a number
 * @throws {RangeError} When the value is not finite, or below `min`
 */
export function readAmount(metric: string, method: string, value: unknown, min?: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && !(min !== undefined && value < min)) {
    return value;
  }
  return checks.required.number(`${metric}.${method}`, value, min === undefined ? {} : { min });
}

/** What Prometheus accepts as the name of a metric, and as that of a label. */
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^(?!__)[a-zA-Z_][a-zA-Z0-9_]*$/;

/** The label an instrument kind writes itself, for its buckets or quantiles. */
const OWN_LABEL: Partial<Record<MetricType, string>> = { histogram: 'le', summary: 'quantile' };

/**
 * Refuses a metric whose name or labels a Prometheus server cannot read. One
 * such metric makes it refuse the whole page, every other metric with it.
 *
 * @param name - The metric's name
 * @param type - The instrument kind
 * @param labels - The label names, when it has any
 * @throws {TypeError} When a name is not accepted
 */
export function checkMetricNames(
  name: string,
  type: MetricType,
  labels: readonly string[] | undefined,
): void {
  if (!METRIC_NAME.test(name)) {
    throw new TypeError(
      `metrics-plugin: '${name}' is not a metric name. Use letters, digits, '_' and ':', and start with no digit.`,
    );
  }
  for (const label of labels ?? []) {
    if (label === OWN_LABEL[type]) {
      throw new TypeError(
        `metrics-plugin: '${name}.labels' has '${label}', which a ${type} writes itself. Use another name.`,
      );
    }
    if (!LABEL_NAME.test(label)) {
      throw new TypeError(
        `metrics-plugin: '${name}.labels' has '${label}', which is not a label name. Use letters, digits and '_', and start with no digit and no '__'.`,
      );
    }
  }
}

/**
 * Checks a metric's description. It is free text, which the renderers escape:
 * any string is accepted.
 *
 * @param name - The option's name, for the message
 * @param value - The description as given
 * @returns The description, or `undefined` when none was given
 * @throws {TypeError} When it is not a string
 */
export function readHelp(name: string, value: unknown): string | undefined {
  if (value === undefined || typeof value === 'string') return value;
  throw new TypeError(
    `metrics-plugin: '${name}' must be a string; received ${describeValueKind(value)}. Leave it out to use the metric's name.`,
  );
}
