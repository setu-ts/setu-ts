/**
 * A write precondition value that must equal the stored text exactly.
 *
 * SQL and MongoDB may call two texts equal that are not: a MySQL column ignores
 * case by default, and so do a PostgreSQL `citext` column and a MongoDB
 * collection with a strength-2 collation. The tenant store cannot accept that
 * for the tenant column, so it passes the id as an {@linkcode ExactText}.
 *
 * The value itself carries the request, so a spread, a redirect to a
 * transaction's source or a wrapper keeps it. Code that does not know the class
 * refuses it: `checkWritePrecondition` accepts only strings and numbers.
 *
 * Internal — not exported from the package barrel.
 *
 * @module
 */
import type { WritePrecondition } from '@setu-ts/common';

/** Text a data source must match by its exact characters. */
export class ExactText {
  /** @param value - The text to match */
  constructor(readonly value: string) {}
}

/** Adapters whose data sources match an {@linkcode ExactText}. */
const EXACT_TEXT_ADAPTERS = new WeakSet<object>();

/** Records that every data source of `adapter` matches an {@linkcode ExactText}. */
export function declareExactText(adapter: object): void {
  EXACT_TEXT_ADAPTERS.add(adapter);
}

/** Whether `adapter` was recorded with {@linkcode declareExactText}. */
export function matchesExactText(adapter: object): boolean {
  return EXACT_TEXT_ADAPTERS.has(adapter);
}

/** A precondition in plain values, and the fields that must match exactly. */
export interface UnwrappedPrecondition {
  /** The precondition with each {@linkcode ExactText} replaced by its text. */
  readonly where: unknown;
  /** The fields that held an {@linkcode ExactText}. */
  readonly exact: readonly string[];
}

/**
 * Replaces each {@linkcode ExactText} by its text, so the ordinary checks can
 * run. A plain record is copied, reading each value once, so what those checks
 * see is what this saw even when the caller's object changes between reads.
 * Anything else is returned as it is, for the checks to refuse.
 *
 * @param where - The precondition a conditional write received
 * @returns The plain precondition and the fields to match exactly
 */
export function unwrapExactText(where: unknown): UnwrappedPrecondition {
  if (typeof where !== 'object' || where === null) return { where, exact: [] };
  const prototype: unknown = Object.getPrototypeOf(where);
  if (prototype !== Object.prototype && prototype !== null) return { where, exact: [] };
  const exact: string[] = [];
  const entries = Object.entries(where).map(([field, value]): [string, unknown] => {
    if (!(value instanceof ExactText)) return [field, value];
    exact.push(field);
    return [field, value.value];
  });
  // `fromEntries` defines each key, so an own `__proto__` stays visible to the checks.
  return { where: Object.fromEntries(entries), exact };
}

/**
 * Puts the {@linkcode ExactText} back before a precondition is passed on.
 *
 * @param where - The checked precondition
 * @param exact - The fields to match exactly; each holds text
 * @returns The precondition to pass to the next data source
 */
export function wrapExactText(
  where: WritePrecondition,
  exact: readonly string[],
): WritePrecondition {
  if (exact.length === 0) return where;
  const wrapped: Record<string, unknown> = { ...where };
  for (const field of exact) wrapped[field] = new ExactText(String(where[field]));
  return wrapped as WritePrecondition;
}
