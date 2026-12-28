/**
 * Checks on the options and arguments the scheduler receives.
 *
 * @module
 */
import { describeValueKind, observeRefusedInput, optionChecks } from '@setu-ts/common';
import type { ScheduleOptions } from '@setu-ts/common';
import type { DistributedLockOptions } from './interfaces/index.ts';
import { LOCK_CLIENT_REFUSAL, validateClient } from './lock/redis-lock.ts';

/** The checks for this package's own options. */
export const checks: ReturnType<typeof optionChecks> = optionChecks('scheduler-plugin');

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
 * Reads an option that is a list; left out is an empty list.
 *
 * @param name - The option
 * @param value - The option as given
 * @returns The list
 * @throws {TypeError} When the value is not a list
 */
export function readList<T>(
  name: 'jobs' | 'behaviors',
  value: readonly T[] | undefined,
): readonly T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `scheduler-plugin: '${name}' must be a list; received ${describeValueKind(value)}`,
    );
  }
  return value;
}

/**
 * Whether a value can name a job: text that is not blank and holds no control
 * character, such as a line break.
 *
 * @param name - The value given as a name
 * @returns `true` when it can name a job
 */
export function isJobName(name: unknown): name is string {
  return typeof name === 'string' && name.trim() !== '' && !CONTROL.test(name);
}

/**
 * Refuses a job name, handler or options that cannot work. The
 * callers run it before they register or wrap anything.
 *
 * @param name - The job name as given
 * @param handler - The handler as given
 * @param options - The options as given; `timeZone` has its own check
 * @param when - The cron expression, interval or delay, which the caller checks
 * @returns Nothing
 * @throws {TypeError} When the name is blank, holds a control character or is
 *   no text, the handler is no function, or an option is of the wrong type
 * @throws {RangeError} When `retry.delay` is not a finite number of at least
 *   `0`, or `retry.limit` is not a whole number of at least `1`
 */
export function checkJob(
  name: unknown,
  handler: unknown,
  options: ScheduleOptions | undefined,
  when: unknown,
): void {
  refusing([name, handler, options, when], () => checkJobParts(name, handler, options));
}

/** The checks of {@linkcode checkJob}. */
function checkJobParts(
  name: unknown,
  handler: unknown,
  options: ScheduleOptions | undefined,
): void {
  if (!isJobName(name)) {
    throw new TypeError(
      'scheduler-plugin: a job name must be non-blank text without control characters',
    );
  }
  if (typeof handler !== 'function') {
    throw new TypeError(`Job '${name}': the handler must be a function`);
  }
  const jobChecks = optionChecks(`Job '${name}'`);
  const checked = jobChecks.object('options', options);
  jobChecks.timerMs('timeoutMs', checked?.timeoutMs);
  const given = jobChecks.object('retry', checked?.retry);
  if (given === undefined) return;
  if (!Number.isFinite(given.delay) || given.delay < 0) {
    throw new RangeError(`Job '${name}': retry.delay must be a finite number >= 0`);
  }
  jobChecks.number('retry.limit', given.limit, { min: 1, integer: true });
  jobChecks.oneOf('retry.backoff', given.backoff, ['fixed', 'exponential']);
}

/**
 * Checks the `distributedLock` options that choose and configure the lock. The
 * two time bounds have their own check, `resolveLockTimeouts`.
 *
 * @param options - The options as given
 * @returns The same object, or `undefined` when it was left out
 * @throws {TypeError} When an option has the wrong type, when `enabled: true`
 *   has neither `storage: 'redis'` nor a `lock`, or when `storage`, `client` or
 *   `url` is given and `enabled` is not
 * @throws {RangeError} When `ttlMs` is not a whole number of at least `1`
 * @throws {Error} When the given client lacks a method the lock uses
 */
export function checkLockOptions(
  options: DistributedLockOptions | undefined,
): DistributedLockOptions | undefined {
  const given = checks.object('distributedLock', options);
  if (given === undefined) return undefined;
  const enabled = checks.boolean('distributedLock.enabled', given.enabled);
  const storage = checks.oneOf('distributedLock.storage', given.storage, ['redis']);
  checks.text('distributedLock.url', given.url);
  const client = checks.object('distributedLock.client', given.client);
  if (client !== undefined && !validateClient(client)) {
    throw new Error(`scheduler-plugin: 'distributedLock.client': ${LOCK_CLIENT_REFUSAL}`);
  }
  checks.number('distributedLock.ttlMs', given.ttlMs, { min: 1, integer: true });
  const lock = checks.object('distributedLock.lock', given.lock);
  if (lock !== undefined) {
    checks.required.func('distributedLock.lock.acquire', lock.acquire);
    checks.required.func('distributedLock.lock.release', lock.release);
    checks.func('distributedLock.lock.isHealthy', lock.isHealthy);
  }
  const keyPrefix = checks.text('distributedLock.keyPrefix', given.keyPrefix);
  if (storage === 'redis' && lock === undefined && keyPrefix === undefined) {
    throw new TypeError("scheduler-plugin: set distributedLock: { keyPrefix: 'my-app:', ... }");
  }
  if (enabled === true && storage === undefined && lock === undefined) {
    throw new TypeError(
      "scheduler-plugin: 'distributedLock.enabled' is true, so it needs storage: 'redis' or a lock",
    );
  }
  if (enabled === undefined) {
    const unused = (['storage', 'client', 'url'] as const).find((key) => given[key] !== undefined);
    if (unused !== undefined) {
      throw new TypeError(
        `scheduler-plugin: 'distributedLock.${unused}' needs 'distributedLock.enabled': ` +
          'true turns the shared lock on, false turns it off',
      );
    }
  }
  return given;
}
