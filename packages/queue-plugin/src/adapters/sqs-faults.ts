import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  deadlineRangeError,
  toBackendFault,
} from '@setu-ts/common';
import { checks } from '../options.ts';

/**
 * Resolves the whole-call AWS bound shared by SQS and SNS.
 * @param value - Configured milliseconds
 * @returns The validated bound, default 15000; zero disables it
 * @throws {RangeError} For values outside the timer range
 * @since 0.14.1
 */
export function resolveSqsRequestTimeout(value: number = 15000): number {
  const refusal = deadlineRangeError('requestTimeoutMs', value);
  if (refusal !== null) throw refusal;
  return value;
}

/**
 * Checks the options SQS and SNS share for the client they build or are given.
 *
 * @param at - What stands before each option's name, for the refusal text
 * @param options - The options as given
 * @param methods - The methods a given `client` must have
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 */
export function checkAwsClientOptions(
  at: string,
  options: {
    readonly region?: string;
    readonly credentials?: unknown;
    readonly endpoint?: string;
    readonly client?: object;
  },
  methods: readonly string[],
): void {
  checks.text(`${at}region`, options.region);
  checks.text(`${at}endpoint`, options.endpoint);
  // The AWS SDK takes the credentials themselves or a function that gets them.
  if (typeof options.credentials !== 'function') {
    checks.object(`${at}credentials`, options.credentials as object | undefined);
  }
  const client = checks.object(`${at}client`, options.client);
  if (client === undefined) return;
  for (const method of methods) {
    checks.required.func(
      `${at}client.${method}`,
      (client as Record<string, () => unknown>)[method],
    );
  }
}

/**
 * Classifies AWS network, server and throttling failures without hiding refusals.
 * @param error - Original SDK failure (including an already classified deadline)
 * @param source - Operation label
 * @returns Classified fault or the unchanged unrecognized failure
 * @since 0.14.1
 */
export function toSqsFault(error: unknown, source: string): unknown {
  const fault = toBackendFault(error, source);
  const value =
    typeof error === 'object' && error !== null
      ? (error as {
          name?: unknown;
          $metadata?: { attempts?: number; httpStatusCode?: number };
          $retryable?: { throttling?: boolean };
        })
      : undefined;
  const retried = (value?.$metadata?.attempts ?? 0) > 1;
  if (fault !== undefined) {
    return fault instanceof BackendUnavailableError && retried
      ? new BackendOutcomeUnknownError(source, { cause: error })
      : fault;
  }
  const status = value?.$metadata?.httpStatusCode;
  if (
    (typeof status === 'number' && status >= 500) ||
    value?.$retryable?.throttling === true ||
    [
      'Throttling',
      'ThrottlingException',
      'TooManyRequestsException',
      'RequestThrottled',
      'RequestThrottledException',
      'ThrottledException',
      'SlowDown',
      'ProvisionedThroughputExceededException',
      'LimitExceededException',
      'RequestLimitExceeded',
      'BandwidthLimitExceeded',
    ].includes(String(value?.name))
  ) {
    return retried
      ? new BackendOutcomeUnknownError(source, { cause: error })
      : new BackendUnavailableError(source, { cause: error });
  }
  return error;
}

/**
 * Whether an SQS failure passes on its own: a lost connection, an expired
 * bound, a throttle or an answered 5xx. A refusal (access denied) does not.
 * @param error - Original SDK failure
 * @returns `true` when repeating the call can succeed
 */
export function isTransientSqsFault(error: unknown): boolean {
  const fault = toSqsFault(error, 'queue-plugin: sqs read');
  return fault instanceof BackendUnavailableError || fault instanceof BackendOutcomeUnknownError;
}
