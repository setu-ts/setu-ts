/** Tells an outage from a refusal when JetStream does not store a message. @module */
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';
import { describeError } from './describe-error.ts';
import { findErrorInChain } from './find-error-in-chain.ts';

const SOURCE = 'messaging-plugin: nats publish';

type NatsPublishFailure =
  'timeout' | 'unavailable' | 'no-responders' | 'outcome-unknown' | 'refused';

/** Reads the driver verdict, preferring a server refusal over a no-responders wrapper. */
function readFailure(error: unknown): NatsPublishFailure {
  let kind: NatsPublishFailure = 'refused';
  findErrorInChain(error, (entry) => {
    const { name, status } = entry;
    if (name === 'TimeoutError') {
      kind = 'timeout';
      return true;
    }
    if (
      name === 'ClosedConnectionError' ||
      name === 'DrainingConnectionError' ||
      (status === 503 && isJetStreamApiError(name))
    ) {
      kind = 'unavailable';
      return true;
    }
    if (name === 'NoResponders' || name === 'JetStreamNotEnabled') {
      kind = 'no-responders';
    } else if (kind === 'refused' && name === 'RequestError' && entry.cause === undefined) {
      kind = 'outcome-unknown';
      return true;
    }
    return false;
  });
  return kind;
}

/**
 * Turns what a JetStream publish rejected with into the error its caller gets.
 *
 * The client reports no responders both for a subject no stream
 * captures and for a server whose JetStream does not answer. Only the first is
 * a refusal, so the server is asked which it is.
 *
 * @param topic - The topic published to
 * @param error - What the client rejected with
 * @param isCaptured - Asks whether a stream captures the subject; `undefined`
 *   when the server does not answer that either
 * @param timeoutError - Builds the broker’s publish timeout error
 * @returns `BackendUnavailableError` when nothing was stored because NATS is
 *   not available, `BackendOutcomeUnknownError` when it may be stored, else an
 *   `Error` naming the refusal
 */
export async function classifyPublishFailure(
  topic: string,
  error: unknown,
  isCaptured: () => Promise<boolean | undefined>,
  timeoutError: () => Error,
): Promise<Error> {
  const kind = readFailure(error);
  if (kind === 'timeout') return timeoutError();
  if (kind === 'unavailable') return new BackendUnavailableError(SOURCE, { cause: error });
  if (kind === 'no-responders') {
    if ((await isCaptured()) === false) {
      return new Error(
        `NATS JetStream refused the message published to ${JSON.stringify(topic)}: no ` +
          "stream captures this subject. Add it to the stream's subjects " +
          '(NatsOptions.streamSubjects when the broker creates the stream).',
        { cause: error },
      );
    }
    return new BackendUnavailableError(SOURCE, { cause: error });
  }
  if (kind === 'outcome-unknown') {
    return new BackendOutcomeUnknownError(SOURCE, { cause: error });
  }
  return new Error(
    `NATS JetStream did not acknowledge the message published to ${JSON.stringify(topic)}: ${describeError(error)}`,
    { cause: error },
  );
}

function isJetStreamApiError(name: unknown): boolean {
  return (
    name === 'JetStreamApiError' ||
    name === 'StreamNotFoundError' ||
    name === 'ConsumerNotFoundError'
  );
}
