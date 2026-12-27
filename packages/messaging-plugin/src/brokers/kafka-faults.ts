/** Turns a failed Kafka publish into the error its caller gets. @module */
import { BackendOutcomeUnknownError } from '@setu-ts/common';

const SOURCE = 'messaging-plugin: kafka publish';

/** kafkajs's errors for a broker it cannot reach, or that stopped answering. */
const CONNECTION_ERRORS: ReadonlySet<unknown> = new Set([
  'KafkaJSConnectionError',
  'KafkaJSConnectionClosedError',
  'KafkaJSRequestTimeoutError',
]);

/** How many causes are read. */
const MAX_DEPTH = 5;

/**
 * Tells an outage from a refusal.
 *
 * The client tries a send several times before it rejects, and reports only the
 * last failure. An earlier try may have been stored, so a lost connection is
 * never reported as "nothing was sent".
 *
 * @param error - What the client rejected with
 * @returns `BackendOutcomeUnknownError` for an outage, else `error`
 */
export function classifyPublishFailure(error: unknown): unknown {
  let current = error;
  for (let depth = 0; depth < MAX_DEPTH && current instanceof Error; depth++) {
    if (CONNECTION_ERRORS.has(current.name)) {
      return new BackendOutcomeUnknownError(SOURCE, { cause: error });
    }
    current = current.cause;
  }
  return error;
}
