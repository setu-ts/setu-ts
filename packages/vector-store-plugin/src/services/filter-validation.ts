/**
 * Validates a filter against a collection's declared fields and returns a
 * fresh frozen copy, so adapters translate only what was checked (a getter or
 * a later mutation of the caller's object cannot change it). Anything outside
 * the narrow filter type is refused with a {@linkcode VectorFilterError} that
 * names the clause — never dropped, which is how filters fail open.
 *
 * @module
 */
import { VectorFilterError, describeValueKind } from '@setu-ts/common';
import type { VectorFieldType, VectorFilter } from '@setu-ts/common';
import {
  MAX_FILTER_CLAUSES,
  MAX_FILTER_DEPTH,
  MAX_IN_VALUES,
  MAX_STRING_VALUE_BYTES,
  hasNul,
  isBoundedString,
  listKind,
  readList,
  shownName,
} from './limits.ts';

const RANGE_OPS: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte']);

/**
 * Validates and copies a filter.
 *
 * @param filter - The caller's filter (treated as untrusted)
 * @param fields - The collection's declared filterable fields
 * @param stored - The collection's declared stored fields
 * @returns A frozen, validated copy
 * @throws {VectorFilterError} On any clause outside the filter type
 */
export function validateFilter(
  filter: unknown,
  fields: ReadonlyMap<string, VectorFieldType>,
  stored: ReadonlyMap<string, VectorFieldType>,
): VectorFilter {
  return validateNode(filter, fields, stored, 1, { clauses: 0 });
}

/** The clauses counted so far. */
interface FilterCounter {
  clauses: number;
}

function tooManyClauses(): VectorFilterError {
  return new VectorFilterError(`filter has more than ${MAX_FILTER_CLAUSES} clauses`);
}

function validateNode(
  node: unknown,
  fields: ReadonlyMap<string, VectorFieldType>,
  stored: ReadonlyMap<string, VectorFieldType>,
  depth: number,
  counter: FilterCounter,
): VectorFilter {
  counter.clauses += 1;
  if (counter.clauses > MAX_FILTER_CLAUSES) {
    throw tooManyClauses();
  }
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    throw new VectorFilterError(
      `a filter clause must be an object; received ${describeValueKind(node)}`,
    );
  }
  const record = node as Record<string, unknown>;
  if (Object.hasOwn(record, 'and')) {
    if (Object.keys(record).length !== 1) {
      throw new VectorFilterError("an 'and' clause must have no other keys");
    }
    if (depth > MAX_FILTER_DEPTH) {
      throw new VectorFilterError(`filter nests deeper than ${MAX_FILTER_DEPTH}`);
    }
    const children = record['and'];
    const clauses = readList(children, MAX_FILTER_CLAUSES);
    if (clauses === undefined && Array.isArray(children)) throw tooManyClauses();
    if (clauses === undefined || clauses.length === 0) {
      throw new VectorFilterError(
        `an 'and' clause must hold at least one clause; received ${listKind(children)}`,
      );
    }
    return Object.freeze({
      and: Object.freeze(
        clauses.map((child) => validateNode(child, fields, stored, depth + 1, counter)),
      ),
    });
  }
  return validateComparison(record, fields, stored);
}

function validateComparison(
  record: Record<string, unknown>,
  fields: ReadonlyMap<string, VectorFieldType>,
  stored: ReadonlyMap<string, VectorFieldType>,
): VectorFilter {
  const keys = Object.keys(record);
  if (
    keys.length !== 3 ||
    !Object.hasOwn(record, 'field') ||
    !Object.hasOwn(record, 'op') ||
    !Object.hasOwn(record, 'value')
  ) {
    const kind = describeValueKind(record);
    throw new VectorFilterError(
      "a comparison must have exactly 'field', 'op' and 'value'" +
        (kind === 'an object' ? '' : `; received ${kind}`),
    );
  }
  const { field, op, value } = record;
  if (typeof field !== 'string' || !fields.has(field)) {
    if (typeof field === 'string' && stored.has(field)) {
      throw new VectorFilterError(
        `filter field '${shownName(field)}' is declared 'stored', which a filter cannot use; declare it in 'filterable'`,
      );
    }
    throw new VectorFilterError(
      `filter field '${shownName(field)}' is not declared filterable for this collection`,
    );
  }
  const type = fields.get(field)!;
  if (op === 'eq') {
    assertValue(field, op, value, type);
    return Object.freeze({ field, op, value: value as string | number | boolean });
  }
  if (op === 'in') {
    if (type === 'boolean') {
      throw new VectorFilterError(`filter field '${field}' is boolean; use 'eq', not 'in'`);
    }
    // Copied once and the copy validated, so what is checked is what is returned.
    const values = readList(value, MAX_IN_VALUES);
    if (values === undefined || values.length === 0) {
      throw new VectorFilterError(
        `filter field '${field}' 'in' takes 1 to ${MAX_IN_VALUES} values; received ${listKind(value)}`,
      );
    }
    // An index, not the entry itself: a refused entry may be `undefined`.
    const atFault = values.findIndex((entry) => !valueOfType(entry, type));
    if (atFault !== -1) {
      assertValue(field, op, values[atFault], type);
    }
    return Object.freeze({
      field,
      op,
      value: Object.freeze(values as (string | number)[]),
    });
  }
  if (typeof op === 'string' && RANGE_OPS.has(op)) {
    if (type !== 'number') {
      throw new VectorFilterError(
        `filter field '${field}' is ${type}; '${op}' needs a number field`,
      );
    }
    assertValue(field, op, value, type);
    return Object.freeze({ field, op: op as 'gt' | 'gte' | 'lt' | 'lte', value: value as number });
  }
  throw new VectorFilterError(
    `filter field '${field}' uses unsupported operator '${shownName(op)}'`,
  );
}

/** Whether one filter value matches the field's declared type. */
function valueOfType(value: unknown, type: VectorFieldType): boolean {
  return type === 'string'
    ? isBoundedString(value, MAX_STRING_VALUE_BYTES) && !hasNul(value)
    : type === 'number'
      ? typeof value === 'number' && Number.isFinite(value)
      : typeof value === 'boolean';
}

function assertValue(field: string, op: string, value: unknown, type: VectorFieldType): void {
  if (type === 'string' && hasNul(value)) {
    throw new VectorFilterError(
      `filter field '${field}' '${op}' must not contain the character U+0000`,
    );
  }
  if (valueOfType(value, type)) return;
  throw new VectorFilterError(
    type === 'string'
      ? `filter field '${field}' '${op}' needs a non-empty string of at most ${MAX_STRING_VALUE_BYTES} UTF-8 bytes; received ${describeValueKind(value)}`
      : `filter field '${field}' '${op}' needs a ${type === 'number' ? 'finite number' : 'boolean'}; received ${describeValueKind(value)}`,
  );
}
