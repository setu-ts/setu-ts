/**
 * What a broker does with a delivery its handler failed: the rules every
 * broker with a `consumerRetry` option shares.
 *
 * @module
 */
import { describeValueKind } from '@setu-ts/common';
import { IntegrationEventRejectedError } from '../errors.ts';
import type { ResolvedConsumerRetry } from './consumer-retry.ts';
import { describeError } from './describe-error.ts';

/** A message whose stored bytes the serializer could not read. */
export class UnreadableMessageError extends Error {
  /** @param cause - What the serializer threw; left out for JSON, whose errors quote the message */
  constructor(cause: unknown) {
    if (cause instanceof SyntaxError) super('The message could not be read: SyntaxError');
    else super('The message could not be read', { cause });
    this.name = 'UnreadableMessageError';
  }
}

/** The policies whose `isRetryable` gave an answer that is no boolean; each is reported once. */
const reported = new WeakSet<ResolvedConsumerRetry>();

/**
 * Reports whether a failure ends the attempts of a delivery at once: a message
 * that cannot be read, an integration event refused by its contract, or an
 * error `isRetryable` answers `false` for. The answer may be a promise. Any
 * other answer than a boolean counts as retryable.
 *
 * @param error - What the delivery failed with
 * @param policy - The broker's retry policy
 * @param reportClassifier - Receives what `isRetryable` threw, described, and
 *   once per policy an answer that is no boolean; the failure then counts as
 *   retryable
 * @returns `true` when no further attempt can help
 */
export async function isFinalFailure(
  error: unknown,
  policy: ResolvedConsumerRetry,
  reportClassifier: (described: string) => void,
): Promise<boolean> {
  try {
    if (error instanceof UnreadableMessageError || error instanceof IntegrationEventRejectedError)
      return true;
  } catch {
    // A thrown value may refuse to be inspected; `isRetryable` still decides.
  }
  if (policy.isRetryable === undefined) return false;
  try {
    const answer: unknown = await policy.isRetryable(error);
    if (typeof answer === 'boolean') return !answer;
    if (!reported.has(policy)) {
      reported.add(policy);
      reportClassifier(
        `isRetryable must answer true or false; received ${describeValueKind(answer)}. The message is retried`,
      );
    }
    return false;
  } catch (thrown) {
    reportClassifier(describeError(thrown));
    return false;
  }
}

/**
 * Asks {@linkcode isFinalFailure} at most once for a failure that several
 * messages of a batch share, so a slow `isRetryable` holds the batch once.
 *
 * @param error - What the handler failed with
 * @param policy - The broker's retry policy
 * @param reportClassifier - See {@linkcode isFinalFailure}
 * @returns A function that gives the one answer, asking for it on the first call
 */
export function sharedVerdict(
  error: unknown,
  policy: ResolvedConsumerRetry,
  reportClassifier: (described: string) => void,
): () => Promise<boolean> {
  let verdict: Promise<boolean> | undefined;
  return () => (verdict ??= isFinalFailure(error, policy, reportClassifier));
}

/**
 * The delay before the attempt that follows `attempt`; the last one repeats.
 *
 * @param policy - The broker's retry policy
 * @param attempt - The attempt that failed, starting at 1
 * @returns The delay in milliseconds
 */
export function retryDelay(policy: ResolvedConsumerRetry, attempt: number): number {
  return policy.delaysMs[Math.min(attempt, policy.delaysMs.length) - 1]!;
}

const encoder = new TextEncoder();

/**
 * Describes a failure for the header of a dead-lettered copy: masked, one
 * line, at most 1 KiB of UTF-8 without splitting a character.
 *
 * @param error - What the delivery failed with
 * @returns The header value
 */
export function deadLetterReason(error: unknown): string {
  let bytes = 0;
  let result = '';
  for (const character of describeError(error)) {
    bytes += encoder.encode(character).length;
    if (bytes > 1024) break;
    result += character;
  }
  return result;
}

/**
 * The headers a dead-lettered copy carries beside those of its original.
 *
 * @param topic - The topic the message was published to
 * @param attempts - How many attempts it had
 * @param error - What the last one failed with
 * @returns `x-setu-attempts`, `x-setu-topic` and `x-setu-error`
 */
export function deadLetterHeaders(
  topic: string,
  attempts: number,
  error: unknown,
): Record<string, string> {
  return {
    'x-setu-attempts': String(attempts),
    'x-setu-topic': topic,
    'x-setu-error': deadLetterReason(error),
  };
}

/** How the broker clients name a message over a size limit, as `code` or `type`. */
const TOO_LARGE = new Set(['MESSAGE_TOO_LARGE', 'RECORD_LIST_TOO_LARGE', 'MAX_PAYLOAD_EXCEEDED']);

/** JetStream's `err_code` for a message over the stream's `max_msg_size`. */
const OVER_MAX_MSG_SIZE = 10054;

/**
 * Reports whether a broker or its client refused a message for its size.
 *
 * @param error - What the publish rejected with
 * @returns `true` for a refusal that a smaller message would avoid
 */
export function isTooLarge(error: unknown): boolean {
  let current = error;
  // The clients and this package wrap the refusal.
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const { code, type, api_error, cause } = current as {
      readonly code?: unknown;
      readonly type?: unknown;
      readonly api_error?: { readonly err_code?: unknown };
      readonly cause?: unknown;
    };
    if (TOO_LARGE.has(code as string) || TOO_LARGE.has(type as string)) return true;
    if (api_error?.err_code === OVER_MAX_MSG_SIZE) return true;
    current = cause;
  }
  return false;
}

/**
 * Stores the copy of a spent message. When the broker refuses it for its size,
 * the next try is made.
 *
 * @param tries - Each stores the copy; every one asks for less than the one before
 * @returns A remark for the log line; empty when the first try succeeded
 * @throws What a try rejected with: the last one, or any that was not refused for its size
 */
export async function storeDeadLetter(tries: readonly (() => Promise<unknown>)[]): Promise<string> {
  for (const [index, store] of tries.entries()) {
    try {
      await store();
      return index === 0
        ? ''
        : ' (the copy lacks headers, which did not fit or could not be written)';
    } catch (error) {
      if (index === tries.length - 1 || !isTooLarge(error)) throw error;
    }
  }
  return '';
}

/** The headers about a failure, which only the broker writes. */
const FAILURE_HEADERS = new Set(['x-setu-attempts', 'x-setu-topic', 'x-setu-error']);

/**
 * Reports whether a header of the original must stay out of its dead-lettered
 * copy: one that would pass for the broker's own about the failure.
 *
 * @param name - The header name, in any case
 * @returns `true` for a name of {@linkcode deadLetterHeaders}
 */
export function isFailureHeader(name: string): boolean {
  return FAILURE_HEADERS.has(name.toLowerCase());
}
