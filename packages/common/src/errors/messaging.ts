/**
 * Named messaging refusals, thrown by the brokers of `@setu-ts/messaging-plugin`
 * and `@setu-ts/cloudflare-plugin` (which may not import one another, so the
 * classes live here). Each names a server-side capability gap, not a caller
 * fault, so none carries an HTTP status hint.
 *
 * @module
 */

/**
 * A publish asked for `delayMs` above 0 on a broker, stream or path that
 * cannot hold a message back — refused, because delivering early would be a
 * silent wrong answer.
 *
 * @example
 * ```typescript
 * import { ScheduledDeliveryUnsupportedError } from '@setu-ts/common';
 *
 * const error = new ScheduledDeliveryUnsupportedError('kafka');
 * // error.broker → 'kafka'
 * ```
 * @since 0.14.0
 */
export class ScheduledDeliveryUnsupportedError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'ScheduledDeliveryUnsupportedError';

  /** The broker (or path, such as `outbox`) that refused the delay. */
  readonly broker: string;

  /**
   * @param broker - The broker or path that refused the delay
   * @param detail - What to change, when the refusal has a remedy on this
   *   broker (for example a stream setting)
   */
  constructor(broker: string, detail?: string) {
    super(
      `The ${broker} broker cannot deliver a message later` +
        (detail === undefined
          ? '; enqueue a delayed queue job that publishes it instead'
          : `: ${detail}`),
    );
    this.broker = broker;
  }
}

/**
 * Batch consumption was asked of a broker that does not implement
 * `subscribeBatch` — thrown by the decorator plugin at `start()` for a
 * `@SubscribeBatch` method whose configured broker has no such method.
 *
 * @example
 * ```typescript
 * import { BatchConsumptionUnsupportedError } from '@setu-ts/common';
 *
 * const error = new BatchConsumptionUnsupportedError(
 *   'configured',
 *   "Orders.onBatch (@SubscribeBatch 'orders')",
 * );
 * // error.broker → 'configured'
 * ```
 * @since 0.14.0
 */
export class BatchConsumptionUnsupportedError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'BatchConsumptionUnsupportedError';

  /** The broker without batch consumption. */
  readonly broker: string;

  /**
   * @param broker - The broker without batch consumption
   * @param consumer - The subscriber that needs batch consumption (for
   *   example `Orders.onBatch (@SubscribeBatch 'orders')`)
   */
  constructor(broker: string, consumer?: string) {
    super(
      `The ${broker} broker does not implement subscribeBatch` +
        (consumer === undefined ? '' : `, which ${consumer} needs`) +
        '; subscribe per message instead',
    );
    this.broker = broker;
  }
}
