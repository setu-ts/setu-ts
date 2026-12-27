/** Tells an outage from a refusal when JetStream does not store a message. @module */
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';
import { describeError } from './describe-error.ts';

const SOURCE = 'messaging-plugin: nats publish';

/**
 * Turns what a JetStream publish rejected with into the error its caller gets.
 *
 * The client reports "no responders" (`503`) both for a subject no stream
 * captures and for a server whose JetStream does not answer. Only the first is
 * a refusal, so the server is asked which it is.
 *
 * @param topic - The topic published to
 * @param error - What the client rejected with
 * @param isCaptured - Asks whether a stream captures the subject; `undefined`
 *   when the server does not answer that either
 * @returns `BackendUnavailableError` when nothing was stored because NATS is
 *   not available, `BackendOutcomeUnknownError` when it may be stored, else an
 *   `Error` naming the refusal
 */
export async function classifyPublishFailure(
  topic: string,
  error: unknown,
  isCaptured: () => Promise<boolean | undefined>,
): Promise<Error> {
  const { code, api_error: answer } = (error ?? {}) as { code?: unknown; api_error?: unknown };
  switch (code) {
    case '503':
      if (answer === undefined && (await isCaptured()) === false) {
        return new Error(
          `NATS JetStream refused the message published to ${JSON.stringify(topic)}: no ` +
            "stream captures this subject. Add it to the stream's subjects " +
            '(NatsOptions.streamSubjects when the broker creates the stream).',
          { cause: error },
        );
      }
      return new BackendUnavailableError(SOURCE, { cause: error });
    case 'CONNECTION_CLOSED':
    case 'CONNECTION_DRAINING':
      return new BackendUnavailableError(SOURCE, { cause: error });
    case 'CANCELLED':
    case 'DISCONNECT':
      return new BackendOutcomeUnknownError(SOURCE, { cause: error });
    default:
      return new Error(
        `NATS JetStream did not acknowledge the message published to ${JSON.stringify(topic)}: ${describeError(error)}`,
        { cause: error },
      );
  }
}
