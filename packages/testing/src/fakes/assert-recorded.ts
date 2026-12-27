import { callbackAnswers, describeValueKind, optionChecks } from '@setu-ts/common';

const checks = optionChecks('testing');

/** Asks the predicate about one entry; only a boolean given at once is an answer. */
function matches<T>(predicate: (entry: T) => boolean, entry: T): boolean {
  const answer: unknown = callbackAnswers('testing', 'predicate').sync(predicate(entry));
  if (typeof answer !== 'boolean') {
    throw new TypeError(
      `testing: 'predicate' callback must return a boolean; received ${describeValueKind(answer)}.`,
    );
  }
  return answer;
}

/**
 * Checks a recording assertion and describes the entries available on failure.
 *
 * @throws {TypeError} When the predicate is not a function or answers anything but a boolean
 * @throws {RangeError} When `times` is not a whole number from 0
 * @throws {Error} When the recording does not match
 */
export function assertRecorded<T>(
  entries: readonly T[],
  describe: (entry: T) => string,
  action: string,
  predicate?: (entry: T) => boolean,
  times?: number,
): void {
  const match = checks.func('predicate', predicate);
  checks.number('times', times, { min: 0, integer: true });
  const count =
    match === undefined ? entries.length : entries.filter((entry) => matches(match, entry)).length;
  if (times === undefined ? count > 0 : count === times) return;

  const expected = times === undefined ? 'at least once' : `exactly ${times} time(s)`;
  throw new Error(
    `Expected ${action} ${expected}, matched ${count}. Recorded entries: [${entries.map(describe).join(', ')}]`,
  );
}
