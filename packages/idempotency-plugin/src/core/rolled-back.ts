/**
 * Tracks thrown values that came out of a `within()` callback, whose
 * transaction rolled back. Internal.
 *
 * @module
 */

/** The maximum number of `cause` hops inspected. */
const MAX_CAUSE_DEPTH = 5;

/** Objects thrown by a `within()` callback whose transaction rolled back. */
const rolledBack = new WeakSet<object>();

/**
 * Remembers a thrown value whose transaction rolled back. Non-objects are
 * ignored.
 *
 * @param value - The thrown value
 */
export function markRolledBack(value: unknown): void {
  if (typeof value === 'object' && value !== null) rolledBack.add(value);
}

/**
 * Reports whether a thrown value, or a value in its `cause` chain within five
 * hops, was remembered by {@linkcode markRolledBack}.
 *
 * @param value - The thrown value
 * @returns `true` when the value is a remembered rolled-back error
 */
export function isRolledBackError(value: unknown): boolean {
  let current: unknown = value;
  for (
    let depth = 0;
    depth <= MAX_CAUSE_DEPTH && typeof current === 'object' && current !== null;
    depth++
  ) {
    if (rolledBack.has(current)) return true;
    let cause: unknown;
    try {
      cause = (current as { readonly cause?: unknown }).cause;
    } catch {
      return false;
    }
    current = cause;
  }
  return false;
}
