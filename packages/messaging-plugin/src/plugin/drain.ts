/**
 * Waits for running message handlers when the application stops.
 *
 * @module
 */
import type { IPluginContext } from '@setu-ts/common';
import { writeLogLine } from '../brokers/broker-logger.ts';
import type { MessageBrokerAdapter } from '../brokers/message-broker.ts';

const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const MAX_DRAIN_TIMEOUT_MS = 2_147_483_647;

/**
 * Validates `drainTimeoutMs`.
 *
 * @param value - The configured value
 * @returns The bound to use
 * @throws {RangeError} When it is not a whole number from 0 to 2147483647
 */
export function resolveDrainTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_DRAIN_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_DRAIN_TIMEOUT_MS) {
    throw new RangeError(
      `MessagingPlugin option 'drainTimeoutMs' must be a whole number of milliseconds from 0 to ${MAX_DRAIN_TIMEOUT_MS}; 0 does not wait`,
    );
  }
  return value;
}

/**
 * Registers the two waits, which share one bound: subscriptions another
 * process can take over stop while the application still serves, the others
 * after its last request.
 *
 * The second hook has to run before the outbox and the inbox close, because a
 * finishing handler may write to either. Shutdown hooks run in reverse order
 * of registration, so call this after both registered theirs.
 *
 * @param ctx - The plugin context
 * @param broker - The composed broker
 * @param timeoutMs - The validated bound
 * @returns The final wait, also used when startup ends before shutdown
 */
export function registerDrain(
  ctx: IPluginContext,
  broker: MessageBrokerAdapter,
  timeoutMs: number,
): () => Promise<void> {
  let spent = 0;
  let waited = false;
  ctx.lifecycle.onStopping(async () => {
    const started = ctx.runtime.hrtime();
    await broker.drainHandlers('shared', timeoutMs);
    spent = ctx.runtime.hrtime() - started;
  });
  const waitForHandlers = async (): Promise<void> => {
    if (waited) return;
    waited = true;
    const remaining = Math.max(0, timeoutMs - spent);
    // Asked again, so that a handler which finished in between is not counted.
    const running = await Promise.all([
      broker.drainHandlers('shared', remaining),
      broker.drainHandlers('rest', remaining),
    ]);
    const left = running[0] + running[1];
    if (left === 0 || timeoutMs === 0) return;
    writeLogLine(() =>
      ctx.logger?.warn(
        `Messaging stopped waiting after ${timeoutMs} ms with ${left} message handler(s) still running`,
      ),
    );
  };
  ctx.lifecycle.onShutdown(waitForHandlers);
  return waitForHandlers;
}
