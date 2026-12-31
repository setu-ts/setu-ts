/**
 * Pure SQL construction for the D1 backend.
 *
 * Every function here is a total function from a normalized query to
 * `{ sql, params }` — no binding, no I/O, no state — which is what lets the
 * generated text be asserted verbatim in tests rather than inferred from how
 * a fake reacted to it.
 *
 * Two invariants hold across every builder:
 *
 * 1. **Values are always bound**, never interpolated. D1 uses positional
 *    `?N` placeholders.
 * 2. **Identifiers are never bound**, because SQL does not allow it — so each
 *    one is validated against a strict allowlist and then double-quoted. Table
 *    names, `where` keys, `orderBy` keys and `select` entries all reach this
 *    module from application code and, for a query built out of a request,
 *    potentially from user input.
 *
 * @module
 */

import type {
  EntityKey,
  FilterExpression,
  KeysetClause,
  NormalizedQuery,
  WritePrecondition,
} from '@setu-ts/common';
import {
  InvalidCursorError,
  InvalidFieldValueError,
  UnknownPayloadFieldError,
  withHttpStatusHint,
} from '@setu-ts/common';
import { CloudflareUnsupportedError } from '../errors.ts';

/**
 * D1 binds at most this many parameters per query.
 *
 * A documented hard platform limit. Exceeding it fails inside D1 with an
 * error that points at the SQL rather than at the caller's query, so every
 * builder checks it and names the real cause instead.
 *
 * @see https://developers.cloudflare.com/d1/platform/limits/
 */
export const D1_MAX_BOUND_PARAMS = 100;

/** The SQL of each portable filter operator that orders a column against one value. */
const ORDERED_OPERATORS: ReadonlyMap<unknown, string> = new Map([
  ['gt', '>'],
  ['gte', '>='],
  ['lt', '<'],
  ['lte', '<='],
]);

/** The fixed, caller-safe `detail` of a read whose options no adapter accepts. */
const D1_QUERY_REFUSED_DETAIL = 'The query options are not valid.';

/**
 * Refuses a read option with a `400`. A repository has checked its options
 * already; this answers a caller that holds the data source itself.
 *
 * @param rule - The option and the rule it broke, without any value
 * @returns The branded refusal, for the caller to throw
 */
function queryRefusal(rule: string): CloudflareUnsupportedError {
  return d1CallerRefusal(new CloudflareUnsupportedError(`D1: ${rule}`), D1_QUERY_REFUSED_DETAIL);
}

/**
 * Checks a row limit, where `-1` means no limit.
 *
 * @param limit - The limit the query carries
 * @param smallest - The smallest limit the method takes: `0` for a list, `1` for a page
 * @throws {CloudflareUnsupportedError} When it is not `-1` or a whole number from `smallest` up
 * @internal
 */
export function assertD1Limit(limit: number, smallest: 0 | 1): void {
  if (limit === -1 || (Number.isSafeInteger(limit) && limit >= smallest)) return;
  throw queryRefusal(`'limit' must be a whole number of ${smallest} or more, or -1 for no limit.`);
}

/**
 * The fixed, caller-safe `detail` of a write the CALLER shaped wrong, served
 * with its `400`. Each sentence names no table, no value and no platform
 * limit: what the caller can act on, not what the developer reads in the log.
 *
 * @internal
 */
export const D1_WRITE_REFUSED_DETAILS = {
  empty: 'The write has no fields.',
  tooManyFields: 'The write has too many fields.',
  missingKey: 'The write has no value for its key.',
  notFields: 'The write is not an object of fields.',
} as const;

/**
 * Brands a refusal of a write the caller shaped wrong with the `400` its
 * caller receives. The error's class and message are kept for the log; only
 * the served answer changes from a masked `500` to the fixed `detail`, the way
 * the PostgreSQL adapter answers the same three mistakes.
 *
 * @param error - The refusal the builder or data source throws
 * @param detail - The caller-safe sentence to serve
 * @returns The same error, branded
 * @internal
 */
export function d1CallerRefusal<T extends Error>(error: T, detail: string): T {
  return withHttpStatusHint(error, { status: 400, title: 'Bad Request', detail });
}

/**
 * A table or column name as SQLite compares it: ASCII case is ignored.
 *
 * @param name - The name
 * @returns The name with `A`–`Z` lowercased
 * @internal
 */
export function foldName(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * Refuses a write that names one column twice, or a key column in another
 * spelling than the mapping: SQLite ignores the case of a column name.
 *
 * @param target - The table and primary key the write addresses
 * @param data - The fields of the write
 * @throws {UnknownPayloadFieldError} For a key column in the other spelling, or
 *   the second name of one column (400)
 * @internal
 */
export function assertD1WriteNames(
  target: D1Target,
  data: Readonly<Record<string, unknown>>,
): void {
  const spellings = new Map(target.primaryKey.map((column) => [foldName(column), column]));
  for (const name of Object.keys(data)) {
    const key = foldName(name);
    if ((spellings.get(key) ?? name) !== name) {
      throw new UnknownPayloadFieldError(target.entity, name);
    }
    spellings.set(key, name);
  }
}

/**
 * The row an update leaves, with each column under the name the row has.
 *
 * @param current - The row before the update
 * @param data - The fields of the update
 * @returns A new row
 * @internal
 */
export function updatedRow(
  current: Readonly<Record<string, unknown>>,
  data: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const columns = new Map(Object.keys(current).map((column) => [foldName(column), column]));
  const written = Object.entries(data).map(
    ([name, value]) => [columns.get(foldName(name)) ?? name, value] as const,
  );
  return { ...current, ...Object.fromEntries(written) };
}

/**
 * The fields of a write with its `undefined` fields left out: a field set to
 * `undefined` is not written, the way an absent field is not.
 *
 * @param data - The fields of the write
 * @returns A fresh copy without its `undefined` fields
 * @internal
 * @since 0.15.0
 */
export function dropD1UndefinedFields(
  data: Partial<Record<string, unknown>>,
): Partial<Record<string, unknown>> {
  const entries = Object.entries(data);
  // The copy is built from the snapshot `entries` took, never by spreading
  // `data` again: a field may be a getter that must be read exactly once.
  return entries.some(([, value]) => value === undefined)
    ? Object.fromEntries(entries.filter(([, value]) => value !== undefined))
    : Object.fromEntries(entries);
}

/**
 * Refuses data of a write that is not an object of fields, or whose names
 * {@linkcode assertD1WriteNames} refuses, and leaves its `undefined` fields
 * out.
 *
 * @param target - The table and primary key the write addresses
 * @param data - What `create` or `update` received
 * @returns The write with its `undefined` fields left out, as a fresh object
 * @throws {CloudflareUnsupportedError} When it is text, a list, a buffer or no object (400)
 * @throws {UnknownPayloadFieldError} When a name is refused (400)
 * @internal
 */
export function assertD1WriteData(
  target: D1Target,
  data: unknown,
): Partial<Record<string, unknown>> {
  if (
    typeof data !== 'object' ||
    data === null ||
    Array.isArray(data) ||
    ArrayBuffer.isView(data) ||
    data instanceof ArrayBuffer
  ) {
    throw d1CallerRefusal(
      new CloudflareUnsupportedError('D1: the data of a write must be an object of fields.'),
      D1_WRITE_REFUSED_DETAILS.notFields,
    );
  }
  const fields = dropD1UndefinedFields(data as Record<string, unknown>);
  assertD1WriteNames(target, fields);
  return fields;
}

/**
 * The values a D1 statement can bind: text, numbers, booleans, null, byte
 * buffers, and the array of byte values a `BLOB` column is read back as.
 */
function isD1StorableValue(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (Array.isArray(value) &&
      value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255))
  );
}

/**
 * Refuse write values D1 cannot store, before any statement is built or sent.
 * A conditional write's precondition is not checked here: it accepts only
 * text and numbers already.
 *
 * @param target - The table and primary key the write addresses
 * @param data - The write's fields, with its `undefined` fields left out
 * @throws {InvalidFieldValueError} Naming the entity, without any value (400)
 * @internal
 * @since 0.15.0
 */
export function assertD1WriteValues(
  target: D1Target,
  data: Readonly<Record<string, unknown>>,
): void {
  for (const value of Object.values(data)) {
    if (!isD1StorableValue(value)) throw new InvalidFieldValueError(target.entity);
  }
}

/** The read refusal for a value no statement can store, without showing it. */
function unstoreableQueryValue(): CloudflareUnsupportedError {
  return queryRefusal(
    "'where' and 'filter' values must each be text, a number, a boolean, null or a byte buffer.",
  );
}

/**
 * Refuse `where` and `filter` values D1 cannot store, before any statement is
 * built or sent.
 *
 * @param where - The equality conditions
 * @param filter - The optional portable filter
 * @throws {CloudflareUnsupportedError} Branded with the read's `400` detail
 * @internal
 * @since 0.15.0
 */
export function assertD1QueryValues(
  where: Record<string, unknown>,
  filter?: FilterExpression,
): void {
  for (const value of Object.values(where)) {
    if (!isD1StorableValue(value)) throw unstoreableQueryValue();
  }
  const open = filter === undefined ? [] : [filter];
  for (let node = open.pop(); node !== undefined; node = open.pop()) {
    if (node.type !== 'comparison') {
      // A node the builder refuses later may carry no group at all.
      if (Array.isArray(node.filters)) open.push(...node.filters);
      continue;
    }
    if (node.operator === 'in') {
      for (const item of node.value) {
        if (!isD1StorableValue(item)) throw unstoreableQueryValue();
      }
      continue;
    }
    if (!isD1StorableValue(node.value)) throw unstoreableQueryValue();
  }
}

/** A statement plus the values to bind into it, in positional order. */
export interface D1Statement {
  /** The SQL text, using `?1`-style positional placeholders. */
  readonly sql: string;
  /** The values to bind, in placeholder order. */
  readonly params: readonly unknown[];
}

/** What a builder needs to know about the entity it is addressing. */
export interface D1Target {
  /** The repository entity name, independent of its physical table. */
  readonly entity: string;
  /** The physical table name. */
  readonly table: string;
  /** The primary-key column(s), in declaration order. A scalar entity uses `['id']`. */
  readonly primaryKey: readonly string[];
}

/** SQLite identifiers this module will emit. Anything else is rejected. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Validate and quote a SQL identifier.
 *
 * @param value - The raw identifier
 * @param position - Where it came from, for the error message
 * @param payloadEntity - The entity, when the caller named the column
 * @returns The double-quoted identifier
 * @throws {CloudflareUnsupportedError} When the identifier is not a bare
 * `[A-Za-z_][A-Za-z0-9_]*` name
 * @throws {UnknownPayloadFieldError} Instead, when `payloadEntity` is given
 */
export function quoteIdentifier(value: string, position: string, payloadEntity?: string): string {
  if (!IDENTIFIER.test(value)) {
    if (payloadEntity !== undefined) throw new UnknownPayloadFieldError(payloadEntity, value);
    throw new CloudflareUnsupportedError(
      `D1: ${position} '${value}' is not a valid SQL identifier. ` +
        'Only letters, digits and underscores are accepted, and the first ' +
        'character may not be a digit.',
    );
  }
  return `"${value}"`;
}

/**
 * Quote a column as `"table"."column"`, which SQLite always reads as a column.
 * `SET` and the columns of an `INSERT` take only the bare name.
 *
 * @throws {UnknownPayloadFieldError} For a name no column can have, but a key column
 */
function qualifiedColumn(target: D1Target, column: string, position: string): string {
  // A key column comes from the configuration, any other from the caller.
  const named = target.primaryKey.includes(column) ? undefined : target.entity;
  const name = quoteIdentifier(column, position, named);
  return `${quoteIdentifier(target.table, 'table name')}.${name}`;
}

/**
 * Reject a statement that would exceed D1's bound-parameter limit.
 *
 * For a write the caller shaped — an insert, an update or a conditional write
 * — the refusal is branded with a `400` and a fixed caller-safe `detail`: the
 * caller's own write is the fault, so it is answered the way the PostgreSQL
 * adapter answers it, not as a masked `500`. A read that is too wide (a
 * `select`, a `count`, a key predicate) keeps the unbranded refusal.
 *
 * @param params - The parameters the statement would bind
 * @param kind - The statement kind, for the error message
 * @param callerWrite - Whether this is a write the caller shaped
 * @throws {CloudflareUnsupportedError} When there are more than
 * {@linkcode D1_MAX_BOUND_PARAMS}; branded with a `400` status hint when
 * `callerWrite` is true
 */
function assertParamBudget(params: readonly unknown[], kind: string, callerWrite = false): void {
  if (params.length > D1_MAX_BOUND_PARAMS) {
    const refusal = new CloudflareUnsupportedError(
      `D1: this ${kind} would bind ${params.length} parameters, but D1 allows ` +
        `at most ${D1_MAX_BOUND_PARAMS} per query. Narrow the query or split the write.`,
    );
    throw callerWrite ? d1CallerRefusal(refusal, D1_WRITE_REFUSED_DETAILS.tooManyFields) : refusal;
  }
}

/**
 * Build the `WHERE` fragment for equality and portable expression filters.
 *
 * `null` is compared with `IS NULL` rather than `= ?`, because SQL equality
 * against `NULL` is never true — a `where: { deletedAt: null }` filter would
 * silently match nothing otherwise.
 *
 * @param target - The table the columns belong to
 * @param where - The equality conditions
 * @param filter - Optional portable filter expression
 * @param params - The parameter accumulator, appended to in place
 * @returns The fragment including its leading space, or an empty string
 */
function buildWhere(
  target: D1Target,
  where: Record<string, unknown>,
  filter: FilterExpression | undefined,
  params: unknown[],
  keyset?: readonly (readonly KeysetClause[])[],
): string {
  const entries = Object.entries(where);
  const clauses = entries.map(([column, value]) => {
    const quoted = qualifiedColumn(target, column, 'filter column');
    if (value === null) return `${quoted} IS NULL`;
    params.push(value);
    return `${quoted} = ?${params.length}`;
  });
  if (filter !== undefined) {
    clauses.push(buildFilter(target, filter, params));
  }
  if (keyset !== undefined) clauses.push(buildKeyset(target, keyset, params));
  if (clauses.length === 0) return '';
  return ` WHERE ${clauses.join(' AND ')}`;
}

/** Compile an internal keyset independently of the portable filter. */
function buildKeyset(
  target: D1Target,
  legs: readonly (readonly KeysetClause[])[],
  params: unknown[],
): string {
  if (legs.length === 0) return '0 = 1';
  return `(${legs
    .map(
      (leg) =>
        `(${leg
          .map((clause) => {
            const field = qualifiedColumn(target, clause.field, 'cursor column');
            switch (clause.op) {
              case 'is-null':
                return `${field} IS NULL`;
              case 'not-null':
                return `${field} IS NOT NULL`;
              case 'is-missing':
                throw new InvalidCursorError('SQLite has no missing column values.');
              default: {
                params.push(clause.value);
                const operator = clause.op === 'eq' ? '=' : ORDERED_OPERATORS.get(clause.op);
                return `${field} ${operator} ?${params.length}`;
              }
            }
          })
          .join(' AND ')})`,
    )
    .join(' OR ')})`;
}

/** Translate the portable filter AST to a parenthesized SQLite predicate. */
function buildFilter(target: D1Target, filter: FilterExpression, params: unknown[]): string {
  if (filter.type === 'and' || filter.type === 'or') {
    if (filter.filters.length === 0) return filter.type === 'and' ? '1 = 1' : '0 = 1';
    const joiner = filter.type === 'and' ? ' AND ' : ' OR ';
    return `(${filter.filters.map((item) => buildFilter(target, item, params)).join(joiner)})`;
  }

  if (filter.type !== 'comparison') {
    throw queryRefusal("a 'filter' node's type must be 'comparison', 'and' or 'or'.");
  }

  // D1 refuses nested paths and Date values in ordered arms — SQLite has no
  // portable path form and no date type.
  if (Array.isArray(filter.field)) {
    throw new CloudflareUnsupportedError(
      `D1: nested field paths are not supported (adapter 'd1'); ` +
        'use a scalar string field name instead.',
    );
  }
  if (
    filter.value instanceof Date &&
    (filter.operator === 'gt' ||
      filter.operator === 'gte' ||
      filter.operator === 'lt' ||
      filter.operator === 'lte')
  ) {
    throw new CloudflareUnsupportedError(
      `D1: Date values in ordered comparisons are not supported (adapter 'd1'); ` +
        'SQLite has no date type — store dates as ISO strings or epoch integers instead.',
    );
  }

  const column = qualifiedColumn(target, filter.field as string, 'filter column');
  if (filter.operator === 'eq') {
    if (filter.value === null) return `${column} IS NULL`;
    params.push(filter.value);
    return `${column} = ?${params.length}`;
  }
  if (filter.operator === 'contains') {
    params.push(filter.value);
    return `instr(${column}, ?${params.length}) > 0`;
  }
  if (filter.operator === 'in') {
    if (filter.value.length === 0) return '0 = 1';
    const nonNullValues = filter.value.filter((value) => value !== null);
    const placeholders = nonNullValues.map((value) => {
      params.push(value);
      return `?${params.length}`;
    });
    if (!filter.value.includes(null)) {
      return `${column} IN (${placeholders.join(', ')})`;
    }
    if (placeholders.length === 0) return `${column} IS NULL`;
    return `(${column} IS NULL OR ${column} IN (${placeholders.join(', ')}))`;
  }

  const operator = ORDERED_OPERATORS.get(filter.operator);
  if (operator === undefined) {
    throw queryRefusal("a 'filter' operator must be one of eq, contains, gt, gte, lt, lte and in.");
  }
  params.push(filter.value);
  return `${column} ${operator} ?${params.length}`;
}

/**
 * Refuse a sort direction other than `'asc'` and `'desc'`. A page calls it
 * before it resolves the sort, so a list and a page answer the same `400`.
 *
 * @param orderBy - Field-to-direction map
 * @throws {CloudflareUnsupportedError} On another direction
 */
export function assertD1Directions(orderBy: Readonly<Record<string, unknown>>): void {
  for (const direction of Object.values(orderBy)) {
    if (direction !== 'asc' && direction !== 'desc') {
      throw queryRefusal("an 'orderBy' direction must be 'asc' or 'desc'.");
    }
  }
}

/**
 * Build the `ORDER BY` fragment.
 *
 * @param target - The table the columns belong to
 * @param orderBy - Field-to-direction map
 * @returns The fragment including its leading space, or an empty string
 */
function buildOrderBy(target: D1Target, orderBy: Record<string, string>): string {
  const entries = Object.entries(orderBy);
  if (entries.length === 0) return '';
  assertD1Directions(orderBy);

  const clauses = entries.map(
    ([column, direction]) =>
      `${qualifiedColumn(target, column, 'order column')} ${direction === 'desc' ? 'DESC' : 'ASC'}`,
  );
  return ` ORDER BY ${clauses.join(', ')}`;
}

/**
 * Build a `SELECT` for a normalized query.
 *
 * `offset` without `limit` needs `LIMIT -1` — SQLite rejects a bare `OFFSET`,
 * and `-1` is its idiom for "unbounded".
 *
 * @param target - The table being queried
 * @param query - The normalized query
 * @param keyset - Optional internal continuation predicate
 * @returns The statement and its parameters
 * @throws {CloudflareUnsupportedError} On an invalid table or key column, or a parameter overflow
 * @throws {UnknownPayloadFieldError} For a name of the caller no column can have
 */
export function buildSelect(
  target: D1Target,
  query: NormalizedQuery,
  keyset?: readonly (readonly KeysetClause[])[],
): D1Statement {
  assertD1Limit(query.limit, 0);
  const params: unknown[] = [];
  const columns =
    query.select.length === 0
      ? '*'
      : query.select.map((c) => qualifiedColumn(target, c, 'selected column')).join(', ');

  let sql = `SELECT ${columns} FROM ${quoteIdentifier(target.table, 'table name')}`;
  sql += buildWhere(target, query.where, query.filter, params, keyset);
  sql += buildOrderBy(target, query.orderBy);

  if (query.limit >= 0) {
    params.push(query.limit);
    sql += ` LIMIT ?${params.length}`;
  } else if (query.offset > 0) {
    sql += ' LIMIT -1';
  }
  if (query.offset > 0) {
    params.push(query.offset);
    sql += ` OFFSET ?${params.length}`;
  }

  assertParamBudget(params, 'select');
  return { sql, params };
}

/**
 * Build a multi-column key predicate in column order.
 *
 * A scalar key (one-column target) becomes a single `= ?N` clause. A composite
 * key produces one equality per column, binding values in declaration order.
 *
 * @param target - The entity the statement targets
 * @param id - The primary-key value
 * @param params - The parameter accumulator, appended to in place
 * @returns The predicate fragment including its leading space; the caller
 *   checks the parameter budget, under its own statement kind
 * @throws {CloudflareUnsupportedError} On an invalid table or key column, or a key missing a column
 */
function buildCompositeKeyPredicate(target: D1Target, id: EntityKey, params: unknown[]): string {
  const parts: string[] = [];
  let nextIndex = params.length;
  for (const column of target.primaryKey) {
    if (typeof id === 'object') {
      const value = id[column];
      if (value === undefined) {
        throw new CloudflareUnsupportedError(
          `D1: primary key is missing required column '${column}'. ` +
            'Supply a composite record with every key column present.',
        );
      }
      nextIndex += 1;
      parts.push(`${qualifiedColumn(target, column, 'primary key')} = ?${nextIndex}`);
      params.push(value);
    } else {
      nextIndex += 1;
      parts.push(`${qualifiedColumn(target, column, 'primary key')} = ?${nextIndex}`);
      params.push(id);
    }
  }
  return ` WHERE ${parts.join(' AND ')}`;
}

/**
 * Build a `SELECT` for a single row by primary key.
 *
 * @param target - The table being queried
 * @param id - The primary-key value
 * @returns The statement and its parameters
 * @throws {CloudflareUnsupportedError} On an invalid table or key column, a parameter
 *   overflow or a key missing a column
 */
export function buildSelectById(target: D1Target, id: EntityKey): D1Statement {
  const params: unknown[] = [];
  const sql =
    `SELECT * FROM ${quoteIdentifier(target.table, 'table name')}` +
    buildCompositeKeyPredicate(target, id, params) +
    ' LIMIT 1';
  assertParamBudget(params, 'key predicate');
  return { sql, params };
}

/**
 * Build an `INSERT … RETURNING *`.
 *
 * `RETURNING *` is what makes the persisted row — generated columns included —
 * available to the caller in one round trip.
 *
 * @param target - The table being written
 * @param data - Column values to insert
 * @returns The statement and its parameters
 * @throws {CloudflareUnsupportedError} On an invalid table or key column, a parameter
 *   overflow, or an empty row; the overflow and the empty row are branded with
 *   a `400` status hint and a caller-safe `detail`
 * @throws {UnknownPayloadFieldError} For a name of the caller no column can have
 */
export function buildInsert(target: D1Target, data: Partial<Record<string, unknown>>): D1Statement {
  const entries = Object.entries(data);
  if (entries.length === 0) {
    throw d1CallerRefusal(
      new CloudflareUnsupportedError(
        `D1: cannot insert an empty row into '${target.table}' — supply at least one column.`,
      ),
      D1_WRITE_REFUSED_DETAILS.empty,
    );
  }

  const columns = entries
    .map(([c]) => quoteIdentifier(c, 'insert column', target.entity))
    .join(', ');
  const placeholders = entries.map((_, i) => `?${i + 1}`).join(', ');
  const params = entries.map(([, v]) => v);

  assertParamBudget(params, 'insert', true);
  return {
    sql:
      `INSERT INTO ${quoteIdentifier(target.table, 'table name')} (${columns}) ` +
      `VALUES (${placeholders}) RETURNING *`,
    params,
  };
}

/**
 * Build an `UPDATE … RETURNING *`.
 *
 * The returned rows double as the existence check: an empty result means no
 * row carried that primary key.
 *
 * @param target - The table being written
 * @param id - The primary-key value
 * @param data - Columns to merge into the row
 * @returns The statement and its parameters
 * @throws {CloudflareUnsupportedError} On an invalid table or key column, a parameter
 * overflow, an empty patch, or a key missing a column; the overflow and the
 * empty patch are branded with a `400` status hint and a caller-safe `detail`
 * @throws {UnknownPayloadFieldError} For a name of the caller no column can have
 */
export function buildUpdate(
  target: D1Target,
  id: EntityKey,
  data: Partial<Record<string, unknown>>,
): D1Statement {
  const entries = Object.entries(data);
  if (entries.length === 0) {
    throw d1CallerRefusal(
      new CloudflareUnsupportedError(
        `D1: cannot update '${target.table}' with an empty patch — supply at least one column.`,
      ),
      D1_WRITE_REFUSED_DETAILS.empty,
    );
  }

  const params: unknown[] = [];
  const assignments = entries
    .map(([column, value]) => {
      params.push(value);
      return `${quoteIdentifier(column, 'update column', target.entity)} = ?${params.length}`;
    })
    .join(', ');

  const keyPred = buildCompositeKeyPredicate(target, id, params);
  const sql =
    `UPDATE ${quoteIdentifier(target.table, 'table name')} SET ${assignments}` +
    `${keyPred} RETURNING *`;

  assertParamBudget(params, 'update', true);
  return { sql, params };
}

/**
 * Build a `DELETE … RETURNING <pk>`.
 *
 * `RETURNING` the key is how the committed `Promise<boolean>` is honored
 * without a `meta.changes` field: an empty result means nothing matched.
 *
 * @param target - The table being written
 * @param id - The primary-key value
 * @returns The statement and its parameters
 * @throws {CloudflareUnsupportedError} On an invalid table or key column, a parameter
 *   overflow or a key missing a column
 */
export function buildDelete(target: D1Target, id: EntityKey): D1Statement {
  const params: unknown[] = [];
  const keyPred = buildCompositeKeyPredicate(target, id, params);
  const returningCols = target.primaryKey
    .map((c) => qualifiedColumn(target, c, 'primary key'))
    .join(', ');
  const sql =
    `DELETE FROM ${quoteIdentifier(target.table, 'table name')}` +
    `${keyPred} RETURNING ${returningCols}`;
  assertParamBudget(params, 'key predicate');
  return { sql, params };
}

/** One equality per precondition field, appending each bound value to `params`. */
function preconditionPredicate(
  target: D1Target,
  where: WritePrecondition,
  params: unknown[],
  collation: '' | ' COLLATE BINARY' = '',
): string {
  return Object.entries(where)
    .map(([field, value]) => {
      params.push(value);
      return `${qualifiedColumn(target, field, 'write precondition column')} = ?${params.length}${collation}`;
    })
    .join(' AND ');
}

/** Conjoins a validated predicate without replacing any key condition. */
function withPrecondition(
  target: D1Target,
  statement: D1Statement,
  where: WritePrecondition,
): D1Statement {
  const params = [...statement.params];
  const predicate = preconditionPredicate(target, where, params);
  assertParamBudget(params, 'conditional write', true);
  return { sql: statement.sql.replace(' RETURNING ', ` AND ${predicate} RETURNING `), params };
}

/**
 * Builds one UPDATE with the key AND every equality precondition.
 * @internal
 * @since 0.9.0
 */
export function buildUpdateWhere(
  target: D1Target,
  id: EntityKey,
  where: WritePrecondition,
  data: Partial<Record<string, unknown>>,
): D1Statement {
  return withPrecondition(target, buildUpdate(target, id, data), where);
}

/**
 * Builds one DELETE with the key AND every equality precondition.
 * @internal
 * @since 0.9.0
 */
export function buildDeleteWhere(
  target: D1Target,
  id: EntityKey,
  where: WritePrecondition,
): D1Statement {
  return withPrecondition(target, buildDelete(target, id), where);
}

/**
 * Builds the SELECT of the row that carries the key AND every precondition
 * value, compared by the database as the conditional write compares them.
 * @internal
 * @since 0.15.0
 */
export function buildSelectWhere(
  target: D1Target,
  id: EntityKey,
  where: WritePrecondition,
): D1Statement {
  const params: unknown[] = [];
  const key = buildCompositeKeyPredicate(target, id, params);
  const predicate = preconditionPredicate(target, where, params);
  assertParamBudget(params, 'conditional write', true);
  return {
    sql: `SELECT * FROM ${quoteIdentifier(target.table, 'table name')}${key} AND ${predicate} LIMIT 1`,
    params,
  };
}

/**
 * The JSON path a failed condition check uses. A JSON path starts with `$`, so
 * SQLite always refuses this one and quotes it in the error. That text is how
 * a commit tells a failed check from an application's own SQL error: D1 errors
 * carry no code.
 * @internal
 * @since 0.15.0
 */
export const D1_CHECK_PATH = 'setu:write-condition';

/** The expression that fails the statement, and with it the whole `batch()`. */
const FAIL = `json_extract('{}', '${D1_CHECK_PATH}')`;

/**
 * Builds the check that opens a transaction's `batch()`: it fails unless a
 * stored row carries the key AND exactly the values in `stored`. A write that
 * matches no row is not an error to SQLite, so the write alone cannot roll the
 * batch back.
 *
 * @param target - The table the conditional write addresses
 * @param id - The primary-key value
 * @param stored - The condition's columns, with the values the call read
 * @returns The statement and its parameters
 * @internal
 * @since 0.15.0
 */
export function buildStoredRowCheck(
  target: D1Target,
  id: EntityKey,
  stored: WritePrecondition,
): D1Statement {
  const params: unknown[] = [];
  const key = buildCompositeKeyPredicate(target, id, params);
  const predicate = preconditionPredicate(target, stored, params, ' COLLATE BINARY');
  assertParamBudget(params, 'conditional write', true);
  return {
    sql:
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM ${quoteIdentifier(target.table, 'table name')}` +
      `${key} AND ${predicate}) THEN 1 ELSE ${FAIL} END`,
    params,
  };
}

/**
 * Builds the check that goes right before a conditional write when the same
 * batch holds an earlier write: it fails when the row exists and no longer
 * matches, because that earlier write or a trigger changed it. A row that is
 * gone passes, as after a foreign key's `ON DELETE CASCADE`.
 *
 * @param target - The table the conditional write addresses
 * @param id - The primary-key value
 * @param where - The write's own precondition
 * @returns The statement and its parameters
 * @internal
 * @since 0.15.0
 */
export function buildOwnWriteCheck(
  target: D1Target,
  id: EntityKey,
  where: WritePrecondition,
): D1Statement {
  const params: unknown[] = [];
  const key = buildCompositeKeyPredicate(target, id, params);
  const predicate = preconditionPredicate(target, where, params);
  assertParamBudget(params, 'conditional write', true);
  return {
    sql:
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM ${quoteIdentifier(target.table, 'table name')}` +
      `${key} AND (${predicate}) IS NOT TRUE) THEN ${FAIL} ELSE 1 END`,
    params,
  };
}

/** The column alias the count query projects into. */
export const D1_COUNT_ALIAS = 'count';

/**
 * Build a `SELECT COUNT(*)`.
 *
 * @param target - The table being counted
 * @param where - Equality filter; empty counts every row
 * @returns The statement and its parameters
 * @throws {CloudflareUnsupportedError} On an invalid table or key column, or a parameter overflow
 * @throws {UnknownPayloadFieldError} For a name of the caller no column can have
 */
export function buildCount(
  target: D1Target,
  where: Record<string, unknown>,
  filter?: FilterExpression,
): D1Statement {
  const params: unknown[] = [];
  let sql =
    `SELECT COUNT(*) AS "${D1_COUNT_ALIAS}" FROM ` +
    `${quoteIdentifier(target.table, 'table name')}`;
  sql += buildWhere(target, where, filter, params);

  assertParamBudget(params, 'count');
  return { sql, params };
}
