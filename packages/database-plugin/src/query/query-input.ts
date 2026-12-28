/**
 * The one check every read option passes before it reaches a database.
 *
 * `where` takes plain values only, `filter` is the portable expression and
 * nothing else, a limit is a whole number and a sort direction is `'asc'` or
 * `'desc'`. Anything else is refused here, the same way for every adapter.
 *
 * Every function returns a private copy that reads the caller's object once.
 * What was checked is what is sent, even when the caller's object changes
 * between reads. Copies are built with `Object.fromEntries`, which keeps an own
 * `__proto__` key visible to the check; an assignment would lose it.
 *
 * Internal — not exported from the package barrel.
 *
 * @module
 */
import type {
  EntityKey,
  FilterExpression,
  IDataSource,
  NormalizedQuery,
  OrderDirection,
  WritePrecondition,
} from '@setu-ts/common';
import { describeValueKind, observeRefusedInput, withHttpStatusHint } from '@setu-ts/common';
import { InvalidQueryError } from '../errors.ts';

/** The levels a filter may nest. Prisma refuses a query nested about 60 groups deep. */
const MAX_FILTER_DEPTH = 50;

/**
 * The expressions a filter may hold below its outermost one, groups included.
 * The database evaluates each condition for every row it reads.
 */
const MAX_FILTER_EXPRESSIONS = 1_000;

/** The names all paths of a filter may hold together, below their fields. */
const MAX_FILTER_PATH_NAMES = 10_000;

/** The fields an equality map, a sort or a projection may name. */
const MAX_FIELDS = 1_000;

/** Refuses more names than an option may hold. */
function checkFieldCount(names: readonly unknown[], option: string): void {
  if (names.length > MAX_FIELDS) {
    observeRefusedInput(names);
    throw new InvalidQueryError(`'${option}' may not name more than ${MAX_FIELDS} fields.`);
  }
}

/** The refusal for a filter with too many expressions. */
function tooManyExpressions(): InvalidQueryError {
  return new InvalidQueryError(
    `'filter' may not hold more than ${MAX_FILTER_EXPRESSIONS} expressions. ` +
      "Compare a column with many values through one 'in', or use a native query.",
  );
}

/** Every comparison the portable filter has. */
const OPERATORS: ReadonlySet<unknown> = new Set([
  'eq',
  'contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
] satisfies readonly Extract<FilterExpression, { type: 'comparison' }>['operator'][]);

/** The value rule, worded for `where`, `filter` and record keys alike. */
const VALUE_RULE =
  'null, text, finite numbers, booleans, bigints and class instances such as Date; ' +
  'objects, arrays, Maps, Sets, promises, functions, symbols, undefined and an instance with a ' +
  "field that begins with '$' are refused, and so are NaN, infinite numbers and an invalid Date";

/**
 * Whether `value` is an object literal, from this realm or another. An object
 * with a class prototype is not.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * Whether `value` was made by a class: its prototype holds a named function of
 * its own, a constructor or a method. Some decimal libraries set only methods
 * there. An object literal given another literal of data as its prototype is not.
 */
function isClassInstance(value: object): boolean {
  if (Array.isArray(value) || isPlainObject(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object;
  const own = (name: string): boolean =>
    typeof Object.getOwnPropertyDescriptor(prototype, name)?.value === 'function';
  // Nearly every class answers on its constructor, so a long list stays cheap.
  return own('constructor') || Object.getOwnPropertyNames(prototype).some(own);
}

/**
 * Whether `value` stands for other values rather than being one: a `Map`, a
 * `Set`, a promise or query that was not awaited, or an instance with a field
 * that begins with `$`, which is never a field name (see `isFieldName`).
 */
function isExpression(value: object): boolean {
  const tag = Object.prototype.toString.call(value);
  return (
    tag === '[object Map]' ||
    tag === '[object Set]' ||
    typeof (value as { then?: unknown }).then === 'function' ||
    // The fields of a buffer are its bytes, so their names need no check.
    (!ArrayBuffer.isView(value) && Object.keys(value).some((name) => name.startsWith('$')))
  );
}

/**
 * Whether `text` holds no lone surrogate. A driver refuses one or stores it as
 * U+FFFD, so two different texts would become the same.
 *
 * @param text - Any text a statement or an encrypted value binds
 * @returns `true` for well-formed Unicode text
 */
export function isWellFormedText(text: string): boolean {
  return !/\p{Surrogate}/u.test(text);
}

/**
 * Whether `value` is a number or `Date` without a usable value. JSON has none for
 * it, so a driver that sends JSON would send `null`.
 */
function isUnusable(value: unknown): boolean {
  const kind = Object.prototype.toString.call(value);
  return (
    (kind === '[object Number]' || kind === '[object Date]') && !Number.isFinite(Number(value))
  );
}

/** Whether `value` is one the portable query options take. */
function isPlainValue(value: unknown): boolean {
  if (isUnusable(value)) return false;
  switch (typeof value) {
    case 'undefined':
    case 'function':
    case 'symbol':
      return false;
    case 'object':
      return value === null || (isClassInstance(value) && !isExpression(value));
    default:
      return true;
  }
}

/** A name Prisma keeps for its own arguments, so it is never a field. */
export const PRISMA_RESERVED_NAME = '__prismaRawParameters__';

/** Whether `name` is one a field may have. */
function isFieldName(name: unknown): name is string {
  return isPathSegment(name) && !name.startsWith('$') && name !== PRISMA_RESERVED_NAME;
}

/** Whether `name` can address a member inside a stored document. */
function isPathSegment(name: unknown): name is string {
  return typeof name === 'string' && name !== '' && name !== '__proto__';
}

/** One read of every own field of a plain record, or a refusal naming `option`. */
function fieldsOf(record: unknown, option: string): [string, unknown][] {
  if (!isPlainObject(record)) {
    observeRefusedInput(record);
    throw new InvalidQueryError(
      `'${option}' must be a plain object of field names; received ${describeValueKind(record)}.`,
    );
  }
  const entries = Object.entries(record);
  checkFieldCount(entries, option);
  if (!entries.every(([name]) => isFieldName(name))) {
    observeRefusedInput(entries);
    throw new InvalidQueryError(
      `'${option}' field names must be non-empty and may not begin with '$' or be a reserved name such as '__proto__'.`,
    );
  }
  return entries;
}

/**
 * Checks an equality map.
 *
 * @param where - The caller's `where`
 * @returns A private copy
 * @throws {InvalidQueryError} When it is not a plain object of plain values, or names too many fields
 */
export function checkWhere(where: unknown): Record<string, unknown> {
  const entries = fieldsOf(where, 'where');
  if (!entries.every(([, value]) => isPlainValue(value))) {
    observeRefusedInput(entries);
    const atFault = entries.find(([, value]) => !isPlainValue(value))?.[1];
    throw new InvalidQueryError(
      `'where' takes plain values only: ${VALUE_RULE}. Write a comparison as a 'filter', ` +
        'and leave a field out instead of passing undefined; received ' +
        `${describeValueKind(atFault)}.`,
    );
  }
  return Object.fromEntries(entries);
}

/**
 * Checks a portable filter expression.
 *
 * @param filter - The caller's `filter`
 * @returns A private copy
 * @throws {InvalidQueryError} When a node, field, operator or value is not one the contract has
 */
export function checkFilter(filter: unknown): FilterExpression {
  const budget: FilterBudget = {
    left: MAX_FILTER_EXPRESSIONS,
    names: MAX_FILTER_PATH_NAMES,
    read: [filter],
  };
  try {
    return checkNode(filter, 1, budget);
  } catch (refusal) {
    observeRefusedInput(budget.read);
    throw refusal;
  }
}

/** What a filter may still hold, and what was read from it for a refusal. */
interface FilterBudget {
  /** The expressions left. */
  left: number;
  /** The path names left. */
  names: number;
  readonly read: unknown[];
}

/** Checks one filter node; `depth` counts the nodes above it, itself included. */
function checkNode(node: unknown, depth: number, budget: FilterBudget): FilterExpression {
  if (depth > MAX_FILTER_DEPTH) {
    throw new InvalidQueryError(`'filter' may not nest deeper than ${MAX_FILTER_DEPTH} levels.`);
  }
  if (typeof node !== 'object' || node === null) {
    throw new InvalidQueryError(
      `'filter' must be a filter expression; received ${describeValueKind(node)}.`,
    );
  }
  const { type } = node as { type?: unknown };
  if (type === 'and' || type === 'or') {
    const { filters } = node as { filters?: unknown };
    if (!Array.isArray(filters)) {
      throw new InvalidQueryError(
        `A 'filter' group must list its expressions in 'filters'; received ${describeValueKind(filters)}.`,
      );
    }
    const children: unknown[] = Array.from(filters);
    budget.read.push(children);
    budget.left -= children.length;
    if (budget.left < 0) throw tooManyExpressions();
    return { type, filters: children.map((child) => checkNode(child, depth + 1, budget)) };
  }
  if (type !== 'comparison') {
    // A promise or a list cannot name a type, so it is the node that is described.
    const kind = describeValueKind(node);
    const received = kind === 'an object' ? describeValueKind(type) : kind;
    throw new InvalidQueryError(
      `A 'filter' node's type must be 'comparison', 'and' or 'or'; received ${received}.`,
    );
  }
  const { field, operator, value } = node as Record<string, unknown>;
  budget.read.push(field, operator, value);
  if (!OPERATORS.has(operator)) {
    throw new InvalidQueryError(
      `A 'filter' operator must be one of eq, contains, gt, gte, lt, lte and in; received ${describeValueKind(operator)}.`,
    );
  }
  return {
    type,
    field: checkFilterField(field, budget),
    operator,
    value: checkOperand(operator, value),
  } as FilterExpression;
}

/**
 * Refuses a filter whose lists on a path inside a document make more conditions
 * than a filter may hold. For Prisma, which sends one condition for each value.
 *
 * @param filter - The checked filter
 * @param countsAlone - Whether a value in a list on the named field counts too
 * @throws {InvalidQueryError} When the expanded filter is too large
 */
export function checkExpandedPathLists(
  filter: FilterExpression,
  countsAlone: (field: string, value: unknown) => boolean = () => false,
): void {
  const count = (node: FilterExpression): number => {
    if (node.type !== 'comparison') return node.filters.reduce((sum, f) => sum + 1 + count(f), 0);
    if (node.operator !== 'in') return 0;
    const [field, ...path] = Array.isArray(node.field) ? node.field : [node.field];
    return path.length > 0
      ? node.value.length
      : node.value.filter((value) => countsAlone(field, value)).length;
  };
  if (count(filter) > MAX_FILTER_EXPRESSIONS) throw tooManyExpressions();
}

/** Checks a filter field: one name, or a path into a stored document. */
function checkFilterField(field: unknown, budget: { names: number }): string | readonly string[] {
  let atFault = field;
  if (Array.isArray(field)) {
    const path: unknown[] = Array.from(field);
    budget.names -= Math.max(0, path.length - 1);
    if (budget.names < 0) {
      throw new InvalidQueryError(
        `The paths of a 'filter' may not hold more than ${MAX_FILTER_PATH_NAMES} names together.`,
      );
    }
    if (isFieldName(path[0]) && path.every(isPathSegment)) return path as string[];
    const isUsable = (name: unknown, index: number): boolean =>
      index === 0 ? isFieldName(name) : isPathSegment(name);
    atFault = path.length === 0 ? path : path.find((name, index) => !isUsable(name, index));
  } else if (isFieldName(field)) {
    return field;
  }
  throw new InvalidQueryError(
    "A 'filter' field must be a non-empty name, or a non-empty path of them; the first may not " +
      "begin with '$' and none may be a reserved name such as '__proto__'; received " +
      `${describeValueKind(atFault)}.`,
  );
}

/** Checks a comparison's value against what its operator takes. */
function checkOperand(operator: unknown, value: unknown): unknown {
  if (operator === 'contains') {
    if (typeof value === 'string') return value;
    throw new InvalidQueryError(
      `A 'contains' filter takes text; received ${describeValueKind(value)}.`,
    );
  }
  if (operator === 'in') {
    const members: unknown[] | undefined = Array.isArray(value) ? Array.from(value) : undefined;
    if (members?.every(isPlainValue)) return members;
    const atFault = members === undefined ? value : members.find((member) => !isPlainValue(member));
    throw new InvalidQueryError(
      `An 'in' filter takes an array of plain values: ${VALUE_RULE}; received ${describeValueKind(atFault)}.`,
    );
  }
  if (isPlainValue(value)) return value;
  throw new InvalidQueryError(
    `A 'filter' value must be a plain value: ${VALUE_RULE}; received ${describeValueKind(value)}.`,
  );
}

/**
 * Checks a sort.
 *
 * @param orderBy - The caller's `orderBy`
 * @returns A private copy
 * @throws {InvalidQueryError} When a direction is not `'asc'` or `'desc'`, or it names too many fields
 */
export function checkOrderBy(orderBy: unknown): Record<string, OrderDirection> {
  const entries = fieldsOf(orderBy, 'orderBy');
  const isDirection = (value: unknown): boolean => value === 'asc' || value === 'desc';
  if (!entries.every(([, direction]) => isDirection(direction))) {
    observeRefusedInput(entries);
    const atFault = entries.find(([, direction]) => !isDirection(direction))?.[1];
    throw new InvalidQueryError(
      `An 'orderBy' direction must be 'asc' or 'desc'; received ${describeValueKind(atFault)}.`,
    );
  }
  return Object.fromEntries(entries) as Record<string, OrderDirection>;
}

/**
 * Checks a projection.
 *
 * @param select - The caller's `select`
 * @returns A private copy
 * @throws {InvalidQueryError} When it is not an array of field names, or names too many
 */
export function checkSelect(select: unknown): string[] {
  const fields: unknown[] | undefined = Array.isArray(select) ? Array.from(select) : undefined;
  checkFieldCount(fields ?? [], 'select');
  if (fields?.every(isFieldName)) return fields as string[];
  observeRefusedInput(fields ?? select);
  const atFault = Array.isArray(select) ? fields?.find((name) => !isFieldName(name)) : select;
  throw new InvalidQueryError(
    `'select' must be an array of non-empty field names that do not begin with '$' and are not ` +
      `reserved; received ${describeValueKind(atFault)}.`,
  );
}

/**
 * Checks a row limit. `-1` means no limit.
 *
 * @param limit - The caller's `limit`
 * @param smallest - The smallest limit the method takes: `0` for a list, `1` for a page
 * @returns The limit
 * @throws {InvalidQueryError} When it is not `-1` or a whole number from `smallest` up
 */
export function checkLimit(limit: unknown, smallest: 0 | 1): number {
  if (limit === -1 || (Number.isSafeInteger(limit) && (limit as number) >= smallest)) {
    return limit as number;
  }
  throw new InvalidQueryError(
    `'limit' must be a whole number of ${smallest} or more, or -1 for no limit; received ${describeValueKind(limit)}.`,
  );
}

/**
 * Checks a primary key. A record key is copied and its members must be plain
 * values; a missing member is left for the adapter, which names the column. A
 * boolean, a bigint, `null`, `undefined`, an array, a `Date`, bytes, a `Map`, a
 * `Set`, a promise, `NaN`, an infinite number or an instance with a field that
 * begins with `$` is refused. Text, a finite number and any other instance are
 * returned as they are, for the adapter to accept or refuse.
 *
 * @param id - The key a repository method received
 * @returns The key to pass on
 * @throws {InvalidQueryError} When the key, or a member's name or value, is refused
 */
export function checkEntityKey(id: EntityKey): EntityKey {
  if (!isPlainObject(id)) {
    if (
      !['string', 'number', 'object'].includes(typeof id) ||
      id === null ||
      Array.isArray(id) ||
      ArrayBuffer.isView(id) ||
      ['[object Date]', '[object ArrayBuffer]'].includes(Object.prototype.toString.call(id))
    ) {
      throw new InvalidQueryError(
        'A record key must be text, a number or a record of key columns.',
      );
    }
    if (isUnusable(id) || (typeof id === 'object' && isExpression(id))) {
      refuseKeyValue(id);
    }
    return id;
  }
  const entries = fieldsOf(id, 'id');
  try {
    for (const [, value] of entries) checkKeyValue(value);
  } catch (refusal) {
    observeRefusedInput(entries);
    throw refusal;
  }
  return Object.fromEntries(entries) as EntityKey;
}

/**
 * Checks one member of a record key.
 *
 * @param value - The member's value
 * @throws {InvalidQueryError} When it is not a plain value
 */
export function checkKeyValue(value: unknown): void {
  if (value === undefined || isPlainValue(value)) return;
  refuseKeyValue(value);
}

function refuseKeyValue(value: unknown): never {
  throw new InvalidQueryError(
    `A record key takes plain values only: ${VALUE_RULE}; received ${describeValueKind(value)}.`,
  );
}

/** The most fields one write may name. */
const MAX_WRITE_FIELDS = 10_000;

/**
 * Refuses data of a write that is not an object of fields, or names too many.
 *
 * @param data - What the write received
 * @throws {InvalidQueryError} When it is text, a list, a buffer or no object, or
 *   names more than {@linkcode MAX_WRITE_FIELDS} fields
 */
export function checkWriteData(data: unknown): void {
  if (
    typeof data !== 'object' ||
    data === null ||
    Array.isArray(data) ||
    ArrayBuffer.isView(data) ||
    data instanceof ArrayBuffer
  ) {
    throw withHttpStatusHint(
      new InvalidQueryError('The data of a write must be an object of fields.'),
      { status: 400, title: 'Bad Request', detail: 'The write is not an object of fields.' },
    );
  }
  checkWriteFieldCount(data);
}

/** Refuses data of a write that names more than {@linkcode MAX_WRITE_FIELDS} fields. */
function checkWriteFieldCount(data: object): void {
  if (Object.keys(data).length > MAX_WRITE_FIELDS) {
    throw withHttpStatusHint(
      new InvalidQueryError(`A write names at most ${MAX_WRITE_FIELDS} fields.`),
      { status: 400, title: 'Bad Request', detail: 'The write names too many fields.' },
    );
  }
}

type WriteData = Partial<Record<string, unknown>>;

/** Checks a query a data source received; `smallest` is the method's least limit. */
function checkQuery(query: NormalizedQuery, smallest: 0 | 1): NormalizedQuery {
  // Read by name, so a query whose options are inherited keeps them.
  const { where, filter, orderBy, limit, offset, cursor, select, ...rest } = query;
  return {
    ...rest,
    where: checkWhere(where),
    ...(filter === undefined ? {} : { filter: checkFilter(filter) }),
    orderBy: checkOrderBy(orderBy),
    limit: checkLimit(limit, smallest),
    offset,
    ...(cursor === undefined ? {} : { cursor }),
    select: checkSelect(select),
  };
}

/**
 * Puts the check in front of a data source's reads and writes, so a caller that
 * holds the source itself — a custom repository, an exported factory — meets the
 * same rules as a repository. A limit of `0` is answered here with no rows,
 * without asking the database.
 *
 * @typeParam S - The data source's own type, so members an adapter adds are kept
 * @param source - The data source an adapter built
 * @returns The same object, with its calls checked
 */
export function checkedSource<S extends IDataSource>(source: S): S {
  const findAll = source.findAll.bind(source);
  const count = source.count.bind(source);
  const findPage = source.findPage?.bind(source);
  const create = source.create.bind(source);
  const update = source.update.bind(source);
  const updateWhere = source.updateWhere?.bind(source);
  return Object.assign(source, {
    async findAll(query) {
      const checked = checkQuery(query, 0);
      return checked.limit === 0 ? [] : await findAll(checked);
    },
    async count(where, filter) {
      const checked = checkWhere(where);
      return filter === undefined
        ? await count(checked)
        : await count(checked, checkFilter(filter));
    },
    async create(data) {
      checkWriteData(data);
      return await create(data);
    },
    async update(id, data) {
      checkWriteData(data);
      return await update(id, data);
    },
    ...(updateWhere === undefined
      ? {}
      : {
          async updateWhere(id: EntityKey, where: WritePrecondition, data: WriteData) {
            // Data that is no object is refused with the condition, by the source.
            if (typeof data === 'object' && data !== null) checkWriteFieldCount(data);
            return await updateWhere(id, where, data);
          },
        }),
    ...(findPage === undefined
      ? {}
      : { findPage: async (query: NormalizedQuery) => await findPage(checkQuery(query, 1)) }),
  } satisfies Partial<IDataSource>);
}

/**
 * The values one condition may hold through Drizzle on PostgreSQL and MySQL. A PostgreSQL
 * statement and a prepared MySQL statement take 65,535; the rest is left for the
 * limit, the offset, a cursor and the columns of a write.
 */
const MAX_VALUES = 65_000;

/** The refusal for a condition with too many values. */
export function tooManyValues(): InvalidQueryError {
  return new InvalidQueryError('The query holds more values than the adapter takes at once.');
}

/**
 * Refuses a condition with more values than the adapter sends.
 *
 * @param where - The checked equality map
 * @param filter - The checked filter
 * @param most - The values the two may hold together; by default what one
 *   PostgreSQL or MySQL statement takes
 * @throws {InvalidQueryError} When the two hold too many values
 */
export function checkValueCount(
  where: Record<string, unknown>,
  filter: FilterExpression | undefined,
  most: number = MAX_VALUES,
): void {
  const count = (node: FilterExpression): number => {
    if (node.type !== 'comparison')
      return node.filters.reduce((sum, child) => sum + count(child), 0);
    // A path inside a document is sent as a value of its own.
    const path = Array.isArray(node.field) && node.field.length > 1 ? 1 : 0;
    return path + (node.operator === 'in' ? node.value.length : 1);
  };
  const total = Object.keys(where).length + (filter === undefined ? 0 : count(filter));
  if (total > most) throw tooManyValues();
}
