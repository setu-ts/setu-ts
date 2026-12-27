/** Tells a reply that an outage kept back from one the broker will never take. @module */
import type { IRuntimeServices } from '@setu-ts/common';
import { isBrokerOutage } from '../outbox/publish-failure.ts';

/** How long the broker may take to answer whether it is reachable. */
const PROBE_TIMEOUT_MS = 2_000;

/** How many causes are read. */
const MAX_DEPTH = 5;

/** What a Redis server answers while it cannot take writes. */
const REDIS_NOT_NOW =
  /^(?:READONLY|LOADING|BUSY|CLUSTERDOWN|MASTERDOWN|TRYAGAIN|NOREPLICAS|MISCONF|OOM) /;

/** Whether a server that answered will take the same message later. */
function isTemporary(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_DEPTH && current instanceof Error; depth++) {
    const { retriable, type } = current as { retriable?: unknown; type?: unknown };
    // kafkajs calls a topic that does not exist retriable, too.
    if (type === 'UNKNOWN_TOPIC_OR_PARTITION') return false;
    if (retriable === true || REDIS_NOT_NOW.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

/**
 * Whether a reply failed because of an outage, also of this broker's own
 * connection. A time-out alone does not tell: a topic that does not exist can
 * end in one too, so the broker is then asked whether it is reachable.
 *
 * @param error - What the publish rejected with
 * @param reachable - The broker's reachability question
 * @param runtime - Supplies the timer that bounds the question
 * @returns `true` when a later attempt may succeed
 */
export async function isReplyOutage(
  error: unknown,
  reachable: () => Promise<boolean | undefined>,
  runtime: IRuntimeServices,
): Promise<boolean> {
  if (error instanceof Error && error.message.endsWith('is not connected')) return true;
  if (isTemporary(error)) return true;
  return await isBrokerOutage(error, false, reachable, runtime, PROBE_TIMEOUT_MS);
}
