/**
 * The one place a mail provider's failure is classified, and where the HTTP
 * providers (SES, SendGrid) bound a call.
 *
 * A send that does not settle within `requestTimeoutMs` rejects with
 * `BackendOutcomeUnknownError` (`504`): the message may already have gone out,
 * so a blind retry risks a duplicate. A refused connection and the other shapes
 * `toBackendFault` recognises answer `503` or `504` by that table, except that
 * a `503` after the SDK retried (`$metadata.attempts` above 1) is a `504`.
 * A refusal the server answered is `503` when it says to come back later, and
 * `504` for a server error that does not say whether the mail was taken.
 * Anything else is rethrown unchanged.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import type { DeadlineOptions } from '@setu-ts/common';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  deadlineRangeError,
  toBackendFault,
  withDeadline,
} from '@setu-ts/common';

/** Default `requestTimeoutMs` of the HTTP mail providers. */
export const DEFAULT_MAIL_REQUEST_TIMEOUT_MS = 15_000;

/** The bound one provider applies to each call. */
export interface MailDeadline {
  readonly timeoutMs: number;
  readonly timing?: DeadlineOptions['timing'];
}

/** The error a call rejects with when its bound expires. */
export class MailDeadlineError extends Error {
  override readonly name = 'MailDeadlineError';
}

/**
 * Resolves and checks a provider's `requestTimeoutMs`.
 *
 * @param value - The configured value, or `undefined` for the default
 * @param timing - The runtime timer surface
 * @returns The bound
 * @throws {RangeError} When the value is not a finite number in the timer range
 */
export function resolveMailDeadline(
  value: number | undefined,
  timing?: DeadlineOptions['timing'],
): MailDeadline {
  const timeoutMs = value ?? DEFAULT_MAIL_REQUEST_TIMEOUT_MS;
  const refusal = deadlineRangeError('requestTimeoutMs', timeoutMs);
  if (refusal !== null) throw refusal;
  return timing === undefined ? { timeoutMs } : { timeoutMs, timing };
}

/**
 * Runs one call under the bound; the call receives the deadline's signal.
 *
 * @param deadline - The provider's bound
 * @param provider - The provider name, for the expiry message
 * @param run - The call
 * @returns The call's value, or a rejection with its error or the deadline's
 */
export function runMailCall<T>(
  deadline: MailDeadline,
  provider: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return withDeadline(run, {
    timeoutMs: deadline.timeoutMs,
    onTimeout: () =>
      new MailDeadlineError(
        `mail-plugin (${provider}): send did not answer within ${deadline.timeoutMs} ms`,
      ),
    ...(deadline.timing !== undefined && { timing: deadline.timing }),
  });
}

/**
 * Classifies a send failure: an expired bound is `504`; a shape
 * `toBackendFault` knows is `503` or `504`, and so is an AWS answer
 * {@linkcode toAnsweredFault} knows; any other `Error` is returned as is (a thrown non-`Error` is wrapped so the caller always throws an `Error`).
 *
 * @param error - The rejection
 * @param provider - The provider name (`ses`, `sendgrid`, `smtp`)
 * @returns The error to throw
 */
export function toMailError(error: unknown, provider: string): Error {
  const label = `mail-plugin (${provider}): send`;
  if (error instanceof MailDeadlineError) {
    return new BackendOutcomeUnknownError(label, { cause: error });
  }
  const fault = toBackendFault(error, label);
  // The SES client retries a reset or refused connection on its own
  // (`$metadata.attempts` records it): a refusal after a retry may follow an
  // attempt that delivered, so it is outcome-unknown, not "not sent".
  if (fault instanceof BackendUnavailableError && sdkAttempts(error) > 1) {
    return new BackendOutcomeUnknownError(label, { cause: error });
  }
  if (fault !== undefined) return fault;
  if (!(error instanceof Error)) return new Error(textOf(error));
  return toAnsweredFault(answeredStatus(error), error, provider, sdkAttempts(error));
}

/** Answers that say the mail was not taken and may be sent again. */
const RETRY_LATER = new Set([429, 503]);

/** Server errors that do not say whether the mail was taken. */
const OUTCOME_UNKNOWN = new Set([500, 502, 504]);

/** SES v2's names for "too many", also where no status is recorded. */
const SES_THROTTLES = new Set([
  'TooManyRequestsException',
  'ThrottlingException',
  'LimitExceededException',
]);

/**
 * Classifies a refusal an HTTP mail API answered with.
 *
 * @param status - The answered HTTP status
 * @param refusal - The provider's error for it
 * @param provider - The provider name
 * @param attempts - How many times the request was sent
 * @returns `refusal`, or the `503`/`504` fault carrying it as its cause
 */
export function toAnsweredFault(
  status: number | undefined,
  refusal: Error,
  provider: string,
  attempts = 1,
): Error {
  const label = `mail-plugin (${provider}): send`;
  if (status !== undefined && OUTCOME_UNKNOWN.has(status)) {
    return new BackendOutcomeUnknownError(label, { cause: refusal });
  }
  if ((status !== undefined && RETRY_LATER.has(status)) || SES_THROTTLES.has(refusal.name)) {
    return attempts > 1
      ? new BackendOutcomeUnknownError(label, { cause: refusal })
      : new BackendUnavailableError(label, { cause: refusal });
  }
  return refusal;
}

/**
 * Whether a rejection is the multi-address connect failure nodemailer 10.6.8
 * was measured to give: an `AggregateError` with `code: 'ESOCKET'`,
 * `command: 'CONN'`, no `syscall` and a non-empty `errors` list in which
 * every entry failed on `connect`. Read defensively: a malformed `errors`
 * member, an empty list, or any entry that did not fail on `connect` is not
 * this shape.
 *
 * @param error - The rejection
 * @returns Whether every entry of its `errors` list failed on `connect`
 */
export function isAggregateConnectFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const shape = error as { readonly code?: unknown; readonly command?: unknown };
  if (shape.code !== 'ESOCKET' || shape.command !== 'CONN') return false;
  const errors = (error as { readonly errors?: unknown }).errors;
  if (!Array.isArray(errors) || errors.length === 0) return false;
  return errors.every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as { readonly syscall?: unknown }).syscall === 'connect',
  );
}

/**
 * Classifies a failed SMTP send from the error shapes nodemailer 10.6.8 was
 * measured to give.
 *
 * nodemailer reports a connection lost after the message body the same way as
 * one lost before it, so every connection lost after it opened is a `504`, one
 * lost during the TLS handshake included. An untrusted certificate, a plain port or a port that
 * is not one (`originalCode` says which) is a configuration mistake and stays
 * as it is. When encryption was required and the server offers no STARTTLS
 * upgrade (`ETLS`/`STARTTLS`, without a `4yz` answer), the send is refused
 * with the encryption message instead of the raw rejection.
 *
 * @param error - The rejection
 * @param notSent - Whether it is known to have failed before the first command
 * @param requireTls - Whether the built transport required encryption
 * @returns The error to throw
 */
export function toSmtpError(error: unknown, notSent: boolean, requireTls = false): Error {
  const label = 'mail-plugin (smtp): send';
  const shape = (typeof error === 'object' && error !== null ? error : {}) as {
    readonly code?: unknown;
    readonly command?: unknown;
    readonly syscall?: unknown;
    /** The code nodemailer replaced with its own `code`. */
    readonly originalCode?: unknown;
    readonly responseCode?: unknown;
  };
  if (
    typeof shape.responseCode === 'number' &&
    shape.responseCode >= 400 &&
    shape.responseCode < 500
  ) {
    return new BackendUnavailableError(label, { cause: error });
  }
  if (requireTls && shape.code === 'ETLS' && shape.command === 'STARTTLS') {
    return new Error(
      'mail-plugin (smtp): the server offers no encryption (STARTTLS), so the mail was not sent. Use secure: true for a TLS port, or requireTls: false to send without encryption.',
      { cause: error },
    );
  }
  if (typeof shape.responseCode === 'number') {
    return toMailError(error, 'smtp');
  }
  if (notSent || shape.code === 'EDNS' || isAggregateConnectFailure(error)) {
    return new BackendUnavailableError(label, { cause: error });
  }
  // The pool giving up ("Reached maximum number of retries after connection
  // was closed") rejects with `ECONNECTION` and no `command` at all; like a
  // lost connection it may have followed the message body.
  const lost =
    (shape.code === 'ECONNECTION' &&
      (shape.command === 'CONN' || shape.command === undefined) &&
      shape.originalCode !== 'ERR_SOCKET_BAD_PORT') ||
    (shape.command === 'CONN' &&
      shape.code === 'ESOCKET' &&
      (typeof shape.syscall === 'string' ||
        shape.originalCode === 'ECONNRESET' ||
        shape.originalCode === 'EPIPE'));
  if (lost) return new BackendOutcomeUnknownError(label, { cause: error });
  return toMailError(error, 'smtp');
}

/**
 * The attempts an SDK made before it rejected (`$metadata.attempts`), `1` when
 * it records none.
 *
 * @param error - The rejection
 * @returns The attempt count
 */
function sdkAttempts(error: unknown): number {
  if (typeof error !== 'object' || error === null) return 1;
  const attempts = (error as { $metadata?: { attempts?: unknown } }).$metadata?.attempts;
  return typeof attempts === 'number' && attempts > 1 ? attempts : 1;
}

/** The HTTP status an AWS SDK error records (`$metadata.httpStatusCode`). */
function answeredStatus(error: Error): number | undefined {
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Text for a non-`Error` rejection; one with no text form (no prototype) gets
 * a fixed description instead of a `TypeError`.
 *
 * @param value - The rejection
 * @returns Its text
 */
function textOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    return 'a value with no text form';
  }
}
