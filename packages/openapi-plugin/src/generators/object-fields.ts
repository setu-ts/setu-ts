/**
 * Reads the fields of a parameter or upload body schema, an intersection
 * included.
 *
 * Zod writes an intersection of plain objects as one object, but keeps `allOf`
 * when the intersection or one of its parts has an id or a description. OpenAPI
 * lists parameters one by one and a multipart body is one flat object, so the
 * parts are merged here, by the rules Zod itself uses.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 * @since 0.15.0
 */
import { ANNOTATION_KEYWORDS } from '../transformers/zod-to-openapi.ts';
import type { OpenApiSchemaObject } from '../transformers/zod-to-openapi.ts';

/** The keywords that have a merge rule of their own. */
const MERGED: ReadonlySet<string> = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'allOf',
]);

/** What a schema's own fields come to. */
export interface ObjectFields {
  /** One object schema, or the schema as it was when it is no object. */
  readonly schema: OpenApiSchemaObject;
  /** `false` when a part is no plain object, so that its fields are missing. */
  readonly complete: boolean;
}

type AdditionalProperties = OpenApiSchemaObject['additionalProperties'];

/** The schemas that one stands for: the members of a bare `allOf`, none for `{}`. */
function members(schema: OpenApiSchemaObject): readonly OpenApiSchemaObject[] {
  const keys = Object.keys(schema);
  if (keys.length === 0) return [];
  return keys.length === 1 && schema.allOf !== undefined ? schema.allOf : [schema];
}

/** Both schemas at once: `allOf` of what each says, or one schema when that is all. */
function both(a: OpenApiSchemaObject, b: OpenApiSchemaObject): OpenApiSchemaObject {
  const distinct = new Map<string, OpenApiSchemaObject>();
  for (const schema of [...members(a), ...members(b)]) distinct.set(JSON.stringify(schema), schema);
  const allOf = [...distinct.values()];
  return allOf.length > 1 ? { allOf } : (allOf[0] ?? {});
}

/** What a part says about a field: its own schema, or the one for every other field. */
function ruleFor(part: OpenApiSchemaObject, name: string): OpenApiSchemaObject | undefined {
  if (part.properties !== undefined && Object.hasOwn(part.properties, name)) {
    return part.properties[name];
  }
  return typeof part.additionalProperties === 'object' ? part.additionalProperties : undefined;
}

/**
 * The rule for the fields that no part names. As in Zod, an unknown field is
 * refused only when every part refuses it, so `false` gives way to the other.
 */
function bothClosures(a: AdditionalProperties, b: AdditionalProperties): AdditionalProperties {
  if (a === false) return b;
  if (b === false) return a;
  if (typeof a === 'object') return typeof b === 'object' ? both(a, b) : a;
  return b;
}

/** Merges two objects, or gives `undefined` when a keyword of one contradicts the other's. */
function mergeTwo(a: OpenApiSchemaObject, b: OpenApiSchemaObject): OpenApiSchemaObject | undefined {
  const merged: Record<string, unknown> = { type: 'object' };
  for (const [key, value] of [...Object.entries(a), ...Object.entries(b)]) {
    // An annotation of a part describes that part, not the whole.
    if (MERGED.has(key) || ANNOTATION_KEYWORDS.has(key)) continue;
    const known = merged[key];
    if (known === undefined) merged[key] = value;
    else if (key === 'propertyNames') {
      merged[key] = both(known as OpenApiSchemaObject, value as OpenApiSchemaObject);
    } else if (JSON.stringify(known) !== JSON.stringify(value)) return undefined;
  }
  const properties = new Map<string, OpenApiSchemaObject>();
  for (const name of Object.keys({ ...a.properties, ...b.properties })) {
    const [first, second] = [ruleFor(a, name), ruleFor(b, name)];
    if (first !== undefined && second !== undefined) properties.set(name, both(first, second));
    else properties.set(name, (first ?? second)!);
  }
  const required = [...new Set([...(a.required ?? []), ...(b.required ?? [])])];
  const closure = bothClosures(a.additionalProperties, b.additionalProperties);
  // `true` and `{}` accept any unknown field, which is what leaving it out means.
  const open = closure === true || (typeof closure === 'object' && members(closure).length === 0);
  return {
    ...merged,
    properties: Object.fromEntries(properties),
    ...(required.length === 0 ? {} : { required }),
    ...(closure === undefined || open ? {} : { additionalProperties: closure }),
  };
}

/**
 * Whether a schema is an object with fields to read.
 *
 * @param schema - The schema, with its references followed
 * @returns `true` for an object schema
 * @since 0.15.0
 */
export function isObjectSchema(schema: OpenApiSchemaObject): boolean {
  return schema.$ref === undefined && (schema.type === 'object' || schema.properties !== undefined);
}

/**
 * Whether a schema refuses anything: it has more than annotations.
 *
 * @param schema - The schema
 * @returns `false` for a schema that accepts every value
 * @since 0.15.0
 */
export function constrains(schema: OpenApiSchemaObject): boolean {
  return Object.keys(schema).some((key) => !ANNOTATION_KEYWORDS.has(key));
}

/**
 * Merges an intersection into one object schema; any other schema is returned
 * as `resolve` gives it.
 *
 * A field that several parts have must satisfy all of them, and is required when
 * one of them requires it. A part that accepts anything adds nothing. A part
 * that is no object, or whose keywords contradict an earlier part's, is left out
 * and reported by `complete`.
 *
 * @param schema - The transformed schema
 * @param resolve - Follows a component reference to its definition
 * @param outer - The intersections being read, so that one inside itself ends
 * @returns The object's schema, and whether every part is in it
 * @since 0.15.0
 */
export function objectFieldsOf(
  schema: OpenApiSchemaObject,
  resolve: (schema: OpenApiSchemaObject) => OpenApiSchemaObject,
  outer: ReadonlySet<unknown> = new Set(),
): ObjectFields {
  const { allOf, ...own } = resolve(schema);
  if (allOf === undefined) return { schema: own, complete: true };
  if (outer.has(allOf)) return { schema: {}, complete: true };
  const inside = new Set(outer).add(allOf);
  const annotations = Object.entries(own).filter(([key]) => ANNOTATION_KEYWORDS.has(key));
  const asserted = Object.entries(own).filter(([key]) => !ANNOTATION_KEYWORDS.has(key));
  const parts = [...allOf];
  // What stands beside `allOf` is one more part. When it names no fields, it
  // leaves the unknown ones to the other parts.
  if (asserted.length > 0) {
    const names = own.properties !== undefined || own.additionalProperties !== undefined;
    parts.push({
      type: 'object',
      ...(names ? {} : { additionalProperties: false }),
      ...Object.fromEntries(asserted),
    });
  }

  let merged: OpenApiSchemaObject | undefined;
  let complete = true;
  for (const part of parts) {
    const fields = objectFieldsOf(part, resolve, inside);
    complete &&= fields.complete;
    const next: OpenApiSchemaObject = constrains(fields.schema)
      ? fields.schema
      : { type: 'object' };
    const joined = isObjectSchema(next) ? mergeTwo(merged ?? next, next) : undefined;
    if (joined === undefined) complete = false;
    else merged = joined;
  }
  if (merged === undefined) return { schema: { allOf, ...own }, complete: false };
  return { schema: { ...merged, ...Object.fromEntries(annotations) }, complete };
}
