/**
 * Portable keyset cursor encoding and comparison building.
 *
 * Adapters share the cursor and the lexicographic comparison. Each translates
 * presence checks and ordered comparisons into its backend's query language.
 *
 * @module
 */
import { optionChecks } from '../checks.ts';
import { InvalidCursorError } from '../errors/invalid-cursor.ts';
import type { FilterComparison, FilterExpression, OrderDirection } from './database.ts';

const checks = optionChecks('common').required;

/**
 * A value a keyset cursor carries for one sort or key field.
 *
 * Accepted:
 *
 * - `string`, `number` or `Date`. Dates remain `Date` instances after decoding
 *   so adapters can preserve their comparison semantics instead of treating
 *   them as ordinary ISO strings.
 * - `boolean` (since 0.15.0): the value of a true/false sort field; a key
 *   column never carries it.
 * - `null`: the field is null in the cursor row. A key column never carries it.
 * - {@linkcode CursorExactTime} (since 0.15.0): a time with every stored
 *   fractional second, as the database renders it.
 * - {@linkcode CursorMissing} (since 0.15.0): the field is absent from the
 *   cursor row.
 *
 * @see {@linkcode CursorPayload}
 * @example
 * ```typescript
 * const createdAt: CursorValue = new Date('2026-08-31T00:00:00.000Z');
 * ```
 * @since 0.2.0
 */
export type CursorValue = string | number | boolean | Date | null | CursorExactTime | CursorMissing;

/**
 * A time value in the database's lossless comparison format.
 * @example
 * const value: CursorExactTime = { t: 'X', v: '2026-12-26 10:00:00.000123' };
 * @since 0.15.0
 */
export type CursorExactTime = {
  /** Marks the value as a time read exactly as the database stores it. */
  readonly t: 'X';
  /** The time as the database renders it, keeping every stored fractional second. */
  readonly v: string;
};

/**
 * An absent field in a row whose store distinguishes absence from null.
 * @example
 * const value: CursorMissing = { t: 'U' };
 * @since 0.15.0
 */
export type CursorMissing = {
  /** Marks the field as absent from the row. */
  readonly t: 'U';
};

interface EncodedDate {
  readonly t: 'D';
  readonly v: string;
}

type EncodedCursorValue =
  string | number | boolean | EncodedDate | CursorExactTime | CursorMissing | { readonly t: 'N' };

interface EncodedCursorPayload {
  readonly orderedValues: ReadonlyArray<EncodedCursorValue>;
  readonly keyValues: ReadonlyArray<EncodedCursorValue>;
  readonly sortFingerprint: string;
}

/**
 * The decoded contents of a cursor minted by {@linkcode encodeCursor}: the
 * values of every ordered field (in `orderBy` order) plus the primary-key
 * column values (for tiebreaker lookups) plus a stable fingerprint of the
 * sort specification. The fingerprint is what a fingerprint mismatch on decode
 * detects.
 *
 * The i-th element of {@linkcode orderedValues} is the value of
 * `Object.entries(orderBy)[i]` from the row the cursor was minted against.
 * This is what {@linkcode keysetPredicate} indexes to build the "row after
 * this one" comparison — a cursor that carried only key-column values would
 * be wrong whenever `orderBy` contains non-key fields.
 *
 * {@linkcode keyValues} carries the same information but indexed by key
 * column name rather than by `orderBy` position. It is used by
 * {@linkcode keysetPredicate} as the tiebreaker fallback when a key column is
 * absent from `orderBy` — using `orderedValues[0]` there would be wrong
 * because the first ordered-value may belong to a non-key field.
 *
 * @since 0.2.0
 */
export interface CursorPayload {
  /**
   * The value of every ordered field (in `orderBy` declaration order), from
   * the row the cursor was minted against. Index `i` is the value of the
   * i-th entry of `Object.entries(orderBy)`.
   */
  readonly orderedValues: ReadonlyArray<CursorValue>;
  /**
   * The primary-key column values (in key-column order), from the row the
   * cursor was minted against. Used by {@linkcode keysetPredicate} as the
   * tiebreaker fallback when a key column is absent from `orderBy`.
   * A backend may append another row's key for a continuation check and
   * validate that layout against the cursor fingerprint.
   */
  readonly keyValues: ReadonlyArray<CursorValue>;
  /**
   * A stable fingerprint of the resolved sort specification: each ordered
   * field paired with its direction, in order. A cursor minted under one sort
   * and presented under another has a different fingerprint, so the caller is
   * refused by name rather than served a silently wrong page.
   */
  readonly sortFingerprint: string;
}

/**
 * Encode a {@linkcode CursorPayload} as a base64url-encoded JSON token.
 *
 * The token is opaque to the caller: they hand it back verbatim as the next
 * query's `cursor`, and the adapter decodes it.
 *
 * @param payload - The values and sort fingerprint to encode
 * @returns A base64url-encoded JSON string
 * @since 0.2.0
 */
export function encodeCursor(payload: CursorPayload): string {
  const encoded: EncodedCursorPayload = {
    orderedValues: payload.orderedValues.map(encodeCursorValue),
    keyValues: payload.keyValues.map(encodeCursorValue),
    sortFingerprint: payload.sortFingerprint,
  };
  return base64Url(JSON.stringify(encoded));
}

/**
 * Decode a cursor token to its {@linkcode CursorPayload}, or `null` when the
 * token is malformed.
 *
 * A malformed token decodes to `null` and never throws — the caller branches on
 * `null` and refuses by name, which keeps a corrupt cursor a refused request
 * rather than an uncaught rejection off the public surface.
 *
 * @param token - A token previously returned by {@linkcode encodeCursor}
 * @returns The decoded payload, or `null` when the token is not well-formed JSON
 * @since 0.2.0
 */
export function decodeCursor(token: string): CursorPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecode(token));
  } catch {
    return null;
  }
  if (!isEncodedPayload(parsed)) return null;
  const orderedValues = decodeCursorValues(parsed.orderedValues);
  const keyValues = decodeCursorValues(parsed.keyValues);
  if (orderedValues === null || keyValues === null) return null;
  return {
    orderedValues,
    keyValues,
    sortFingerprint: parsed.sortFingerprint,
  };
}

/**
 * The sort a keyset walk actually runs under: the caller's `orderBy` followed
 * by every primary-key column it does not already carry, each ascending.
 *
 * **This is the sort an adapter must ORDER BY, not the caller's `orderBy`.**
 * {@linkcode keysetPredicate} expands the lexicographic comparison over this
 * resolved sort, so a backend that orders by the caller's `orderBy` alone
 * leaves rows sharing a sort value in an order the database picks freely —
 * and the predicate then skips or repeats them. That is the same row-loss the
 * key tiebreaker exists to prevent, arriving through the ORDER BY instead of
 * the WHERE, and it is invisible to a fixture whose tie groups happen to be
 * stored in key order.
 *
 * Both the predicate and every adapter's sort read this one function, so the
 * two cannot disagree about what "the next row" means.
 *
 * @param orderBy - The caller's sort specification
 * @param keyColumns - The entity's primary-key columns
 * @returns The resolved sort, in evaluation order
 * @since 0.2.0
 */
export function resolveKeysetSort(
  orderBy: Readonly<Record<string, OrderDirection>>,
  keyColumns: ReadonlyArray<string>,
): Record<string, OrderDirection> {
  const columns = checks.textList('keyColumns', keyColumns);
  return resolveSort(orderBy, columns);
}

function resolveSort(
  orderBy: Readonly<Record<string, OrderDirection>>,
  columns: readonly string[],
): Record<string, OrderDirection> {
  const resolved: Record<string, OrderDirection> = Object.fromEntries(
    Object.entries(orderBy).map(([field, direction]) => [
      field,
      checks.oneOf('orderBy direction', direction, ['asc', 'desc']),
    ]),
  );
  for (const column of columns) {
    if (resolved[column] === undefined) {
      resolved[column] = 'asc';
    }
  }
  return resolved;
}

/**
 * Build the "row after this one" keyset comparison as a portable
 * {@linkcode FilterExpression}.
 *
 * The comparison is the lexicographic expansion of
 * `(resolved sort) > (cursor values)`: one `or` leg per position of the
 * resolved sort, where each leg pins every earlier field to its cursor value
 * (`eq`) and compares the leg's own field strictly in its own direction. For
 * a sort `(a asc, b desc, k asc)` over cursor values `(a0, b0, k0)` the tree
 * is `or(gt(a, a0), and(eq(a, a0), lt(b, b0)), and(eq(a, a0), eq(b, b0),
 * gt(k, k0)))` — for the plan §3.8 case, `createdAt desc` with an `id asc`
 * tiebreaker, exactly `or(lt(createdAt), and(eq(createdAt), gt(id)))`. A flat
 * `or` of per-field strict comparisons is NOT this tree: it matches rows
 * before the cursor whenever any single field sorts beyond its cursor value.
 *
 * The resolved sort is the caller's `orderBy` followed by every key column
 * not already ordered (each as `asc`): the primary-key tiebreaker is a
 * correctness requirement, not a refinement — over rows carrying only two
 * distinct sort values, a walk that omitted it returned 4 of 6 and reported
 * success. A key column already present in `orderBy` is a sort position
 * already and is never appended twice.
 *
 * **Cursor values layout:** `orderedValues` carries the value of each
 * `orderBy` field, in order, from the row the cursor was minted against;
 * `keyValues` carries the primary-key column values in key-column order. An
 * `orderBy` field is indexed by its `orderBy` position; a pure-tiebreaker key
 * column by its own key-column position — never a shared `orderedValues[0]`,
 * which may belong to a non-key field.
 *
 * @param orderedValues - Value of each ordered field from the cursor row, in
 *   `orderBy` order — the i-th element is the value of
 *   `Object.entries(orderBy)[i]`
 * @param keyValues - Primary-key column values in key-column order; a key
 *   column absent from `orderBy` is indexed by its position here
 * @param orderBy - The resolved sort specification (field → direction)
 * @param keyColumns - The primary-key columns, appended as ascending
 *   tiebreakers when `orderBy` does not already carry them
 * @returns The keyset comparison, conjoinable with the caller's own filter
 * @throws {InvalidCursorError} When a cursor value needs a store-specific comparison
 * @since 0.2.0
 */
export function keysetPredicate(
  orderedValues: ReadonlyArray<CursorValue>,
  keyValues: ReadonlyArray<CursorValue>,
  orderBy: Readonly<Record<string, OrderDirection>>,
  keyColumns: ReadonlyArray<string>,
): FilterExpression {
  const isPortable = (value: CursorValue): value is string | number | Date =>
    typeof value === 'string' || typeof value === 'number' || value instanceof Date;
  if (!orderedValues.every(isPortable) || !keyValues.every(isPortable)) {
    throw new InvalidCursorError(
      'The portable keyset predicate requires string, number or Date cursor values.',
    );
  }
  const columns = checks.textList('keyColumns', keyColumns);
  const entries = Object.keys(orderBy);
  // The resolved sort comes from `resolveKeysetSort`, which every adapter also
  // uses for its ORDER BY — one definition, so the comparison and the sort
  // cannot drift about what "the next row" is.
  const sort: ReadonlyArray<[string, OrderDirection]> = Object.entries(
    resolveSort(orderBy, columns),
  );

  // An orderBy field's value sits at its orderBy position in `orderedValues`;
  // a pure-tiebreaker key column's value sits at its own key-column position
  // in `keyValues` — never `orderedValues[0]`, which may belong to a non-key
  // field.
  const valueOf = (field: string): string | number | Date => {
    const orderByIndex = entries.indexOf(field);
    if (orderByIndex !== -1) return orderedValues[orderByIndex];
    return keyValues[columns.indexOf(field)];
  };

  // One leg per sort position: every earlier field pinned to its cursor value
  // (`eq`), the leg's own field compared strictly in its own direction. A
  // single-term leg stays a bare comparison; the legs combine under one `or`.
  const legs = sort.map(([field, direction], position): FilterExpression => {
    const terms: FilterComparison[] = [];
    for (let earlier = 0; earlier < position; earlier++) {
      const pinned = sort[earlier][0];
      terms.push({
        type: 'comparison',
        field: pinned,
        operator: 'eq',
        value: valueOf(pinned),
      });
    }
    terms.push({
      type: 'comparison',
      field,
      operator: direction === 'desc' ? 'lt' : 'gt',
      value: valueOf(field),
    });
    return terms.length === 1 ? terms[0] : { type: 'and', filters: terms };
  });
  return { type: 'or', filters: legs };
}

/**
 * One comparison or presence check in a keyset leg. `gt` and `lt` never carry
 * boolean values; booleans are handled with `eq` clauses.
 * @example
 * const clause: KeysetClause = { field: 'rank', op: 'is-null' };
 * @since 0.15.0
 */
export type KeysetClause =
  | {
      readonly field: string;
      readonly op: 'eq' | 'gt' | 'lt';
      readonly value: Exclude<CursorValue, null | CursorMissing>;
    }
  | { readonly field: string; readonly op: 'is-null' | 'not-null' | 'is-missing' };

/**
 * Build the disjunction of conjunctions that follows an anchor in a store's sort order.
 * @example
 * keysetAfter({ orderedValues: [null], keyValues: [1], sortFingerprint: '' },
 *   { rank: 'asc' }, ['id'], { nulls: 'lowest', nullable: (field) => field === 'rank' });
 * @throws {InvalidCursorError} When a value is missing and its field is a key, or the options do
 *   not set `distinguishesMissing`
 * @throws {TypeError} When the `nullable` callback answers anything but `true` or `false`
 * @since 0.15.0
 */
export function keysetAfter(
  payload: CursorPayload,
  orderBy: Readonly<Record<string, OrderDirection>>,
  keyColumns: readonly string[],
  options: {
    readonly nulls: 'lowest' | 'highest';
    readonly nullable: (field: string) => boolean;
    readonly distinguishesMissing?: boolean;
  },
): readonly (readonly KeysetClause[])[] {
  const ordered = Object.keys(orderBy);
  const pins: KeysetClause[] = [];
  const legs: KeysetClause[][] = [];
  for (const [field, direction] of Object.entries(resolveKeysetSort(orderBy, keyColumns))) {
    const index = ordered.indexOf(field);
    const value =
      index < 0 ? payload.keyValues[keyColumns.indexOf(field)] : payload.orderedValues[index];
    const nullable =
      !keyColumns.includes(field) && checks.boolean('nullable()', options.nullable(field));
    const missing = !keyColumns.includes(field) && options.distinguishesMissing === true;
    const nullsLater = (options.nulls === 'highest') === (direction === 'asc');
    const add = (clause: KeysetClause): void => {
      legs.push([...pins, clause]);
    };
    if (value === null) {
      if (!nullsLater) add({ field, op: 'not-null' });
      if (nullsLater && missing) add({ field, op: 'is-missing' });
      pins.push({ field, op: 'is-null' });
    } else if (typeof value === 'object' && !(value instanceof Date) && value.t === 'U') {
      if (!missing)
        throw new InvalidCursorError('The keyset sort does not distinguish missing values.');
      if (!nullsLater) {
        add({ field, op: 'is-null' });
        add({ field, op: 'not-null' });
      }
      pins.push({ field, op: 'is-missing' });
    } else {
      if (typeof value === 'boolean') {
        // Not every store takes gt/lt on a boolean. Only the other value can follow, and
        // only from false ascending or from true descending.
        if (value !== (direction === 'asc')) add({ field, op: 'eq', value: !value });
      } else {
        add({ field, op: direction === 'asc' ? 'gt' : 'lt', value });
      }
      if (nullsLater && nullable) add({ field, op: 'is-null' });
      if (nullsLater && missing) add({ field, op: 'is-missing' });
      pins.push({ field, op: 'eq', value });
    }
  }
  return legs;
}

/**
 * Validate cursor field kinds before building a store-specific comparison.
 * The caller checks payload lengths for its token's layout first.
 * @example
 * assertCursorKinds(
 *   { orderedValues: [null], keyValues: [1], sortFingerprint: '' },
 *   { rank: 'asc' },
 *   ['id'],
 *   { nullable: (field) => field === 'rank' },
 * );
 * @throws {InvalidCursorError} When the store cannot compare a value at its field
 * @throws {TypeError} When the `scalar` or `nullable` callback answers anything but `true` or `false`
 * @since 0.15.0
 */
export function assertCursorKinds(
  payload: CursorPayload,
  orderBy: Readonly<Record<string, OrderDirection>>,
  keyColumns: readonly string[],
  options: {
    readonly nullable: (field: string) => boolean;
    readonly missing?: boolean;
    readonly date?: boolean;
    readonly scalar?: (field: string, value: string | number | Date | boolean) => boolean;
    readonly exactTime?: (field: string, text: string) => boolean;
  },
): void {
  const columns = checks.textList('keyColumns', keyColumns);
  // A wrong answer is the adapter's mistake, so it is a TypeError, not an InvalidCursorError.
  const answered = (field: string, value: string | number | Date | boolean): boolean | undefined =>
    options.scalar === undefined
      ? undefined
      : checks.boolean('scalar()', options.scalar(field, value));
  const check = (field: string, value: CursorValue): void => {
    const key = columns.includes(field);
    const nullable = !key && checks.boolean('nullable()', options.nullable(field));
    if (value === null) {
      if (nullable) return;
    } else if (value instanceof Date) {
      if (options.date !== false && answered(field, value) !== false) return;
    } else if (typeof value === 'object') {
      if (
        value.t === 'U'
          ? !key && options.missing === true
          : options.exactTime?.(field, value.v) === true
      )
        return;
    } else if (typeof value === 'boolean') {
      if (!key && answered(field, value) !== false) return;
    } else if (answered(field, value) !== false) {
      return;
    }
    throw new InvalidCursorError('Cursor value kind is incompatible with its sort or key field.');
  };
  Object.keys(orderBy).forEach((field, index) => check(field, payload.orderedValues[index]));
  payload.keyValues.forEach((value, index) => check(columns[index % columns.length], value));
}

/**
 * Build the stable sort fingerprint embedded in every minted cursor.
 *
 * The fingerprint must be stable across all calls with the same sort — a
 * cursor minted under one sort and presented under another carries a
 * different fingerprint and is refused by name rather than served a silently
 * wrong page.
 *
 * With scope, binds the entity, key columns and sort. This is a correctness
 * check, not an authorization boundary. Scoped adapter paths refuse old unscoped cursors.
 *
 * @param orderBy - The resolved sort specification
 * @param scope - Entity and resolved key columns (since 0.11.0); omit for legacy output
 * @returns Without scope, a stable fingerprint string (`'field:direction'` pairs joined by
 *   commas, in `orderBy` declaration order); with scope, JSON of entity, key columns and that string
 * @since 0.2.0
 */
export function sortFingerprint(
  orderBy: Readonly<Record<string, OrderDirection>>,
  scope?: { readonly entity: string; readonly keyColumns: readonly string[] },
): string {
  const pairs = Object.entries(orderBy)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
  if (scope === undefined) return pairs;
  const columns = checks.textList('keyColumns', scope.keyColumns);
  return JSON.stringify([scope.entity, columns, pairs]);
}

/**
 * Describe a value that cannot be minted into a cursor, for the refusal
 * message.
 *
 * Names the specific reason rather than only the type: `number` alone would not
 * tell a reader why a numeric column was refused, and `NaN`/`Infinity` are
 * exactly the numeric values that cannot survive the wire.
 *
 * @param value - The offending column value
 * @returns A short human-readable description
 */
function describeUnmintable(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (value instanceof Date) return 'an invalid Date';
  return typeof value;
}

/**
 * Mint the next-page cursor from the last row of a non-terminal page.
 *
 * The cursor is only ever produced when {@linkcode hasMore} is true AND the
 * page is non-empty: on a terminal page there is no next row to continue to,
 * and reading the ordered/key values off an empty page would crash on the
 * missing last row.
 *
 * @param pageRows - The rows of the page about to be returned (empty is fine)
 * @param orderBy - The resolved sort specification
 * @param keyColumns - The primary-key columns for cursor minting
 * @param fingerprint - The sort fingerprint to embed in the cursor
 * @param hasMore - Whether a further page exists
 * @param cursorValue - Optional adapter-specific reading of a row field. It may return a new
 *   `CursorExactTime`, or for a field that is no key a new `CursorMissing`; an object the row
 *   itself stores is refused
 * @throws {Error} When a field cannot be represented or a key is null or missing
 * @returns The encoded cursor, or `null` when the page is terminal
 * @since 0.2.0
 */
export function mintNextCursor(
  pageRows: readonly Record<string, unknown>[],
  orderBy: Readonly<Record<string, OrderDirection>>,
  keyColumns: readonly string[],
  fingerprint: string,
  hasMore: boolean,
  cursorValue?: (row: Readonly<Record<string, unknown>>, field: string) => unknown,
): string | null {
  const more = checks.boolean('hasMore', hasMore);
  const columns = checks.textList('keyColumns', keyColumns);
  if (!more || pageRows.length === 0) return null;
  const lastRow = pageRows[pageRows.length - 1];
  const read = (field: string): CursorValue => {
    const value = cursorValue === undefined ? lastRow[field] : cursorValue(lastRow, field);
    const isKey = columns.includes(field);
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'boolean' && !isKey) return value;
    if (value instanceof Date && Number.isFinite(value.getTime())) return value;
    if (value === null && !isKey) return value;
    // An object the row itself stores is no tag of the adapter's, whatever it holds.
    if (isRecord(value) && value !== lastRow[field]) {
      if (value.t === 'X' && typeof value.v === 'string') return { t: 'X', v: value.v };
      if (value.t === 'U' && !isKey) return { t: 'U' };
    }
    throw new Error(
      `cursor-pagination: cannot mint a cursor from field '${field}', which holds ` +
        `${describeUnmintable(value)}. Order and key columns must be ` +
        (isKey
          ? 'non-null string, finite number or valid Date values.'
          : 'string, finite number, valid Date, boolean or null values.'),
    );
  };
  const orderedValues = Object.keys(orderBy).map(read);
  const keyValues = columns.map(read);
  return encodeCursor({ orderedValues, keyValues, sortFingerprint: fingerprint });
}

/**
 * Encode one in-memory cursor value into its JSON-safe wire representation.
 *
 * JSON serializes a Date as an ISO string, which loses the fact that it must
 * later be compared as a Date. The reserved object tag restores that type
 * without changing the wire representation of ordinary strings or numbers.
 */
function encodeCursorValue(value: CursorValue): EncodedCursorValue {
  // Validated HERE rather than only in `mintNextCursor`, because `encodeCursor`
  // is exported and reaches this directly — an adapter or an application
  // building a cursor by hand bypassed the mint-time guard entirely. Both
  // arms fail late and confusingly without it: a non-finite number serializes
  // as `null` and is rejected only on the NEXT request's decode, and an invalid
  // `Date` throws a bare `RangeError: Invalid time value` from `toISOString()`
  // naming neither the cursor nor the value.
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(
      `cursor-pagination: cannot encode ${
        Number.isNaN(value) ? 'NaN' : String(value)
      } into a cursor — JSON serializes it as null, which no decode can recover.`,
    );
  }
  if (value instanceof Date && !Number.isFinite(value.getTime())) {
    throw new Error('cursor-pagination: cannot encode an invalid Date into a cursor.');
  }
  if (value === null) return { t: 'N' };
  if (value instanceof Date) return { t: 'D', v: value.toISOString() };
  if (typeof value !== 'object') return value;
  // The decoder takes a tag with its own fields only.
  if (value.t === 'X') return { t: 'X', v: value.v };
  if (value.t === 'U') return { t: 'U' };
  // Untyped code can pass another object, which is no missing value.
  return value;
}

/** Decode all cursor values, refusing malformed values rather than coercing. */
function decodeCursorValues(values: ReadonlyArray<unknown>): CursorValue[] | null {
  const decoded: CursorValue[] = [];
  for (const value of values) {
    const cursorValue = decodeCursorValue(value);
    if (cursorValue === undefined) return null;
    decoded.push(cursorValue);
  }
  return decoded;
}

/** Decode one cursor wire value, including the reserved Date tag. */
function decodeCursorValue(value: unknown): CursorValue | undefined {
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  if (!isRecord(value)) return undefined;
  const size = Object.keys(value).length;
  if (size === 1 && value.t === 'N') return null;
  if (size === 1 && value.t === 'U') return { t: 'U' };
  if (size !== 2 || typeof value.v !== 'string') return undefined;
  if (value.t === 'X') return { t: 'X', v: value.v };
  if (value.t !== 'D') return undefined;
  const date = new Date(value.v);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Type guard for a decoded cursor token's outer JSON payload shape. */
function isEncodedPayload(value: unknown): value is EncodedCursorPayload {
  return (
    isRecord(value) &&
    Array.isArray(value.orderedValues) &&
    Array.isArray(value.keyValues) &&
    typeof value.sortFingerprint === 'string'
  );
}

/** Narrow an unknown value to an object whose string keys carry unknown values. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Encode a string as base64url: base64 with the `-`/`_` alphabet and padding
 * stripped. Self-contained (no `globalThis`, no runtime import) so it stays
 * within `common`'s zero-dependency, no-runtime-boundary rule.
 *
 * @param input - The UTF-8 string to encode
 * @returns The base64url representation
 * @since 0.2.0
 */
function base64Url(input: string): string {
  return base64FromBytes(utf8(input)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decode a base64url token to the string it encoded.
 *
 * @param input - A base64url string
 * @returns The decoded UTF-8 string
 * @since 0.2.0
 */
function base64UrlDecode(input: string): string {
  return utf8FromBytes(base64UrlToBytes(input));
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * The base64url alphabet: the same 62 leading symbols, with `-`/`_` in place of
 * base64's `+`/`/`. Derived from {@linkcode ALPHABET} so the two cannot drift.
 */
const URL_ALPHABET = `${ALPHABET.slice(0, 62)}-_`;

/**
 * @param bytes - The raw bytes to encode
 * @returns The standard base64 string (with `+`/`/` and padding)
 * @since 0.2.0
 */
function base64FromBytes(bytes: number[]): string {
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    result += ALPHABET[b0 >> 2];
    result += ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    result += i + 1 < bytes.length ? ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    result += i + 2 < bytes.length ? ALPHABET[b2 & 63] : '=';
  }
  return result;
}

/**
 * Decode a **base64url** string to raw bytes, refusing anything the alphabet
 * does not contain.
 *
 * The validation happens here, on the RAW token, rather than after normalising
 * `-`/`_` to `+`/`/` — which is the only place it can be correct. Once
 * normalised, a legitimately-decoded `+` is indistinguishable from a `+` the
 * caller supplied, so a post-normalisation check has to accept both and
 * therefore accepts a standard-base64 token as if it were base64url. Two
 * spellings of one payload, in a function whose input is untrusted.
 *
 * Padding is accepted only as a trailing run of at most two `=`. A previous
 * build stopped the scan at the first `=` and never inspected what followed, so
 * `token + '=$'` decoded to the original payload.
 *
 * @param input - The base64url string to decode
 * @returns The raw bytes
 * @throws {Error} When a character is outside the alphabet, or padding is
 * malformed or not at the end. {@linkcode decodeCursor} catches this and
 * answers `null`.
 * @since 0.2.0
 */
function base64UrlToBytes(input: string): number[] {
  const table = new Map<string, number>();
  for (let i = 0; i < URL_ALPHABET.length; i++) table.set(URL_ALPHABET[i], i);
  const values: number[] = [];
  let padding = 0;
  for (const ch of input) {
    if (ch === '=') {
      padding += 1;
      if (padding > 2) throw new Error('base64url: more than two padding characters');
      continue;
    }
    if (padding > 0) {
      // Padding is terminal by definition, so a data character after one means
      // the token carries junk rather than valid padding.
      throw new Error(`base64url: character '${ch}' follows padding`);
    }
    const code = table.get(ch);
    if (code === undefined) {
      throw new Error(`base64url: character '${ch}' is outside the alphabet`);
    }
    values.push(code);
  }
  const bytes: number[] = [];
  for (let i = 0; i < values.length; i += 4) {
    const n0 = values[i] ?? 0;
    const n1 = values[i + 1] ?? 0;
    const n2 = values[i + 2] ?? 0;
    const n3 = values[i + 3] ?? 0;
    bytes.push((n0 << 2) | (n1 >> 4));
    if (i + 2 < values.length) bytes.push(((n1 & 15) << 4) | (n2 >> 2));
    if (i + 3 < values.length) bytes.push(((n2 & 3) << 6) | n3);
  }
  return bytes;
}

/**
 * @param input - A binary string (each char code 0–255)
 * @returns The UTF-8 bytes
 * @since 0.2.0
 */
function utf8(input: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0xd800 || code >= 0xe000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      // Surrogate pair — combine into a code point and encode as four bytes.
      i++;
      // Low surrogate base is 0xDC00; subtracting 0x400 would yield wrong bytes
      // for any character above BMP (U+10000), so emoji round-trips as garbage.
      const pair = 0x10000 + ((code & 0x7ff) << 10) + input.charCodeAt(i) - 0xdc00;
      bytes.push(
        0xf0 | (pair >> 18),
        0x80 | ((pair >> 12) & 0x3f),
        0x80 | ((pair >> 6) & 0x3f),
        0x80 | (pair & 0x3f),
      );
    }
  }
  return bytes;
}

/**
 * @param bytes - The raw bytes to decode
 * @returns The UTF-8 string
 * @since 0.2.0
 */
function utf8FromBytes(bytes: number[]): string {
  let result = '';
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i] ?? 0;
    if (b0 < 0x80) {
      result += String.fromCharCode(b0);
      i += 1;
    } else if (b0 >> 5 === 0x06) {
      const b1 = bytes[i + 1] ?? 0;
      result += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      i += 2;
    } else if (b0 >> 4 === 0x0e) {
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      result += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      i += 3;
    } else {
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      const b3 = bytes[i + 3] ?? 0;
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      result += String.fromCharCode(
        0xd800 + ((cp - 0x10000) >> 10),
        0xdc00 + ((cp - 0x10000) & 0x3ff),
      );
      i += 4;
    }
  }
  return result;
}
