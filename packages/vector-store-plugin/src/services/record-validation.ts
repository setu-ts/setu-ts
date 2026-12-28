/**
 * Validates scopes, ids, vectors and records before any adapter sees them, and
 * returns fresh copies (plan §3.6, §3.10). Metadata is read by OWN keys only,
 * so a key such as `constructor` is never read through a prototype.
 *
 * @module
 */
import {
  VectorDimensionError,
  VectorRecordError,
  VectorScopeInvalidError,
  describeValueKind,
  observeRefusedInput,
} from '@setu-ts/common';
import type { VectorFieldType, VectorMetadataValue, VectorRecord } from '@setu-ts/common';
import {
  MAX_CONTENT_BYTES,
  MAX_ID_BYTES,
  MAX_IDS_PER_CALL,
  MAX_SCOPE_BYTES,
  MAX_STRING_VALUE_BYTES,
  isBoundedString,
  listKind,
  readList,
  utf8Bytes,
  MAX_FLOAT32,
  shownName,
} from './limits.ts';

/**
 * Checks a tenant scope.
 *
 * @param scope - The scope
 * @returns The scope
 * @throws {VectorScopeInvalidError} When empty, ill-formed or over 64 UTF-8 bytes
 */
export function validateScope(scope: unknown): string {
  if (!isBoundedString(scope, MAX_SCOPE_BYTES)) {
    throw new VectorScopeInvalidError(
      `a vector-store scope must be a non-empty, well-formed string of at most ${MAX_SCOPE_BYTES} UTF-8 bytes; received ${describeValueKind(scope)}`,
    );
  }
  return scope;
}

/**
 * Checks a record or source id.
 *
 * @param id - The id
 * @param label - `record id` or `source id`, for the message
 * @returns The id
 * @throws {VectorRecordError} When empty, ill-formed or over 256 UTF-8 bytes
 */
export function validateId(id: unknown, label: string): string {
  if (!isBoundedString(id, MAX_ID_BYTES)) {
    throw new VectorRecordError(
      `a ${label} must be a non-empty, well-formed string of at most ${MAX_ID_BYTES} UTF-8 bytes; received ${describeValueKind(id)}`,
    );
  }
  return id;
}

/**
 * Checks a vector and copies it.
 *
 * @param vector - The vector
 * @param dimensions - The collection's declared length
 * @returns A plain copy
 * @throws {VectorDimensionError} On the wrong length, a non-finite component or zero norm
 */
export function validateVector(vector: unknown, dimensions: number): number[] {
  if (!Array.isArray(vector) || vector.length !== dimensions) {
    throw new VectorDimensionError(
      `a vector must have exactly ${dimensions} components; received ${listKind(vector)}`,
    );
  }
  const copy: number[] = [];
  let squares = 0;
  // By index: the entries checked are the entries counted, whatever iterator the list has.
  for (let index = 0; index < dimensions; index += 1) {
    const component: unknown = vector[index];
    if (typeof component !== 'number' || !Number.isFinite(component)) {
      throw new VectorDimensionError(
        `every vector component must be a finite number; received ${describeValueKind(component)}`,
      );
    }
    if (Math.abs(component) > MAX_FLOAT32) {
      throw new VectorDimensionError('every vector component must be within the float32 range');
    }
    copy.push(component);
    // Backends store and sum float32, so the squared norm is accumulated the
    // same way: one that underflows to zero or overflows to infinity there has
    // no defined cosine similarity.
    const stored = Math.fround(component);
    squares = Math.fround(squares + Math.fround(stored * stored));
  }
  if (squares === 0) throw new VectorDimensionError('a vector must not be all zeros');
  if (!Number.isFinite(squares)) {
    throw new VectorDimensionError("a vector's float32 norm must be finite; scale it down");
  }
  return copy;
}

/**
 * Checks a list of ids for `delete`.
 *
 * @param ids - The ids
 * @returns A copy
 * @throws {VectorRecordError} When not an array, too long, or any id is invalid
 */
export function validateIds(ids: unknown): string[] {
  try {
    return checkIds(ids);
  } catch (refusal) {
    observeRefusedInput(ids);
    throw refusal;
  }
}

function checkIds(ids: unknown): string[] {
  const list = readList(ids, MAX_IDS_PER_CALL);
  if (list === undefined) {
    throw new VectorRecordError(
      `delete takes an array of at most ${MAX_IDS_PER_CALL} ids; received ${listKind(ids)}`,
    );
  }
  return list.map((id) => validateId(id, 'record id'));
}

/**
 * Checks a batch of records and copies each one.
 *
 * @param records - The records
 * @param dimensions - The collection's declared length
 * @param fields - The collection's declared fields
 * @param max - The operation's record cap
 * @param operation - The operation the refusal names
 * @returns Validated copies
 * @throws {VectorRecordError} On a bad batch, id, content or metadata
 * @throws {VectorDimensionError} On a bad vector
 */
export function validateRecords(
  records: unknown,
  dimensions: number,
  fields: ReadonlyMap<string, VectorFieldType>,
  max: number,
  operation: 'upsert' | 'replaceSource',
): VectorRecord[] {
  try {
    return checkRecords(records, dimensions, fields, max, operation);
  } catch (refusal) {
    observeRefusedInput(records);
    throw refusal;
  }
}

function checkRecords(
  records: unknown,
  dimensions: number,
  fields: ReadonlyMap<string, VectorFieldType>,
  max: number,
  operation: 'upsert' | 'replaceSource',
): VectorRecord[] {
  const list = readList(records, max);
  if (list === undefined) {
    throw new VectorRecordError(
      `${operation === 'upsert' ? 'an upsert' : 'a replaceSource call'} takes at most ${max} records; received ${listKind(records)}`,
    );
  }
  const valid = list.map((record) => validateRecord(record, dimensions, fields));
  // One write must not name an id twice: adapters disagree on it (PostgreSQL
  // refuses an upsert that touches a key twice; others keep the last copy).
  const ids = new Set<string>();
  for (const record of valid) {
    if (ids.has(record.id)) {
      throw new VectorRecordError('a write must not contain the same record id twice');
    }
    ids.add(record.id);
  }
  return valid;
}

function validateRecord(
  record: unknown,
  dimensions: number,
  fields: ReadonlyMap<string, VectorFieldType>,
): VectorRecord {
  const source = record as Record<string, unknown>;
  // A promise has no id, so a record with one is never taken for a promise.
  if (
    record === null ||
    typeof record !== 'object' ||
    Array.isArray(record) ||
    (!Object.hasOwn(source, 'id') && describeValueKind(record) === 'a promise')
  ) {
    throw new VectorRecordError(
      `each record must be an object; received ${describeValueKind(record)}`,
    );
  }
  const read = {
    id: own(source, 'id'),
    vector: own(source, 'vector'),
    sourceId: own(source, 'sourceId'),
    content: own(source, 'content'),
    metadata: own(source, 'metadata'),
  };
  try {
    return checkRecord(read, dimensions, fields);
  } catch (refusal) {
    observeRefusedInput(read);
    throw refusal;
  }
}

function checkRecord(
  read: Readonly<Record<'id' | 'vector' | 'sourceId' | 'content' | 'metadata', unknown>>,
  dimensions: number,
  fields: ReadonlyMap<string, VectorFieldType>,
): VectorRecord {
  const { sourceId, content, metadata } = read;
  const id = validateId(read.id, 'record id');
  const vector = validateVector(read.vector, dimensions);
  if (
    content !== undefined &&
    (typeof content !== 'string' ||
      !content.isWellFormed() ||
      utf8Bytes(content) > MAX_CONTENT_BYTES)
  ) {
    throw new VectorRecordError(
      `record content must be a well-formed string of at most ${MAX_CONTENT_BYTES} UTF-8 bytes; received ${describeValueKind(content)}`,
    );
  }
  return {
    id,
    vector,
    ...(sourceId === undefined ? {} : { sourceId: validateId(sourceId, 'source id') }),
    ...(content === undefined ? {} : { content: content as string }),
    metadata: validateMetadata(metadata, fields),
  };
}

function validateMetadata(
  metadata: unknown,
  fields: ReadonlyMap<string, VectorFieldType>,
): Record<string, VectorMetadataValue> {
  const copy: Record<string, VectorMetadataValue> = {};
  if (metadata === undefined) return copy;
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new VectorRecordError(
      `record metadata must be an object; received ${describeValueKind(metadata)}`,
    );
  }
  const keys = Object.keys(metadata);
  // A promise passes the object check above and holds no own keys, so only an
  // empty key list can hold one. Naming its kind reads its later failure; an
  // object that is not a promise stays accepted as today.
  if (keys.length === 0) {
    const kind = describeValueKind(metadata);
    if (kind === 'a promise') {
      throw new VectorRecordError(`record metadata must be an object; received ${kind}`);
    }
  }
  const undeclared = keys.find((key) => !fields.has(key));
  if (undeclared !== undefined) {
    throw new VectorRecordError(
      `record metadata key '${shownName(undeclared)}' is not declared filterable`,
    );
  }
  const values = keys.map((key) => (metadata as Record<string, unknown>)[key]);
  for (const [index, key] of keys.entries()) {
    const type = fields.get(key)!;
    const value = values[index];
    const valid =
      type === 'string'
        ? isBoundedString(value, MAX_STRING_VALUE_BYTES)
        : type === 'number'
          ? typeof value === 'number' && Number.isFinite(value)
          : typeof value === 'boolean';
    if (!valid) {
      observeRefusedInput(values);
      throw new VectorRecordError(
        `record metadata '${key}' must be a ${type === 'string' ? `non-empty string of at most ${MAX_STRING_VALUE_BYTES} UTF-8 bytes` : type === 'number' ? 'finite number' : 'boolean'}; received ${describeValueKind(value)}`,
      );
    }
    // Declared field names cannot be `__proto__` (the grammar requires a
    // leading letter), so plain assignment is safe.
    copy[key] = value as VectorMetadataValue;
  }
  return copy;
}

/** Reads an own property only, so nothing is taken from a prototype. */
function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
