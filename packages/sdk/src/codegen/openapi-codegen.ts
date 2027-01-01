/**
 * Pure OpenAPI 3.1 to TypeScript client source generator.
 *
 * `generateOpenApiClient` accepts an `SdkOpenApiDocument` and returns a
 * deterministic TypeScript source string with zero I/O.
 *
 * @module
 * @since 0.1.0
 */

import { checks } from '../http/client-checks.ts';
import { OpenApiCodegenError } from '../errors.ts';
import { validateIdempotencyHeaderName } from '../http/idempotency-key.ts';
import type {
  SdkOpenApiDocument,
  SdkOpenApiOperation,
  SdkOpenApiParameter,
  SdkOpenApiPathItem,
  SdkOpenApiRequestBody,
  SdkOpenApiResponse,
  SdkOpenApiSchema,
} from './openapi-types.ts';

/** Options for `generateOpenApiClient`. */
export interface OpenApiCodegenOptions {
  /** Name of the exported factory function. Defaults to `'createApi'`. */
  readonly factoryName?: string;
  /** Import specifier for SDK types. Defaults to `'@setu-ts/sdk'`. */
  readonly sdkImport?: string;
  /**
   * Name of the exported interface describing the generated client, and the
   * factory's return type. Defaults to `'Api'`.
   *
   * The factory needs a written-out return type or JSR rejects the generated
   * file as a slow type, which blocks `.d.ts` generation — so a consumer could
   * not publish a package containing it. Naming the interface is also the only
   * way a consumer can name the client's type at all.
   *
   * Configure it when a component schema in the document is already called
   * `Api`: every emitted type name is claimed from one registry, so the clash
   * throws rather than emitting two declarations of one name.
   */
  readonly apiTypeName?: string;
}

interface ResolvedOptions {
  readonly factoryName: string;
  readonly sdkImport: string;
  readonly apiTypeName: string;
}

function resolveOptions(options?: OpenApiCodegenOptions): ResolvedOptions {
  options = checks.object('options', options);
  return {
    factoryName: checks.text('factoryName', options?.factoryName) ?? 'createApi',
    sdkImport: checks.text('sdkImport', options?.sdkImport) ?? '@setu-ts/sdk',
    apiTypeName: checks.text('apiTypeName', options?.apiTypeName) ?? 'Api',
  };
}

const GENERATED_TYPE_GLOBALS: ReadonlySet<string> = new Set(['Promise', 'Record', 'PropertyKey']);

/** Registry for the generated module's imports, types, functions and helpers. */
class TypeNameRegistry {
  readonly #claimed = new Map<string, string>();
  readonly components = new Map<string, string>();

  /**
   * Claims `name` on behalf of `origin`.
   *
   * @param name - The emitted TypeScript identifier
   * @param origin - What the name was derived from, for the diagnostic
   * @returns The same `name`
   * @throws {OpenApiCodegenError} When another origin already claimed it
   */
  claim(name: string, origin: string): string {
    const previous = this.#claimed.get(name);
    if (previous !== undefined) {
      throw new OpenApiCodegenError(
        `Duplicate generated name '${name}': '${previous}' and '${origin}'`,
      );
    }
    this.#claimed.set(name, origin);
    return name;
  }

  /**
   * Allocates a generated name using its preferred spelling, an alternate, then a numeric suffix.
   *
   * @param preferred - Preferred generated name
   * @param origin - Source of the generated declaration
   * @param alternate - Optional second spelling
   * @returns An available name claimed by this declaration
   */
  claimHoisted(preferred: string, origin: string, alternate?: string): string {
    if (!this.#claimed.has(preferred)) return this.claim(preferred, origin);
    if (alternate !== undefined && !this.#claimed.has(alternate)) {
      return this.claim(alternate, origin);
    }
    const base = alternate ?? preferred;
    let n = 2;
    while (this.#claimed.has(`${base}${n}`)) n++;
    return this.claim(`${base}${n}`, origin);
  }
}

const RESERVED = new Set([
  'abstract',
  'arguments',
  'as',
  'async',
  'await',
  'boolean',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'eval',
  'export',
  'extends',
  'false',
  'final',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'native',
  'new',
  'null',
  'of',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'sync',
  'this',
  'throw',
  'throws',
  'transient',
  'true',
  'try',
  'typeof',
  'undefined',
  'var',
  'void',
  'volatile',
  'while',
  'with',
  'yield',
]);

/**
 * Split a raw name into identifier parts on every run of characters outside
 * `[A-Za-z0-9]`.
 *
 * The leading `.../` strip discards a `$ref` pointer prefix such as
 * `#/components/schemas/`, keeping only the component name.
 */
function identifierParts(raw: string): string[] {
  return raw
    .replace(/^.*\//, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

/**
 * Prefix a leading digit run so the result is a legal identifier, and escape a
 * reserved word. Falls back to `fallback` when nothing survives sanitization.
 */
function finishIdentifier(joined: string, fallback: string): string {
  let result = joined.replace(/^[0-9]+/, (digits) => `n${digits}`);
  if (RESERVED.has(result)) result = `_${result}`;
  return result || fallback;
}

/**
 * Derive a safe lower-camelCase TypeScript identifier for a value (an operation
 * method, a parameter, a path variable).
 *
 * Interior casing of each part is PRESERVED — only the boundary characters are
 * re-cased — so `listUsers` stays `listUsers` and `get-users-{id}` becomes
 * `getUsersId`. Lower-casing whole parts would both mangle familiar names and
 * manufacture false collisions between `getUserId` and `getUserID`.
 */
export function sanitizeIdentifier(raw: string): string {
  const joined = identifierParts(raw)
    .map((part, i) =>
      i === 0
        ? part.charAt(0).toLowerCase() + part.slice(1)
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join('');
  return finishIdentifier(joined, 'operation');
}

/**
 * Derive a safe PascalCase TypeScript identifier for a TYPE (a component schema
 * or a generated argument interface).
 *
 * Types are PascalCase by convention, and using a distinct casing from
 * {@linkcode sanitizeIdentifier} keeps a component named `User` from reading as
 * the value `user` in generated source.
 */
export function sanitizeTypeName(raw: string): string {
  const joined = identifierParts(raw)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return finishIdentifier(joined, 'Schema');
}

// Control characters, lone surrogates, line and paragraph separators, and the
// characters that change text direction. U+2E2F is the one character in a name
// Prettier unquotes and TypeScript then refuses. Every other character stays as
// the document has it, so ordinary names in any language are unchanged.
const ESCAPED = /[\p{Cc}\p{Cs}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2E2F]/gu;

/** Writes those characters as `\uXXXX`, which reads back as the same text in a string. */
function escapeCharacters(text: string): string {
  return text.replace(ESCAPED, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function escapeSingleQuote(s: string): string {
  return escapeCharacters(
    s
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t'),
  );
}

/**
 * Escape document text for emission inside a single-line block comment.
 *
 * `escapeSingleQuote` is the wrong escaper here: it neutralizes string-literal
 * delimiters, which a comment does not care about, and leaves a comment
 * terminator intact. An `operationId` carrying one therefore closed the comment
 * early and injected the remainder as executable code into the generated factory
 * body — a payload that type-checked and ran, so neither `deno check` nor a
 * glance at the spec caught it.
 *
 * Escaping the slash of every terminator is sufficient and keeps the text
 * legible. Line breaks are collapsed so a multi-line value cannot break out of
 * the single-line comment either.
 */
function escapeBlockComment(text: string): string {
  return escapeCharacters(text.replace(/[\r\n]+/g, ' ').replace(/\*\//g, '*\\/'));
}

function renderLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return `'${escapeSingleQuote(value)}'`;
  return 'unknown';
}

/**
 * The empty-object type emitted where a schema describes an object that admits
 * NO properties (`additionalProperties: false` with none declared).
 *
 * Not `{}`: in TypeScript that means "anything but `null`/`undefined`", the
 * opposite of what the schema says, and `deno lint`'s `ban-types` rejects it —
 * which is the only reason the generator used to emit a blanket
 * `deno-lint-ignore-file`.
 */
const EMPTY_OBJECT_TYPE = 'Record<PropertyKey, never>';

/** One level of generated indentation. Two spaces, matching `deno fmt`. */
const INDENT = '  ';

/**
 * The line width `deno fmt` uses, and the width every scaffolded project's
 * emitted `fmt` config sets (`deno.json` `fmt.lineWidth`).
 */
const LINE_WIDTH = 100;

/**
 * Renders a function or method signature, wrapping its parameter list exactly
 * the way `deno fmt` does when the one-line form exceeds
 * {@linkcode LINE_WIDTH}.
 *
 * ONE implementation, used by both the `Api` interface pass and the factory's
 * method pass, so the two cannot disagree about where a line breaks — the
 * M70h `renderList` lesson, where a second copy with a guessed width emitted
 * 123-column lines that failed the generated project's own `fmt` gate.
 *
 * A zero-parameter signature is never wrapped: `deno fmt` cannot break an
 * empty list either, so a long one stays long in both.
 *
 * @param indent - Leading whitespace for the signature's first line
 * @param prefix - Everything before the `(` (`function foo`, or just `foo`)
 * @param params - Rendered parameter declarations
 * @param suffix - Everything after the `)` (`: Promise<…> {` or `: Promise<…>;`)
 * @returns The emitted lines
 */
function renderSignature(
  indent: string,
  prefix: string,
  params: readonly string[],
  suffix: string,
): string[] {
  const single = `${indent}${prefix}(${params.join(', ')})${suffix}`;
  if (single.length <= LINE_WIDTH || params.length === 0) return [single];
  return [
    `${indent}${prefix}(`,
    ...params.map((p) => `${indent}${INDENT}${p},`),
    `${indent})${suffix}`,
  ];
}

/**
 * Renders an object index signature. A declared value type is written as one
 * rather than as `Record`, because only an index signature may refer back to
 * the type that contains it.
 */
function renderAdditional(
  ap: boolean | SdkOpenApiSchema,
  context: SchemaContext,
  depth: number,
): string {
  if (typeof ap === 'boolean') return ap ? 'Record<string, unknown>' : EMPTY_OBJECT_TYPE;
  // A one-line value does not depend on the depth; a longer one starts a line of its own.
  const value = renderSchema(ap, context, depth + 1);
  if (!value.includes('\n')) return `{ [key: string]: ${value} }`;
  return `{\n${INDENT.repeat(depth + 1)}[key: string]: ${value};\n${INDENT.repeat(depth)}}`;
}

interface SchemaContext {
  readonly types: TypeNameRegistry;
  readonly location: string;
  readonly path?: string;
  readonly method?: string;
  readonly seen?: ReadonlySet<SdkOpenApiSchema>;
  readonly parameterTypes?: ReadonlyMap<SdkOpenApiSchema, string>;
  readonly inlinedRefs?: ReadonlyMap<SdkOpenApiSchema, SdkOpenApiSchema>;
  /** Finished types of one parameter, by schema and then by depth. */
  readonly rendered?: Map<SdkOpenApiSchema, Map<number, string>>;
}

function schemaError(context: SchemaContext, message: string): OpenApiCodegenError {
  return new OpenApiCodegenError(`${context.location}: ${message}`, context.path, context.method);
}

function schemaTypes(schema: SdkOpenApiSchema): readonly string[] {
  if (schema.type !== undefined)
    return typeof schema.type === 'string' ? [schema.type] : schema.type;
  if (
    schema.properties !== undefined ||
    schema.required?.length ||
    schema.additionalProperties !== undefined
  ) {
    return ['object'];
  }
  if (schema.prefixItems !== undefined || schema.items !== undefined) return ['array'];
  return [];
}

function renderSchema(
  schema: SdkOpenApiSchema | undefined,
  context: SchemaContext,
  depth = 0,
): string {
  if (schema === undefined) return 'unknown';
  const parameterType = context.parameterTypes?.get(schema);
  if (parameterType !== undefined) return parameterType;
  const finished = context.rendered?.get(schema)?.get(depth);
  if (finished !== undefined) return finished;
  if (context.seen?.has(schema)) throw schemaError(context, 'Circular inline schema');
  const type = renderSchemaParts(schema, context, depth);
  if (context.rendered !== undefined) {
    const byDepth = context.rendered.get(schema) ?? new Map<number, string>();
    context.rendered.set(schema, byDepth.set(depth, type));
  }
  return type;
}

function renderSchemaParts(
  schema: SdkOpenApiSchema,
  context: SchemaContext,
  depth: number,
): string {
  const next = { ...context, seen: new Set([...(context.seen ?? []), schema]) };

  const parts: string[] = [];
  if (schema.$ref !== undefined) {
    const name = componentKey(schema.$ref, 'schemas');
    const type = name === undefined ? undefined : context.types.components.get(name);
    if (type === undefined) throw schemaError(context, `Invalid $ref: ${schema.$ref}`);
    const inline = context.inlinedRefs?.get(schema);
    parts.push(inline === undefined ? type : renderSchema(inline, next, depth));
  }

  if (schema.enum !== undefined || schema.const !== undefined) {
    const literal = (value: unknown): string => {
      const rendered = renderLiteral(value);
      if (rendered === 'unknown') throw schemaError(context, 'Unsupported enum or const value');
      return rendered;
    };
    if (schema.enum !== undefined) {
      parts.push([...new Set(schema.enum.map(literal))].join(' | ') || 'never');
    }
    if (schema.const !== undefined) parts.push(literal(schema.const));
  } else {
    const types = schemaTypes(schema);
    const base = types.map((type) => rtp(type, schema, next, depth));
    if (base.length > 0) parts.push(base.join(' | '));
  }

  for (const union of [schema.anyOf, schema.oneOf]) {
    if (union !== undefined) {
      const arms = new Set(union.map((arm) => renderSchema(arm, next, depth)));
      parts.push(arms.has('unknown') ? 'unknown' : [...arms].join(' | ') || 'never');
    }
  }
  if (schema.allOf !== undefined) {
    parts.push(...schema.allOf.map((arm) => renderSchema(arm, next, depth)));
  }

  const constraints = [...new Set(parts)].filter((part) => part !== 'unknown');
  if (constraints.length > 1 && schema.allOf !== undefined) {
    // An unconstrained object base adds nothing when allOf already provides an object.
    const hasObject = schema.allOf.some(
      (arm) => arm.type === 'object' || arm.properties !== undefined || arm.required !== undefined,
    );
    if (hasObject) {
      const index = constraints.indexOf('Record<string, unknown>');
      if (index !== -1) constraints.splice(index, 1);
    }
  }
  if (constraints.length <= 1) return constraints[0] ?? 'unknown';
  return constraints
    .map((part) => (hasTopLevelTypeOperator(part, '|') ? `(${part})` : part))
    .join(' & ');
}

/** Whether an array suffix needs parentheses around this rendered item type. */
function hasTopLevelTypeOperator(type: string, operators = '|&'): boolean {
  let depth = 0;
  let quote: string | undefined;
  for (let index = 0; index < type.length; index++) {
    const char = type[index]!;
    if (quote !== undefined) {
      if (char === '\\') index++;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if ('{([<'.includes(char)) depth++;
    else if ('})]>'.includes(char)) depth--;
    else if (depth === 0 && operators.includes(char)) return true;
  }
  return false;
}

function arrayOf(item: string): string {
  return hasTopLevelTypeOperator(item) ? `(${item})[]` : `${item}[]`;
}

/**
 * The tuple positions `maxItems` leaves room for, and the schema of the items
 * after them: `false` when none may follow, `undefined` when it is not stated.
 */
function reachableItems(schema: SdkOpenApiSchema): {
  readonly prefix: readonly SdkOpenApiSchema[];
  readonly rest: SdkOpenApiSchema['items'] | false;
} {
  if (schema.prefixItems === undefined) return { prefix: [], rest: schema.items };
  const prefix = schema.prefixItems.slice(0, schema.maxItems);
  const full = schema.maxItems !== undefined && schema.maxItems <= prefix.length;
  return { prefix, rest: full ? false : schema.items };
}

function renderArray(schema: SdkOpenApiSchema, context: SchemaContext, depth: number): string {
  const items = schema.items;
  const item =
    items === false
      ? 'never'
      : typeof items === 'object'
        ? renderSchema(items, context, schema.prefixItems === undefined ? depth : depth + 1)
        : context.parameterTypes === undefined
          ? 'unknown'
          : QUERY_VALUE_TYPE;
  if (schema.prefixItems === undefined) return arrayOf(item);
  const { prefix, rest } = reachableItems(schema);
  const parts = prefix.map((entry, index) => {
    const type = renderSchema(entry, context, depth + 1);
    if (index < (schema.minItems ?? 0)) return type;
    return hasTopLevelTypeOperator(type) ? `(${type})?` : `${type}?`;
  });
  if (rest !== false) {
    parts.push(`...${arrayOf(item)}`);
  }
  const tuple = `[${parts.join(', ')}]`;
  if (!tuple.includes('\n') && tuple.length + depth * INDENT.length <= LINE_WIDTH) return tuple;
  const inner = INDENT.repeat(depth + 1);
  return `[\n${parts.map((part) => `${inner}${part},`).join('\n')}\n${INDENT.repeat(depth)}]`;
}

function rtp(
  type: string,
  schema: SdkOpenApiSchema,
  context: SchemaContext,
  depth: number,
): string {
  switch (type) {
    case 'string':
      return schema.format === 'binary' ? 'globalThis.Blob' : 'string';
    case 'integer':
      return 'number';
    case 'number':
    case 'boolean':
    case 'null':
      return type;
    case 'array':
      return renderArray(schema, context, depth);
    case 'object':
      return ros(schema, context, depth);
    default:
      throw schemaError(context, `Unsupported schema type '${type}'`);
  }
}

function ros(
  schema: SdkOpenApiSchema,
  context: SchemaContext,
  depth = 0,
  jsonParts?: ReadonlyMap<string, string>,
): string {
  if (schema.properties || schema.required?.length) {
    const properties = schema.properties ?? {};
    const keys = Object.entries(properties);
    const required = schema.required ?? [];
    for (const key of required) {
      if (!Object.hasOwn(properties, key)) keys.push([key, {}]);
    }
    // An object type that declares no properties is the empty object, and
    // emitting `{\n\n}` for it is both `ban-types` and a lie about its meaning.
    //
    // `additionalProperties` still decides what the schema ACCEPTS, though, so
    // it is only the closed empty object when nothing else is allowed. Reading
    // `properties: {}` as closed regardless made two spellings of one schema
    // contradict each other: with the empty key it rendered
    // `Record<PropertyKey, never>`, which rejects every payload the schema
    // accepts, while without it the branch below rendered `Record<string, …>`.
    if (keys.length === 0) {
      if (schema.additionalProperties === undefined) return EMPTY_OBJECT_TYPE;
      return renderAdditional(schema.additionalProperties, context, depth);
    }

    const req = new Set(schema.required ?? []);
    // Properties sit one level deeper than the brace that opens them, and the
    // CLOSING brace sits back at the opening line's level — which is what
    // `deno fmt` produces and what the old fixed 4-space body did not.
    const inner = INDENT.repeat(depth + 1);
    const outer = INDENT.repeat(depth);
    const propLines: string[] = [];
    for (const [key, val] of keys) {
      const opt = req.has(key) ? '' : '?';
      const rendered = renderSchema(val, { ...context, location: `property '${key}'` }, depth + 1);
      const type = jsonParts?.has(key) ? `${rendered} | globalThis.Blob` : rendered;
      propLines.push(`${inner}'${escapeSingleQuote(key)}'${opt}: ${type};`);
    }
    const body = `{\n${propLines.join('\n')}\n${outer}}`;
    if (schema.additionalProperties !== undefined) {
      if (typeof schema.additionalProperties === 'boolean') {
        if (schema.additionalProperties) return `${body} & Record<string, unknown>`;
        return body;
      }
      return `${body} & ${renderAdditional(schema.additionalProperties, context, depth)}`;
    }
    return body;
  }
  if (schema.additionalProperties !== undefined) {
    return renderAdditional(schema.additionalProperties, context, depth);
  }
  return 'Record<string, unknown>';
}

interface ResolvedOperation extends Omit<SdkOpenApiOperation, 'requestBody' | 'responses'> {
  readonly requestBody?: SdkOpenApiRequestBody;
  readonly responses?: Record<string, SdkOpenApiResponse>;
}

interface OpEntry {
  readonly path: string;
  readonly method: string;
  readonly operation: ResolvedOperation;
  /** Path-item-level parameters merged with the operation's own (§`mergeParameters`). */
  readonly parameters: SdkOpenApiParameter[];
  readonly operationId: string;
  readonly safeName: string;
}

// Every operation slot declared on `SdkOpenApiPathItem`. `trace` belongs here:
// omitting it silently dropped a declared operation — no method emitted and no
// diagnostic — rather than generating it or rejecting it.
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

/** Decodes a local component reference's URI fragment and JSON Pointer token. */
function componentKey(ref: string, section: string): string | undefined {
  const prefix = `#/components/${section}/`;
  if (!ref.startsWith(prefix)) return undefined;
  let key: string;
  try {
    key = decodeURIComponent(ref.slice(prefix.length));
  } catch {
    return undefined;
  }
  if (key === '' || key.includes('/') || /~(?![01])/.test(key)) return undefined;
  return key.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveReference<T extends object>(
  value: T | { readonly $ref: string },
  section: string,
  components: Readonly<Record<string, T | { readonly $ref: string }>> | undefined,
  path: string,
  method: string,
): T {
  const seen = new Set<string>();
  let current = value;
  while ('$ref' in current && typeof current.$ref === 'string') {
    const ref = current.$ref;
    const key = componentKey(ref, section);
    if (key === undefined || components === undefined || !Object.hasOwn(components, key)) {
      throw new OpenApiCodegenError(`Invalid ${section} $ref: ${ref}`, path, method);
    }
    if (seen.has(key)) {
      throw new OpenApiCodegenError(`Circular ${section} $ref: ${ref}`, path, method);
    }
    seen.add(key);
    current = components[key]!;
  }
  return current as T;
}

/** Merges parameters by location and name, with operation parameters taking precedence. */
function mergeParameters(
  shared: readonly SdkOpenApiParameter[],
  own: readonly SdkOpenApiParameter[],
): SdkOpenApiParameter[] {
  const ownKeys = new Set(own.map((p) => `${p.in}:${p.name}`));
  return [...shared.filter((p) => !ownKeys.has(`${p.in}:${p.name}`)), ...own];
}

function resolveOperation(
  op: SdkOpenApiOperation,
  components: SdkOpenApiDocument['components'],
  path: string,
  method: string,
): ResolvedOperation {
  const { requestBody, responses, ...fields } = op;
  return {
    ...fields,
    ...(requestBody === undefined
      ? {}
      : {
          requestBody: resolveReference<SdkOpenApiRequestBody>(
            requestBody,
            'requestBodies',
            components?.requestBodies,
            path,
            method,
          ),
        }),
    ...(responses === undefined
      ? {}
      : {
          responses: Object.fromEntries(
            Object.entries(responses).map(([status, response]) => [
              status,
              resolveReference<SdkOpenApiResponse>(
                response,
                'responses',
                components?.responses,
                path,
                method,
              ),
            ]),
          ),
        }),
  };
}

function collectOperations(doc: SdkOpenApiDocument): OpEntry[] {
  const entries: OpEntry[] = [];
  const used = new Map<string, { orig: string; path: string; method: string }>();
  for (const [path, item] of Object.entries(doc.paths)) {
    if (item.$ref !== undefined) {
      throw new OpenApiCodegenError(
        `Unsupported path item $ref: ${item.$ref}`,
        path,
        HTTP_METHODS.find((method) => item[method]),
      );
    }
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op) continue;
      if (!op.operationId) {
        throw new OpenApiCodegenError('Missing operationId', path, method);
      }
      const operationName = sanitizeIdentifier(op.operationId);
      const safeName = SHADOWING_OPERATION_NAMES.has(operationName)
        ? `_${operationName}`
        : operationName;
      const existing = used.get(safeName);
      if (existing) {
        throw new OpenApiCodegenError(
          `Duplicate operation name '${safeName}': ${existing.orig} (${existing.method} ${existing.path}) and ${op.operationId}`,
          path,
          method,
        );
      }
      used.set(safeName, { orig: op.operationId, path, method });
      const resolve = (parameter: NonNullable<SdkOpenApiPathItem['parameters']>[number]) =>
        resolveReference<SdkOpenApiParameter>(
          parameter,
          'parameters',
          doc.components?.parameters,
          path,
          method,
        );
      entries.push({
        path,
        method,
        operation: resolveOperation(op, doc.components, path, method),
        parameters: mergeParameters(
          (item.parameters ?? []).map(resolve),
          (op.parameters ?? []).map(resolve),
        ),
        operationId: op.operationId,
        safeName,
      });
    }
  }
  return entries;
}

function splitParams(
  parameters: readonly SdkOpenApiParameter[],
  path: string,
  method: string,
  schemas: NonNullable<SdkOpenApiDocument['components']>['schemas'],
): {
  pathParams: SdkOpenApiParameter[];
  queryParams: SdkOpenApiParameter[];
  headerParams: SdkOpenApiParameter[];
  fixedHeaders: [string, string][];
  idempotencyHeader: string | undefined;
} {
  const pathParams: SdkOpenApiParameter[] = [];
  const queryParams: SdkOpenApiParameter[] = [];
  const headerParams: SdkOpenApiParameter[] = [];
  const fixedHeaders: [string, string][] = [];
  let idempotencyHeader: string | undefined;
  for (const p of parameters) {
    if (p.in === 'cookie') {
      throw new OpenApiCodegenError(
        `Unsupported parameter location 'cookie' for '${p.name}'`,
        path,
        method,
      );
    }
    if (p.in === 'path') pathParams.push(p);
    else if (p.in === 'query') queryParams.push(p);
    else {
      if (p['x-setu-idempotency-key'] === true) {
        const name = p.name;
        if (!validateIdempotencyHeaderName(name)) {
          throw new OpenApiCodegenError(
            `Invalid idempotency-key header name '${sanitizeFieldForMessage(p.name)}'`,
            path,
            method,
          );
        }
        if (p.required === true) {
          if (idempotencyHeader !== undefined) {
            throw new OpenApiCodegenError(
              'Operation declares more than one idempotency-key header',
              path,
              method,
            );
          }
          idempotencyHeader = name;
          continue;
        }
      }
      const values =
        p['x-setu-api-version'] === true ? enumThroughRefs(p.schema, schemas) : undefined;
      if (values?.length === 1 && typeof values[0] === 'string') {
        fixedHeaders.push([p.name, values[0]]);
        continue;
      }
      headerParams.push(p);
    }
  }
  return { pathParams, queryParams, headerParams, fixedHeaders, idempotencyHeader };
}

/**
 * Follows local `#/components/schemas/` references to the schema they name.
 * Stops at a missing target or a cycle and returns what it reached.
 *
 * @param schema - The schema as written
 * @param schemas - The document's component schemas
 * @returns The referenced schema, or `undefined` when a reference is dangling
 */
function resolveComponentRef(
  schema: SdkOpenApiSchema | undefined,
  schemas: Readonly<Record<string, SdkOpenApiSchema>> | undefined,
): SdkOpenApiSchema | undefined {
  const seen = new Set<SdkOpenApiSchema>();
  let current = schema;
  while (current?.$ref !== undefined) {
    if (seen.has(current)) return undefined;
    seen.add(current);
    current = componentSchema(current.$ref, schemas);
  }
  return current;
}

/** The component schema a local reference names, or `undefined`. */
function componentSchema(
  ref: string,
  schemas: Readonly<Record<string, SdkOpenApiSchema>> | undefined,
): SdkOpenApiSchema | undefined {
  const name = componentKey(ref, 'schemas');
  return name !== undefined && schemas !== undefined && Object.hasOwn(schemas, name)
    ? schemas[name]
    : undefined;
}

/**
 * The values allowed by every `enum` of a schema and of the schemas its
 * `$ref`s lead to: an `enum` beside a `$ref` applies together with the target's.
 */
function enumThroughRefs(
  schema: SdkOpenApiSchema | undefined,
  schemas: Readonly<Record<string, SdkOpenApiSchema>> | undefined,
): readonly unknown[] | undefined {
  const seen = new Set<SdkOpenApiSchema>();
  let values: readonly unknown[] | undefined;
  let current = schema;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const own: readonly unknown[] | undefined = current.enum;
    if (values === undefined) {
      values = own;
    } else if (own !== undefined) {
      const allowed = new Set(own);
      values = values.filter((value) => allowed.has(value));
    }
    current = current.$ref === undefined ? undefined : componentSchema(current.$ref, schemas);
  }
  return values;
}

/**
 * A document-supplied field name, made safe for an error message: control
 * characters are dropped and the length is bounded.
 *
 * @param field - The property name as written in the document
 * @returns The name for display
 */
function sanitizeFieldForMessage(field: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are what it drops
  const clean = field.replace(/[\u0000-\u001f\u007f]/g, '');
  return clean.length > 64 ? `${clean.slice(0, 64)}…` : clean;
}

function mediaTypeEssence(contentType: string): string {
  return contentType.split(';', 1)[0]!.trim().toLowerCase();
}

function isJsonEssence(essence: string): boolean {
  return essence === 'application/json' || essence.endsWith('+json');
}

function selectJsonPartType(contentTypes: string | undefined): string | undefined {
  let fallback: string | undefined;
  for (const entry of contentTypes?.split(',') ?? []) {
    const contentType = entry.trim();
    const essence = mediaTypeEssence(contentType);
    if (!isJsonEssence(essence)) continue;
    if (!essence.includes('*')) return contentType;
    // A MIME range can describe an encoding, but a part needs a concrete type.
    fallback = 'application/json';
  }
  return fallback;
}

function multipartType(schema: SdkOpenApiSchema | undefined): string | undefined {
  const type = schema?.type;
  if (!Array.isArray(type)) return type;
  const nonNullTypes = type.filter((entry) => entry !== 'null');
  if (nonNullTypes.length === 1) return nonNullTypes[0];
  if (nonNullTypes.length === 0 && type.length > 0) return 'null';
  return undefined;
}

function isBinaryString(schema: SdkOpenApiSchema | undefined): boolean {
  return multipartType(schema) === 'string' && schema?.format === 'binary';
}

type BodySchema =
  | { readonly schema: SdkOpenApiSchema | undefined; readonly encoding: 'json' }
  | {
      readonly schema: SdkOpenApiSchema;
      readonly encoding: 'multipart';
      readonly jsonParts: ReadonlyMap<string, string>;
    };

function getBodySchema(
  op: ResolvedOperation,
  path: string,
  method: string,
  schemas: Readonly<Record<string, SdkOpenApiSchema>> | undefined,
): BodySchema | undefined {
  if (!op.requestBody) return undefined;
  const rb = op.requestBody;
  if (!rb.content) return undefined;
  if (rb.content['application/json'] !== undefined) {
    // A body documented without a schema takes any JSON value.
    return { schema: rb.content['application/json'].schema ?? {}, encoding: 'json' };
  }
  const multipart = rb.content['multipart/form-data'];
  if (multipart !== undefined) {
    const schema = multipart.schema;
    // `multipart` sends a flat object of fields, so the body must BE one: a
    // primitive renders as a type the client cannot send, and a missing schema
    // would drop the body argument altogether.
    const resolved = resolveComponentRef(schema, schemas);
    // Aligned with `renderSchema`, which renders `enum`, `const`, `anyOf`,
    // `oneOf` and `allOf` BEFORE `type`, and properties without a type as
    // `unknown`. The whole body must also be non-null for `multipart?: object`.
    if (
      resolved === undefined ||
      multipartType(resolved) !== 'object' ||
      (Array.isArray(resolved.type) && resolved.type.includes('null')) ||
      resolved.enum !== undefined ||
      resolved.const !== undefined ||
      resolved.anyOf !== undefined ||
      resolved.oneOf !== undefined ||
      resolved.allOf !== undefined
    ) {
      throw new OpenApiCodegenError(
        'multipart/form-data request body schema is not an object of form fields: the generated method could not send it',
        path,
        method,
      );
    }
    const jsonParts = new Map<string, string>();
    for (const [field, raw] of Object.entries(resolved.properties ?? {})) {
      const value = resolveComponentRef(raw, schemas);
      const valueType = multipartType(value);
      // What the array can hold: its tuple positions and its `items`.
      const reachable = reachableItems(value ?? {});
      const elements =
        valueType === 'array'
          ? [...reachable.prefix, reachable.rest].map((element) =>
              typeof element === 'object' ? resolveComponentRef(element, schemas) : undefined,
            )
          : [];
      const contentType = selectJsonPartType(multipart.encoding?.[field]?.contentType);
      if (contentType !== undefined && !isBinaryString(value) && !elements.some(isBinaryString)) {
        jsonParts.set(field, contentType);
        continue;
      }
      // Without a JSON wrapper these shapes can never reach the wire.
      // Composed, enum and untyped fields can still hold a flat value.
      if (
        valueType === 'object' ||
        valueType === 'null' ||
        elements.some((element) => ['object', 'array', 'null'].includes(multipartType(element)!))
      ) {
        throw new OpenApiCodegenError(
          `multipart/form-data request body field '${sanitizeFieldForMessage(field)}' is not a flat form value: the generated method could not send it`,
          path,
          method,
        );
      }
    }
    // Widen the operation's own shape without altering a shared component alias.
    return {
      schema: jsonParts.size > 0 ? resolved : (schema ?? resolved),
      encoding: 'multipart',
      jsonParts,
    };
  }
  throw new OpenApiCodegenError(
    `request body media types ${Object.keys(rb.content).join(', ')} are not supported: the generated method would drop the body`,
    path,
    method,
  );
}

/** Whether the operation's request body is declared required. */
function isBodyRequired(op: ResolvedOperation): boolean {
  return op.requestBody?.required === true;
}

const HEADER_VALUE_TYPE = 'string | number | boolean | bigint';
const QUERY_VALUE_TYPE = `${HEADER_VALUE_TYPE} | globalThis.Date`;
const WIRE_SCALARS = new Set(['string', 'number', 'integer', 'boolean']);

/** What a parameter schema holds: whether it is a list, and whether its type is inlined. */
interface Inspection {
  readonly list: boolean;
  readonly changed: boolean;
}

function renderParameterType(
  parameter: SdkOpenApiParameter,
  context: SchemaContext,
  schemas: NonNullable<SdkOpenApiDocument['components']>['schemas'],
): { type: string; list: boolean; nullable: boolean } {
  const { in: location, schema, content, style } = parameter;
  const refuse = (reason: string): never => {
    throw schemaError(context, reason);
  };
  if (content !== undefined) refuse('Parameter content is unsupported');
  if (location === 'query' && style !== undefined && style !== 'form') {
    refuse(`Unsupported query style '${style}'`);
  }
  if (location !== 'query' && style !== undefined && style !== 'simple') {
    refuse(`Unsupported ${location} style '${style}'`);
  }
  if (schema === undefined) return { type: 'string', list: false, nullable: false };

  let nullable = false;
  const parameterTypes = new Map<SdkOpenApiSchema, string>();
  const inlinedRefs = new Map<SdkOpenApiSchema, SdkOpenApiSchema>();
  // Schemas can share parts, so each finished result is kept. A finished schema
  // reached no circular reference, or the parameter would have been refused.
  const inspected = {
    value: new Map<SdkOpenApiSchema, Inspection>(),
    item: new Map<SdkOpenApiSchema, Inspection>(),
  };
  const inspect = (
    node: SdkOpenApiSchema,
    item: boolean,
    ancestors: ReadonlySet<SdkOpenApiSchema>,
  ): Inspection => {
    const results = item ? inspected.item : inspected.value;
    const finished = results.get(node);
    if (finished !== undefined) return finished;
    if (ancestors.has(node)) refuse('Circular parameter schema');
    const result = inspectParts(node, item, ancestors);
    results.set(node, result);
    return result;
  };
  const inspectParts = (
    node: SdkOpenApiSchema,
    item: boolean,
    ancestors: ReadonlySet<SdkOpenApiSchema>,
  ): Inspection => {
    const seen = new Set(ancestors).add(node);
    let changed = false;
    let list = false;
    const accepts = (type: string) => {
      if (type !== 'null') return WIRE_SCALARS.has(type);
      if (location === 'path' || item) return false;
      nullable = true;
      return true;
    };

    if (node.$ref !== undefined) {
      const key = componentKey(node.$ref, 'schemas');
      const target =
        key !== undefined && schemas !== undefined && Object.hasOwn(schemas, key)
          ? schemas[key]
          : undefined;
      if (target === undefined) throw schemaError(context, `Invalid $ref: ${node.$ref}`);
      const resolved = inspect(target, item, seen);
      list = resolved.list;
      changed = resolved.changed;
      if (changed) inlinedRefs.set(node, target);
    }

    const arms = [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])];
    for (const arm of arms) {
      const result = inspect(arm, item, seen);
      changed ||= result.changed;
      list ||= result.list;
    }

    if (node.enum !== undefined || node.const !== undefined) {
      for (const value of node.enum ?? [node.const]) {
        if (!accepts(value === null ? 'null' : typeof value)) {
          refuse('Parameter literal cannot be sent');
        }
      }
      return { changed, list };
    }

    if (
      node.properties !== undefined ||
      node.required?.length ||
      node.additionalProperties !== undefined
    ) {
      refuse('Object parameter schemas cannot be sent');
    }
    const types = schemaTypes(node);
    for (const type of types) {
      if (type === 'array' && location === 'query' && !item) {
        list = true;
        const { prefix, rest } = reachableItems(node);
        if ((node.minItems ?? 0) < prefix.length) {
          refuse('Optional tuple positions cannot be sent as query items');
        }
        for (const entry of prefix) changed = inspect(entry, true, seen).changed || changed;
        if (typeof rest === 'object') changed = inspect(rest, true, seen).changed || changed;
        else if (rest !== false) changed = true;
      } else if (!accepts(type) || (type === 'string' && node.format === 'binary')) {
        refuse(`Unsupported ${location} parameter type '${type}'`);
      }
    }

    if (
      types.length === 0 &&
      node.$ref === undefined &&
      node.anyOf === undefined &&
      node.oneOf === undefined &&
      node.allOf === undefined
    ) {
      const fallback =
        node.format === 'date-time'
          ? location === 'path'
            ? 'string | globalThis.Date'
            : 'string'
          : location === 'path'
            ? 'string'
            : location === 'query'
              ? QUERY_VALUE_TYPE
              : HEADER_VALUE_TYPE;
      parameterTypes.set(node, fallback);
      changed = true;
    } else if (
      location === 'path' &&
      node.format === 'date-time' &&
      types.length === 1 &&
      types[0] === 'string' &&
      arms.length === 0 &&
      node.$ref === undefined
    ) {
      parameterTypes.set(node, 'string | globalThis.Date');
      changed = true;
    }
    return { changed, list };
  };

  const { list } = inspect(schema, false, new Set());
  const type = renderSchema(schema, {
    ...context,
    parameterTypes,
    inlinedRefs,
    rendered: new Map(),
  });
  return { type, list, nullable };
}

/** A parameter reduced to the two facts the emitter needs. */
interface RenderedParam {
  /** Sanitized identifier used in the generated signature or argument interface. */
  readonly name: string;
  /** Original wire name, preserved for the query key / header name. */
  readonly wireName: string;
  /** Rendered TypeScript type. */
  readonly type: string;
  readonly required: boolean;
  readonly joined: boolean;
  /** Whether the type admits `null`, which a header leaves out. */
  readonly nullable: boolean;
  readonly wildcard: boolean;
}

/**
 * Everything the two emission passes need about one operation, computed ONCE.
 *
 * Both the `*Args` interface pass and the method-body pass previously re-derived
 * parameters, body schema, and the args type name independently, so a change to
 * one rule had to be mirrored in the other to stay consistent.
 */
interface OpShape {
  readonly entry: OpEntry;
  readonly pathParams: RenderedParam[];
  readonly queryParams: RenderedParam[];
  readonly headerParams: RenderedParam[];
  /** Headers every call sends with a value the document fixes, such as the API version. */
  readonly fixedHeaders: readonly (readonly [string, string])[];
  readonly idempotencyHeader: string | undefined;
  readonly bodyType: string | undefined;
  readonly bodyRequired: boolean;
  readonly bodyEncoding: 'json' | 'multipart' | undefined;
  readonly jsonParts: ReadonlyMap<string, string> | undefined;
  readonly argsTypeName: string;
  /** True when the operation has any `opts` field at all. */
  readonly hasArgs: boolean;
  /**
   * True when at least one `opts` field is required, which makes the `opts`
   * parameter itself required — otherwise a caller could omit `opts` entirely
   * and skip a required query parameter or a required request body.
   */
  readonly argsRequired: boolean;
  readonly returnType: string;
  readonly binaryResponse: boolean;
  /**
   * Declared non-2xx responses, as `{ status, body }` arms.
   *
   * Empty when the document declares none, in which case no error union and no
   * guard is emitted for the operation — an exported type nothing references
   * is dead surface.
   */
  readonly errorArms: readonly {
    readonly status: number;
    /** The type written into the union arm — an alias name when one was needed. */
    readonly type: string;
  }[];
  /**
   * Multi-line types hoisted out of this operation's own use sites.
   *
   * Emitted as exported aliases ahead of everything that references them, so no
   * object literal is ever written at an indentation `deno fmt` disagrees with.
   */
  readonly aliases: readonly HoistedAlias[];
  /** Name of the emitted error union, claimed only when `errorArms` is non-empty. */
  readonly errorTypeName: string;
  /** Name of the emitted narrowing guard. */
  readonly errorGuardName: string;
}

/**
 * Parses a response key that names ONE concrete HTTP status.
 *
 * `parseInt` is unusable here: `parseInt('4XX', 10)` returns `4`, so a range
 * code passed a `Number.isFinite` guard and became a `status: 4` arm that no
 * response can ever carry — while a real `404` went unnarrowed. Only `default`
 * actually parses to `NaN`. The whole key must therefore match a status.
 *
 * @param code - The response key from the document
 * @returns The status, or `undefined` for `default` and range codes such as `4XX`
 */
function parseStatusCode(code: string): number | undefined {
  return /^[1-5][0-9]{2}$/.test(code) ? Number(code) : undefined;
}

/** Exact redirect statuses that the Fetch transport follows automatically. */
function isAutoFollowRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** Whether a response key may describe a redirect followed by the transport. */
function isRedirectResponseCode(code: string): boolean {
  if (code === '3XX') return true;
  const status = parseStatusCode(code);
  return status !== undefined && isAutoFollowRedirectStatus(status);
}

/** A rendered type lifted out of its use site into its own exported alias. */
interface HoistedAlias {
  readonly name: string;
  readonly body: string;
}

/**
 * Keep a rendered type on ONE line, hoisting a multi-line one into an alias.
 *
 * An emitted type lands at several indentation levels — an `Args` member, an
 * `Api` signature, and the `client.request<…>` type argument — and the SAME
 * rendered string is used at more than one of them, so NO single indent is
 * correct for a multi-line object literal. `deno fmt` reindents it and the
 * generated file then fails the `fmt` gate every scaffolded project runs, which
 * is the whole of X11-9. Hoisting removes the question: every reference is a
 * single-line name, and the shape also becomes nameable by a consumer.
 *
 * This function is also the SINGLE OWNER of how a hoisted alias is NAMED, and
 * that ownership is load-bearing rather than tidy. Every alias here names an
 * anonymous inline schema the document never named, so a name collision is the
 * generator's problem to solve — it allocates through
 * {@linkcode TypeNameRegistry.claimHoisted} instead of throwing, which is what
 * M99c's V7-6 turns on. Letting each call site decide that for itself is the
 * exact split the emission block below warns about: "splitting emission per
 * source is what let the multi-line indent defect survive in three of them
 * while the fourth was correct." A new hoist site therefore gets the rule by
 * construction, because hoisting IS this function.
 *
 * @param rendered - The rendered type
 * @param types - Registry the alias name is allocated from, only when hoisting
 * @param preferred - Today's name, tried first so no alias that generates
 *   today is renamed
 * @param origin - What the name was derived from, for the diagnostic
 * @param aliases - Collector the alias is appended to
 * @param alternate - Second candidate; only the success-response arm passes
 *   one (`…Response<status>Body`), where it reads correctly beside a component
 *   of the same name — the numeric form there (`…Response2002`) reads as a
 *   status code
 * @returns `rendered` when single-line, else the allocated alias name
 */
function hoistMultiline(
  rendered: string,
  types: TypeNameRegistry,
  preferred: string,
  origin: string,
  aliases: HoistedAlias[],
  alternate?: string,
): string {
  if (!rendered.includes('\n')) return rendered;
  const claimed = types.claimHoisted(preferred, origin, alternate);
  aliases.push({ name: claimed, body: rendered });
  return claimed;
}

/**
 * Collects an operation's declared non-2xx responses, redirects included.
 *
 * `getSuccessTypes` reads only 2xx, so a document's 4xx schemas — the part a
 * client most needs help with — typed nothing at all: a non-2xx throws
 * `HttpClientError`, whose `body` is `unknown`.
 *
 * @param op - The operation
 * @param path - Path, for diagnostics
 * @param method - Method, for diagnostics
 * @returns One arm per declared non-2xx status, in ascending order
 */
function getErrorArms(
  op: ResolvedOperation,
  path: string,
  method: string,
  operationId: string,
  types: TypeNameRegistry,
  aliases: HoistedAlias[],
): OpShape['errorArms'] {
  if (!op.responses) return [];
  const arms: { status: number; type: string }[] = [];
  for (const [code, resp] of Object.entries(op.responses)) {
    // `default` and a range code such as `4XX` name no single status, so neither
    // can become a discriminated arm.
    // An auto-follow redirect status keeps its arm: Fetch returns the 3xx
    // itself when `Location` is absent, and `HttpClient` then throws
    // `HttpClientError` with that status. Only a FOLLOWED redirect is the
    // `unknown` success type.
    const status = parseStatusCode(code);
    if (status === undefined || (status >= 200 && status < 300)) continue;
    const bodies = new Set(
      Object.entries(resp.content ?? {})
        .filter(([media]) => isJsonEssence(mediaTypeEssence(media)))
        .map(([, media]) =>
          renderSchema(media.schema, { types, path, method, location: `response ${code}` }),
        ),
    );
    const rendered = bodies.has('unknown') ? 'unknown' : [...bodies].join(' | ') || 'unknown';

    // A multi-line body must be hoisted, or `deno fmt` reformats the union arm's
    // intersection into a leading-`&` block. `hoistMultiline` owns that rule for
    // every emitted type, not just this one.
    arms.push({
      status,
      type: hoistMultiline(
        rendered,
        types,
        `${sanitizeTypeName(operationId)}Error${status}Body`,
        `the ${status} response body of operation '${operationId}'`,
        aliases,
      ),
    });
  }
  return arms.sort((a, b) => a.status - b.status);
}

/** Operation names with a reserved generated spelling. */
const SHADOWING_OPERATION_NAMES: ReadonlySet<string> = new Set(['client', 'encodeURIComponent']);
const JSON_MULTIPART_BINDINGS = new Set(['globalThis', 'toJsonPart']);
const PATH_HELPER = 'encodePathArgument';
const QUERY_HELPER = 'joinQueryList';

/** Local bindings a positional path argument must leave available. */
const SHADOWING_PATH_ARGUMENT_NAMES: ReadonlySet<string> = new Set([
  'client',
  'opts',
  'request',
  'encodeURIComponent',
  PATH_HELPER,
  QUERY_HELPER,
]);

/** Keep positional path arguments clear of the generated factory and method locals. */
function pathArgumentName(raw: string, wrapsJsonParts = false): string {
  const name = sanitizeIdentifier(raw);
  return SHADOWING_PATH_ARGUMENT_NAMES.has(name) ||
    (wrapsJsonParts && JSON_MULTIPART_BINDINGS.has(name))
    ? `_${name}`
    : name;
}

/** Every `{placeholder}` name in a path template, in order of appearance. */
function pathPlaceholders(path: string): string[] {
  return [...path.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]!);
}

/**
 * Reject a path template and its declared `path` parameters disagreeing.
 *
 * Both directions are a defect that the generator used to emit silently:
 *
 * - A placeholder with NO declared parameter emitted `encodeURIComponent(id)`
 *   while the method signature had no `id`, so the generated file did not
 *   compile (`TS2304: Cannot find name 'id'`) — a failure that surfaced in the
 *   consumer's build with no hint at which operation caused it.
 * - A declared `in: 'path'` parameter NOT in the template emitted a positional
 *   argument that is never used, so a caller's value was silently dropped.
 */
function assertPathParamsMatchTemplate(
  path: string,
  method: string,
  pathParams: readonly SdkOpenApiParameter[],
  wrapsJsonParts: boolean,
): void {
  const placeholders = pathPlaceholders(path);

  // Compare on the DERIVED identifier: `buildPathLiteral` sanitizes each
  // placeholder, so `user-id` in the template is satisfied by a `user-id`
  // parameter, and two placeholders deriving onto one identifier are a
  // duplicate-argument defect of their own.
  const derivedDeclared = new Set<string>();
  for (const parameter of pathParams) {
    const name = pathArgumentName(parameter.name, wrapsJsonParts);
    if (derivedDeclared.has(name)) {
      throw new OpenApiCodegenError(
        `Path parameter '${parameter.name}' duplicates argument '${name}'`,
        path,
        method,
      );
    }
    derivedDeclared.add(name);
  }
  const seen = new Set<string>();

  for (const raw of placeholders) {
    const derived = pathArgumentName(raw, wrapsJsonParts);
    if (!derivedDeclared.has(derived)) {
      throw new OpenApiCodegenError(
        `Path template declares placeholder '{${raw}}' with no matching ` +
          `'in: path' parameter; the generated method would reference an undeclared '${derived}'`,
        path,
        method,
      );
    }
    if (seen.has(derived)) {
      throw new OpenApiCodegenError(
        `Path template has two placeholders deriving onto one argument '${derived}'`,
        path,
        method,
      );
    }
    seen.add(derived);
  }

  for (const p of pathParams) {
    if (!seen.has(pathArgumentName(p.name, wrapsJsonParts))) {
      throw new OpenApiCodegenError(
        `Parameter '${p.name}' is declared 'in: path' but does not appear in the path ` +
          `template; its value would be silently dropped`,
        path,
        method,
      );
    }
  }
}

function buildOpShape(
  entry: OpEntry,
  types: TypeNameRegistry,
  schemas: Readonly<Record<string, SdkOpenApiSchema>> | undefined,
): OpShape {
  const { path, method } = entry;
  const split = splitParams(entry.parameters, path, method, schemas);

  const aliases: HoistedAlias[] = [];
  const body = getBodySchema(entry.operation, path, method, schemas);
  const bodySchema = body?.schema;
  const multipartFields = body?.encoding === 'multipart' ? body.jsonParts : undefined;
  const jsonParts = multipartFields?.size ? multipartFields : undefined;
  assertPathParamsMatchTemplate(path, method, split.pathParams, jsonParts !== undefined);

  const render = (p: SdkOpenApiParameter, forcedRequired?: boolean): RenderedParam => {
    const location = `parameter '${p.name}'`;
    const { type, list, nullable } = renderParameterType(
      p,
      { types, path, method, location },
      schemas,
    );
    return {
      name:
        p.in === 'path'
          ? pathArgumentName(p.name, jsonParts !== undefined)
          : sanitizeIdentifier(p.name),
      wireName: p.name,
      type: hoistMultiline(
        type,
        types,
        `${sanitizeTypeName(entry.operationId)}${sanitizeTypeName(p.name)}Param`,
        `the '${p.name}' parameter of operation '${entry.operationId}'`,
        aliases,
      ),
      required: forcedRequired ?? p.required === true,
      joined: list && p.explode === false,
      nullable,
      wildcard: p['x-setu-wildcard'] === true,
    };
  };

  // OpenAPI requires `required: true` on a path parameter. Forcing it here also
  // prevents emitting `a?: string, b: string`, which is a TypeScript error
  // ("a required parameter cannot follow an optional parameter").
  const pathParams = split.pathParams.map((p) => render(p, true));
  const queryParams = split.queryParams.map((p) => render(p));
  const headerParams = split.headerParams.map((p) => render(p));

  const bodyContext = { types, path, method, location: 'request body' };
  const bodyType = bodySchema
    ? hoistMultiline(
        jsonParts
          ? ros(bodySchema, { ...bodyContext, seen: new Set([bodySchema]) }, 0, jsonParts)
          : renderSchema(bodySchema, bodyContext),
        types,
        `${sanitizeTypeName(entry.operationId)}Body`,
        `the request body of operation '${entry.operationId}'`,
        aliases,
      )
    : undefined;
  const bodyRequired = bodyType !== undefined && isBodyRequired(entry.operation);

  const errorArms = getErrorArms(entry.operation, path, method, entry.operationId, types, aliases);

  const success = getSuccessResponse(
    entry.operation,
    path,
    method,
    entry.operationId,
    types,
    aliases,
  );

  const hasArgs = queryParams.length > 0 || headerParams.length > 0 || bodyType !== undefined;

  // Query parameters, headers and the body are members of one object.
  const members = new Map<string, string>(bodyType === undefined ? [] : [['body', 'the body']]);
  for (const [kind, params] of [
    ['query parameter', queryParams],
    ['header', headerParams],
  ] as const) {
    for (const { name, wireName } of params) {
      const origin = `the ${kind} '${wireName}'`;
      const previous = members.get(name);
      if (previous !== undefined) {
        throw new OpenApiCodegenError(
          `${previous} and ${origin} would both be the argument '${name}'; rename one of them`,
          path,
          method,
        );
      }
      members.set(name, origin);
    }
  }

  return {
    entry,
    pathParams,
    queryParams,
    headerParams,
    fixedHeaders: [
      ...split.fixedHeaders,
      ...(typeof entry.operation['x-setu-accept'] === 'string'
        ? [['Accept', entry.operation['x-setu-accept']] as const]
        : []),
    ],
    idempotencyHeader: split.idempotencyHeader,
    bodyType: jsonParts ? `${bodyType} | globalThis.FormData` : bodyType,
    bodyRequired,
    bodyEncoding: body?.encoding,
    jsonParts,
    argsTypeName: hasArgs
      ? types.claim(
          sanitizeTypeName(entry.operationId) + 'Args',
          `arguments of operation '${entry.operationId}'`,
        )
      : sanitizeTypeName(entry.operationId) + 'Args',
    hasArgs,
    argsRequired:
      bodyRequired || queryParams.some((p) => p.required) || headerParams.some((p) => p.required),
    ...success,
    errorArms,
    aliases,
    errorTypeName:
      errorArms.length > 0
        ? types.claim(
            sanitizeTypeName(entry.operationId) + 'Error',
            `error responses of operation '${entry.operationId}'`,
          )
        : '',
    errorGuardName:
      errorArms.length > 0
        ? types.claim(
            `is${sanitizeTypeName(entry.operationId)}Error`,
            `the error guard of operation '${entry.operationId}'`,
          )
        : `is${sanitizeTypeName(entry.operationId)}Error`,
  };
}

function renderSuccessMediaType(
  mediaType: string,
  schema: SdkOpenApiSchema | undefined,
  context: SchemaContext,
): { type: string; binary: boolean } {
  const essence = mediaTypeEssence(mediaType);
  if (isJsonEssence(essence)) {
    return { type: renderSchema(schema, context), binary: false };
  }
  if (essence === '*/*' || essence === 'application/*') return { type: 'unknown', binary: false };
  if (essence === 'text/event-stream') return { type: 'void', binary: false };
  return { type: 'globalThis.Blob', binary: true };
}

function getSuccessResponse(
  op: ResolvedOperation,
  path: string,
  method: string,
  operationId: string,
  types: TypeNameRegistry,
  aliases: HoistedAlias[],
): Pick<OpShape, 'returnType' | 'binaryResponse'> {
  if (method === 'head') return { returnType: 'void', binaryResponse: false };
  const responses = op.responses ?? {};
  const rendered = new Map<string, string>();
  let binaryResponse = false;
  for (const [code, response] of Object.entries(responses)) {
    if (!/^2(?:[0-9]{2}|XX)$/.test(code)) continue;
    const media = Object.entries(response.content ?? {});
    if (code === '204' || code === '205') {
      rendered.set('void', code);
      continue;
    }
    if (media.length === 0) rendered.set('unknown', code);
    for (const [mediaType, value] of media) {
      const arm = renderSuccessMediaType(mediaType, value.schema, {
        types,
        path,
        method,
        location: `response ${code}`,
      });
      if (!rendered.has(arm.type)) rendered.set(arm.type, code);
      binaryResponse ||= arm.binary;
    }
  }
  // The followed target is selected at runtime through `Location`, so it stays
  // `unknown` — but whether the client reads a body at all is decided by the
  // declared 2xx media types above: an operation declaring `200 application/pdf`
  // beside a redirect must still set `binaryResponse`, or the client parses only
  // JSON and the PDF body is never read.
  if (Object.keys(responses).some(isRedirectResponseCode)) {
    return { returnType: 'unknown', binaryResponse };
  }
  if (rendered.has('unknown')) return { returnType: 'unknown', binaryResponse };
  const typeName = sanitizeTypeName(operationId);
  const union = Array.from(rendered, ([type, code]) =>
    hoistMultiline(
      type,
      types,
      `${typeName}Response${code}`,
      `the ${code} response body of operation '${operationId}'`,
      aliases,
      `${typeName}Response${code}Body`,
    ),
  );
  return { returnType: union.join(' | ') || 'unknown', binaryResponse };
}

/**
 * Render an OpenAPI path template as a TypeScript template-literal expression.
 *
 * Leading slashes are stripped so the emitted path is relative — `HttpClient`
 * rejects a leading-slash path. Every `{name}` placeholder is substituted and
 * percent-encoded, INCLUDING placeholders that share a segment with literal text
 * (`/files/{id}.json`); an anchored whole-segment match would emit `{id}.json`
 * as a literal and silently drop the substitution.
 */
function buildPathLiteral(
  path: string,
  indent: string,
  prefix: string,
  parameters: readonly RenderedParam[],
): string[] {
  const relative = path.replace(/^\/+/, '');
  // A colon in the first segment would otherwise read as an address scheme.
  const normalized = /^[^/]*:/.test(relative) ? `./${relative}` : relative;
  // `[^}]*` is non-greedy by construction, so `{a}x{b}` yields TWO placeholders
  // rather than one spanning the interior brace.
  const placeholder = /\{([^}]*)\}/g;
  // Literal chunks and substitutions in source order. Both forms below are
  // rendered from this ONE list, so they cannot describe different paths.
  const parts: { literal: boolean; text: string }[] = [];
  const argumentsByName = new Map(parameters.map((p) => [pathArgumentName(p.wireName), p]));
  let cursor = 0;
  for (let m = placeholder.exec(normalized); m !== null; m = placeholder.exec(normalized)) {
    if (m.index > cursor) {
      parts.push({ literal: true, text: normalized.slice(cursor, m.index) });
    }
    const raw = m[1]!;
    const parameter = argumentsByName.get(pathArgumentName(raw))!;
    const label = escapeSingleQuote(parameter.wireName);
    parts.push({
      literal: false,
      text: `${PATH_HELPER}(${parameter.name}, '${label}'${parameter.wildcard ? ', true' : ''})`,
    });
    cursor = m.index + m[0].length;
  }

  // A path with no placeholders needs no interpolation; emit a plain string
  // literal rather than a template literal that substitutes nothing.
  if (cursor === 0) return [`${indent}${prefix}'${escapeSingleQuote(normalized)}',`];
  if (cursor < normalized.length) {
    parts.push({ literal: true, text: normalized.slice(cursor) });
  }

  const template = parts
    .map((part) => (part.literal ? escapeTemplateLiteral(part.text) : `\${${part.text}}`))
    .join('');
  const single = `${indent}${prefix}\`${template}\`,`;
  if (single.length <= LINE_WIDTH) return [single];

  // Too long for one line. A template literal is NOT usable here: `deno fmt`
  // rewraps a long one by breaking at whichever `${` happens to fit, which no
  // generator can predict — so the emitted file would fail the `fmt` gate every
  // scaffolded project runs. An array `.join('')` is exactly equivalent (it
  // concatenates the same chunks in the same order, mixed segments included)
  // and wraps one element per line, a shape `deno fmt` leaves alone (probed).
  return [
    `${indent}${prefix}[`,
    ...parts.map((part) =>
      part.literal
        ? `${indent}${INDENT}'${escapeSingleQuote(part.text)}',`
        : `${indent}${INDENT}${part.text},`,
    ),
    `${indent}].join(''),`,
  ];
}

/**
 * Escape a LITERAL chunk of an emitted template literal.
 *
 * Applied only to the non-substitution text, before substitutions are spliced
 * in, so a backtick, a backslash, or a `${` that came from the source path
 * cannot break out of or inject into the emitted literal.
 */
function escapeTemplateLiteral(s: string): string {
  return escapeCharacters(s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$/g, '\\$'));
}

function renderJsonMultipart(
  fields: ReadonlyMap<string, string>,
  required: boolean,
  optsRef: string,
  indent: string,
): string[] {
  const lines: string[] = [];
  if (!required) lines.push(`${indent}...(${optsRef}.body === undefined ? {} : {`);
  const multipartIndent = required ? indent : indent + INDENT;
  const partIndent = multipartIndent + INDENT;
  lines.push(
    `${multipartIndent}multipart: opts.body instanceof globalThis.FormData ? opts.body : {`,
  );
  lines.push(`${partIndent}...opts.body,`);
  for (const [field, contentType] of fields) {
    const quoted = `'${escapeSingleQuote(field)}'`;
    // Use a computed key for __proto__ so the literal writes a form field.
    const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(field) && field !== '__proto__';
    const key = identifier ? field : `[${quoted}]`;
    const access = identifier ? `opts.body.${field}` : `opts.body[${quoted}]`;
    const check = `${partIndent}${key}: ${access} === undefined`;
    const wrap = `toJsonPart(${access}, '${escapeSingleQuote(contentType)}')`;
    const oneLine = `${check} ? undefined : ${wrap},`;
    if (oneLine.length <= LINE_WIDTH) lines.push(oneLine);
    else lines.push(check, `${partIndent}${INDENT}? undefined`, `${partIndent}${INDENT}: ${wrap},`);
  }
  lines.push(`${multipartIndent}},`);
  if (!required) lines.push(`${indent}}),`);
  return lines;
}

/**
 * Generate TypeScript client source from an OpenAPI 3.1 document.
 * Pure function with zero I/O and deterministic output.
 *
 * @param document - The OpenAPI document describing the operations to generate
 * @param options - Names and SDK import specifier for the generated module
 * @returns The generated TypeScript source
 * @throws {OpenApiCodegenError} For malformed or unsupported document constructs
 * @since 0.1.0
 */
export function generateOpenApiClient(
  document: SdkOpenApiDocument,
  options?: OpenApiCodegenOptions,
): string {
  const opts = resolveOptions(options);
  const operations = collectOperations(document);
  const schemas = document.components?.schemas;

  const lines: string[] = [];
  const L = (s: string = '') => lines.push(s);

  // Names are claimed, and shapes built, BEFORE anything is emitted: the import
  // line depends on whether any operation declares an error response, and a
  // component name must win a clash against a generated one.
  const types = new TypeNameRegistry();
  // The emitted import lines BIND these identifiers, so a component schema
  // named `ClientResponse` produced both an import and an `export type` of the
  // same name and the generated file did not compile. Reserved before anything
  // else is claimed, so the diagnostic names the collision instead.
  // `HttpClientError` is reserved unconditionally although its import is
  // conditional: the guard names that force it are claimed during shape
  // building, below, so whether it is needed is not yet known here — and the
  // name belongs to the SDK either way.
  for (const imported of [
    'ClientResponse',
    'IHttpClient',
    'HttpClientError',
    'OperationRequestOptions',
  ]) {
    types.claim(imported, 'an identifier imported from @setu-ts/sdk');
  }
  const apiTypeName = types.claim(sanitizeTypeName(opts.apiTypeName), 'the `apiTypeName` option');
  // The factory is a module-level VALUE, and a generated error guard is too, so
  // both share this namespace: `factoryName: 'isGetUserError'` beside an
  // operation deriving that guard emitted two functions of one name.
  // Claimed VERBATIM: the emitter writes `opts.factoryName` as given, so
  // sanitizing here would reserve `CreateApi` while emitting `createApi`.
  types.claim(opts.factoryName, 'the `factoryName` option');

  const definitions = Object.entries(schemas ?? {});
  for (const [name] of definitions) {
    const identifier = sanitizeTypeName(name);
    if (!GENERATED_TYPE_GLOBALS.has(identifier)) {
      types.components.set(name, types.claim(identifier, `component schema '${name}'`));
    }
  }
  for (const [name] of definitions) {
    const identifier = sanitizeTypeName(name);
    if (GENERATED_TYPE_GLOBALS.has(identifier)) {
      types.components.set(
        name,
        types.claimHoisted(`${identifier}Schema`, `component schema '${name}'`),
      );
    }
  }
  const componentLines = definitions.map(([name, schema]) => {
    const location = `component schema '${name}'`;
    const body = renderSchema(schema, { types, location });
    return `export type ${types.components.get(name)} = ${body};`;
  });

  const shapes = operations.map((entry) => buildOpShape(entry, types, schemas));
  const hasJsonParts = shapes.some((shape) => shape.jsonParts !== undefined);
  const hasPaths = shapes.some((shape) => shape.pathParams.length > 0);
  const hasWildcard = shapes.some((shape) =>
    shape.pathParams.some((parameter) => parameter.wildcard),
  );
  const hasJoinedQuery = shapes.some((shape) =>
    shape.queryParams.some((parameter) => parameter.joined),
  );
  const reservedBindings = new Set(operations.map((op) => op.safeName));
  const bindings = new Map<string, string>();
  for (const { safeName } of operations) {
    if (
      (hasJsonParts && JSON_MULTIPART_BINDINGS.has(safeName)) ||
      (hasPaths && safeName === PATH_HELPER) ||
      (hasJoinedQuery && safeName === QUERY_HELPER)
    ) {
      let binding = `_${safeName}`;
      while (reservedBindings.has(binding)) binding = `_${binding}`;
      reservedBindings.add(binding);
      bindings.set(safeName, binding);
    }
  }
  const operationBinding = (name: string): string => bindings.get(name) ?? name;
  if (hasPaths) types.claim(PATH_HELPER, 'the generated path helper');
  if (hasJoinedQuery) types.claim(QUERY_HELPER, 'the generated query helper');
  if (hasJsonParts) types.claim('toJsonPart', 'the generated multipart helper');
  if (hasPaths || hasJoinedQuery || hasJsonParts) {
    types.claim('globalThis', 'the global scope used by generated helpers');
  }
  const anyErrors = shapes.some((shape) => shape.errorArms.length > 0);
  const hasRedirects = operations.some((entry) =>
    Object.keys(entry.operation.responses ?? {}).some(isRedirectResponseCode),
  );

  // No lint pragma. The generator emits only lint-clean constructs, and a
  // NARROWED ignore cannot be emitted unconditionally either: `deno lint`
  // reports an ignore that matches nothing as `ban-unused-ignore`, so a named
  // rule would fail every document that does not trip it. The blanket form the
  // generator used to emit existed for `{}` alone, which `EMPTY_OBJECT_TYPE`
  // replaced.
  L('/**');
  L(' * Auto-generated SDK client. Do not edit manually.');
  if (hasRedirects) {
    L(' * Followed redirect target bodies are not described here and are typed as unknown.');
  }
  L(' */');
  L('');
  L(
    `import type { ClientResponse, IHttpClient, OperationRequestOptions } from '${opts.sdkImport}';`,
  );
  if (anyErrors) {
    // A VALUE import, not a type-only one: the generated guards narrow with
    // `instanceof`.
    L(`import { HttpClientError } from '${opts.sdkImport}';`);
  }
  L('');

  if (hasPaths) {
    const signature = hasWildcard ? ', wildcard = false' : '';
    L(`function ${PATH_HELPER}(value: unknown, name: string${signature}): string {`);
    L(`${INDENT}const { Date, String } = globalThis;`);
    L(`${INDENT}const text = value instanceof Date ? value.toISOString() : String(value ?? '');`);
    if (hasWildcard) {
      L(`${INDENT}if (wildcard) {`);
      L(`${INDENT.repeat(2)}return text`);
      L(`${INDENT.repeat(3)}.split('/')`);
      L(`${INDENT.repeat(3)}.map((part) => ${PATH_HELPER}(part, name))`);
      L(`${INDENT.repeat(3)}.join('/');`);
      L(`${INDENT}}`);
    }
    L(`${INDENT}if (text === '' || text === '.' || text === '..') {`);
    L(
      `${INDENT.repeat(2)}throw new globalThis.TypeError(\`Path argument '\${name}' ` +
        "must not be empty, '.' or '..'.`);",
    );
    L(`${INDENT}}`);
    L(`${INDENT}return globalThis.encodeURIComponent(text);`);
    L('}');
    L('');
  }

  if (hasJoinedQuery) {
    const scalar = types.claimHoisted('QueryListValue', 'the generated query helper value type');
    L(`type ${scalar} = ${QUERY_VALUE_TYPE};`);
    L('');
    L(`function ${QUERY_HELPER}(`);
    L(`${INDENT}value: ${scalar} | ${scalar}[] | null | undefined,`);
    L(`): ${scalar} | null | undefined {`);
    L(`${INDENT}if (!globalThis.Array.isArray(value)) return value;`);
    L(`${INDENT}if (value.length === 0) return undefined;`);
    L(`${INDENT}const { Date, String } = globalThis;`);
    L(`${INDENT}return value`);
    L(
      `${INDENT.repeat(2)}.map((item: ${scalar}) => ` +
        '(item instanceof Date ? item.toISOString() : String(item)))',
    );
    L(`${INDENT.repeat(2)}.join(',');`);
    L('}');
    L('');
  }

  if (hasJsonParts) {
    L('function toJsonPart(value: unknown, type: string): globalThis.Blob {');
    L(`${INDENT}return value instanceof globalThis.Blob`);
    L(`${INDENT.repeat(2)}? value`);
    L(`${INDENT.repeat(2)}: new globalThis.Blob([globalThis.JSON.stringify(value)], { type });`);
    L('}');
    L('');
  }

  if (componentLines.length > 0) {
    for (const line of componentLines) L(line);
    L('');
  }

  // Pass 0 — every hoisted type, ahead of everything that references it.
  //
  // One block for all four sources (a request body, a parameter, a success
  // response, an error body), because `hoistMultiline` is the single owner of
  // the rule; splitting emission per source is what let the multi-line indent
  // defect survive in three of them while the fourth was correct.
  const hoisted = shapes.flatMap((shape) => shape.aliases);
  if (hoisted.length > 0) {
    for (const alias of hoisted) L(`export type ${alias.name} = ${alias.body};`);
    L('');
  }

  // Pass 1 — the `*Args` interface for each operation that takes any.
  // Path parameters are deliberately excluded: they are positional function
  // arguments, since a path cannot be built without them.
  for (const shape of shapes) {
    // An operation with no args emits nothing here — not even a blank line, which
    // would leave a run of blank lines between the interfaces that do get emitted.
    if (!shape.hasArgs) continue;
    L(`export interface ${shape.argsTypeName} {`);
    for (const p of [...shape.queryParams, ...shape.headerParams]) {
      L(`${INDENT}${p.name}${p.required ? '' : '?'}: ${p.type};`);
    }
    if (shape.bodyType !== undefined) {
      L(`${INDENT}body${shape.bodyRequired ? '' : '?'}: ${shape.bodyType};`);
    }
    L('}');
    L('');
  }

  // Pass 2 — the error union and narrowing guard for each operation that
  // declares a non-2xx response.
  //
  // The union is discriminated on the literal `status`, which is what makes it
  // usable: `HttpClientError<A> | HttpClientError<B>` is NOT discriminated,
  // because `status` is `number` on both arms. Intersecting the runtime class
  // with the literal-status union gives both `instanceof` narrowing and a
  // `body` the compiler can tell apart.
  for (const shape of shapes) {
    if (shape.errorArms.length === 0) continue;
    type ErrorArm = { readonly status: number; readonly type: string };
    const arm = (a: ErrorArm) => `HttpClientError<${a.type}> & { readonly status: ${a.status} }`;
    // An over-width intersection has its own canonical `deno fmt` form: a
    // leading-`&` block, mirroring the leading-`|` one a union takes. Both are
    // stable at ANY length (probed), so the only decision is whether the
    // one-line form fits — measured off the emitted string, never estimated.
    // This matters at ordinary sizes: an operationId of ~17 characters with an
    // inline error body already pushes the single-arm declaration past 100.
    const armBlock = (a: ErrorArm, indent: string): [string, string] => [
      `${indent}& HttpClientError<${a.type}>`,
      `${indent}& { readonly status: ${a.status} }`,
    ];
    if (shape.errorArms.length === 1) {
      // A single-arm union is not a union: `deno fmt` strips the leading `|`
      // AND the parentheses, so emitting them would fail the fmt gate.
      const only = shape.errorArms[0]!;
      const oneLine = `export type ${shape.errorTypeName} = ${arm(only)};`;
      if (oneLine.length <= LINE_WIDTH) {
        L(oneLine);
      } else {
        L(`export type ${shape.errorTypeName} =`);
        const [head, tail] = armBlock(only, INDENT);
        L(head);
        L(`${tail};`);
      }
    } else {
      // Two or more arms: `deno fmt` ALWAYS breaks a union of parenthesized
      // intersections onto leading-`|` lines, even a short one (probed).
      L(`export type ${shape.errorTypeName} =`);
      shape.errorArms.forEach((a, i) => {
        const end = i === shape.errorArms.length - 1 ? ';' : '';
        const oneLine = `${INDENT}| (${arm(a)})${end}`;
        if (oneLine.length <= LINE_WIDTH) {
          L(oneLine);
          return;
        }
        L(`${INDENT}| (`);
        for (const line of armBlock(a, INDENT.repeat(2))) L(line);
        L(`${INDENT})${end}`);
      });
    }
    // The guard's own signature goes over width on operationId length ALONE,
    // with no inline schema involved, so it wraps through the same helper the
    // operation signatures use rather than a second mechanism.
    for (const line of renderSignature(
      '',
      `export function ${shape.errorGuardName}`,
      ['e: unknown'],
      `: e is ${shape.errorTypeName} {`,
    ))
      L(line);
    const clauses = shape.errorArms.map((a) => `e.status === ${a.status}`);
    const oneLine = `${INDENT}return e instanceof HttpClientError && (${clauses.join(' || ')});`;
    if (oneLine.length <= LINE_WIDTH) {
      L(oneLine);
    } else {
      // Five three-digit statuses already reach 140 columns, and `deno fmt`
      // rewraps a long `&&`/`||` chain in a shape no generator should try to
      // reproduce. The width here is MEASURED off the emitted string rather
      // than estimated from a prefix, and the wrapped form below is stable at
      // every arity (probed), so nothing depends on guessing.
      L(`${INDENT}if (!(e instanceof HttpClientError)) return false;`);
      L(`${INDENT}return (`);
      clauses.forEach((c, i) => {
        L(`${INDENT.repeat(2)}${c}${i === clauses.length - 1 ? '' : ' ||'}`);
      });
      L(`${INDENT});`);
    }
    L('}');
    L('');
  }

  // Pass 3 — the interface the factory returns.
  //
  // Without it `createApi` has an INFERRED return type, which JSR rejects as a
  // slow type: it blocks `.d.ts` generation, so a consumer could not publish a
  // package containing the generated file — while the file's own header tells
  // them not to edit it.
  L(`export interface ${apiTypeName} {`);
  for (const shape of shapes) {
    if (shape.entry.operation.deprecated === true) L(`${INDENT}/** @deprecated */`);
    const params = shape.pathParams.map((p) => `${p.name}: ${p.type}`);
    if (shape.hasArgs) {
      params.push(`opts${shape.argsRequired ? '' : '?'}: ${shape.argsTypeName}`);
    }
    params.push('request?: OperationRequestOptions');
    for (const line of renderSignature(
      INDENT,
      shape.entry.safeName,
      params,
      `: Promise<ClientResponse<${shape.returnType}>>;`,
    ))
      L(line);
  }
  L('}');
  L('');

  L(`export function ${opts.factoryName}(client: IHttpClient): ${apiTypeName} {`);

  // Pass 4 — the method for each operation.
  const i1 = INDENT;
  const i2 = INDENT.repeat(2);
  const i3 = INDENT.repeat(3);
  const i4 = INDENT.repeat(4);
  for (const shape of shapes) {
    const { entry, returnType } = shape;
    // `opts` is accessed unconditionally when required, so no optional chain.
    const optsRef = shape.argsRequired ? 'opts' : 'opts?';

    if (shape !== shapes[0]) L('');
    if (entry.operation.deprecated === true) {
      L(`${i1}/**`);
      L(`${i1} * ${escapeBlockComment(entry.operationId)}`);
      // A plain sentence, not the tag: the factory returns this function, and a tag here would make
      // the generated module use its own deprecated symbol (`no-deprecated` in strict lint presets).
      // Callers are flagged through the `@deprecated` interface member above.
      L(`${i1} * Deprecated operation.`);
      L(`${i1} */`);
    } else {
      L(`${i1}/** ${escapeBlockComment(entry.operationId)} */`);
    }

    const paramList = shape.pathParams.map((p) => `${p.name}: ${p.type}`);
    if (shape.hasArgs) {
      paramList.push(`opts${shape.argsRequired ? '' : '?'}: ${shape.argsTypeName}`);
    }

    paramList.push('request?: OperationRequestOptions');
    for (const line of renderSignature(
      i1,
      `${shape.pathParams.length ? 'async ' : ''}function ${operationBinding(entry.safeName)}`,
      paramList,
      `: Promise<ClientResponse<${returnType}>> {`,
    ))
      L(line);

    const awaitRequest = shape.pathParams.length ? 'await ' : '';
    L(`${i2}return ${awaitRequest}client.request<${returnType}>({`);
    L(`${i3}method: '${entry.method.toUpperCase()}',`);
    for (const line of buildPathLiteral(entry.path, i3, 'path: ', shape.pathParams)) {
      L(line);
    }

    if (shape.queryParams.length) {
      // No cast: the arg field is already declared with this parameter's rendered
      // type, so it assigns to `ClientRequest.query` directly. A cast here would
      // silence nothing and would hide a genuinely unassignable query type.
      const qParts = shape.queryParams.map((p) => {
        const wireName = escapeSingleQuote(p.wireName);
        const value = `${optsRef}.${p.name}`;
        return {
          key: wireName === '__proto__' ? `['${wireName}']` : `'${wireName}'`,
          name: wireName,
          value: p.joined ? `${QUERY_HELPER}(${value})` : value,
        };
      });
      const query = `${i3}query: { ${qParts.map((p) => `${p.key}: ${p.value}`).join(', ')} },`;
      if (query.length <= LINE_WIDTH) L(query);
      else {
        L(`${i3}query: {`);
        for (const p of qParts) {
          const key =
            /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p.name) && p.name !== '__proto__' ? p.name : p.key;
          L(`${i4}${key}: ${p.value},`);
        }
        L(`${i3}},`);
      }
    }
    const fixed = shape.fixedHeaders.map(
      ([name, value]) => `'${escapeSingleQuote(name)}': '${escapeSingleQuote(value)}'`,
    );
    if (shape.headerParams.length === 0) {
      if (fixed.length > 0) L(`${i3}headers: { ${fixed.join(', ')} },`);
    } else {
      // Built in an IIFE rather than an object literal so an omitted optional
      // header is absent entirely instead of present-and-`undefined`, and so a
      // non-string header value (an `integer` schema) is stringified.
      L(`${i3}headers: (() => {`);
      L(
        `${i4}const headers: Record<string, string> = {${
          fixed.length === 0 ? '' : ` ${fixed.join(', ')} `
        }};`,
      );
      for (const p of shape.headerParams) {
        const present = `${optsRef}.${p.name} !== undefined`;
        L(`${i4}if (${present}${p.nullable ? ` && ${optsRef}.${p.name} !== null` : ''}) {`);
        L(
          `${i4}${INDENT}headers['${escapeSingleQuote(
            p.wireName,
          )}'] = String(${optsRef}.${p.name});`,
        );
        L(`${i4}}`);
      }
      L(`${i4}return headers;`);
      L(`${i3}})(),`);
    }
    if (shape.idempotencyHeader !== undefined) {
      L(`${i3}idempotencyHeader: '${escapeSingleQuote(shape.idempotencyHeader)}',`);
    }
    if (shape.binaryResponse) L(`${i3}binaryResponse: true,`);
    if (shape.bodyType !== undefined) {
      if (shape.jsonParts !== undefined) {
        for (const line of renderJsonMultipart(shape.jsonParts, shape.bodyRequired, optsRef, i3)) {
          L(line);
        }
      } else if (shape.bodyEncoding === 'multipart' && !shape.bodyRequired) {
        L(`${i3}...(${optsRef}.body === undefined ? {} : { multipart: opts.body }),`);
      } else {
        L(`${i3}${shape.bodyEncoding}: ${optsRef}.body,`);
      }
    }

    for (const field of ['idempotencyKey', 'signal', 'timeoutMs']) {
      L(`${i3}...(request?.${field} === undefined ? {} : { ${field}: request.${field} }),`);
    }
    L(`${i2}});`);
    L(`${i1}}`);
  }

  L('');
  L(`${i1}return {`);
  for (const shape of shapes) {
    const name = shape.entry.safeName;
    const binding = operationBinding(name);
    L(binding === name ? `${i2}${name},` : `${i2}${name}: ${binding},`);
  }
  L(`${i1}};`);
  L('}');
  L('');

  return lines.join('\n');
}
