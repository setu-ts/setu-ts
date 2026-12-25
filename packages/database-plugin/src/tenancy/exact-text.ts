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
import type { IDatabaseAdapter, WritePrecondition } from '@setu-ts/common';

/** Text a data source must match by its exact characters. */
export class ExactText {
  /** @param value - The text to match */
  constructor(readonly value: string) {}
}

/** The methods of an adapter that make its data sources. */
type SourceMethods = Pick<IDatabaseAdapter, 'beginTransaction' | 'createDataSource'>;

/** Adapters whose data sources match an {@linkcode ExactText}, with the methods that make them. */
const EXACT_TEXT_ADAPTERS = new WeakMap<object, SourceMethods>();

/**
 * Records that the data sources `adapter` makes match an {@linkcode ExactText}.
 *
 * @param adapter - The adapter
 * @param own - The object whose methods make those data sources: the adapter
 *   class's prototype, so a subclass that replaces one is not trusted
 */
export function declareExactText(adapter: object, own: SourceMethods): void {
  const { beginTransaction, createDataSource } = own;
  EXACT_TEXT_ADAPTERS.set(adapter, { beginTransaction, createDataSource });
}

/** Whether `adapter` was recorded and still makes its data sources with the recorded methods. */
export function matchesExactText(adapter: SourceMethods): boolean {
  const own = EXACT_TEXT_ADAPTERS.get(adapter);
  return (
    own !== undefined &&
    adapter.createDataSource === own.createDataSource &&
    adapter.beginTransaction === own.beginTransaction
  );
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
