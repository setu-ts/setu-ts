/**
 * Checks on the options and arguments the queue receives.
 *
 * @module
 */
import { describeValueKind, observeRefusedInput, optionChecks } from '@setu-ts/common';
import type { AddJobOptions, ProcessOptions } from '@setu-ts/common';

/** The checks for this package's own options. */
export const checks: ReturnType<typeof optionChecks> = optionChecks('queue-plugin');

const CONTROL = /\p{Cc}/u;

/**
 * Runs a check. When it refuses, the later failures of the promises in the
 * values it was given are read, because nobody else holds them.
 *
 * @param given - The values as given
 * @param check - The check
 * @returns What the check answers
 * @throws What the check throws
 */
export function refusing<T>(given: unknown, check: () => T): T {
  try {
    return check();
  } catch (refusal) {
    observeRefusedInput(given);
    throw refusal;
  }
}

/**
 * The largest attempt budget a job accepts: the highest `maxAttempts` of
 * `add()`, `defaultMaxAttempts` and a stored job body.
 *
 * @since 0.15.0
 */
export const MAX_JOB_ATTEMPTS: number = 1_000_000;

/**
 * Rounds a millisecond wait up to whole milliseconds. Every wait the queue
 * computes — a job's `delayMs` and a retry's `retryDelayMs` — goes through
 * this one helper, so no store receives a fraction of a millisecond.
 *
 * @param ms - The wait as given; a fraction is legal
 * @returns The wait in whole milliseconds, rounded up
 * @since 0.15.0
 */
export function roundWaitMs(ms: number): number {
  return Math.ceil(ms);
}

/**
 * Refuses a job name that is not text, is blank, or holds a control character
 * such as a line break. Every adapter's names go through here.
 *
 * @param name - The value given as a name
 * @param option - What the caller calls it, for the refusal text
 * @returns Nothing
 * @throws {TypeError} When the value cannot name a job
 */
export function checkJobName(name: unknown, option = 'name'): asserts name is string {
  if (typeof name === 'string' && name.trim() !== '' && !CONTROL.test(name)) return;
  throw new TypeError(
    `queue-plugin: '${option}' must be a job name: non-blank text without control characters; ` +
      `received ${typeof name === 'string' ? 'other text' : describeValueKind(name)}`,
  );
}

/**
 * Refuses a payload JSON has no form for, before anything is stored.
 *
 * @param data - The payload as given
 * @returns Nothing
 * @throws {TypeError} When the payload is `undefined`, a function or a symbol,
 *   or its `toJSON` gives nothing
 */
export function checkJobData(data: unknown): void {
  const toJson = (data as { readonly toJSON?: unknown } | null | undefined)?.toJSON;
  // Only a value's own `toJSON` can turn an object into nothing. It is given the
  // name of its property, which is `data` in every stored job.
  let written = data;
  if (typeof toJson === 'function') written = JSON.stringify({ data }) === '{}' ? undefined : null;
  if (written !== undefined && typeof written !== 'function' && typeof written !== 'symbol') return;
  throw new TypeError(
    `queue-plugin: 'data' must be a value JSON can write; received ${describeValueKind(data)}. ` +
      'Use null for a job without data.',
  );
}

/**
 * Refuses the options of one job before anything is stored or wrapped. The
 * times and the priority have their own checks in `QueueService`.
 *
 * @param options - The options as given
 * @returns The checked `maxAttempts` and a frozen copy of the headers
 * @throws {TypeError} When the options are no object, or `headers` is no plain
 *   object of texts
 * @throws {RangeError} When `maxAttempts` is not a whole number from 1 to 1000000
 */
export function checkAddOptions(
  options: Pick<AddJobOptions, 'maxAttempts' | 'headers'> | undefined,
): Record<'maxAttempts', AddJobOptions['maxAttempts']> &
  Record<'headers', AddJobOptions['headers']> {
  const given = refusing(options, () => checks.object('options', options));
  const read = { maxAttempts: given?.maxAttempts, headers: given?.headers };
  return refusing([given, read], () => {
    const maxAttempts = checks.number('options.maxAttempts', read.maxAttempts, {
      min: 1,
      max: MAX_JOB_ATTEMPTS,
      integer: true,
    });
    const headers = checks.record<string>('options.headers', read.headers);
    const wrong = Object.entries<unknown>(headers ?? {}).find(
      ([, value]) => typeof value !== 'string',
    );
    if (wrong !== undefined) {
      throw new TypeError(
        `queue-plugin: 'options.headers.${wrong[0]}' must be text; ` +
          `received ${describeValueKind(wrong[1])}`,
      );
    }
    return { maxAttempts, headers };
  });
}

/**
 * Refuses a processor or its options before anything is registered or wrapped.
 * `timeoutMs` and `limiter` have their own checks in `QueueService`.
 *
 * @param processor - The processor as given
 * @param options - The options as given
 * @param at - What stands before each option's name, for the refusal text
 * @returns Nothing
 * @throws {TypeError} When a value has the wrong type
 * @throws {RangeError} When `concurrency` is not a whole number of at least `1`
 */
export function checkProcessor(
  processor: unknown,
  options: ProcessOptions | undefined,
  at = '',
): void {
  refusing([processor, options], () => {
    checks.required.func(`${at}processor`, processor as () => unknown);
    const given = checks.object(`${at}options`, options);
    if (given === undefined) return;
    checks.number(`${at}options.concurrency`, given.concurrency, { min: 1, integer: true });
    checks.func(`${at}options.onFailed`, given.onFailed);
    checks.func(`${at}options.onCompleted`, given.onCompleted);
    checks.func(`${at}options.onProgress`, given.onProgress);
  });
}

/**
 * Reads an option that is a list; left out is an empty list.
 *
 * @param name - The option
 * @param value - The option as given
 * @returns The list
 * @throws {TypeError} When the value is not a list
 */
export function readList<T>(name: string, value: readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `queue-plugin: '${name}' must be a list; received ${describeValueKind(value)}`,
    );
  }
  return value;
}
