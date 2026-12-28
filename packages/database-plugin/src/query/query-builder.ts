/**
 * Translates {@linkcode FindOptions} into an adapter-specific query
 * representation that the in-memory adapter can evaluate.
 *
 * @module
 */
import { UnknownPayloadFieldError } from '@setu-ts/common';
import type { FilterExpression, NormalizedQuery, OrderDirection } from '@setu-ts/common';
import type { CountOptions, FindOptions, PageOptions } from './find-options.ts';
import { renderDiagnosticName } from '../errors/diagnostic-name.ts';
import {
  checkFilter,
  checkLimit,
  checkOrderBy,
  checkSelect,
  checkWhere,
  isPlainObject,
} from './query-input.ts';

/**
 * Normalized query representation that adapters can evaluate.
 *
 * Re-exported from `@setu-ts/common`, where it was promoted in M52c
 * so a backend in another package can name the type its `findAll` receives.
 * Before the promotion this type was reachable only through an internal path
 * while the exported `DataSource` interface referenced it — so a consumer
 * could not annotate against it at all.
 *
 * @since 0.1.0
 */
export type { NormalizedQuery };

/** Default limit when none is specified (unbounded). */
const UNLIMITED = -1;

/**
 * Normalize {@linkcode FindOptions} into a {@linkcode NormalizedQuery} with
 * all optionals resolved to concrete defaults.
 *
 * @param options - Optional find options
 * @returns Fully populated normalized query, holding private copies
 * @throws {InvalidQueryError} When an option has a value no adapter accepts
 * @since 0.1.0
 */
export function normalizeQuery(options?: FindOptions): NormalizedQuery {
  return {
    ...checkedOptions(options, 0),
    offset: options?.offset ?? 0,
  };
}

/**
 * Refusal type returned by {@linkcode normalizePageQuery} when the query carries
 * both a non-zero offset and a cursor (§3.10). Carried as an error rather than a
 * throw so callers using `.catch()` on the Promise-returning
 * {@linkcode IRepository.findPage} see a proper rejection.
 *
 * @since 0.2.0
 */
export class PageNormalizationError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'PageNormalizationError';

  /**
   * Creates the error.
   *
   * @param message - The full diagnostic, safe to log
   */
  constructor(message: string) {
    super(message);
  }
}

/**
 * Normalize {@linkcode PageOptions} into a {@linkcode NormalizedQuery} with
 * every optional resolved to a concrete default, plus a refusal when both a
 * non-zero {@linkcode offset} and a {@linkcode cursor} are present.
 *
 * A cursor says "after this row"; an offset says "skip this many from the
 * start". Honouring both would require inventing a composition rule no backend
 * has, so refusing is the only answer that cannot be wrong (§3.10). The refusal
 * is returned (not thrown) so the caller's `Promise`-returning
 * {@linkcode IRepository.findPage} can reject it — a synchronous throw there
 * would bypass a caller using `.catch()`, which is the defect class documented
 * at {@linkcode unknownColumnError}.
 *
 * @param options - Optional page find options
 * @returns The normalized query, or a {@linkcode PageNormalizationError} when
 * the query carries both an offset and a cursor
 * @throws {InvalidQueryError} When an option has a value no adapter accepts
 * @since 0.2.0
 */
export function normalizePageQuery(
  options?: PageOptions,
): NormalizedQuery | PageNormalizationError {
  const offset = options?.offset ?? 0;
  const hasCursor = options?.cursor !== undefined;
  if (offset !== 0 && hasCursor) {
    return new PageNormalizationError(
      `cursor-pagination: offset=${offset} conflicts with cursor; use one or the other`,
    );
  }
  return {
    ...checkedOptions(options, 1),
    offset,
    ...(hasCursor ? { cursor: options.cursor } : {}),
  };
}

/** Checks and copies the options a list and a page share. */
function checkedOptions(
  options: FindOptions | undefined,
  smallestLimit: 0 | 1,
): Omit<NormalizedQuery, 'offset' | 'cursor'> {
  return {
    ...normalizeCountOptions(options),
    orderBy: checkOrderBy(options?.orderBy ?? {}),
    limit: checkLimit(options?.limit === undefined ? UNLIMITED : options.limit, smallestLimit),
    select: checkSelect(options?.select ?? []),
  };
}

/**
 * Normalize {@linkcode CountOptions} into the conditions a count applies.
 *
 * @param options - Optional count options
 * @returns The equality conditions (empty when none) and the filter, when there is one
 * @throws {InvalidQueryError} When an option has a value no adapter accepts
 * @since 0.1.0
 */
export function normalizeCountOptions(
  options?: CountOptions,
): Pick<NormalizedQuery, 'where' | 'filter'> {
  return {
    where: options?.where === undefined ? {} : checkWhere(options.where),
    ...(options?.filter === undefined ? {} : { filter: checkFilter(options.filter) }),
  };
}

/**
 * Evaluate a single {@linkcode NormalizedQuery.where} condition against an
 * entity. Every key in the filter must match the corresponding property on
 * the entity: strict equality, and the same instant for two `Date` values.
 *
 * @param entity - The entity to test
 * @param where - Normalized filter conditions
 * @returns `true` when all conditions match
 * @since 0.1.0
 */
export function matchesWhere<Entity extends Record<string, unknown>>(
  entity: Entity,
  where: Record<string, unknown>,
): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (!comparableEquals(entity[key], expected)) {
      return false;
    }
  }
  return true;
}

/** Resolves a value from an entity by walking a path. */
function resolveEntityPath<Entity extends Record<string, unknown>>(
  entity: Entity,
  path: string | readonly string[],
): unknown {
  const segments = Array.isArray(path) ? path : [path];
  let current: unknown = entity;
  for (const segment of segments) {
    if (current == null || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Evaluates one portable filter expression against an in-memory entity. */
export function matchesFilter<Entity extends Record<string, unknown>>(
  entity: Entity,
  filter: FilterExpression,
): boolean {
  if (filter.type !== 'comparison') {
    return filter.type === 'and'
      ? filter.filters.every((child) => matchesFilter(entity, child))
      : filter.filters.some((child) => matchesFilter(entity, child));
  }

  const actual = resolveEntityPath(entity, filter.field);
  switch (filter.operator) {
    case 'eq':
      return comparableEquals(actual, filter.value);
    case 'contains':
      return (
        typeof actual === 'string' &&
        typeof filter.value === 'string' &&
        actual.includes(filter.value)
      );
    case 'gt':
      return comparableGreaterThan(actual, filter.value);
    case 'gte':
      return comparableEquals(actual, filter.value) || comparableGreaterThan(actual, filter.value);
    case 'lt':
      return comparableGreaterThan(filter.value, actual);
    case 'lte':
      return comparableEquals(actual, filter.value) || comparableGreaterThan(filter.value, actual);
    case 'in':
      return isListed(actual, filter.value);
  }
}

/** The values of one `in` list; a `Date` is kept by its instant. */
interface IListed {
  readonly values: ReadonlySet<unknown>;
  readonly instants: ReadonlySet<number>;
}

/** The lists met so far, so a row costs one lookup however long its list is. */
const LISTED = new WeakMap<readonly unknown[], IListed>();

/** Whether `list` holds a value that {@linkcode comparableEquals} calls equal to `actual`. */
function isListed(actual: unknown, list: readonly unknown[]): boolean {
  let known = LISTED.get(list);
  if (known === undefined) {
    const dates = list.filter((value) => value instanceof Date);
    known = { values: new Set(list), instants: new Set(dates.map((date) => date.getTime())) };
    LISTED.set(list, known);
  }
  // `Set` finds NaN, which equals nothing.
  if (actual instanceof Date) {
    return known.instants.has(actual.getTime()) && !Number.isNaN(actual.getTime());
  }
  return known.values.has(actual) && !Number.isNaN(actual);
}

/** Equality of two stored values. Two `Date` instances are equal at the same instant. */
function comparableEquals(left: unknown, right: unknown): boolean {
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  return left === right;
}

function comparableGreaterThan(left: unknown, right: unknown): boolean {
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() > right.getTime();
  }
  return (
    (typeof left === 'number' && typeof right === 'number' && left > right) ||
    (typeof left === 'string' && typeof right === 'string' && left > right)
  );
}

/**
 * Sort an array of entities according to a {@linkcode NormalizedQuery.orderBy}
 * specification.
 *
 * @param entities - Entities to sort
 * @param orderBy - Field-to-direction mapping
 * @returns New sorted array
 * @since 0.1.0
 */
export function applyOrderBy<Entity extends Record<string, unknown>>(
  entities: Entity[],
  orderBy: Record<string, OrderDirection>,
): Entity[] {
  if (Object.keys(orderBy).length === 0) {
    return entities;
  }

  const fields = Object.entries(orderBy);
  return [...entities].sort((a, b) => compareOrderedRows(a, b, fields));
}

/** Plain objects, lists and values that fail numeric coercion share a kind and tie. */
const UNORDERED = 5;

/**
 * Byte views (`Uint8Array`, `DataView`, `Buffer`, …) are a kind of their own,
 * between the class instances and the unordered values.
 */
const BYTES = 4;
const INSTANCE = 3;

type SortPrimitive = string | number | bigint | boolean;

function instancePrimitive(value: object): SortPrimitive | undefined {
  const instance = value as Record<PropertyKey, unknown>;
  try {
    const convert = instance[Symbol.toPrimitive];
    if (convert !== undefined && convert !== null) {
      if (typeof convert !== 'function') return undefined;
      return comparablePrimitive(convert.call(value, 'number') as unknown);
    }
    for (const name of ['valueOf', 'toString']) {
      const method = instance[name];
      if (typeof method !== 'function') continue;
      const primitive: unknown = method.call(value);
      if (
        primitive === null ||
        (typeof primitive !== 'object' && typeof primitive !== 'function')
      ) {
        return comparablePrimitive(primitive);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function comparablePrimitive(value: unknown): SortPrimitive | undefined {
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
    ? value
    : undefined;
}

function compareInstancePrimitives(left: SortPrimitive, right: SortPrimitive): number {
  const leftKind = typeof left === 'string' ? 2 : Number.isNaN(left) ? 0 : 1;
  const rightKind = typeof right === 'string' ? 2 : Number.isNaN(right) ? 0 : 1;
  return leftKind - rightKind || (left < right ? -1 : left > right ? 1 : 0);
}

/**
 * The place of a value's kind in a sort: numbers, times and booleans, then text,
 * then a comparable class instance, then byte views, then an unordered value.
 * `<` alone gives no order across kinds: `1` and `2` both tie with `'a'`, and
 * every number with `NaN`, which comes first here.
 */
function sortKind(value: NonNullable<unknown>): number {
  if (typeof value === 'string') return 2;
  if (Array.isArray(value) || isPlainObject(value)) return UNORDERED;
  if (ArrayBuffer.isView(value)) return BYTES;
  if (typeof value === 'object' && !(value instanceof Date)) return INSTANCE;
  let numeric: number;
  try {
    // Like relational comparison, Number uses the number hint for primitive conversion.
    numeric = Number(value);
  } catch {
    return UNORDERED;
  }
  return Number.isNaN(numeric) ? 0 : 1;
}

/**
 * Unsigned byte order over each view's own window (`byteOffset`, `byteLength`).
 * When one value is a prefix of the other, the shorter one sorts first; equal
 * bytes tie, so the next sort field decides.
 */
function compareBytes(a: ArrayBufferView, b: ArrayBufferView): number {
  const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return left.length - right.length;
}

/**
 * Compare rows in memory sort order: numbers before text, byte views by their
 * bytes, and null and missing after every value.
 * @example
 * compareOrderedRows({ rank: 1 }, { rank: null }, [['rank', 'desc']]); // -1
 * @since 0.15.0
 */
export function compareOrderedRows(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
  fields: readonly (readonly [string, OrderDirection])[],
): number {
  for (const [field, direction] of fields) {
    const av = a[field];
    const bv = b[field];
    if (av === bv) continue;
    if (av === undefined || bv === undefined) return av === undefined ? 1 : -1;
    if (av === null || bv === null) return av === null ? 1 : -1;
    const aKind = sortKind(av);
    const bKind = sortKind(bv);
    const left = aKind === INSTANCE ? instancePrimitive(av as object) : undefined;
    const right = bKind === INSTANCE ? instancePrimitive(bv as object) : undefined;
    const kind = aKind === INSTANCE && left === undefined ? UNORDERED : aKind;
    let comparison = kind - (bKind === INSTANCE && right === undefined ? UNORDERED : bKind);
    // Compare only within one kind. Unordered values tie without another coercion.
    if (comparison === 0 && kind !== UNORDERED) {
      if (ArrayBuffer.isView(av) && ArrayBuffer.isView(bv)) comparison = compareBytes(av, bv);
      else if (left !== undefined && right !== undefined)
        comparison = compareInstancePrimitives(left, right);
      else comparison = av < bv ? -1 : av > bv ? 1 : 0;
    }
    if (comparison !== 0) return direction === 'desc' ? -comparison : comparison;
  }
  return 0;
}

/**
 * Apply pagination (offset + limit) to an array.
 *
 * @param entities - Full result set
 * @param offset - Items to skip
 * @param limit - Maximum items (`0` means none, `-1` means unlimited)
 * @returns Paginated slice
 * @since 0.1.0
 */
export function applyPagination<T>(entities: T[], offset: number, limit: number): T[] {
  const start = offset > 0 ? offset : 0;
  const sliced = entities.slice(start);
  if (limit >= 0) {
    return sliced.slice(0, limit);
  }
  return sliced;
}

/**
 * Project an entity to only the fields listed in {@linkcode select}.
 *
 * @param entity - Source entity
 * @param select - Fields to include (empty means all)
 * @returns Projected entity
 * @since 0.1.0
 */
export function projectFields<Entity extends Record<string, unknown>>(
  entity: Entity,
  select: readonly string[],
): Partial<Entity> {
  if (select.length === 0) {
    return { ...entity } as Partial<Entity>;
  }
  const projected: Partial<Entity> = {};
  for (const field of select) {
    if (field in entity) {
      projected[field as keyof Entity] = entity[field] as Entity[keyof Entity];
    }
  }
  return projected;
}

/**
 * The columns an in-memory entity store has actually been shown — the union of
 * own keys across every row it currently holds.
 *
 * This is the only schema an adapter that was never given one can have. It is
 * a union rather than the first row's keys because a sparse optional column
 * appears on some rows and not others, and treating the first row as
 * authoritative would reject a real column.
 *
 * Not exported: {@linkcode unknownColumnError} is its only caller, and an
 * export whose sole other reader is its own test is dead surface.
 *
 * @param rows - The rows currently visible for the entity
 * @returns Every key seen on at least one row
 * @since 0.2.0
 */
function observedColumns(rows: readonly Record<string, unknown>[]): ReadonlySet<string> {
  const columns = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      columns.add(key);
    }
  }
  return columns;
}

/**
 * Report a `select` or `orderBy` field that no stored row carries.
 *
 * Drizzle rejects unknown projection and sort columns by name, as Prisma does for projections.
 * The memory adapter used to accept one silently, so a projection quietly lost a field
 * and a sort quietly returned rows unordered. `findAll` and `findPage` now answer 400
 * for one, as Drizzle does. Only `select` and `orderBy` are checked:
 * both are meaningless against a column no row has, whereas a `where` or
 * `filter` on one is an ordinary "no row matches" query, and the memory
 * adapter cannot tell an unknown column from one that is absent everywhere.
 *
 * An entity holding **no rows at all** is skipped. There is nothing to observe
 * and nothing to return, so the check could only produce a false refusal.
 *
 * This RETURNS the error rather than throwing it, because every caller sits
 * behind a `Promise`-returning data-source method: a synchronous throw there
 * bypasses a caller using `.catch()`, which is a defect this repository has
 * shipped more than once.
 *
 * @param entity - Entity name, quoted in the diagnostic
 * @param rows - The rows currently visible for the entity
 * @param query - The normalized query whose `select` and `orderBy` are checked
 * @returns The refusal naming the entity and field, with the clause and known columns
 * in its cause, or `undefined` when no field is refused
 * @since 0.2.0
 */
export function unknownColumnError(
  entity: string,
  rows: readonly Record<string, unknown>[],
  query: Pick<NormalizedQuery, 'orderBy' | 'select'>,
): UnknownPayloadFieldError | undefined {
  const fields = [
    ...query.select.map((field) => ['select', Array.isArray(field) ? field[0] : field] as const),
    ...Object.keys(query.orderBy).map(
      (field) => ['orderBy', Array.isArray(field) ? field[0] : field] as const,
    ),
  ];
  if (fields.length === 0 || rows.length === 0) return undefined;

  const known = observedColumns(rows);
  for (const [clause, field] of fields) {
    if (!known.has(field)) {
      const cause = new Error(
        `Memory adapter: entity '${entity}' has no ${renderDiagnosticName(field)} column for ${clause}. ` +
          `Known columns: ${knownColumnsList(known)}.`,
      );
      return new UnknownPayloadFieldError(entity, field, { cause });
    }
  }
  return undefined;
}

/** The most known columns the diagnostic lists before it says how many it left out. */
const MAX_LISTED_COLUMNS = 20;

/**
 * The known columns of a refusal's cause, sorted: at most
 * {@linkcode MAX_LISTED_COLUMNS} names, then ` and N more`.
 */
function knownColumnsList(known: ReadonlySet<string>): string {
  const sorted = [...known].sort();
  const listed = sorted.slice(0, MAX_LISTED_COLUMNS).map(renderDiagnosticName);
  const more = sorted.length - listed.length;
  return `${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}
