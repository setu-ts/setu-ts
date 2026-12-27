/**
 * How a value with a stale window is stored: beside the moment it stops being fresh.
 *
 * @module
 */

/**
 * The freshness end of an envelope around a plain value that looks like an envelope itself: a
 * moment no clock reaches. Finite, because JSON turns `Infinity` into `null`.
 */
const NEVER_STALE = Number.MAX_SAFE_INTEGER;

/**
 * A stored value with its freshness.
 *
 * @internal
 */
export interface StaleEnvelope {
  /** Marks the shape. */
  readonly $setuSwr: 1;
  /** The value. */
  readonly v: unknown;
  /** Wall-clock milliseconds until which the value is fresh. */
  readonly f: number;
  /** Tells one write from another; absent on entries older than 0.14.0. */
  readonly w?: string;
}

/**
 * Whether a stored value is an envelope.
 *
 * @param value - The stored value
 * @returns `true` for the marked shape
 * @internal
 */
export function isStaleEnvelope(value: unknown): value is StaleEnvelope {
  return (value as Partial<StaleEnvelope> | null | undefined)?.$setuSwr === 1;
}

/**
 * The form a plain value is stored in: as it is, or wrapped when it would be read as an envelope.
 *
 * @param value - The value to store
 * @returns The stored form
 * @internal
 */
export function plainStoredForm(value: unknown): unknown {
  return isStaleEnvelope(value) ? { $setuSwr: 1, v: value, f: NEVER_STALE } : value;
}

/**
 * What a caller that did not ask for stale values sees: the value while it is fresh.
 *
 * @param stored - What the store returned
 * @param now - The wall clock in milliseconds, or `undefined` without one
 * @returns The value, or `null` once it is stale
 * @internal
 */
export function freshValue(stored: unknown, now: (() => number) | undefined): unknown {
  if (!isStaleEnvelope(stored)) return stored;
  return now !== undefined && now() >= stored.f ? null : stored.v;
}
