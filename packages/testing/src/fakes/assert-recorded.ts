/** Checks a recording assertion and describes the entries available on failure. */
export function assertRecorded<T>(
  entries: readonly T[],
  describe: (entry: T) => string,
  action: string,
  predicate?: (entry: T) => boolean,
  times?: number,
): void {
  const count = predicate === undefined ? entries.length : entries.filter(predicate).length;
  if (times === undefined ? count > 0 : count === times) return;

  const expected = times === undefined ? 'at least once' : `exactly ${times} time(s)`;
  throw new Error(
    `Expected ${action} ${expected}, matched ${count}. Recorded entries: [${entries.map(describe).join(', ')}]`,
  );
}
