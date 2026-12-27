/** Turns a failed Pub/Sub publish into the error its caller gets. @module */
import { BackendOutcomeUnknownError, toBackendFault } from '@setu-ts/common';

const SOURCE = 'messaging-plugin: pubsub publish';

/**
 * Tells an outage from a refusal.
 *
 * The client sends a publish again by itself before it reports `UNAVAILABLE`
 * (14) or `DEADLINE_EXCEEDED` (4), so an earlier attempt may have been stored.
 *
 * @param error - What the client rejected with
 * @returns `BackendUnavailableError` when nothing was sent,
 *   `BackendOutcomeUnknownError` when the message may be stored, else `error`
 */
export function classifyPublishFailure(error: unknown): unknown {
  const fault = toBackendFault(error, SOURCE);
  if (fault !== undefined) return fault;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === 4 || code === 14
    ? new BackendOutcomeUnknownError(SOURCE, { cause: error })
    : error;
}
