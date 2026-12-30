/**
 * Reconnect jitter shared by both realtime clients.
 *
 * @module
 */

/**
 * Multiplies one reconnect delay by a random factor from 0.5 up to 1.
 *
 * Applied after the exponential growth and its ceiling, so the growth still
 * works on the value without the random part; a delay of 0 stays 0.
 *
 * @param delayMs - The capped reconnect delay in milliseconds
 * @returns The delay to sleep for, in milliseconds
 * @internal
 * @since 0.15.0
 */
export function jitteredReconnectDelay(delayMs: number): number {
  return delayMs * (0.5 + Math.random() / 2);
}
