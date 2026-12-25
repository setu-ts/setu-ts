import type { FormFileMetadata, FormJsonMetadata } from '@setu-ts/common';
import { formFileMetadataOf, formJsonMetadataOf } from '@setu-ts/common';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function internals(value: unknown): Record<string, unknown> | undefined {
  return record(record(value)?.['_zod']);
}

/**
 * Reads a file brand through Zod metadata clones.
 * @param schema - Schema node to inspect
 * @returns File constraints when branded
 * @since 0.13.0
 */
export function fileMetadataOf(schema: unknown): FormFileMetadata | undefined {
  const seen = new Set<unknown>();
  let current = schema;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const metadata = formFileMetadataOf(current);
    if (metadata !== undefined) return metadata;
    current = internals(current)?.['parent'];
  }
  return undefined;
}

/**
 * Reads a json brand through Zod metadata clones.
 * @param schema - Schema node to inspect
 * @returns Json constraints when branded
 * @since 0.14.1
 */
export function jsonMetadataOf(schema: unknown): FormJsonMetadata | undefined {
  const seen = new Set<unknown>();
  let current = schema;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const metadata = formJsonMetadataOf(current);
    if (metadata !== undefined) return metadata;
    current = internals(current)?.['parent'];
  }
  return undefined;
}

function unwrap(schema: unknown): unknown {
  const seen = new Set<unknown>();
  let current = schema;
  while (!seen.has(current)) {
    seen.add(current);
    if (fileMetadataOf(current) !== undefined || formJsonMetadataOf(current) !== undefined)
      return current;
    const zod = internals(current);
    if (zod?.['parent'] !== undefined) {
      current = zod['parent'];
      continue;
    }
    const def = record(zod?.['def']);
    switch (def?.['type']) {
      // `nonoptional`: `.required()` wraps every field, even a required one.
      // `prefault`: `.prefault(v)` wraps like `.default(v)` (it parses `v`
      // rather than returning it), so a prefaulted field is still found.
      case 'optional':
      case 'nonoptional':
      case 'nullable':
      case 'default':
      case 'prefault':
      case 'readonly':
      case 'catch':
        current = def['innerType'];
        break;
      case 'pipe':
        current = def['in'];
        break;
      default:
        return current;
    }
  }
  return current;
}

/** The fields of a form body: each name with its schema. */
type Shape = Readonly<Record<string, unknown>>;

/** The fields of a Zod object, or `undefined` for any other schema. */
function objectShapeOf(schema: unknown): Shape | undefined {
  const def = record(internals(unwrap(schema))?.['def']);
  return def?.['type'] === 'object' ? record(def['shape']) : undefined;
}

/** The keys a Zod record lists by name; empty when its key schema lists none. */
function listedKeysOf(keySchema: unknown): readonly string[] {
  const def = record(internals(unwrap(keySchema))?.['def']);
  switch (def?.['type']) {
    case 'enum': {
      const entries = Object.entries(record(def['entries']) ?? {});
      const numbers = entries.flatMap(([, value]) => (typeof value === 'number' ? [value] : []));
      // A numeric TypeScript enum also maps each number back to its name.
      return entries
        .filter(([name]) => !numbers.includes(Number(name)))
        .map(([, value]) => String(value));
    }
    case 'literal':
      return (def['values'] as readonly unknown[]).map(String);
    case 'union':
      return (def['options'] as readonly unknown[]).flatMap(listedKeysOf);
    default:
      return [];
  }
}

/**
 * Lists the fields of each part of a Zod intersection, those of its own
 * intersections included; any other schema is its own only part. A record
 * counts when its keys are listed by name.
 * @param bodySchema - Effective body schema
 * @returns The fields of each part, each part once
 * @since 0.15.0
 */
export function bodyShapesOf(bodySchema: unknown): readonly Shape[] {
  const shapes: Shape[] = [];
  const pending = [bodySchema];
  // Also ends an intersection inside itself.
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const part = unwrap(pending.pop());
    if (seen.has(part)) continue;
    seen.add(part);
    const def = record(internals(part)?.['def']);
    if (def?.['type'] === 'intersection') {
      pending.push(def['right'], def['left']);
    } else if (def?.['type'] === 'record') {
      const names = listedKeysOf(def['keyType']);
      shapes.push(Object.fromEntries(names.map((name) => [name, def['valueType']])));
    } else {
      shapes.push(objectShapeOf(part) ?? {});
    }
  }
  return shapes;
}

/** Collects the fields (arrays included) whose schema, or element, has a brand. */
function brandedFields<T>(
  shape: Shape,
  metadataOf: (schema: unknown) => T | undefined,
): ReadonlyMap<string, T> {
  const fields = new Map<string, T>();
  for (const [key, field] of Object.entries(shape)) {
    const value = unwrap(field);
    const def = record(internals(value)?.['def']);
    const metadata = metadataOf(def?.['type'] === 'array' ? unwrap(def['element']) : value);
    if (metadata !== undefined) fields.set(key, metadata);
  }
  return fields;
}

/**
 * Finds the file fields (arrays included) among the fields of a form body.
 * @param shape - The fields, from {@linkcode bodyShapesOf}
 * @returns Field names and their file constraints
 * @since 0.15.0
 */
export function fileFieldsIn(shape: Shape): ReadonlyMap<string, FormFileMetadata> {
  return brandedFields(shape, fileMetadataOf);
}

/**
 * Finds the json fields (arrays included) among the fields of a form body.
 * @param shape - The fields, from {@linkcode bodyShapesOf}
 * @returns Field names and their json constraints
 * @since 0.15.0
 */
export function jsonFieldsIn(shape: Shape): ReadonlyMap<string, FormJsonMetadata> {
  return brandedFields(shape, jsonMetadataOf);
}

/**
 * Finds top-level file fields (including arrays) in a Zod object request body.
 * @param bodySchema - Effective body schema
 * @returns Field names and their file constraints; empty for other bodies
 * @since 0.13.0
 */
export function formFileFieldsOf(bodySchema: unknown): ReadonlyMap<string, FormFileMetadata> {
  return fileFieldsIn(objectShapeOf(bodySchema) ?? {});
}

/**
 * Finds top-level json fields (including arrays) in a Zod object request body.
 * @param bodySchema - Effective body schema
 * @returns Field names and their json constraints; empty for other bodies
 * @since 0.14.1
 */
export function formJsonFieldsOf(bodySchema: unknown): ReadonlyMap<string, FormJsonMetadata> {
  return jsonFieldsIn(objectShapeOf(bodySchema) ?? {});
}
