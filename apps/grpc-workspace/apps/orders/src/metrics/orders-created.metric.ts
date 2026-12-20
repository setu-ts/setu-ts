import { CAPABILITIES } from '@setu-ts/common';
import type { ICounter, IMetricsService, IServiceRegistry } from '@setu-ts/common';
import type { NamedMetricConfig } from '@setu-ts/metrics-plugin';

/** Prometheus name of the orders-created counter. */
export const ORDERS_CREATED_TOTAL = 'orders_created_total';

/**
 * Declaration of the orders-created counter.
 *
 * Pre-registered through the `CUSTOM_METRICS` barrel in
 * `src/metrics/index.ts`, which `setu.config.ts` passes to `MetricsPlugin` — so the
 * metric appears in `GET /metrics` from startup, before anything increments it.
 */
export const ORDERS_CREATED_METRIC: NamedMetricConfig = {
  name: ORDERS_CREATED_TOTAL,
  type: 'counter',
  help: 'Total orders-created events.',
  labels: ['outcome'],
};

/**
 * Fetches the orders-created counter so application code can record on it.
 *
 * Returns the instrument the declaration above already registered; calling this
 * before that registration would create it on first use instead.
 *
 * @param services - The service registry to resolve the metrics capability from
 * @returns The counter instrument
 */
export function ordersCreatedCounter(services: IServiceRegistry): ICounter {
  const metrics = services.get<IMetricsService>(CAPABILITIES.METRICS);
  // The declaration IS the options, so help text and labels have one home rather than
  // being restated here — a second copy would drift from the registered metric.
  return metrics.counter(ORDERS_CREATED_TOTAL, ORDERS_CREATED_METRIC);
}
