/**
 * Reads the schema shape once, when a validation middleware is built.
 *
 * Answers three build-time questions, each decided ONCE and never per request:
 *
 * - {@linkcode listFieldsOf} — which top-level fields take a list, and
 *   whether they always do (`'list'`) or only when the key was repeated
 *   (`'maybe'`).
 * - {@linkcode topLevelFields} — the names the schema's top-level fields use.
 * - {@linkcode acceptsUndefinedBody} — whether the schema accepts an
 *   `undefined` body.
 *
 * Zod 4 and Zod Mini schemas are read through `_zod.def` (structural, so no
 * Zod import and no hard dependency). A schema this reader does not recognise
 * is read through `jsonSchemaOf` from `@setu-ts/common` when it carries a JSON
 * Schema brand; anything else is unknown, and unknown means "nothing is a
 * list, everything stays as it was". The reader never throws: a cyclic schema
 * terminates, and a throwing `lazy` getter reads as unknown.
 *
 * @module
 */
import { jsonSchemaOf } from '@setu-ts/common';

/**
 * How a field arrives from the wire.
 *
 * `'list'` — the field always holds every value the request sent, even one.
 * `'maybe'` — the field holds the list only when the key was repeated, and the
 * single value otherwise.
 *
 * @since 0.15.0
 */
export type FieldKind = 'list' | 'maybe';

/** Marker recorded while a node is being classified, so a cyclic schema ends. */
const IN_PROGRESS = false;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function internals(value: unknown): Record<string, unknown> | undefined {
  return record(record(value)?.['_zod']);
}

function defOf(value: unknown): Record<string, unknown> | undefined {
  return record(internals(value)?.['def']);
}

/** The wrapper kinds a field or an object may be found through. */
const WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'optional',
  'nonoptional',
  'nullable',
  'default',
  'prefault',
  'readonly',
  'catch',
]);

/** The option types that say nothing about the shape a present value has. */
const EMPTY_TYPES: ReadonlySet<string> = new Set(['null', 'undefined']);

/** The options of a union definition. */
function optionsOf(def: Record<string, unknown>): readonly unknown[] {
  return Array.isArray(def['options']) ? def['options'] : [];
}

/** Unwraps one transparent wrapper, or `undefined` when the node is not one. */
function unwrapOne(schema: unknown): unknown {
  const def = defOf(schema);
  if (def === undefined) return undefined;
  if (WRAPPER_TYPES.has(String(def['type']))) return def['innerType'];
  if (def['type'] === 'pipe') return def['in'];
  if (def['type'] === 'lazy') return lazyInner(def);
  return undefined;
}

/** Follows a `lazy` getter once; a throwing or missing getter reads as absent. */
function lazyInner(def: Record<string, unknown>): unknown {
  const getter = def['getter'];
  if (typeof getter !== 'function') return undefined;
  try {
    return (getter as () => unknown)();
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Top-level fields
// ---------------------------------------------------------------------------

/** The kind of every top-level field; `undefined` for a field that takes no list. */
type Fields = Map<string, FieldKind | undefined>;

/**
 * Lists the top-level fields of a schema: each name with its kind.
 *
 * The object is found through the transparent wrappers (optional, nullable,
 * default, prefault, readonly, catch, nonoptional, lazy, a pipe's `in`, each
 * side of an intersection, and each option of a union). A schema that is not a
 * recognised Zod object is read through `jsonSchemaOf` when it carries a JSON
 * Schema brand with `properties`; any other schema has no fields this reader
 * can name.
 *
 * @param schema - The schema to read
 * @returns The field names and their kinds; empty for an unknown schema
 * @since 0.15.0
 */
export function topLevelFields(schema: unknown): ReadonlyMap<string, FieldKind | undefined> {
  return fieldsOf(schema, new Set<unknown>());
}

/** Classifies every named schema of one object. */
function classifyAll(shape: Record<string, unknown>): Fields {
  return new Map(
    Object.entries(shape).map(([name, field]) => [name, classifyField(field, new Map())]),
  );
}

/** Merges the fields of several branches, combining the kinds of a shared name. */
function mergeFields(branches: readonly Fields[], combine: typeof combineKinds): Fields {
  const merged: Fields = new Map();
  for (const branch of branches) {
    for (const [name, kind] of branch) {
      merged.set(name, merged.has(name) ? combine([merged.get(name), kind]) : kind);
    }
  }
  return merged;
}

/** Walks one schema branch, following wrappers, to the fields it declares. */
function fieldsOf(schema: unknown, seen: Set<unknown>): Fields {
  let current = schema;
  while (current !== null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const def = defOf(current);
    const branch = (part: unknown): Fields => fieldsOf(part, new Set(seen));
    if (def?.['type'] === 'object') return classifyAll(record(def['shape']) ?? {});
    if (def?.['type'] === 'intersection') {
      return mergeFields([branch(def['left']), branch(def['right'])], intersectKinds);
    }
    if (def?.['type'] === 'union') return mergeFields(optionsOf(def).map(branch), combineKinds);
    const inner = unwrapOne(current);
    if (inner === null || typeof inner !== 'object') {
      return classifyAll(record(record(jsonSchemaOf(current))?.['properties']) ?? {});
    }
    current = inner;
  }
  return new Map();
}

// ---------------------------------------------------------------------------
// List fields
// ---------------------------------------------------------------------------

/**
 * Reads which top-level fields of a schema take a list.
 *
 * A field is `'list'` when it is an array or tuple, or a union (including a
 * discriminated or `xor` union, which Zod stores as `union`) of only those,
 * or a JSON Schema property whose type is `array` (possibly with `null`) or
 * whose `anyOf`/`oneOf` members are all arrays. An option that is only `null`
 * or `undefined` does not count, and a field that several options of a
 * top-level union declare is read from all of them. It is `'maybe'` when a union
 * has both a list and something else, when a JSON Schema `type` carries
 * `array` among other types, or when an `anyOf`/`oneOf` has some arrays. A
 * pipe whose `in` is a transform (Zod's `z.preprocess`) is neither, because
 * its wire input is the transform's output shape, not a list. Everything else
 * — including a schema this reader cannot read — is absent from the answer.
 *
 * @param schema - The schema to read
 * @returns Each list-taking field name with its kind; empty for an unknown schema
 * @since 0.15.0
 */
export function listFieldsOf(schema: unknown): ReadonlyMap<string, FieldKind> {
  const kinds = new Map<string, FieldKind>();
  for (const [name, kind] of topLevelFields(schema)) {
    if (kind !== undefined) kinds.set(name, kind);
  }
  return kinds;
}

/**
 * Classifies one field schema, memoised per node so a cyclic schema ends and
 * a shared subnode is read once. `IN_PROGRESS` marks a node on the current
 * walk: a cycle contributes "not a list" for the inner call, and the outer
 * node still classifies by its other branches.
 */
function classifyField(
  schema: unknown,
  cache: Map<unknown, FieldKind | undefined | typeof IN_PROGRESS>,
): FieldKind | undefined {
  if (cache.has(schema)) {
    const cached = cache.get(schema);
    return cached === IN_PROGRESS ? undefined : cached;
  }
  const kind = computeFieldKind(schema, cache);
  // The walk marks every wrapper it goes through; a wrapper used again reads
  // the same answer.
  let node: unknown = schema;
  while (cache.get(node) === IN_PROGRESS) {
    cache.set(node, kind);
    node = unwrapOne(node);
  }
  return kind;
}

/** Records a finished classification and returns it. */
function finish(
  cache: Map<unknown, FieldKind | undefined | typeof IN_PROGRESS>,
  node: unknown,
  kind: FieldKind | undefined,
): FieldKind | undefined {
  cache.set(node, kind);
  return kind;
}

/**
 * Computes the kind of one node. Wrapper chains are followed iteratively —
 * every node the walk reaches goes through the cache, so a cyclic chain ends
 * — and only the branching kinds (union, intersection) recurse.
 */
function computeFieldKind(
  schema: unknown,
  cache: Map<unknown, FieldKind | undefined | typeof IN_PROGRESS>,
): FieldKind | undefined {
  let current = schema;
  while (current !== null && typeof current === 'object') {
    if (cache.has(current)) {
      const cached = cache.get(current);
      return cached === IN_PROGRESS ? undefined : cached;
    }
    cache.set(current, IN_PROGRESS);
    const def = defOf(current);
    switch (def?.['type']) {
      case 'array':
      case 'tuple':
        return finish(cache, current, 'list');
      case 'union': {
        // `null` and `undefined` never arrive as a wire value of their own, so
        // an option that is only one of them does not decide the kind.
        const options = optionsOf(def).filter(
          (option) => !EMPTY_TYPES.has(String(defOf(option)?.['type'])),
        );
        return finish(
          cache,
          current,
          combineKinds(options.map((option) => classifyField(option, cache))),
        );
      }
      case 'intersection':
        return finish(cache, current, classifyIntersection(def, cache));
      case 'pipe': {
        const input = def['in'];
        // `z.preprocess` builds a pipe whose `in` is a transform: the wire
        // value reaches the transform, whose shape says nothing about lists.
        if (defOf(input)?.['type'] === 'transform') return finish(cache, current, undefined);
        current = input;
        continue;
      }
      default: {
        const inner = unwrapOne(current);
        if (inner === null || typeof inner !== 'object') {
          // A node the Zod walk cannot read is classified by its JSON Schema
          // when it carries the brand — the properties read out of a branded
          // object schema do, their values do not — and by its own shape
          // otherwise, which reads the same as unknown for every schema
          // without JSON Schema markers.
          return finish(
            cache,
            current,
            classifyJsonSchema(jsonSchemaOf(current) ?? record(current)),
          );
        }
        current = inner;
      }
    }
  }
  return undefined;
}

/** Classifies both sides of an intersection. */
function classifyIntersection(
  def: Record<string, unknown>,
  cache: Map<unknown, FieldKind | undefined | typeof IN_PROGRESS>,
): FieldKind | undefined {
  return intersectKinds([classifyField(def['left'], cache), classifyField(def['right'], cache)]);
}

/**
 * Combines the kinds of several branches: all list means the value always
 * arrives as a list; any list or maybe means it sometimes does.
 */
function combineKinds(kinds: readonly (FieldKind | undefined)[]): FieldKind | undefined {
  if (kinds.length === 0) return undefined;
  return kinds.every((kind) => kind === 'list')
    ? 'list'
    : kinds.some((kind) => kind !== undefined)
      ? 'maybe'
      : undefined;
}

/** Combines the kinds of schemas that must all hold: one list makes it a list. */
function intersectKinds(kinds: readonly (FieldKind | undefined)[]): FieldKind | undefined {
  return kinds.includes('list') ? 'list' : combineKinds(kinds);
}

/** Classifies one property of a JSON Schema object. */
function classifyJsonSchema(json: object | undefined): FieldKind | undefined {
  const schema = record(json);
  if (schema === undefined) return undefined;
  const type = schema['type'];
  if (type === 'array') return 'list';
  if (Array.isArray(type)) {
    if (!type.includes('array')) return undefined;
    return type.every((entry) => entry === 'array' || entry === 'null') ? 'list' : 'maybe';
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const options = schema[key];
    if (Array.isArray(options)) {
      const present = options.map(record).filter((option) => option?.['type'] !== 'null');
      const combined = combineKinds(present.map((option) => classifyJsonSchema(option)));
      if (combined !== undefined) return combined;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Optional body
// ---------------------------------------------------------------------------

/**
 * Decides once whether a body schema accepts `undefined`: the outermost Zod
 * optional, default, prefault or catch wrapper — found through the transparent
 * nullable, readonly, lazy and pipe `in` wrappers — accepts it. Any other
 * schema, including one this reader cannot read, requires a body.
 *
 * @param schema - The body schema to read
 * @returns `true` when a request with no body validates `undefined`
 * @since 0.15.0
 */
export function acceptsUndefinedBody(schema: unknown): boolean {
  const seen = new Set<unknown>();
  let current = schema;
  while (current !== null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const def = defOf(current);
    switch (def?.['type']) {
      case 'optional':
      case 'default':
      case 'prefault':
      case 'catch':
        return true;
      case 'nullable':
      case 'readonly':
        current = def['innerType'];
        continue;
      case 'pipe':
        current = def['in'];
        continue;
      case 'lazy':
        current = lazyInner(def);
        continue;
      default:
        return false;
    }
  }
  return false;
}
