/**
 * Reads the fields of a parameter or upload body schema, an intersection
 * included.
 *
 * Zod writes a plain intersection of objects as one object, but often keeps
 * `allOf`: when the intersection or a part has metadata or a refinement, for
 * example, or when a part is a record. OpenAPI lists parameters one by one and a
 * multipart body is one flat object, so the parts are merged here, by the rules
 * Zod validates with.
 *
 * What a part says can be left out of the merged schema, never added to: the
 * document may say less than the route enforces, but does not refuse what the
 * route accepts.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 * @since 0.15.0
 */
import type { OpenApiSchemaObject } from '../transformers/zod-to-openapi.ts';

/** The keywords, besides `type`, that say something about an object. */
const OBJECT_KEYWORDS: ReadonlySet<string> = new Set([
  'properties',
  'required',
  'additionalProperties',
  'propertyNames',
  'patternProperties',
  'minProperties',
  'maxProperties',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedProperties',
]);

/**
 * The other keywords that can refuse a value. Any keyword in neither list, an
 * author's own `x-…` included, only describes the schema.
 */
const OTHER_ASSERTIONS: ReadonlySet<string> = new Set([
  '$ref',
  'type',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'enum',
  'const',
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'items',
  'prefixItems',
  'contains',
  'minItems',
  'maxItems',
  'uniqueItems',
]);

/** The keywords `mergeObjects` merges field by field. */
const FIELD_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'properties',
  'patternProperties',
  'required',
  'additionalProperties',
]);

/** What a schema's own fields come to. */
export interface ObjectFields {
  /** One object schema, or the schema as it was when it is no object. */
  readonly schema: OpenApiSchemaObject;
  /** `false` when something a part says is left out. */
  readonly complete: boolean;
}

/** The keywords read here that {@linkcode OpenApiSchemaObject} does not declare. */
interface ObjectPart extends OpenApiSchemaObject {
  propertyNames?: OpenApiSchemaObject;
  patternProperties?: Record<string, OpenApiSchemaObject>;
}

/** Whether a keyword can refuse a value. */
function asserts(keyword: string): boolean {
  return OBJECT_KEYWORDS.has(keyword) || OTHER_ASSERTIONS.has(keyword);
}

/**
 * Whether a schema can refuse a value: it has more than annotations.
 *
 * @param schema - The schema
 * @returns `false` for a schema that accepts every value
 * @since 0.15.0
 */
export function constrains(schema: OpenApiSchemaObject): boolean {
  return Object.keys(schema).some(asserts);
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

/** The schemas that one stands for: the members of a bare `allOf`, none for `{}`. */
function members(schema: OpenApiSchemaObject): readonly OpenApiSchemaObject[] {
  const keys = Object.keys(schema);
  if (keys.length === 0) return [];
  return keys.length === 1 && schema.allOf !== undefined ? schema.allOf : [schema];
}

/** Several schemas at once: `allOf` of what each says, or one schema when that is all. */
function all(schemas: readonly OpenApiSchemaObject[]): OpenApiSchemaObject {
  const distinct = new Map<string, OpenApiSchemaObject>();
  for (const schema of schemas.flatMap(members)) distinct.set(JSON.stringify(schema), schema);
  const allOf = [...distinct.values()];
  return allOf.length > 1 ? { allOf } : (allOf[0] ?? {});
}

/** The keys a record lists by name, or `undefined` when it does not. */
function listedKeys(names: OpenApiSchemaObject): readonly string[] | undefined {
  if (names.const !== undefined) return [String(names.const)];
  if (names.enum !== undefined) return names.enum.map(String);
  const arms = names.anyOf?.map(listedKeys);
  return arms?.every((arm) => arm !== undefined) === true ? arms.flat() : undefined;
}

/**
 * Writes a record's key schema as fields. Zod refuses a key outside it like an
 * unknown field of a strict object, which `propertyNames` cannot say once the
 * record is merged with other fields.
 *
 * @returns The part without `propertyNames`, or `undefined` when its key schema
 * is neither a list of names nor one pattern
 */
function withoutPropertyNames(part: ObjectPart): ObjectPart | undefined {
  const { propertyNames: names, ...rest } = part;
  if (names === undefined) return part;
  const rules = Object.keys(names).filter((key) => asserts(key) && key !== 'type');
  if (rules.length === 0) return rest;
  if (rest.properties !== undefined || rest.patternProperties !== undefined) return undefined;
  const { additionalProperties, ...other } = rest;
  const value = typeof additionalProperties === 'object' ? additionalProperties : {};
  const keys = listedKeys(names);
  if (keys !== undefined) {
    const properties = Object.fromEntries(keys.map((key) => [key, value]));
    return { ...other, properties, additionalProperties: false };
  }
  if (rules.length === 1 && names.pattern !== undefined) {
    const patternProperties = { [names.pattern]: value };
    return { ...other, patternProperties, additionalProperties: false };
  }
  return undefined;
}

/** What a part says about a field: its own schema, or the one for every other field. */
function rulesFor(part: ObjectPart, name: string): readonly OpenApiSchemaObject[] {
  if (part.properties !== undefined && Object.hasOwn(part.properties, name)) {
    return [part.properties[name]];
  }
  return typeof part.additionalProperties === 'object' ? [part.additionalProperties] : [];
}

/** Collects the schemas that every map holds under one name. */
function mergeByName(
  maps: readonly (Record<string, OpenApiSchemaObject> | undefined)[],
  rules: (name: string) => readonly OpenApiSchemaObject[],
): Record<string, OpenApiSchemaObject> {
  const names = new Set(maps.flatMap((map) => Object.keys(map ?? {})));
  return Object.fromEntries([...names].map((name) => [name, all(rules(name))]));
}

/**
 * Whether a part refuses unknown fields, or `undefined` when it only adds a rule,
 * such as `required`, and leaves them to the other parts.
 */
function closes(part: ObjectPart): boolean | undefined {
  if (part.additionalProperties !== undefined) return part.additionalProperties === false;
  return part.properties === undefined && part.patternProperties === undefined ? undefined : false;
}

/** Merges object parts into one schema. `open` means unknown fields are accepted. */
function mergeObjects(parts: readonly ObjectPart[], open: boolean): ObjectFields {
  const merged: Record<string, unknown> = { type: 'object' };
  let complete = true;
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      // An annotation of a part describes that part, not the whole.
      if (!asserts(key) || FIELD_KEYWORDS.has(key)) continue;
      const known = merged[key];
      if (known === undefined) merged[key] = value;
      else if (key === 'minProperties') merged[key] = Math.max(known as number, value as number);
      else if (key === 'maxProperties') merged[key] = Math.min(known as number, value as number);
      // The first rule stays: the route enforces it whatever the second says.
      else if (JSON.stringify(known) !== JSON.stringify(value)) complete = false;
    }
  }
  const properties = mergeByName(
    parts.map((part) => part.properties),
    (name) => parts.flatMap((part) => rulesFor(part, name)),
  );
  const patterns = mergeByName(
    parts.map((part) => part.patternProperties),
    (name) => parts.flatMap((part) => part.patternProperties?.[name] ?? []),
  );
  const required = [...new Set(parts.flatMap((part) => part.required ?? []))];
  // As in Zod, an unknown field is refused only when every part refuses it, and
  // must otherwise satisfy each part that has a rule for it.
  const others = all(
    parts.flatMap(({ additionalProperties: rule }) => (typeof rule === 'object' ? [rule] : [])),
  );
  const closures = parts.map(closes);
  const closed = !open && closures.includes(true) && !closures.includes(false);
  return {
    schema: {
      ...merged,
      properties,
      ...(Object.keys(patterns).length === 0 ? {} : { patternProperties: patterns }),
      ...(required.length === 0 ? {} : { required }),
      ...(closed ? { additionalProperties: false } : {}),
      ...(Object.keys(others).length === 0 ? {} : { additionalProperties: others }),
    },
    complete,
  };
}

/**
 * Lists the parts of an intersection, those of its own intersections included.
 * One that is reached twice is listed once, which also ends a cycle.
 */
function partsOf(
  schema: OpenApiSchemaObject,
  resolve: (schema: OpenApiSchemaObject) => OpenApiSchemaObject,
  seen: Set<unknown>,
): readonly OpenApiSchemaObject[] {
  const { allOf, ...own } = resolve(schema);
  if (allOf === undefined) return [own];
  const inner = seen.has(allOf) ? [] : allOf;
  seen.add(allOf);
  const parts = inner.flatMap((part) => partsOf(part, resolve, seen));
  // What stands beside `allOf` is one more part.
  return constrains(own) ? [...parts, own] : parts;
}

/** Whether a part speaks of objects only: `{ required: ['a'] }` needs no `type`. */
function isObjectPart(part: OpenApiSchemaObject): boolean {
  if (part.type !== undefined || part.$ref !== undefined) return isObjectSchema(part);
  const asserted = Object.keys(part).filter(asserts);
  return asserted.length > 0 && asserted.every((key) => OBJECT_KEYWORDS.has(key));
}

/**
 * Merges an intersection into one object schema; any other schema is returned
 * as `resolve` gives it.
 *
 * A field that several parts have must satisfy all of them, and is required when
 * one of them requires it. A part that accepts anything adds no field. A part
 * that is no object is left out.
 *
 * @param schema - The transformed schema
 * @param resolve - Follows a component reference to its definition
 * @returns The object's schema, and whether it says all that the parts say
 * @since 0.15.0
 */
export function objectFieldsOf(
  schema: OpenApiSchemaObject,
  resolve: (schema: OpenApiSchemaObject) => OpenApiSchemaObject,
): ObjectFields {
  const { allOf, ...own } = resolve(schema);
  if (allOf === undefined) return { schema: own, complete: true };
  const annotations = Object.fromEntries(Object.entries(own).filter(([key]) => !asserts(key)));
  const parts = partsOf({ allOf, ...own }, resolve, new Set());
  if (parts.length === 1) return { schema: { ...parts[0], ...annotations }, complete: true };

  const objects: ObjectPart[] = [];
  let open = false;
  let complete = true;
  for (const part of parts) {
    const object = isObjectPart(part) ? withoutPropertyNames(part) : undefined;
    if (object !== undefined) {
      objects.push(object);
    } else {
      // It accepts anything, or is left out and may accept unknown fields.
      open = true;
      if (constrains(part)) complete = false;
    }
  }
  if (objects.length === 0) return { schema: { allOf, ...own }, complete: false };
  const merged = mergeObjects(objects, open);
  return { schema: { ...merged.schema, ...annotations }, complete: complete && merged.complete };
}
