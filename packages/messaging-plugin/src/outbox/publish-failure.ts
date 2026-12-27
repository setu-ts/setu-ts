/**
 * Whether a failed outbox publish was a broker OUTAGE rather than a fault of
 * the row itself. An outage must not use up a row's attempts: a long broker
 * outage would otherwise mark every healthy row `failed` for good.
 *
 * The decision is made once, here, so the relay does not re-derive it. The
 * classification is pure; the only side effect is the bounded reachability
 * question an uncertain outcome asks the broker.
 *
 * @module
 */
import type { IRuntimeServices } from '@setu-ts/common';
import { resolveProbeTiming, withDeadline } from '@setu-ts/common';

/**
 * How a failed publish is classified before any reachability question.
 *
 * - `unavailable` — the broker refused the request before it could be applied
 *   (`BackendUnavailableError`), or ended it for another message's fault: an
 *   outage, no question asked.
 * - `outcome-unknown` — the request was dispatched but its outcome is uncertain
 *   (`BackendOutcomeUnknownError`, `PublishTimeoutError`, or the relay's own
 *   publish bound expiring): ask the broker whether it is reachable.
 * - `ordinary` — anything else (an unroutable message, a serializer error, a
 *   refusal by the broker): an ordinary failure, exactly as before.
 *
 * @internal
 */
export type PublishFailureKind = 'unavailable' | 'outcome-unknown' | 'ordinary';

/**
 * The error names that mean the broker was unreachable before the send.
 * Compared by `name` after an `instanceof Error` check, because two installed
 * copies of `common` have different classes.
 */
const UNAVAILABLE_NAME = 'BackendUnavailableError';

/** The error names whose outcome is uncertain and worth a reachability question. */
const OUTCOME_UNKNOWN_NAMES: readonly string[] = [
  'BackendOutcomeUnknownError',
  'PublishTimeoutError',
];

/**
 * The cause of a `BackendOutcomeUnknownError` when the broker ended a message
 * together with another one it refused. The same message succeeds later, so
 * this is no fault of its own.
 *
 * @internal
 */
export class RefusedNeighbourError extends Error {
  override readonly name = 'RefusedNeighbourError';
}

/**
 * Classifies a failed publish without asking the broker anything.
 *
 * @internal
 * @param error - The value the publish rejected with
 * @param relayPublishTimeout - Whether the relay's own publish bound expired
 *   (the relay knows this by `instanceof` on its internal timeout error)
 * @returns The failure kind
 */
export function classifyPublishFailure(
  error: unknown,
  relayPublishTimeout: boolean,
): PublishFailureKind {
  if (error instanceof Error) {
    if (error.name === UNAVAILABLE_NAME) return 'unavailable';
    if (error.cause instanceof RefusedNeighbourError) return 'unavailable';
    if (OUTCOME_UNKNOWN_NAMES.includes(error.name)) return 'outcome-unknown';
  }
  if (relayPublishTimeout) return 'outcome-unknown';
  return 'ordinary';
}

/**
 * Whether a failed publish was a broker outage.
 *
 * An `unavailable` failure is an outage with no question asked. An
 * `outcome-unknown` failure asks the broker whether it is reachable, bounded by
 * `boundMs`: a clear `true` means the broker is up and the failure is ordinary;
 * `false`, `undefined`, a rejection, no answer within the bound, and no probe
 * at all each mean outage. An `ordinary` failure is never an outage.
 *
 * @internal
 * @param error - The value the publish rejected with
 * @param relayPublishTimeout - Whether the relay's own publish bound expired
 * @param reachable - The broker's reachability question, absent when unknown
 * @param runtime - Supplies the timer the bound runs on
 * @param boundMs - The longest wait for the answer; at `0` or less the broker is
 *   not asked, which counts as no answer
 * @returns Whether the failure was an outage
 */
export async function isBrokerOutage(
  error: unknown,
  relayPublishTimeout: boolean,
  reachable: (() => Promise<boolean | undefined>) | undefined,
  runtime: IRuntimeServices,
  boundMs: number,
): Promise<boolean> {
  const kind = classifyPublishFailure(error, relayPublishTimeout);
  if (kind === 'unavailable') return true;
  if (kind === 'ordinary') return false;
  // An uncertain outcome with no probe cannot be confirmed reachable: outage.
  if (reachable === undefined || boundMs <= 0) return true;
  let answer: boolean | undefined;
  try {
    answer = await withDeadline(() => reachable(), {
      timeoutMs: Math.ceil(boundMs),
      onTimeout: () =>
        new Error('outbox: the reachability question did not settle within its bound'),
      timing: resolveProbeTiming(runtime),
    });
  } catch {
    // A rejected or expired question has told us nothing: treat as no answer.
    answer = undefined;
  }
  return answer !== true;
}
