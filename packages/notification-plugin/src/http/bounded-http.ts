/**
 * The one place the HTTP notification providers (Slack, Twilio, FCM) bound a
 * send and classify a request that failed.
 *
 * A send that posted its message and got no answer within `requestTimeoutMs`
 * rejects with `BackendOutcomeUnknownError` (`504`): the message may already
 * have gone out. One that never posted it (a refused connection, or a bound that
 * ended while a token was fetched) rejects with `BackendUnavailableError`
 * (`503`). An answered failure stays the provider's own error.
 *
 * Runtimes put the full URL in a failed request's text, and a Slack webhook URL
 * is a secret, so the caught error is classified and then replaced by one that
 * carries only its name and error code.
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
import type { INotificationHttp } from '../interfaces/index.ts';

/** Default `requestTimeoutMs` of the HTTP notification providers. */
export const DEFAULT_NOTIFICATION_REQUEST_TIMEOUT_MS = 15_000;

/** The bound one provider applies to each send. */
export interface NotificationDeadline {
  readonly timeoutMs: number;
  readonly timing?: DeadlineOptions['timing'];
}

/** The most objects of a cause chain that are read. */
const MAX_CAUSE_DEPTH = 5;

/**
 * Resolves and checks a provider's `requestTimeoutMs`.
 *
 * @param value - The configured value, or `undefined` for the default
 * @param timing - The runtime timer surface (ambient timers when absent)
 * @returns The bound
 * @throws {RangeError} When the value is not a finite number in the timer range
 */
export function resolveNotificationDeadline(
  value: number | undefined,
  timing?: DeadlineOptions['timing'],
): NotificationDeadline {
  const timeoutMs = value ?? DEFAULT_NOTIFICATION_REQUEST_TIMEOUT_MS;
  const refusal = deadlineRangeError('requestTimeoutMs', timeoutMs);
  if (refusal !== null) throw refusal;
  return timing === undefined ? { timeoutMs } : { timeoutMs, timing };
}

/**
 * Runs one exchange under the bound. `run` issues its request through the `post`
 * it is given, which carries the bound's signal and refuses once the bound ended.
 *
 * @param deadline - The provider's bound
 * @param label - The source named in the errors (`notification-plugin (slack): send`)
 * @param http - The provider's HTTP seam
 * @param run - The exchange
 * @returns The exchange's value
 * @throws {BackendUnavailableError} When nothing was posted
 * @throws {BackendOutcomeUnknownError} When a request was posted and its outcome is unknown
 */
export async function boundedExchange<T>(
  deadline: NotificationDeadline,
  label: string,
  http: INotificationHttp,
  run: (post: INotificationHttp['post']) => Promise<T>,
): Promise<T> {
  let posted = false;
  let expired: Error | undefined;
  try {
    return await withDeadline(
      (signal) =>
        run(async (url, body, headers) => {
          // A token that arrives after the bound must not send the message the
          // caller was already told did not go out.
          signal.throwIfAborted();
          posted = true;
          try {
            return await http.post(url, body, headers, { signal });
          } catch (error) {
            throw toRequestError(error, label);
          }
        }),
      {
        timeoutMs: deadline.timeoutMs,
        onTimeout: () =>
          (expired = new Error(`${label} did not answer within ${deadline.timeoutMs} ms`)),
        ...(deadline.timing !== undefined && { timing: deadline.timing }),
      },
    );
  } catch (error) {
    if (expired !== undefined && error === expired) {
      throw posted
        ? new BackendOutcomeUnknownError(label, { cause: error })
        : new BackendUnavailableError(label, { cause: error });
    }
    // A token request whose outcome is unknown still posted no message.
    if (!posted && error instanceof BackendOutcomeUnknownError) {
      throw new BackendUnavailableError(label, { cause: error });
    }
    throw error;
  }
}

/**
 * Classifies a request that failed, then drops everything the runtime wrote
 * about it but its name and code.
 *
 * @param error - What the HTTP seam threw
 * @param label - The source named in the error
 * @returns The error to throw
 */
function toRequestError(error: unknown, label: string): Error {
  const chain = causeChain(error);
  const code = chain.map(codeOf).find((found) => found !== undefined);
  const cause = Object.assign(
    new Error(`${label}: request failed`),
    code === undefined ? {} : { code },
  );
  cause.name = error instanceof Error ? error.name : 'Error';
  const fault = toBackendFault(error, label) ?? toBackendFault(cause, label);
  if (fault instanceof BackendUnavailableError)
    return new BackendUnavailableError(label, { cause });
  if (fault !== undefined) return new BackendOutcomeUnknownError(label, { cause });
  return cause;
}

/** The error and its causes, outermost first, as far as they are objects. */
function causeChain(error: unknown): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  let current = error;
  while (typeof current === 'object' && current !== null && chain.length < MAX_CAUSE_DEPTH) {
    chain.push(current as Record<string, unknown>);
    current = (current as Record<string, unknown>).cause;
  }
  return chain;
}

/**
 * The network code of one error. Deno gives none: it names the step that failed
 * in its text, beside the URL.
 */
function codeOf(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.code === 'string') return entry.code;
  if (typeof entry.message !== 'string') return undefined;
  if (entry.message.includes('client error (Connect)')) return 'ECONNREFUSED';
  if (entry.message.includes('client error (SendRequest)')) return 'ECONNRESET';
  return undefined;
}
