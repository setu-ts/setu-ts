/**
 * Zod to OpenAPI 3.1 schema transformer.
 *
 * Supports zod >=4.6.6 <5 through its public `schema.toJSONSchema()`
 * method, adapted from JSON Schema draft 2020-12 to OpenAPI 3.1.
 * Zod is never imported: detection is duck-typed, so the
 * transformer stays dependency-free (AI_GUIDELINES §12.2).
 *
 * @module
 */

import { jsonSchemaOf } from '@setu-ts/common';
import { OpenApiDocumentOptionsError } from '../errors.ts';

/**
 * OpenAPI 3.1 schema object.
 *
 * @since 0.1.0
 */
export interface OpenApiSchemaObject {
  /** Type of the value (string, number, integer, boolean, array, object, null). */
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'null';
  /** Format (e.g., 'email', 'uri', 'uuid', 'date-time'). */
  format?: string;
  /** Media type of binary string content. @since 0.13.0 */
  contentMediaType?: string;
  /** For arrays: schema of items. */
  items?: OpenApiSchemaObject;
  /** For objects: properties map. */
  properties?: Record<string, OpenApiSchemaObject>;
  /** For objects: required property names. */
  required?: readonly string[];
  /** For objects: additional properties schema. */
  additionalProperties?: boolean | OpenApiSchemaObject;
  /** For strings: minimum length. */
  minLength?: number;
  /** For strings: maximum length. */
  maxLength?: number;
  /** For strings: an ECMA-262 regular expression the value must match. */
  pattern?: string;
  /** For numbers: minimum value. */
  minimum?: number;
  /** For numbers: maximum value. */
  maximum?: number;
  /** For numbers: exclusive minimum. */
  exclusiveMinimum?: number;
  /** For numbers: exclusive maximum. */
  exclusiveMaximum?: number;
  /** For arrays: minimum items. */
  minItems?: number;
  /** For arrays: maximum items. */
  maxItems?: number;
  /** Enum values. */
  enum?: readonly (string | number | boolean)[];
  /** Const value. */
  const?: string | number | boolean;
  /** AnyOf for unions. */
  anyOf?: readonly OpenApiSchemaObject[];
  /** AllOf for intersections. */
  allOf?: readonly OpenApiSchemaObject[];
  /** Default value. */
  default?: unknown;
  /** Reference to a component schema. */
  $ref?: string;
}

/**
 * A zod v4 schema, recognized structurally by its `toJSONSchema` method.
 * Declared with the exact parameter shape the converter accepts so the
 * adapter can drive it without importing zod.
 */
interface Zod4SchemaLike {
  toJSONSchema: (params?: Record<string, unknown>) => Record<string, unknown>;
}

/**
 * The context object zod v4 hands to its `override` callback: the ORIGINAL
 * zod schema node and the MUTABLE generated JSON-Schema node for it.
 */
interface Zod4OverrideContext {
  zodSchema: unknown;
  jsonSchema: Record<string, unknown>;
  path: (string | number)[];
}

/** Prefix zod v4 uses for its mechanical `$defs` pointers. */
const DEFS_REF_PREFIX = '#/$defs/';
/** Prefix of a component reference in the generated document. */
const COMPONENT_REF_PREFIX = '#/components/schemas/';

/**
 * Zod v4 def types that legitimately produce an EMPTY JSON-Schema node.
 * Any OTHER type ending up empty is unrepresentable and worth reporting.
 */
const LEGITIMATELY_EMPTY_TYPES: ReadonlySet<string> = new Set(['any', 'unknown']);

/**
 * The key under which a counting conversion marks each node with the schemas
 * it was made from. A string, because zod serializes its result.
 */
const SOURCES_KEY = 'x-setu-sources';

/**
 * JSON Schema annotation keywords — what `.describe()` and `.meta()` add to a
 * node without describing a value. A node carrying only these is as empty as
 * `{}` for the unrepresentable report.
 */
const ANNOTATION_KEYWORDS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'examples',
  'example',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  '$comment',
]);

/**
 * The original schema a metadata or refinement clone derives from: the end of
 * its `_zod.parent` chain, or the node itself when it is not a clone.
 *
 * @param zodSchema - The zod v4 schema node
 * @returns The deepest ancestor
 */
function cloneRoot(zodSchema: unknown): unknown {
  type Node = { _zod?: { parent?: unknown } };
  let current = zodSchema;
  for (
    let parent = (current as Node)._zod?.parent;
    parent !== undefined;
    parent = (current as Node)._zod?.parent
  ) {
    current = parent;
  }
  return current;
}

/**
 * Consulted for every schema {@linkcode ZodToOpenApi.transform} is about to
 * convert — the top-level one AND every sub-schema it recurses into.
 *
 * Returning `undefined` means "transform normally". Returning a schema object
 * REPLACES the transform for that node, which is how a document generator
 * substitutes a `$ref` to a reusable component without the transformer
 * knowing anything about components.
 *
 * On the zod v4 path the hook is bridged onto zod's own `override` callback,
 * which carries the original zod node — so the hook always receives the real
 * Zod schema about to be transformed.
 *
 * @param schema - The Zod schema about to be transformed
 * @param path - JSON Schema path within this conversion, empty for its root
 * @returns A replacement schema object, or `undefined` to transform normally
 *
 * @since 0.3.0
 */
export type SchemaNodeHook = (
  schema: unknown,
  path?: readonly (string | number)[],
) => OpenApiSchemaObject | undefined;

/**
 * Deletes every own enumerable key of `target` and assigns `source`'s keys in
 * place. Zod v4's `override` contract requires mutating `ctx.jsonSchema`
 * directly — swapping the reference would be discarded.
 *
 * @param target - The generated JSON-Schema node to overwrite
 * @param source - The replacement schema's keys
 */
function replaceOwnKeys(target: Record<string, unknown>, source: OpenApiSchemaObject): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source);
}

/**
 * Reads the short def type name off a zod v4 schema (`'date'`, `'bigint'`,
 * `'object'`, …), for diagnostics only — never for dispatch.
 *
 * @param zodSchema - The zod v4 schema node
 * @returns The def type, or `'unknown'` when it cannot be read
 */
function zod4DefType(zodSchema: unknown): string {
  const def = (zodSchema as { _zod?: { def?: { type?: unknown } } })._zod?.def;
  return typeof def?.type === 'string' ? def.type : 'unknown';
}

/**
 * Whether `clone` derives from `original` through zod's `_zod.parent` chain —
 * the link `.meta()` and `.describe()` clones carry. A wrapper such as
 * `.optional()` holds its inner schema as `innerType` instead, so it is not a
 * clone of it.
 *
 * @param clone - The outermost node recorded at a path
 * @param original - The node being visited at that path
 * @returns Whether `clone` is a transparent metadata clone of `original`
 */
function isCloneOf(clone: unknown, original: unknown): boolean {
  type Node = { _zod?: { parent?: unknown } };
  let current = (clone as Node)._zod?.parent;
  while (current !== undefined) {
    if (current === original) return true;
    current = (current as Node)._zod?.parent;
  }
  return false;
}

/** The `id` a schema was registered under with `.meta({ id })`, if any. */
function registeredId(zodSchema: unknown): unknown {
  const meta = (zodSchema as { meta?: () => { id?: unknown } | undefined }).meta;
  return typeof meta === 'function' ? meta.call(zodSchema)?.id : undefined;
}

/**
 * Whether a schema is an unnamed copy (`.describe()`, `.refine()`, …) of one
 * that carries an `id`.
 *
 * @param zodSchema - The schema to read
 * @returns Whether an original of it is named and the schema itself is not
 */
function isUnnamedCopyOfNamed(zodSchema: unknown): boolean {
  if (registeredId(zodSchema) !== undefined) return false;
  type Node = { _zod?: { parent?: unknown } };
  let original = (zodSchema as Node)._zod?.parent;
  while (original !== undefined) {
    if (registeredId(original) !== undefined) return true;
    original = (original as Node)._zod?.parent;
  }
  return false;
}

/**
 * The schemas held directly by a JSON-Schema node, in key order.
 *
 * @param node - The node to read; an array holds each of its items
 * @returns The values in schema positions, without the node's `$defs`
 */
function childSchemas(node: Record<string, unknown>): unknown[] {
  return Object.entries(node).flatMap(([key, value]) => {
    if (key === '$defs') return [];
    if (SUBSCHEMA_KEYWORDS.has(key) || SUBSCHEMA_LIST_KEYWORDS.has(key)) {
      return Array.isArray(value) ? value : [value];
    }
    return SUBSCHEMA_MAP_KEYWORDS.has(key) && isSchemaMap(value) ? Object.values(value) : [];
  });
}

/**
 * Walks a JSON-Schema tree visiting every `$ref` in a schema position, without
 * copying — the same positions {@linkcode mapRefs} rewrites. Instance data
 * (`default`, `const`, `enum`, `examples`, a vendor extension) is not walked: a
 * `$ref` key inside it is a field name, not a pointer, so it neither counts as
 * a use of a definition nor keeps one reachable.
 *
 * @param node - The node to walk
 * @param path - The keyword path from the walk's root to `node`
 * @param visit - Called once per `$ref` value found, with the path of the node carrying it
 */
function walkSchemaRefs(
  node: unknown,
  path: readonly (string | number)[],
  visit: (ref: string, path: readonly (string | number)[]) => void,
): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => walkSchemaRefs(item, [...path, index], visit));
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref') {
      if (typeof value === 'string') visit(value, path);
    } else if (SUBSCHEMA_KEYWORDS.has(key) || SUBSCHEMA_LIST_KEYWORDS.has(key)) {
      walkSchemaRefs(value, [...path, key], visit);
    } else if (SUBSCHEMA_MAP_KEYWORDS.has(key) && isSchemaMap(value)) {
      for (const [name, schema] of Object.entries(value)) {
        walkSchemaRefs(schema, [...path, key, name], visit);
      }
    }
  }
}

/**
 * Collects every `$ref` string in a schema position, without copying.
 *
 * @param node - The node to walk
 * @param visit - Called once per `$ref` value found
 */
function collectRefs(node: unknown, visit: (ref: string) => void): void {
  walkSchemaRefs(node, [], (ref) => visit(ref));
}

/**
 * Copies a JSON-Schema tree, mapping every `$ref` in a schema position through
 * `map`; instance values are copied without rewriting.
 *
 * @param node - The node to copy
 * @param map - Applied to each `$ref` value
 * @returns The copied tree with rewritten references
 */
function mapRefs(node: unknown, map: (ref: string) => string): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => mapRefs(item, map));
  }
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string') {
      setOwn(out, key, map(value));
    } else if (SUBSCHEMA_KEYWORDS.has(key) || SUBSCHEMA_LIST_KEYWORDS.has(key)) {
      setOwn(out, key, mapRefs(value, map));
    } else if (SUBSCHEMA_MAP_KEYWORDS.has(key) && isSchemaMap(value)) {
      setOwn(
        out,
        key,
        Object.fromEntries(
          Object.entries(value).map(([name, schema]) => [name, mapRefs(schema, map)]),
        ),
      );
    } else {
      // Instance data (`default`, `const`, `enum`, `examples`, a vendor
      // extension) is copied as it is: a `$ref` key inside it is a field name.
      setOwn(out, key, copyValue(value));
    }
  }
  return out;
}

/**
 * A deep copy of a JSON value, with no reference rewriting.
 *
 * @param value - The value to copy
 * @returns The copy
 */
function copyValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyValue);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyValue(item)]));
}

/**
 * Whether a transformed schema is a shape worth naming as a reusable
 * component: an object, an array, or a composition (`anyOf`/`allOf`) or
 * enumeration of them.
 *
 * A constrained primitive and a nullable primitive union are deliberately
 * excluded — reusable components name structural models.
 *
 * @param schema - The transformed schema
 * @returns `true` when the schema earns a `components/schemas` entry
 */
export function isStructuralShape(schema: OpenApiSchemaObject): boolean {
  if (
    schema.anyOf?.length === 2 &&
    schema.anyOf.some((arm) => arm.type === 'null') &&
    schema.anyOf.some(
      (arm) => arm.type !== undefined && !['object', 'array', 'null'].includes(arm.type),
    )
  )
    return false;
  return (
    schema.type === 'object' ||
    schema.type === 'array' ||
    schema.anyOf !== undefined ||
    schema.allOf !== undefined ||
    schema.enum !== undefined
  );
}

/**
 * Whether a definition's content is an object or array schema (M143l §3.4).
 * A nullable object or array is still one: a `z.object().nullable()` def is
 * `{ anyOf: [{ type: 'object', … }, { type: 'null' }] }`, so the check looks
 * through a single `anyOf`/`oneOf`/`allOf` combinator. A primitive, a nullable
 * primitive and an enum are NOT, so within one conversion they inline whatever their reference count
 * is.
 *
 * @param node - The definition's content
 * @returns `true` when the content is an object or array schema
 */
function isObjectOrArraySchema(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const record = node as Record<string, unknown>;
  const type = record['type'];
  if (type === 'object' || type === 'array') return true;
  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = record[combinator];
    if (Array.isArray(branches) && branches.some((branch) => isObjectOrArraySchema(branch))) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a definition's content is a binary FILE schema (the `formFile`
 * splice's `{ type: 'string', format: 'binary', contentMediaType: … }`). A
 * reused file shares one binary component, so it is never inlined by the
 * primitive arm even though its content is not an object or array.
 *
 * @param node - The definition's content
 * @returns `true` when the content is a binary file schema
 */
function isBinaryFileSchema(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const record = node as Record<string, unknown>;
  return record['type'] === 'string' && record['format'] === 'binary';
}

/**
 * Counts how many `#/$defs/<name>` pointers a tree carries.
 *
 * @param node - The tree to walk
 * @param name - The definition key to count
 * @returns The number of pointers to that definition
 */
function countDefRefs(node: unknown, name: string): number {
  const prefix = `${DEFS_REF_PREFIX}${name}`;
  let count = 0;
  collectRefs(node, (ref) => {
    if (ref === prefix) count += 1;
  });
  return count;
}

/**
 * Inlines the named definitions into a set of trees, to a fixpoint.
 *
 * A `$ref` to an inlined definition is replaced with a deep copy of the
 * definition's content; any SIBLING keys already on the ref node (e.g.
 * `description`) are kept and WIN over the copied keys. Inlining one definition
 * can move references to OTHER inlined definitions into a tree, so the walk is
 * applied until no reference to an inlined definition remains. Only
 * non-recursive definitions are ever inlined, so the walk terminates.
 *
 * The trees to splice into are the document root AND every definition's
 * content: a KEPT definition (e.g. a `.meta({ id })` named def) can itself
 * reference an inlined anonymous def, so its content must be spliced too —
 * otherwise the kept def would dangle a pointer at a def that is dropped.
 *
 * @param roots - The trees to inline into (mutated)
 * @param defs - The definitions, keyed by name
 * @param inline - The definition names to inline
 */
function inlineAnonymousDefs(
  roots: unknown[],
  defs: Record<string, Record<string, unknown>>,
  inline: ReadonlySet<string>,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of roots) {
      if (inlineOnePass(node, defs, inline)) changed = true;
    }
  }
}

/**
 * One inlining pass over a tree: replaces every `$ref` to an inlined
 * definition with a deep copy of its content (annotation siblings win;
 * colliding assertion siblings are conjoined), then recurses into
 * the freshly-spliced content so nested inlined references are expanded too.
 *
 * @param node - The node to walk (mutated)
 * @param defs - The definitions, keyed by name
 * @param inline - The definition names to inline
 * @returns `true` when a reference was replaced
 */
function inlineOnePass(
  node: unknown,
  defs: Record<string, Record<string, unknown>>,
  inline: ReadonlySet<string>,
): boolean {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
  const record = node as Record<string, unknown>;
  const ref = record.$ref;
  if (typeof ref === 'string' && ref.startsWith(DEFS_REF_PREFIX)) {
    const key = ref.slice(DEFS_REF_PREFIX.length);
    const def = defs[key];
    if (def !== undefined && inline.has(key)) {
      // A deep copy (rather than a shared reference) keeps every spliced site
      // independent and never mutates the definition it was copied from.
      const copy = mapRefs(def, (value) => value) as Record<string, unknown>;
      const siblings = Object.entries(record).filter(([key2]) => key2 !== '$ref');
      // An annotation sibling (a `description`, a `default`) replaces the
      // copied one, as before. An ASSERTION sibling beside `$ref` is applied
      // IN ADDITION to the referenced schema (JSON Schema 2020-12 §8.2.3.1),
      // so when one names a keyword the definition also carries, both are
      // kept: the definition under `allOf` and the siblings beside it. A node that
      // repeats every assertion of the definition, as a clone of a clone can,
      // needs neither.
      const assertions = Object.keys(copy).filter((key2) => !ANNOTATION_KEYWORDS.has(key2));
      const beside = Object.fromEntries(siblings);
      const conflicting =
        assertions.some((key2) => Object.hasOwn(beside, key2)) &&
        !assertions.every((key2) => JSON.stringify(beside[key2]) === JSON.stringify(copy[key2]));
      for (const key2 of Object.keys(record)) delete record[key2];
      if (conflicting) {
        for (const [key2, value] of siblings) record[key2] = value;
        // A sibling `allOf` is conjoined too, not replaced: the definition
        // joins the sibling's own branches.
        const siblingAllOf = Array.isArray(record.allOf) ? (record.allOf as unknown[]) : [];
        record.allOf = [copy, ...siblingAllOf];
      } else {
        for (const [key2, value] of Object.entries(copy)) record[key2] = value;
        for (const [key2, value] of siblings) record[key2] = value;
      }
      // Recurse into the freshly-spliced content to expand nested inlined refs.
      inlineInSubschemas(record, defs, inline);
      return true;
    }
  }
  return inlineInSubschemas(record, defs, inline);
}

/**
 * Applies {@linkcode inlineOnePass} to every subschema of a node, and to
 * nothing else: `default`, `const`, `enum`, `examples` and vendor extensions
 * hold instance VALUES, so an object there that happens to carry a `$ref` key
 * is application data and is never spliced.
 *
 * @param record - The schema node whose subschemas are walked
 * @param defs - The definitions, keyed by name
 * @param inline - The definition names to inline
 * @returns `true` when a reference was replaced
 */
function inlineInSubschemas(
  record: Record<string, unknown>,
  defs: Record<string, Record<string, unknown>>,
  inline: ReadonlySet<string>,
): boolean {
  let changed = false;
  const visit = (value: unknown): void => {
    if (inlineOnePass(value, defs, inline)) changed = true;
  };
  for (const [keyword, value] of Object.entries(record)) {
    if (SUBSCHEMA_KEYWORDS.has(keyword)) {
      if (Array.isArray(value)) value.forEach(visit);
      else visit(value);
    } else if (SUBSCHEMA_LIST_KEYWORDS.has(keyword) && Array.isArray(value)) {
      value.forEach(visit);
    } else if (SUBSCHEMA_MAP_KEYWORDS.has(keyword) && isSchemaMap(value)) {
      Object.values(value).forEach(visit);
    }
  }
  return changed;
}

/**
 * Refuses a branded JSON Schema that carries its own `$defs` or `definitions`.
 *
 * A branded schema is placed into the OpenAPI document verbatim, where a
 * `#/$defs/...` pointer resolves against the DOCUMENT root, which has no
 * `$defs`: the reference would dangle and strict validators and client
 * generators reject the document. Shared parts belong in
 * `components/schemas`, registered through `addSchema`, and referenced as
 * `#/components/schemas/<name>`. Only schema positions are searched, so a
 * `default` or `examples` value with a `$defs` key is not refused.
 *
 * @param schema - The branded schema
 * @throws {OpenApiDocumentOptionsError} reason `json-schema-defs`
 */
function refuseLocalDefinitions(schema: object): void {
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    const record = node as Record<string, unknown>;
    for (const keyword of ['$defs', 'definitions'] as const) {
      if (Object.hasOwn(record, keyword)) {
        throw new OpenApiDocumentOptionsError(
          'json-schema-defs',
          `A JSON Schema branded with withJsonSchema carries '${keyword}', whose '#/${keyword}/...' ` +
            `pointers would dangle in an OpenAPI document. Register each shared part with ` +
            `addSchema (or the OPENAPI_SCHEMA contribution) and reference it as ` +
            `'#/components/schemas/<name>'.`,
        );
      }
    }
    for (const [keyword, value] of Object.entries(record)) {
      if (SUBSCHEMA_KEYWORDS.has(keyword) || SUBSCHEMA_LIST_KEYWORDS.has(keyword)) {
        if (Array.isArray(value)) value.forEach(visit);
        else visit(value);
      } else if (SUBSCHEMA_MAP_KEYWORDS.has(keyword) && isSchemaMap(value)) {
        Object.values(value).forEach(visit);
      }
    }
  };
  visit(schema);
}

/**
 * Keywords whose value IS a schema. `items` is listed here because 2020-12
 * makes it a single schema; a pre-2020-12 document spelling it as a list is
 * still handled, so an adapted document never depends on the draft.
 */
const SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'additionalItems',
  'additionalProperties',
  'contains',
  'contentSchema',
  'else',
  'if',
  'items',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
]);

/** Keywords whose value is a LIST of schemas. */
const SUBSCHEMA_LIST_KEYWORDS: ReadonlySet<string> = new Set([
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems',
]);

/** Keywords whose value maps author-chosen NAMES to schemas. */
const SUBSCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  '$defs',
  'definitions',
  'dependentSchemas',
  'patternProperties',
  'properties',
]);

/**
 * Whether a value can be walked as a name-to-schema map.
 *
 * @param value - The value found under a map-valued keyword
 * @returns `true` for a plain object whose values are worth visiting
 */
function isSchemaMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Rewrites every collapsed `type` array into this transformer's canonical
 * `anyOf` spelling, in place and at any depth.
 *
 * Draft 2020-12 — and therefore OpenAPI 3.1 — permits both spellings of a
 * type union, and zod's public `toJSONSchema` changed which one it emits
 * across its v4 releases: through 4.4 every union became
 * `anyOf: [{ type: 'string' }, { type: 'null' }]`, and from 4.5 a
 * union whose every arm is a bare `{ type: X }` collapses to
 * `type: ['string', 'null']`. Measured on 4.4.3 against 4.5.4; an arm
 * carrying anything else (a constraint, a `format`, a `const`, an `items`)
 * keeps the `anyOf` spelling in both.
 *
 * Normalizing rather than passing the collapse through buys three things.
 * {@linkcode OpenApiSchemaObject.type} stays a single type name, which is only true
 * because nothing downstream of here can see an array. And `anyOf` is the
 * spelling OpenAPI 3.0 downgrade tooling understands, where a `type` array
 * is 3.1-only. Before nullable primitives were deliberately kept inline,
 * omitting this normalization also changed component hoisting across Zod
 * patch versions (issue #253). The canonical spelling still keeps the
 * public schema shape and generated clients independent of that spelling.
 *
 * The rewrite is lossless for ANY sibling set, including one no measured zod
 * version produces: sibling keywords stay on the outer object rather than
 * being distributed into the arms, and `anyOf` and (say) `minLength` are
 * independent assertions over the same instance exactly as `type` and
 * `minLength` were. Distributing them would instead apply a string
 * constraint to the `null` arm.
 *
 * @param node - The generated JSON-Schema tree, mutated in place
 */
function expandTypeUnions(node: unknown): void {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
  const record = node as Record<string, unknown>;

  // Descend ONLY into schema positions. A JSON Schema node mixes subschemas
  // with arbitrary instance data — `default`, `const`, `enum`, `examples` and
  // any vendor extension hold VALUES, not schemas — and walking those rewrote
  // application data: `z.object({ type: z.array(z.string()) }).default(…)`
  // emits `default: { type: ['primary', 'secondary'] }`, whose `type` key is a
  // field name holding a list of strings, not a type union. Recursing into it
  // replaced the user's default with `{ anyOf: [{ type: 'primary' }, … ] }`.
  for (const [keyword, value] of Object.entries(record)) {
    if (SUBSCHEMA_KEYWORDS.has(keyword)) {
      // `items` is one schema in 2020-12 and a list in older drafts.
      if (Array.isArray(value)) {
        for (const item of value) expandTypeUnions(item);
      } else expandTypeUnions(value);
    } else if (SUBSCHEMA_LIST_KEYWORDS.has(keyword) && Array.isArray(value)) {
      for (const item of value) expandTypeUnions(item);
    } else if (SUBSCHEMA_MAP_KEYWORDS.has(keyword) && isSchemaMap(value)) {
      // Keys here are author-chosen names, so every VALUE is a schema — a
      // property may legitimately be called `properties` or `type`.
      for (const item of Object.values(value)) expandTypeUnions(item);
    }
  }

  const type = record.type;
  if (!Array.isArray(type)) return;
  delete record.type;
  if (type.length === 1) {
    // A one-member union is a plain type, and `anyOf: [{ type: 'string' }]`
    // would be a noisier way to say `type: 'string'`. A sibling `anyOf` is no
    // problem here: a scalar `type` and an `anyOf` already conjoin.
    record.type = type[0];
    return;
  }
  // A zero-member union matches nothing, spelled `anyOf: []`.
  const arms = type.map((member) => ({ type: member }));
  if (record.anyOf === undefined) {
    record.anyOf = arms;
    return;
  }
  // `type` and a sibling `anyOf` are INDEPENDENT assertions over the same
  // instance, so the union cannot just take the `anyOf` key — that silently
  // drops the sibling. `allOf` is the keyword that conjoins, so the union
  // moves there and both survive.
  const existing = Array.isArray(record.allOf) ? record.allOf : [];
  record.allOf = [...existing, { anyOf: arms }];
}

/**
 * Which side of a schema a document site is describing.
 *
 * A zod schema has two shapes, and for anything carrying a `.default()`, a
 * `.transform()`, a `.coerce`, or the ordinary key-stripping of `z.object`,
 * they differ. `'input'` is what a client may SEND; `'output'` is what the
 * server holds after parsing. A request body, a query string, a path parameter
 * and a header are all `'input'`; a response body is `'output'`.
 *
 * Getting this wrong is not cosmetic — it makes a document contradict the
 * server it describes. Measured against zod 4.4 on the three object modes:
 *
 * | schema           | unknown key at runtime | `'output'` says          | `'input'` says   |
 * | ---------------- | ---------------------- | ------------------------ | ---------------- |
 * | `z.object`       | accepted, stripped     | `additionalProperties: false` | (absent)    |
 * | `z.strictObject` | rejected               | `additionalProperties: false` | `false`     |
 * | `z.looseObject`  | accepted, kept         | `additionalProperties: {}`    | `{}`        |
 *
 * — so on a REQUEST body the output view documents a restriction the server
 * does not apply, while a strict schema keeps its `false` under either view. A
 * `.default()` field is likewise `required` in the output view (the parsed
 * object always has it) and optional in the input view (the client may omit
 * it, which is what a default is FOR).
 *
 * @since 0.2.0
 */
export type SchemaIo = 'input' | 'output';

/**
 * Deep-freezes `value` in place — every object and array level — so a consumer
 * mutating the (already copied) result cannot reach the branded source through
 * it.
 *
 * @param value - The already-detached tree to freeze
 * @returns The same tree, frozen
 */
function deepFreeze(value: unknown): unknown {
  if (Array.isArray(value)) {
    Object.freeze(value);
    for (const entry of value) deepFreeze(entry);
    return value;
  }
  if (typeof value !== 'object' || value === null) return value;
  Object.freeze(value);
  for (const entry of Object.values(value)) deepFreeze(entry);
  return value;
}

/**
 * The pattern Zod writes for `z.email()` when the application gives none.
 */
const ZOD_EMAIL_PATTERN =
  "^(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@" +
  '(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$';

/**
 * Writes Zod's own email pattern as `format: 'email'` alone, in place and at any
 * depth.
 *
 * The format already says what the value is, and tools that build examples from
 * a document make a readable address from it, not from the pattern. A pattern
 * the application wrote is kept, beside the format or in an `allOf` member, and so
 * is a `format` of its own beside Zod's pattern. The walk
 * descends ONLY into schema positions, exactly like {@linkcode expandTypeUnions}:
 * `default`, `const`, `enum`, `examples` and vendor extensions hold instance
 * VALUES, and an object there that happens to carry a `format` key is
 * application data.
 *
 * This one walk serves BOTH ways a schema enters a document — the zod v4
 * conversion (where {@linkcode ZodToOpenApi.#adaptDocument} calls it before the
 * `$defs` section is detached, so hoisted components are stripped too) and a
 * JSON Schema passed through by brand (where `transform` runs it over a fresh
 * copy, so the caller's object is never changed).
 *
 * @param node - The schema tree, mutated in place
 */
function dropEmailPatterns(node: unknown): void {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
  const record = node as Record<string, unknown>;
  for (const [keyword, value] of Object.entries(record)) {
    if (SUBSCHEMA_KEYWORDS.has(keyword)) {
      if (Array.isArray(value)) value.forEach(dropEmailPatterns);
      else dropEmailPatterns(value);
    } else if (SUBSCHEMA_LIST_KEYWORDS.has(keyword) && Array.isArray(value)) {
      value.forEach(dropEmailPatterns);
    } else if (SUBSCHEMA_MAP_KEYWORDS.has(keyword) && isSchemaMap(value)) {
      for (const item of Object.values(value)) dropEmailPatterns(item);
    }
  }
  if (record.pattern === ZOD_EMAIL_PATTERN && (record.format ?? 'email') === 'email') {
    delete record.pattern;
    record.format = 'email';
  }
}

/**
 * The zod v4 wrapper types that decide whether the OUTERMOST schema accepts
 * `undefined`: these make an omitted input valid.
 */
const UNDEFINED_ACCEPTING_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'optional',
  'default',
  'prefault',
  'catch',
]);

/**
 * The zod v4 wrapper types that neither accept nor refuse `undefined` by
 * themselves: the walk continues into the schema they hold.
 */
const TRANSPARENT_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'nullable',
  'readonly',
  'lazy',
  'pipe',
]);

/**
 * Whether the OUTERMOST zod v4 wrapper chain of `schema` accepts `undefined`.
 *
 * `.optional()`, `.default()`, `.prefault()` and `.catch()` make an omitted
 * input valid, so a request body wrapped in one of them is optional.
 * `.nullable()`, `.readonly()`, `.lazy()` and `.pipe()` say nothing about
 * `undefined` by themselves, so the walk continues into the schema they hold —
 * for a pipe, into its INPUT side, which is what a client sends. Any other
 * schema — a plain object, a union that happens to carry a `z.undefined()`
 * arm, a branded JSON Schema — is not a wrapper, and the answer is no: the
 * decision comes from the wrapper list only. A `.nonoptional()` wrapper
 * re-requires the value, so it also ends the walk with no.
 *
 * Detection is duck-typed on zod's public `_zod.def` shape, the same way the
 * rest of this transformer recognizes zod, so it stays dependency-free
 * (AI_GUIDELINES §12.2). A `lazy` getter is called once per distinct schema
 * node; a cycle among lazy wrappers ends the walk with no rather than
 * recursing forever.
 *
 * @param schema - The schema to read, usually a request body schema
 * @returns `true` when an omitted input is valid
 */
export function zodAcceptsUndefined(schema: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = schema;
  while (current !== null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const def = (current as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
    if (def === undefined) return false;
    if (UNDEFINED_ACCEPTING_WRAPPER_TYPES.has(String(def.type))) return true;
    if (!TRANSPARENT_WRAPPER_TYPES.has(String(def.type))) return false;
    switch (def.type) {
      case 'nullable':
      case 'readonly':
        current = def.innerType;
        break;
      case 'lazy':
        current = typeof def.getter === 'function' ? (def.getter as () => unknown)() : undefined;
        break;
      default:
        current = def.in;
        break;
    }
  }
  return false;
}

/**
 * Sets `key` as an own enumerable data property. A plain assignment would send
 * a `__proto__` key (JSON-parsed instance data can carry one) to the inherited
 * setter and drop it from the copy.
 *
 * @param target - The object being built
 * @param key - The property name
 * @param value - The property value
 */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** One conversion whose nodes carry, under {@linkcode SOURCES_KEY}, the schemas they came from. */
interface MarkedTree {
  readonly root: Record<string, unknown>;
  /** What the marks index: every schema of the conversion, and the path zod names for it. */
  readonly sources: readonly { readonly schema: unknown; readonly path: string }[];
}

/**
 * Converts `schema` and marks each node with the schemas it was made from.
 *
 * @param schema - The schema to convert
 * @param io - Which side this site describes; see {@linkcode SchemaIo}
 * @returns The marked tree, whose content is not meant for a document
 */
function markSources(schema: Zod4SchemaLike, io: SchemaIo): MarkedTree {
  const sources: { schema: unknown; path: string }[] = [];
  const root = schema.toJSONSchema({
    reused: 'ref',
    cycles: 'ref',
    io,
    unrepresentable: 'any',
    override: (ctx: Zod4OverrideContext): void => {
      sources.push({ schema: ctx.zodSchema, path: JSON.stringify(ctx.path) });
      // A wrapper starts with the marks of the schema it holds; its own goes first.
      const held = ctx.jsonSchema[SOURCES_KEY];
      const inner = Array.isArray(held) ? held : [];
      ctx.jsonSchema[SOURCES_KEY] = [sources.length - 1, ...inner];
    },
  });
  return { root, sources };
}

/**
 * Visits every use of every schema below the root, each parent before its
 * children, and the children of one schema once. A schema met only as the
 * original of a clone (`.describe()`, `.meta()`, a refinement) at the same
 * position is not used there: the clone is. One with an id is, because it has a
 * component whatever its uses, and the clone refers to it.
 *
 * @param tree - The marked conversion
 * @param rootSchema - The converted schema, which is not a use of itself
 * @param onUse - Told each schema and whether its node is an object or array
 *   schema; `true` stops the walk below that node
 */
function walkUses(
  { root, sources }: MarkedTree,
  rootSchema: unknown,
  onUse: (schema: unknown, isModel: boolean) => boolean,
): void {
  const definitions = isSchemaMap(root.$defs) ? root.$defs : {};
  const visited = new Set<object>();
  // `above`: the schemas met at this position before a `$ref` led here.
  const visit = (node: unknown, above: readonly unknown[]): void => {
    if (node === null || typeof node !== 'object') return;
    const entries = node as Record<string, unknown>;
    const isModel = isObjectOrArraySchema(entries);
    const here = [...above];
    let stopped = false;
    for (const index of (entries[SOURCES_KEY] as number[] | undefined) ?? []) {
      const schema = sources[index]?.schema;
      const isUse =
        schema !== rootSchema &&
        (registeredId(schema) !== undefined || !here.some((other) => isCloneOf(other, schema)));
      here.push(schema);
      if (isUse && onUse(schema, isModel)) {
        stopped = true;
        break;
      }
    }
    const first = !visited.has(node);
    visited.add(node);
    if (stopped || !first) return;
    if (typeof entries.$ref === 'string' && entries.$ref.startsWith(DEFS_REF_PREFIX)) {
      visit(definitions[entries.$ref.slice(DEFS_REF_PREFIX.length)], here);
    }
    childSchemas(entries).forEach((child) => visit(child, []));
  };
  visit(root, []);
}

/**
 * Converts a Zod schema to an OpenAPI 3.1 schema object.
 *
 * Zod >=4.6.6 <5 is supported, detected by its public `toJSONSchema`
 * method. An unrecognized schema, including a legacy Zod v3 schema, degrades to `{}`
 * — never a throw — and, when a diagnostics channel is attached, reports what
 * it could not represent.
 *
 * @since 0.1.0
 */
export class ZodToOpenApi {
  /** Optional per-node hook; see {@linkcode SchemaNodeHook}. */
  readonly #onSchema: SchemaNodeHook | undefined;
  /**
   * Optional outbound channels. They exist so a document generator can hoist
   * surviving zod v4 `$defs` into `components/schemas` and learn about nodes
   * the transformer could not represent. Omitting them keeps every `$def`
   * INLINE with `#/$defs/…` pointers — valid draft 2020-12 ONLY while the
   * caller keeps the returned tree intact, `$defs` section included. A
   * consumer that embeds the fragment elsewhere (a parameter object, another
   * document) strands those pointers with no `$defs` to resolve against, so
   * attach these channels whenever the result is embedded rather than kept
   * self-contained.
   */
  readonly #channels:
    | {
        /**
         * Claims a unique component name for a surviving `$def`. `root`: the
         * converted schema refers to it. `whole`: that schema adds nothing to it.
         */
        readonly onDefinitionClaim?: (
          hint: string,
          path?: readonly (string | number)[],
          root?: boolean,
          whole?: boolean,
        ) => string;
        /** Delivers an adapted `$def` under the name claimed for it. */
        readonly onDefinition?: (name: string, schema: OpenApiSchemaObject) => void;
        /** Reports a node that could not be represented (still emits `{}`). */
        readonly onUnrepresentable?: (diagnostic: { readonly reason: string }) => void;
        /** Whether the hook only counts uses now, so that no output is needed. */
        readonly isCounting?: () => boolean;
      }
    | undefined;
  /**
   * The root node of the zod v4 conversion currently running. Zod's
   * `override` callback fires for the ROOT too, and {@linkcode transform}
   * already consulted the hook for it on entry — consulting it twice would
   * double-count every top-level schema and falsely hoist single-use ones.
   * Saved/restored because hoisting a child re-enters {@linkcode transform}.
   */
  #zod4ConversionRoot: unknown = undefined;
  /** Nodes at each position, including wrappers and transparent parent clones. */
  #conversionNodes = new Map<string, unknown[]>();
  /** The nodes some position of the current conversion uses, not only a clone of them. */
  #usedNodes = new Set<unknown>();
  /**
   * What each node the hook replaced held before, and what each clone of one
   * kept, for the clones made from them.
   */
  #heldNodes = new Map<unknown, Record<string, unknown>>();
  /** Paths already reported unrepresentable in the current conversion. */
  #reportedPaths = new Set<string>();

  /**
   * Creates a transformer.
   *
   * @param onSchema - Optional hook consulted for every schema node, so a
   * caller can substitute a `$ref` for a reused schema at ANY depth rather
   * than only at the root. Omit it for a plain transform.
   * @param channels - Optional outbound channels for zod v4 `$defs` and
   * unrepresentable-node diagnostics. Entirely optional: without them the
   * zod v4 path still produces a complete, self-contained schema.
   */
  constructor(
    onSchema?: SchemaNodeHook,
    channels?: {
      readonly onDefinitionClaim?: (
        hint: string,
        path?: readonly (string | number)[],
        root?: boolean,
        whole?: boolean,
      ) => string;
      readonly onDefinition?: (name: string, schema: OpenApiSchemaObject) => void;
      readonly onUnrepresentable?: (diagnostic: { readonly reason: string }) => void;
      readonly isCounting?: () => boolean;
    },
  ) {
    this.#onSchema = onSchema;
    this.#channels = channels;
  }

  /**
   * Transforms a Zod schema into an OpenAPI schema object.
   *
   * @param schema - The Zod schema to convert (unknown to accept any Zod schema)
   * @param io - Which side this site describes; see {@linkcode SchemaIo}.
   *   Defaults to `'output'`, so an existing single-argument call is unchanged
   * @returns The OpenAPI schema object representation
   * @throws {OpenApiDocumentOptionsError} reason `json-schema-defs` when a
   *   schema branded with `withJsonSchema` carries `$defs` or `definitions`
   */
  transform(schema: unknown, io: SchemaIo = 'output'): OpenApiSchemaObject {
    // Consulted BEFORE recognition, so a hook sees every node the
    // caller asked about — including one it may want to name even though this
    // transformer would degrade it to `{}`.
    const replacement = this.#onSchema?.(schema, []);
    if (replacement !== undefined) return replacement;

    // A branded JSON Schema passes through verbatim — a deep-frozen copy —
    // before the Zod check: the brand is the only signal, so an object that
    // also carries a `toJSONSchema` still passes through via the brand.
    const branded = jsonSchemaOf(schema);
    if (branded !== undefined) {
      refuseLocalDefinitions(branded);
      // The copy is what reaches the document, so it gets the same
      // email-pattern rule as the zod path (see dropEmailPatterns) — the
      // caller's object is never changed, and the copy is frozen so a
      // consumer cannot reach the branded source through it.
      const copy = copyValue(branded) as Record<string, unknown>;
      dropEmailPatterns(copy);
      return deepFreeze(copy) as OpenApiSchemaObject;
    }

    // Recognize schemas by the public conversion method.
    const candidate = schema as Partial<Zod4SchemaLike> | undefined | null;
    if (typeof candidate?.toJSONSchema === 'function') {
      if (this.#onSchema !== undefined && this.#channels?.isCounting?.() === true) {
        this.#countUses(candidate as Zod4SchemaLike, io, this.#onSchema);
        return {};
      }
      return this.#transformZod4(candidate as Zod4SchemaLike, io);
    }

    this.#channels?.onUnrepresentable?.({ reason: 'not a recognized zod schema' });
    return {};
  }

  /**
   * The zod v4 path: convert wholesale through `toJSONSchema()` with an
   * `override` callback that bridges the existing {@linkcode SchemaNodeHook},
   * then adapt the draft-2020-12 output to OpenAPI 3.1.
   *
   * `reused: 'ref'` is load-bearing: zod's `override` callback is SKIPPED for
   * occurrences of a reused schema after the first (colinhacks/zod#5499), so
   * per-site splicing alone cannot be trusted. With `reused: 'ref'` zod emits
   * mechanical `$defs` pointers for every occurrence beyond the first,
   * independent of `override`.
   *
   * @param schema - The duck-typed zod v4 schema
   * @param io - Which side this site describes; see {@linkcode SchemaIo}
   * @returns The adapted OpenAPI schema object
   */
  #transformZod4(schema: Zod4SchemaLike, io: SchemaIo): OpenApiSchemaObject {
    const previousRoot = this.#zod4ConversionRoot;
    const previousNodes = this.#conversionNodes;
    const previousUsed = this.#usedNodes;
    const previousHeld = this.#heldNodes;
    const previousReported = this.#reportedPaths;
    this.#zod4ConversionRoot = schema;
    this.#conversionNodes = new Map();
    this.#usedNodes = new Set();
    this.#heldNodes = new Map();
    this.#reportedPaths = new Set();
    try {
      if (this.#onSchema !== undefined) {
        // Transparent metadata clones share a public path with their parent.
        // The outermost clone claims the name at that path, unless the parent
        // is used without the clone somewhere else; a wrapper such as
        // `.optional()` does not hide its inner schema from the hook.
        const marked = markSources(schema, io);
        for (const { schema: node, path } of marked.sources) {
          const nodes = this.#conversionNodes.get(path) ?? [];
          nodes.push(node);
          this.#conversionNodes.set(path, nodes);
        }
        walkUses(marked, schema, (used) => {
          this.#usedNodes.add(used);
          return false;
        });
      }
      const js = schema.toJSONSchema({
        reused: 'ref',
        cycles: 'ref',
        io,
        unrepresentable: 'any',
        override: (ctx: Zod4OverrideContext) => this.#overrideZod4(ctx),
      });
      return this.#adaptDocument(js);
    } finally {
      this.#zod4ConversionRoot = previousRoot;
      this.#conversionNodes = previousNodes;
      this.#usedNodes = previousUsed;
      this.#heldNodes = previousHeld;
      this.#reportedPaths = previousReported;
    }
  }

  /**
   * Asks the hook once for every use of an object or array schema below
   * `schema`, each parent before its children, and does not go below one the
   * hook answers. A primitive or an enum is asked for once, whatever its uses.
   *
   * Zod itself visits children before their parent, and visits each only once.
   * Asked from there, the hook would count the children of a schema that is
   * already counted. So the finished tree is walked from its root instead; see
   * {@linkcode walkUses}.
   *
   * @param schema - The schema being counted; `transform` has asked for it
   * @param io - Which side this site describes; see {@linkcode SchemaIo}
   * @param onSchema - The hook
   */
  #countUses(schema: Zod4SchemaLike, io: SchemaIo, onSchema: SchemaNodeHook): void {
    const askedOnce = new Set<unknown>();
    walkUses(markSources(schema, io), schema, (used, isModel) => {
      // Counted once per conversion: a primitive or an enum, which stays inline
      // within one, and a copy of a named schema, so that a copy which adds
      // nothing of its own does not take the component from that name.
      if (!isModel || isUnnamedCopyOfNamed(used)) {
        if (askedOnce.has(used)) return false;
        askedOnce.add(used);
      }
      return onSchema(used, []) !== undefined;
    });
  }

  /** What the nearest original of a clone holds, among those that hold `key`. */
  #nearestHeld(zodSchema: unknown, key: string): Record<string, unknown> | undefined {
    type Node = { _zod?: { parent?: unknown } };
    let node = (zodSchema as Node)._zod?.parent;
    while (node !== undefined) {
      const held = this.#heldNodes.get(node);
      if (held !== undefined && key in held) return held;
      node = (node as Node)._zod?.parent;
    }
    return undefined;
  }

  /**
   * The `override` bridge. Consults the hook keyed on real zod node identity, and splices any replacement into the
   * mutable generated node. Nodes zod left EMPTY (its `unrepresentable: 'any'`
   * behavior) are reported through the diagnostics channel — zod v4.4 offers
   * no handler form for this, so the empty node IS the signal.
   *
   * @param ctx - The zod v4 override context
   */
  #overrideZod4(ctx: Zod4OverrideContext): void {
    // The conversion ROOT was already consulted by `transform` on entry;
    // consulting it again here would double-count it.
    const isConversionRoot = ctx.zodSchema === this.#zod4ConversionRoot;
    const path = JSON.stringify(ctx.path);
    const nodes = this.#conversionNodes.get(path);
    // A metadata/refinement clone owns the representation at this path. Its
    // parent may still be empty before the clone's hook supplies a schema;
    // only the outermost node can decide whether the result is unrepresentable.
    // Zod names one path per schema, so a parent that is also used on its own
    // elsewhere still asks the hook: the clone then refers to its component.
    const isCloned =
      nodes?.some((node) => node !== ctx.zodSchema && isCloneOf(node, ctx.zodSchema)) === true;
    if (isCloned && !this.#usedNodes.has(ctx.zodSchema)) return;
    const replacement = isConversionRoot ? undefined : this.#onSchema?.(ctx.zodSchema, ctx.path);
    if (replacement !== undefined) {
      this.#heldNodes.set(ctx.zodSchema, { ...ctx.jsonSchema });
      replaceOwnKeys(ctx.jsonSchema, replacement);
      return;
    }
    // Zod leaves a `.describe()` or `.meta()` clone only what it adds beside the
    // `$ref` to its original, by comparing it with the original's node. That node
    // is a component `$ref` by now, so the comparison is repeated against what the
    // node held; otherwise the clone would carry a full copy of the component.
    // The nearest original that holds a key decides: a farther one may hold the
    // value this clone went back to. Without a hook nothing was replaced, and
    // zod's own comparison stands.
    if (this.#onSchema !== undefined && ctx.jsonSchema.$ref !== undefined) {
      for (const key of Object.keys(ctx.jsonSchema)) {
        if (key === '$ref') continue;
        const held = this.#nearestHeld(ctx.zodSchema, key);
        if (
          held !== undefined &&
          JSON.stringify(ctx.jsonSchema[key]) === JSON.stringify(held[key])
        ) {
          delete ctx.jsonSchema[key];
        }
      }
      this.#heldNodes.set(ctx.zodSchema, { ...ctx.jsonSchema });
    }
    if (isCloned) return;
    // A clone (`.describe()`, `.meta()`, a refinement) carries only the
    // annotations it added over its original's empty node, so the check reads
    // the original's type and ignores annotation keywords. One report per
    // path: without a hook both the original and its clone reach here.
    const original = cloneRoot(ctx.zodSchema);
    const type = zod4DefType(original);
    if (
      !this.#reportedPaths.has(path) &&
      Object.keys(ctx.jsonSchema).every((key) => ANNOTATION_KEYWORDS.has(key)) &&
      !LEGITIMATELY_EMPTY_TYPES.has(type)
    ) {
      this.#reportedPaths.add(path);
      this.#channels?.onUnrepresentable?.({
        reason: `zod v4 type '${type}' has no JSON Schema representation`,
      });
    }
  }

  /**
   * Adapts a draft-2020-12 document to OpenAPI 3.1 (design rows R1–R10).
   *
   * OpenAPI 3.1's Schema Object IS draft 2020-12, so everything except the
   * dialect key, collapsed `type` arrays, the `pattern` beside an email
   * format, the `$defs` section and root-cycle
   * pointers passes through verbatim. With definition channels attached,
   * surviving `$defs` are hoisted into `components/schemas` through the
   * channels and their pointers rewritten; a `$def` that a hook splice already
   * turned into a bare alias `$ref` is REMAPPED to its target and dropped
   * rather than delivered as a pointless one-key component. Without channels
   * the `$defs` stay inline,
   * which is self-contained only while the caller keeps the whole returned
   * tree intact — see the {@linkcode ZodToOpenApi} constructor note. The
   * document generator always attaches channels (both its deduplicating and
   * its parameter-site transformer), so this plain path is reachable only by
   * a direct `ZodToOpenApi` consumer.
   *
   * A `$ref: '#'` (zod breaks root cycles with a document-root pointer) forces
   * the whole schema to be hoisted under a claimed component name, because an
   * inline operation schema cannot carry a meaningful document-root pointer.
   *
   * @param root - The generated draft-2020-12 document (mutated)
   * @returns The adapted OpenAPI schema object
   */
  #adaptDocument(root: Record<string, unknown>): OpenApiSchemaObject {
    // R1: the document declares `openapi: '3.1.0'`; a per-node dialect key is
    // noise some tooling mis-nests.
    delete root.$schema;

    // Before the channel branch and before `$defs` is detached, so the one
    // walk reaches the main tree AND every definition — and both return
    // paths, the plain one and the hoisting one, are normalized.
    expandTypeUnions(root);
    dropEmailPatterns(root);

    const claim = this.#channels?.onDefinitionClaim;
    const deliver = this.#channels?.onDefinition;

    if (claim === undefined || deliver === undefined) {
      // Plain path: keep `$defs` inline and any `'#'` cycle pointer as-is.
      return root as unknown as OpenApiSchemaObject;
    }

    // A document with no reused schemas carries no `$defs` at all; the root
    // force-hoist below must still apply to it.
    // Keyed by the JSON-Pointer token (RFC 6901: `~` as `~0`, `/` as `~1`) the
    // `$ref` strings carry, so a schema id containing `/` or `~` still finds its
    // definition (M131b audit F5); an id without them is unchanged.
    const defs = Object.fromEntries(
      Object.entries((root.$defs ?? {}) as Record<string, Record<string, unknown>>).map(
        ([key, value]) => [key.replace(/~/g, '~0').replace(/\//g, '~1'), value],
      ),
    ) as Record<string, Record<string, unknown>>;
    delete root.$defs;

    // Alias resolution: a hook splice lands INSIDE the mechanical $def (both
    // occurrences point at it), so a hooked def becomes a bare `$ref` to a
    // components entry. Those defs are dropped and their pointers remapped.
    const aliases = new Map<string, string>();
    const resolving = new Set<string>();
    const resolveAlias = (key: string): string | undefined => {
      const known = aliases.get(key);
      if (known !== undefined) return known;
      if (resolving.has(key)) return undefined;
      const raw = defs[key];
      // Only a BARE `$ref` is an alias: one with an annotation beside it (a
      // `.describe()` clone) says more than its target, so it stays a definition.
      const ref =
        raw && typeof raw.$ref === 'string' && Object.keys(raw).length === 1 ? raw.$ref : undefined;
      if (ref === undefined) return undefined;
      let target: string | undefined;
      resolving.add(key);
      if (ref.startsWith(COMPONENT_REF_PREFIX)) target = ref;
      else if (ref.startsWith(DEFS_REF_PREFIX)) {
        target = resolveAlias(ref.slice(DEFS_REF_PREFIX.length));
      }
      resolving.delete(key);
      if (target !== undefined) aliases.set(key, target);
      return target;
    };
    for (const key of Object.keys(defs)) resolveAlias(key);

    // M143l §3.4: an anonymous definition (a `__schemaN` artifact of a
    // `.meta()`/`.describe()` clone) is inlined — rather than hoisted as a
    // component — when it is referenced exactly once in the whole document, and
    // NEVER when it references itself, directly or through another definition
    // (a recursive shape must keep its component). Named definitions
    // (`.meta({ id })`, registry ids) and multi-use/recursive anonymous
    // definitions stay and are hoisted as today. Aliased defs (a hook splice
    // turned them into a bare `$ref`) are left to the alias machinery.
    const anonymousKeys = Object.keys(defs).filter((key) => /^__schema\d+$/.test(key));
    // Whether a definition references itself, directly or through another
    // definition: a cycle back to itself would inline a schema that points at
    // the component it is replacing, so such a definition is NEVER inlined.
    const isRecursive = (key: string): boolean => {
      const visited = new Set<string>();
      const stack = [key];
      while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined || visited.has(current)) continue;
        visited.add(current);
        let self = false;
        collectRefs(defs[current], (ref) => {
          if (!ref.startsWith(DEFS_REF_PREFIX)) return;
          const target = ref.slice(DEFS_REF_PREFIX.length);
          if (target === key) self = true;
          else if (defs[target] !== undefined && !visited.has(target)) stack.push(target);
        });
        if (self) return true;
      }
      return false;
    };
    // The document-wide reference count of a definition: the root PLUS every
    // definition's content. Inlining a definition does not change this count —
    // a spliced copy carries the same references the `$ref` replaced — so the
    // count is a constant and needs no fixed point. A definition referenced
    // exactly once is inlined; one referenced twice or more (a genuinely
    // reused shape, whatever its type) is hoisted as a component.
    const allDefs = Object.keys(defs);
    const totalRefs = (key: string): number =>
      countDefRefs(root, key) +
      allDefs.reduce(
        (sum, other) => (other !== key ? sum + countDefRefs(defs[other], key) : sum),
        0,
      );
    const inlineKeys = new Set<string>();
    for (const key of anonymousKeys) {
      if (aliases.has(key) || isRecursive(key)) continue;
      // Inline a single-use definition, and — whatever its count — an
      // anonymous definition whose content is NOT an object or array schema
      // (M143l §3.4, the primitive arm), within this one conversion: a
      // primitive, a nullable primitive or an enum is small enough that a `$ref` to it is never smaller than the
      // schema it replaces, and hoisting it would only add a component a
      // reader looks at for MODELS. A binary FILE definition is a model, not a
      // primitive: a reused file still shares one binary component.
      const content = defs[key];
      if (
        totalRefs(key) === 1 ||
        (!isObjectOrArraySchema(content) && !isBinaryFileSchema(content))
      ) {
        inlineKeys.add(key);
      }
    }
    if (inlineKeys.size > 0) {
      // Splice into the root AND every definition's content: a KEPT definition
      // (e.g. a `.meta({ id })` named def) can itself reference an inlined
      // anonymous def, so its content must be spliced too, or it would dangle
      // a pointer at a def the reachability pass then drops.
      inlineAnonymousDefs([root, ...allDefs.map((key) => defs[key])], defs, inlineKeys);
    }

    // Reachability: only defs the main tree (transitively) points at survive;
    // everything else would be an orphaned component.
    const reachable = new Set<string>();
    const queue: string[] = [];
    collectRefs(root, (ref) => {
      if (ref.startsWith(DEFS_REF_PREFIX)) queue.push(ref.slice(DEFS_REF_PREFIX.length));
    });
    while (queue.length > 0) {
      const key = queue.pop();
      if (key === undefined || reachable.has(key) || aliases.has(key)) continue;
      reachable.add(key);
      collectRefs(defs[key], (ref) => {
        if (ref.startsWith(DEFS_REF_PREFIX)) queue.push(ref.slice(DEFS_REF_PREFIX.length));
      });
    }

    // Claim names BEFORE adapting content: defs can be mutually referential
    // (a nested cyclic subschema becomes a self-referencing $def), so a name
    // must never depend on the content being finished.
    const paths = new Map<string, readonly (string | number)[]>();
    // Only `$ref`s in schema positions name a def's first use; a pointer
    // spelled inside an example is instance data.
    const findPaths = (node: unknown, path: readonly (string | number)[]): void => {
      walkSchemaRefs(node, path, (ref, at) => {
        if (!ref.startsWith(DEFS_REF_PREFIX)) return;
        const target = ref.slice(DEFS_REF_PREFIX.length);
        if (!paths.has(target)) paths.set(target, at);
      });
    };
    findPaths(root, []);
    for (const key of reachable) findPaths(defs[key], paths.get(key) ?? []);
    const claimed = new Map<string, string>();
    // A root that is a clone of a definition may carry the shape itself and
    // become the component waiting for the site's name. The definition then is
    // claimed like an anonymous one, or the component would refer to itself.
    // Without a hook, or for a root that stays inline, no component is waiting.
    // A root that refers to itself, from its own tree or from a definition it
    // reaches, always becomes a component.
    let sawRootCycle = false;
    for (const node of [root, ...[...reachable].map((key) => defs[key])]) {
      collectRefs(node, (ref) => {
        if (ref === '#') sawRootCycle = true;
      });
    }
    const rootIsShape = this.#onSchema !== undefined && (sawRootCycle || isStructuralShape(root));
    for (const key of reachable) {
      if (aliases.has(key)) continue;
      const atRoot = root.$ref === DEFS_REF_PREFIX + key;
      const hint = atRoot && rootIsShape ? '__schema0' : key;
      const isWhole = Object.keys(root).length === 1;
      claimed.set(key, claim(hint, paths.get(key), atRoot && !rootIsShape, isWhole));
    }
    // A root-cycle `'#'` pointer force-hoists the whole schema (R7): the name
    // is claimed first, since the definitions can hold that pointer too, and
    // the caller gets a `$ref` to the component instead.
    const rootName = sawRootCycle ? claim('Schema', [], true, true) : undefined;
    const targetOf = (ref: string): string => {
      if (ref === '#' && rootName !== undefined) return `${COMPONENT_REF_PREFIX}${rootName}`;
      if (!ref.startsWith(DEFS_REF_PREFIX)) return ref;
      const key = ref.slice(DEFS_REF_PREFIX.length);
      return aliases.get(key) ?? `${COMPONENT_REF_PREFIX}${claimed.get(key)}`;
    };

    // Deliver each surviving def with its internal pointers rewritten.
    for (const [key, name] of claimed) {
      deliver(name, mapRefs(defs[key], targetOf) as unknown as OpenApiSchemaObject);
    }

    const mapped = mapRefs(root, targetOf);

    if (rootName !== undefined) {
      deliver(rootName, mapped as unknown as OpenApiSchemaObject);
      return { $ref: `${COMPONENT_REF_PREFIX}${rootName}` };
    }
    return mapped as unknown as OpenApiSchemaObject;
  }
}

/**
 * Convenience function for one-off Zod to OpenAPI conversion.
 *
 * @param schema - The Zod schema to convert
 * @returns The OpenAPI schema object
 * @throws {OpenApiDocumentOptionsError} reason `json-schema-defs` when a branded
 *   schema carries `$defs` or `definitions`
 * @since 0.1.0
 */
export function zodToOpenApi(schema: unknown): OpenApiSchemaObject {
  return new ZodToOpenApi().transform(schema);
}
