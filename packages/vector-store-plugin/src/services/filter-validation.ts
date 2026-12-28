/**
 * Validates a filter against a collection's declared fields and returns a
 * fresh frozen copy, so adapters translate only what was checked (a getter or
 * a later mutation of the caller's object cannot change it). Anything outside
 * the narrow filter type is refused with a {@linkcode VectorFilterError} that
 * names the clause — never dropped, which is how filters fail open.
 *
 * @module
 */
import { VectorFilterError, describeValueKind, observeRefusedInput } from '@setu-ts/common';
import type { VectorFieldType, VectorFilter } from '@setu-ts/common';
import {
  MAX_FILTER_CLAUSES,
  MAX_FILTER_DEPTH,
  MAX_IN_VALUES,
  MAX_STRING_VALUE_BYTES,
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
 * @param fields - The collection's declared fields
 * @returns A frozen, validated copy
 * @throws {VectorFilterError} On any clause outside the filter type
 */
export function validateFilter(
  filter: unknown,
  fields: ReadonlyMap<string, VectorFieldType>,
): VectorFilter {
  const counter: FilterCounter = { clauses: 0, read: [filter] };
  try {
    return validateNode(filter, fields, 1, counter);
  } catch (refusal) {
    observeRefusedInput(counter.read);
    throw refusal;
  }
}

/** The clauses counted so far, and what was read from them for a refusal. */
interface FilterCounter {
  clauses: number;
  readonly read: unknown[];
}

function tooManyClauses(): VectorFilterError {
  return new VectorFilterError(`filter has more than ${MAX_FILTER_CLAUSES} clauses`);
}

function validateNode(
  node: unknown,
  fields: ReadonlyMap<string, VectorFieldType>,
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
    if (clauses === undefined && Array.isArray(children)) {
      counter.read.push(children);
      throw tooManyClauses();
    }
    if (clauses === undefined || clauses.length === 0) {
      throw new VectorFilterError(
        `an 'and' clause must hold at least one clause; received ${listKind(children)}`,
      );
    }
    counter.read.push(clauses);
    return Object.freeze({
      and: Object.freeze(clauses.map((child) => validateNode(child, fields, depth + 1, counter))),
    });
  }
  return validateComparison(record, fields, counter);
}

function validateComparison(
  record: Record<string, unknown>,
  fields: ReadonlyMap<string, VectorFieldType>,
  counter: FilterCounter,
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
  counter.read.push(field, op, value);
  if (typeof field !== 'string' || !fields.has(field)) {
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
    ? isBoundedString(value, MAX_STRING_VALUE_BYTES)
    : type === 'number'
      ? typeof value === 'number' && Number.isFinite(value)
      : typeof value === 'boolean';
}

function assertValue(field: string, op: string, value: unknown, type: VectorFieldType): void {
  if (valueOfType(value, type)) return;
  throw new VectorFilterError(
    type === 'string'
      ? `filter field '${field}' '${op}' needs a non-empty string of at most ${MAX_STRING_VALUE_BYTES} UTF-8 bytes; received ${describeValueKind(value)}`
      : `filter field '${field}' '${op}' needs a ${type === 'number' ? 'finite number' : 'boolean'}; received ${describeValueKind(value)}`,
  );
}
