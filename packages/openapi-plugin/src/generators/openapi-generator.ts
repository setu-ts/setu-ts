import type {
  RouteInfo,
  RouteSchema,
  RouteValidationMetadata,
  SecurityRequirement,
} from '@setu-ts/common';
import {
  idempotencyMetadataOf,
  jsonSchemaOf,
  observeCallback,
  responseMetadataOf,
  securityMetadataOf,
  uploadMetadataOf,
  validationMetadataOf,
} from '@setu-ts/common';

import { constrains, isObjectSchema, objectFieldsOf } from './object-fields.ts';
import { checkGeneratorOptions } from './read-options.ts';
import type { ObjectFields } from './object-fields.ts';
import type { OpenApiSchemaObject } from '../transformers/zod-to-openapi.ts';
import {
  isStructuralShape,
  ZodToOpenApi,
  zodAcceptsUndefined,
} from '../transformers/zod-to-openapi.ts';
import type { SchemaIo } from '../transformers/zod-to-openapi.ts';
import {
  claimDeclaredOperationIds,
  DEFAULT_EXCLUDED_OWNERS,
  isRouteExcluded,
} from './declared-operation-ids.ts';
import { buildDocumentMetadata, validateDocumentMetadata } from './document-metadata.ts';
import {
  bodyShapesOf,
  fileFieldsIn,
  fileMetadataOf,
  formFileFieldsOf,
  formJsonFieldsOf,
  jsonFieldsIn,
} from './form-fields.ts';
import {
  collectErrorFacts,
  deriveErrorStatuses,
  documentsBearerChallenge,
  PROBLEM_DETAILS_SCHEMA,
} from './error-responses.ts';
import {
  apiKeyHeaderParameters,
  RESERVED_HEADER_NAMES,
  validateHeaderParameter,
} from './security-header.ts';
import { versionHeader, versionMediaTypes } from './version-selector.ts';
import { OpenApiDocumentOptionsError } from '../errors.ts';

/**
 * External documentation for an API or a document tag.
 * @since 0.13.0
 */
export interface OpenApiExternalDocs {
  /** Documentation URL. @since 0.13.0 */
  readonly url: string;
  /** Documentation description. @since 0.13.0 */
  readonly description?: string;
}

/**
 * A named document tag with optional description and documentation.
 * @since 0.13.0
 */
export interface OpenApiTag {
  /** Unique tag name within the document's tags list. @since 0.13.0 */
  readonly name: string;
  /** Tag description. @since 0.13.0 */
  readonly description?: string;
  /** External tag documentation. @since 0.13.0 */
  readonly externalDocs?: OpenApiExternalDocs;
}

/** Prefix of a component reference in the generated document. */
const COMPONENT_REF_PREFIX = '#/components/schemas/';

/**
 * The keywords of a declared upload body that the merged multipart body sets
 * itself (`type`, `properties`, `required`, `additionalProperties`) or that a
 * plain object never carries (`$ref`, `allOf`). Every other keyword of the
 * declared body is copied onto the merged body unchanged.
 */
const UPLOAD_BODY_OWN_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  '$ref',
  'allOf',
]);

/** A parameter segment of a registered route pattern, e.g. `:id`. */
const PATH_PARAM_PATTERN = /:([a-zA-Z_][a-zA-Z0-9_]*)/g;

/** The name of the parameter a `*` wildcard segment contributes. */
const WILDCARD_PARAM_NAME = 'wildcard';

/**
 * One path parameter a registered route pattern documents.
 */
interface PathParameterSpec {
  /** The parameter's name in the OpenAPI template. */
  readonly name: string;
  /**
   * What a `*` wildcard segment matches: the `'rest'` of the path (a value
   * may contain slashes) or exactly one `'segment'`. Absent for a `:name`
   * parameter.
   */
  readonly wildcard?: 'rest' | 'segment';
  /** True for a `:name?` segment: the route also answers without it. */
  readonly optional?: boolean;
}

/** The OpenAPI template of a registered route pattern and its path parameters. */
interface OpenApiPathTemplate {
  /** The template as the document carries it, e.g. `/users/{id}`. */
  readonly template: string;
  /** The path parameters the template documents, in path order. */
  readonly parameters: readonly PathParameterSpec[];
}

/**
 * The next free parameter name for a `*` wildcard: `wildcard`, then
 * `wildcard2`, `wildcard3`, … — a second star, or a star in a template that
 * already gives `wildcard` to a parameter, takes the next one.
 *
 * @param taken - The names the template already gives to parameters; extended
 *   with the name returned
 * @returns A wildcard parameter name not in `taken`
 */
function nextWildcardName(taken: Set<string>): string {
  let candidate = WILDCARD_PARAM_NAME;
  for (let n = 2; taken.has(candidate); n++) candidate = `${WILDCARD_PARAM_NAME}${n}`;
  taken.add(candidate);
  return candidate;
}

/**
 * Converts a registered route pattern into the OpenAPI path template the
 * document carries, and names the path parameters it documents.
 *
 * A `:name` segment becomes `{name}`; a `:name?` segment becomes `{name}` too
 * (OpenAPI path parameters are always required), marked `optional` so the
 * parameter's description can say the route also answers without it.
 * A `*` segment becomes a path parameter
 * instead of a literal star, because that is what the router matches: a `*` in
 * the last named segment matches THE REST OF THE PATH and documents
 * `{wildcard}` (a final `prefix*` documents `prefix{wildcard}`), while a `*`
 * earlier in the path matches ONE segment. The wildcard parameter is named
 * `wildcard`, unless the template already gives that name to a parameter or a
 * second star needs one — then `wildcard2`, `wildcard3`, …
 *
 * @param path - The registered route pattern (e.g. `/users/:id`, `/files/*`)
 * @returns The template and its path parameters, in path order
 */
function openApiPathOf(path: string): OpenApiPathTemplate {
  const segments = path.split('/');
  // The names a `*` must not take: every `:name` of the template claims its
  // own first.
  const taken = new Set<string>();
  for (const segment of segments) {
    for (const match of segment.matchAll(PATH_PARAM_PATTERN)) taken.add(match[1]!);
  }
  // The last segment that names anything: a `*` there matches the rest of the
  // path, one earlier matches exactly one segment. Trailing slash-only
  // segments name nothing.
  let last = segments.length - 1;
  while (last >= 0 && segments[last] === '') last -= 1;
  const parameters: PathParameterSpec[] = [];
  const template = segments
    .map((segment, index) => {
      if (segment.includes(':')) {
        const optional = /:[a-zA-Z_][a-zA-Z0-9_]*\?$/.test(segment);
        const bare = optional ? segment.slice(0, -1) : segment;
        return bare.replace(PATH_PARAM_PATTERN, (_match, name: string) => {
          parameters.push(optional ? { name, optional: true } : { name });
          return `{${name}}`;
        });
      }
      if (segment === '*') {
        const name = nextWildcardName(taken);
        parameters.push({ name, wildcard: index === last ? 'rest' : 'segment' });
        return `{${name}}`;
      }
      if (segment.endsWith('*')) {
        const name = nextWildcardName(taken);
        parameters.push({ name, wildcard: 'rest' });
        return `${segment.slice(0, -1)}{${name}}`;
      }
      return segment;
    })
    .join('/');
  return { template, parameters };
}

/**
 * The shape of a registered route pattern with every `:name` parameter
 * replaced by one placeholder, so two patterns differing ONLY in their
 * parameter names (`/users/:id`, `/users/:userId`) share a shape and one
 * documented path item. An optional marker (`/users/:id?`) does not keep
 * patterns apart either: both document `/users/{id}`. Anything else keeps
 * patterns apart: segment count, a literal, and a `*` wildcard, whose shape
 * is its own segment so a wildcard route never merges with a `:name` one.
 *
 * @param path - The registered route pattern
 * @returns The name-insensitive shape key
 */
function pathItemShape(path: string): string {
  return path
    .split('/')
    .map((segment) => {
      if (segment.includes('*')) return segment;
      if (segment.startsWith(':')) return '\u0000';
      return segment;
    })
    .join('/');
}

/** How many segments of a route pattern are `:name` parameters. */
function namedParts(path: string): number {
  return path.split('/').filter((segment) => segment.startsWith(':')).length;
}

/**
 * Renames a merged operation's path parameters to the first template's names,
 * by position: the k-th path parameter takes the k-th name and keeps its own
 * schema, description and extensions. A parameter with no corresponding name
 * keeps its own.
 *
 * @param operation - The operation of the LATER route
 * @param names - The first template's path parameter names, in path order
 * @returns The operation with the renamed parameters
 */
function withPathParameterNames(
  operation: OpenApiOperation,
  names: readonly string[],
): OpenApiOperation {
  let position = 0;
  const parameters = operation.parameters?.map((parameter) => {
    if (parameter.in !== 'path') return parameter;
    const name = names[position];
    position += 1;
    return name === undefined || name === parameter.name ? parameter : { ...parameter, name };
  });
  return parameters === undefined ? operation : { ...operation, parameters };
}

/**
 * The schema a route's `params` object supplies for one path parameter: the
 * property of the parameter's name — or, for a `*` wildcard parameter, the
 * property named `'*'`, which is how a params schema addresses the star, with
 * the parameter's own name still consulted when no `'*'` is declared.
 *
 * @param spec - The path parameter to look up
 * @param paramsTransformed - The route's transformed `params` object fields
 * @returns The declared schema, or the empty schema
 */
function declaredPathParamSchema(
  spec: PathParameterSpec,
  paramsTransformed: Readonly<Record<string, OpenApiSchemaObject>> | undefined,
): OpenApiSchemaObject {
  if (paramsTransformed === undefined) return {};
  // A params schema addresses the star parameter under the `'*'` key; its
  // assigned name is consulted when no `'*'` is declared.
  const keys = spec.wildcard === undefined ? [spec.name] : ['*', spec.name];
  for (const key of keys) {
    if (Object.hasOwn(paramsTransformed, key)) return paramsTransformed[key]!;
  }
  return {};
}

/**
 * Schema emitted for a path parameter the route's `params` schema does not
 * describe: every path segment arrives as a string.
 *
 * A FRESH object per parameter, deliberately, not a shared constant.
 * {@linkcode OpenApiSchemaObject} declares mutable fields and
 * {@linkcode OpenApiDocument} is public API, so a consumer post-processing the
 * generated document is entitled to assign to one — a shared instance would
 * either alias every path parameter in the process or, if frozen, throw a
 * `TypeError` on a legitimate write.
 *
 * @returns A new default path-parameter schema
 */
function defaultPathParamSchema(): OpenApiSchemaObject {
  return { type: 'string' };
}

/** Produces a name suffix from schema positions, keeping author-chosen field names. */
function schemaPathName(path: readonly (string | number)[]): string {
  const parts: (string | number)[] = [];
  for (let index = 0; index < path.length; index++) {
    const part = path[index]!;
    if (['properties', 'patternProperties', '$defs', 'definitions'].includes(String(part))) {
      const key = path[++index];
      if (key !== undefined) parts.push(key);
    } else parts.push(part);
  }
  return parts.length === 0 ? '' : toPascalCase(parts.join('-'));
}

/** Reads Zod's public metadata API without coupling the generator to Zod internals. */
function schemaMetadata(schema: unknown): Record<string, unknown> {
  try {
    const candidate = schema as { meta?: () => Record<string, unknown> | undefined } | null;
    return (typeof candidate?.meta === 'function' ? candidate.meta() : undefined) ?? {};
  } catch {
    return {};
  }
}

/** The non-empty `id` a schema was given, if any. */
function schemaId(schema: unknown): string | undefined {
  const { id } = schemaMetadata(schema);
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * Converts an operation-derived name hint (`post-orders-by-idBody`) into a
 * PascalCase component name (`PostOrdersByIdBody`).
 *
 * Splits on every run of characters outside `[A-Za-z0-9]`, upper-cases each
 * part's first character and preserves the rest, so an interior capital in a
 * hand-written hint survives. A hint that sanitizes to nothing falls back to
 * `Schema`, since a component name may not be empty.
 *
 * @param hint - The raw name hint
 * @returns A PascalCase identifier safe as a component name
 */
function toPascalCase(hint: string): string {
  const parts = hint.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const joined = parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('');
  const prefixed = joined.replace(/^[0-9]+/, (digits) => `N${digits}`);
  return prefixed || 'Schema';
}

/**
 * The binary file field both the `formFile()` path and the upload branch
 * document: a string in binary form, so the SDK codegen types it `Blob`.
 *
 * @param metadata - The field's own annotations (`title`, `description`, `examples`, …)
 * @returns The binary field schema
 */
function binaryField(metadata: Record<string, unknown> = {}): OpenApiSchemaObject {
  const field: OpenApiSchemaObject = {
    type: 'string',
    format: 'binary',
    contentMediaType: 'application/octet-stream',
  };
  // The document names the component, and the field stays a binary string.
  const annotations = Object.entries(metadata).filter(([key]) => key !== 'id' && !(key in field));
  // Copied through JSON, as zod copies the annotations of every other schema.
  return { ...field, ...JSON.parse(JSON.stringify(Object.fromEntries(annotations))) };
}

/**
 * Whether a schema's own id can be a component name as written. OpenAPI 3.1
 * component keys must match `^[a-zA-Z0-9.\-_]+$`, and the name is also a JSON
 * Pointer token in every `$ref`. An id outside that grammar is not used: the
 * schema is named from its site and path instead, as an id-less schema is, so
 * the hook and the `$defs` route always agree on one valid name (M131b audit F5).
 *
 * @param id - A Zod `meta({ id })` or `$defs` key
 * @returns Whether the id is usable verbatim
 */
function isComponentName(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id);
}

/**
 * OpenAPI 3.1 document structure.
 *
 * @since 0.1.0
 */
export interface OpenApiDocument {
  /** OpenAPI version. */
  readonly openapi: string;
  /** API metadata. */
  readonly info: {
    readonly title: string;
    readonly version: string;
    readonly description?: string;
    /** Terms of service URL. @since 0.13.0 */
    readonly termsOfService?: string;
    /** API contact details. @since 0.13.0 */
    readonly contact?: NonNullable<OpenApiGeneratorOptions['contact']>;
    /** API license details. @since 0.13.0 */
    readonly license?: NonNullable<OpenApiGeneratorOptions['license']>;
  };
  /** Server URLs. */
  readonly servers?: readonly {
    readonly url: string;
    readonly description?: string;
  }[];
  /** API paths. */
  readonly paths: Record<
    string,
    {
      readonly get?: OpenApiOperation;
      readonly post?: OpenApiOperation;
      readonly put?: OpenApiOperation;
      readonly patch?: OpenApiOperation;
      readonly delete?: OpenApiOperation;
      readonly head?: OpenApiOperation;
      readonly options?: OpenApiOperation;
    }
  >;
  /**
   * Document-level security requirements, applied to every operation that
   * does not declare its own. An operation opts out with `security: []`.
   */
  readonly security?: readonly SecurityRequirement[];
  /** Reusable components. */
  readonly components?: {
    readonly schemas?: Record<string, OpenApiSchemaObject>;
    readonly securitySchemes?: Record<string, unknown>;
  };
  /** Document tag descriptions, in declaration order. @since 0.13.0 */
  readonly tags?: readonly OpenApiTag[];
  /** External API documentation. @since 0.13.0 */
  readonly externalDocs?: OpenApiExternalDocs;
}

/**
 * OpenAPI operation definition.
 *
 * @since 0.1.0
 */
export interface OpenApiOperation {
  /** Unique operation identifier. */
  readonly operationId: string;
  /** Operation summary. */
  readonly summary?: string;
  /**
   * Longer operation description, when declared on the route.
   * @since 0.10.0
   */
  readonly description?: string;
  /** Operation tags. */
  readonly tags?: readonly string[];
  /** Whether this operation is deprecated. Emitted only when true. @since 0.13.0 */
  readonly deprecated?: boolean;
  /** Path/query parameters. */
  readonly parameters?: readonly OpenApiParameter[];
  /** Request body. */
  readonly requestBody?: OpenApiRequestBody;
  /** Response codes. */
  readonly responses: Record<string, OpenApiResponse>;
  /**
   * The `Accept` value that selects the operation's API version, when the
   * application reads the version from a media-type parameter. OpenAPI ignores
   * a header parameter named `Accept`, so the generated client reads this.
   * @since 0.15.0
   */
  readonly 'x-setu-accept'?: string;
  /**
   * Machine-readable vendor extension naming the schema nodes on THIS
   * operation the transformer could not represent (a zod `z.date()` field,
   * for example). Each entry names the operation (`at`) and why (`reason`).
   * The node itself still degrades to an empty schema — never a throw — so a
   * single unrepresentable field cannot take down `/openapi.json`. Absent
   * when empty.
   *
   * @since 0.1.0-alpha.10
   */
  readonly 'x-setu-unrepresentable'?: readonly {
    readonly at: string;
    readonly reason: string;
  }[];
  /**
   * Security requirements for this operation — declared on the route's
   * `schema.security`, or derived from its branded guards when
   * {@linkcode OpenApiGeneratorOptions.deriveSecurity} is configured
   * (declared wins). Absent when neither applies, which leaves the operation
   * inheriting the document-level requirement; an empty array marks it public,
   * overriding that default.
   */
  readonly security?: readonly SecurityRequirement[];
}

/**
 * OpenAPI parameter definition.
 *
 * @since 0.1.0
 */
export interface OpenApiParameter {
  /** Parameter name. */
  readonly name: string;
  /** Parameter location. */
  readonly in: 'path' | 'query' | 'header' | 'cookie';
  /** Whether parameter is required. */
  readonly required: boolean;
  /** Parameter schema. */
  readonly schema: OpenApiSchemaObject;
  /** Parameter description. */
  readonly description?: string;
  /**
   * Marks the derived idempotency-key header for the generated client, which
   * is what supplies the key the server requires (M143l §3.13). The document
   * keeps saying the server needs the header; the extension tells one tool
   * something the specification cannot.
   * @since 0.14.0
   */
  readonly 'x-setu-idempotency-key'?: boolean;
  /**
   * Marks the path parameter a `*` wildcard segment contributes, which matches
   * the rest of the path — its value may contain slashes, which the `schema`
   * alone cannot say. A `*` that is not the last segment matches one path
   * segment and carries no extension.
   * @since 0.15.0
   */
  readonly 'x-setu-wildcard'?: true;
  /**
   * Marks the header that selects the operation's API version. The generated
   * client sends its one allowed value by itself.
   * @since 0.15.0
   */
  readonly 'x-setu-api-version'?: boolean;
}

/**
 * OpenAPI request body definition.
 *
 * @since 0.1.0
 */
export interface OpenApiRequestBody {
  /** Whether body is required. */
  readonly required: boolean;
  /** Content types. */
  readonly content: {
    readonly 'application/json'?: OpenApiMediaTypeObject;
    readonly 'application/x-www-form-urlencoded'?: OpenApiMediaTypeObject;
    readonly 'multipart/form-data'?: OpenApiMediaTypeObject;
  };
}

/** Per-field multipart encoding constraints. @since 0.13.0 */
export interface OpenApiEncoding {
  /** Accepted MIME types, separated by commas. */
  readonly contentType?: string;
}

/** A request body's schema and optional multipart encodings. @since 0.13.0 */
export interface OpenApiMediaTypeObject {
  /** Schema shared by every accepted media type. */
  readonly schema: OpenApiSchemaObject;
  /** Multipart encoding constraints keyed by field name. */
  readonly encoding?: Readonly<Record<string, OpenApiEncoding>>;
}

/**
 * A response media type object. Unlike the request-side
 * {@linkcode OpenApiMediaTypeObject}, the `schema` is optional: an entry with
 * no `schema` is the OpenAPI 3.1 form for raw bytes (e.g. `application/pdf`).
 *
 * @since 0.14.1
 */
export interface OpenApiResponseMediaTypeObject {
  /** The media type's body schema; absent for raw bytes. @since 0.14.0 */
  readonly schema?: OpenApiSchemaObject;
}

/**
 * OpenAPI response definition.
 *
 * @since 0.1.0
 */
export interface OpenApiResponse {
  /** Response description. */
  readonly description: string;
  /**
   * Response headers keyed by name: declared through a response's `headers`,
   * or derived from the route's branded middleware.
   * @since 0.13.0
   */
  readonly headers?: Readonly<Record<string, OpenApiHeader>>;
  /**
   * Response content, keyed by media type. A declared response names its own
   * media types (M143l §3.1); a bare-schema response is documented under
   * `application/json`, and — with
   * {@linkcode OpenApiGeneratorOptions.errorSchema} set — a bare-schema
   * response at a status from 400 to 599 under `application/problem+json`
   * beside it. A generated error response carries `application/problem+json`
   * when `errorSchema` is `'rfc9457'`.
   */
  readonly content?: Readonly<Record<string, OpenApiResponseMediaTypeObject>>;
}

/**
 * OpenAPI response header definition.
 *
 * @since 0.13.0
 */
export interface OpenApiHeader {
  /** What the header carries. @since 0.13.0 */
  readonly description?: string;
  /** Whether the header is always present on the response. @since 0.13.0 */
  readonly required?: boolean;
  /** The header value's schema. @since 0.13.0 */
  readonly schema: OpenApiSchemaObject;
}

/**
 * Options for OpenAPI document generation.
 *
 * @since 0.1.0
 */
export interface OpenApiGeneratorOptions {
  /** API title (required, defaults to 'API'). */
  readonly title?: string;
  /** API version (required, defaults to '1.0.0'). */
  readonly version?: string;
  /** API description. */
  readonly description?: string;
  /** API contact details, copied to info.contact. @since 0.13.0 */
  readonly contact?: {
    /** Contact name. @since 0.13.0 */
    readonly name?: string;
    /** Contact URL. @since 0.13.0 */
    readonly url?: string;
    /** Contact email. @since 0.13.0 */
    readonly email?: string;
  };
  /**
   * API license, copied to info.license. Identifier and URL are mutually exclusive.
   * @since 0.13.0
   */
  readonly license?: {
    /** License name. @since 0.13.0 */
    readonly name: string;
    /** SPDX license expression; mutually exclusive with url. @since 0.13.0 */
    readonly identifier?: string;
    /** License URL; mutually exclusive with identifier. @since 0.13.0 */
    readonly url?: string;
  };
  /** Terms of service URL, copied verbatim to info.termsOfService. @since 0.13.0 */
  readonly termsOfService?: string;
  /** External API documentation. @since 0.13.0 */
  readonly externalDocs?: OpenApiExternalDocs;
  /** Document tags with unique names; an empty list is omitted. @since 0.13.0 */
  readonly tags?: readonly OpenApiTag[];
  /** Server URLs. */
  readonly servers?: readonly {
    readonly url: string;
    readonly description?: string;
  }[];
  /** Security schemes. */
  readonly securitySchemes?: Record<string, unknown>;
  /**
   * Document-level security requirements, inherited by every operation whose
   * route does not declare `schema.security`. Names must match keys of
   * {@linkcode OpenApiGeneratorOptions.securitySchemes}.
   */
  readonly security?: readonly SecurityRequirement[];
  /**
   * Derives each operation's security requirement from the guards actually
   * protecting its route, instead of requiring every route to declare one.
   *
   * A guard brands itself with `RouteSecurityMetadata` (every guard
   * `@setu-ts/auth-plugin` ships does); when this option is set, a route
   * carrying a guard that requires authentication is documented as needing
   * `scheme`, and one carrying a guard that marks it public is documented with
   * an empty requirement.
   *
   * `scheme` must be a key of {@linkcode OpenApiGeneratorOptions.securitySchemes} —
   * a guard cannot know what the document calls its scheme, so the name is
   * configured here rather than inferred.
   *
   * Only ROUTE-level middleware is inspected. Middleware added through
   * `app.middleware.add()` is not visible on a route and is not consulted;
   * that is correct for `authMiddleware()`, which populates the principal
   * rather than enforcing anything.
   *
   * A requirement declared on the route's own `schema.security` always wins.
   *
   * `headerParameter: true` also lists the header of an API-key scheme as an
   * optional parameter of each operation whose own requirement, derived or
   * declared, names it, unless the route declares that header itself. It needs
   * `scheme` to be `{ type: 'apiKey', in: 'header', name }`, with a name that
   * OpenAPI does not reserve (`Accept`, `Content-Type`, `Authorization`).
   *
   * @defaultValue undefined — nothing is derived
   */
  readonly deriveSecurity?: { readonly scheme: string; readonly headerParameter?: boolean };
  /**
   * Router paths to leave out of the generated document.
   *
   * Matched exactly against the **fully-resolved** router pattern, which is
   * router-style rather than an OpenAPI template (`/todos/:id`, not
   * `/todos/{id}`) and INCLUDES any `router.group()` prefix — a route
   * registered as `get('/metrics')` inside `group('/internal', …)` is matched
   * only by `'/internal/metrics'`. Every method registered on an excluded path
   * is omitted. An entry matching no route is silently ignored.
   */
  readonly exclude?: readonly string[];
  /**
   * Plugin names whose routes are left out of the generated document,
   * matched against {@linkcode RouteInfo.owner}.
   *
   * Defaults to `['health-plugin', 'metrics-plugin']`, so an application's
   * operational surface (`/health`, `/live`, `/ready`, `/metrics`) does not
   * flow into every client generated from the document. Pass `[]` to document
   * them again.
   *
   * Owners rather than paths, because those endpoints are configurable: a
   * static path list would silently stop excluding a renamed one.
   *
   * @defaultValue `['health-plugin', 'metrics-plugin']`
   */
  readonly excludeOwners?: readonly string[];
  /**
   * Fills each operation's `requestBody` and `parameters` from the validation
   * middleware actually guarding its route, so a route that already carries
   * `validateBody(schema)` does not have to repeat that schema in
   * `schema.body`.
   *
   * A middleware brands itself with `RouteValidationMetadata` (every helper
   * `@setu-ts/validation-plugin` ships does). A value DECLARED on the route's
   * own `schema` always wins, per field.
   *
   * `cookies` brands are read and ignored: `RouteSchema` has no `cookies`
   * field, so there is no declared counterpart, and `@setu-ts/sdk`'s client
   * generator refuses an `in: 'cookie'` parameter outright — emitting one
   * would turn a working document into a codegen failure.
   *
   * Unlike {@linkcode OpenApiGeneratorOptions.deriveSecurity} this is ON by
   * default, because nothing has to be configured for it: a security
   * requirement names a scheme that cannot be inferred from a guard, while the
   * schema on the route IS the schema the document wants.
   *
   * @defaultValue `true`
   */
  readonly deriveRequestSchemas?: boolean;
  /**
   * Documents each operation's success status from what its handler actually
   * answers with, instead of assuming `200`.
   *
   * A handler brands itself with `RouteResponseMetadata` (every route a
   * `@setu-ts/decorator-plugin` `@HttpCode` or `@Redirect` produces does); when
   * a route carries the brand and declares no `schema.response` of its own, the
   * default `200` response is replaced by the declared status. Without this, a
   * `@HttpCode(201)` route is documented as `200` and every generated client
   * types its success body under the wrong key.
   *
   * A `response` map DECLARED on the route's own schema always wins, tested
   * `!== undefined` rather than by length: an empty map is a caller saying "no
   * documented responses".
   *
   * Only the STATUS is derived. `@ResponseHeader` contributes nothing: an
   * OpenAPI response-header entry needs a schema and a description the
   * declaration does not carry, so deriving one would put an under-specified
   * `headers` object into every document that used the decorator.
   *
   * Like {@linkcode OpenApiGeneratorOptions.deriveRequestSchemas} and unlike
   * {@linkcode OpenApiGeneratorOptions.deriveSecurity}, this is ON by default,
   * because nothing has to be configured for it: a security requirement names a
   * scheme that cannot be inferred from a guard, while the status the handler
   * declares IS the status the document wants. It is safe to default on because
   * the brand is new surface — no handler written before it existed carries
   * one, so an application that changes nothing gets a byte-identical document.
   *
   * @defaultValue `true`
   */
  readonly deriveResponseStatus?: boolean;
  /**
   * Document the error statuses and headers a route's OWN middleware answers
   * with, read from the brands that middleware carries: `401` for a guard
   * that requires a principal, `403` for one that can refuse an authenticated
   * caller (`forbids`), `415` for a body validator, `429` with `Retry-After`
   * (and `RateLimit`/`RateLimit-Policy` when the limiter writes them) for a
   * branded limiter, and the idempotency middleware's `400`, `401`, `409`,
   * `422` and `429` plus `Idempotent-Replayed` on success responses.
   *
   * `WWW-Authenticate` is listed only when
   * {@linkcode OpenApiGeneratorOptions.deriveSecurity} names an HTTP bearer,
   * OAuth 2.0 or OpenID Connect scheme, because only bearer-token
   * authentication sends it. A status the route DECLARES is never changed.
   * App-wide middleware (`app.middleware.add`) is not visible to the
   * generator; declare its statuses on the routes instead.
   *
   * @defaultValue `true`
   * @since 0.13.0
   */
  readonly deriveErrorResponses?: boolean;
  /**
   * Attach one shared RFC 9457 `ProblemDetails` component, under
   * `application/problem+json`, to every GENERATED error response (the
   * validation `400` and the statuses from
   * {@linkcode OpenApiGeneratorOptions.deriveErrorResponses}). Set it when the
   * application answers errors in RFC 9457 format (`ValidationPlugin({
   * errorFormat: 'rfc9457' })` and `errorHandler({ format: 'rfc9457' })`), which
   * the generator cannot read. A DECLARED response that names only a bare
   * schema at a status from 400 to 599 documents the same body under BOTH
   * `application/problem+json` — the thrown-error answer — and
   * `application/json` — the handler's own `json()` answer; one that names
   * neither a schema nor `content` documents the Problem Details body. A
   * response that declares its own `content` (`{}` for no body), and every
   * 2xx/3xx, are untouched. Omitted,
   * error responses carry no body schema and a declared one stays
   * `application/json` only.
   * @since 0.13.0
   */
  readonly errorSchema?: 'rfc9457';
  /**
   * Receives the generator's warnings — a reserved header name dropped from a
   * route's parameters (M143l §3.16), an empty named document, and any other
   * diagnostic the generator cannot surface in the document itself.
   *
   * Each distinct message fires at most ONCE per generator instance, so the
   * count and emit passes (which both see the same route) do not double it.
   * Unset, warnings are discarded: a standalone {@linkcode OpenApiGenerator}
   * user opts in by setting this. {@linkcode OpenApiPlugin} sets it to the
   * registered `CAPABILITIES.LOGGER` service's `warn` when one is registered.
   * @since 0.14.0
   */
  readonly onWarning?: (message: string) => void;
}

/**
 * Generates OpenAPI 3.1 documents from route information.
 *
 * @since 0.1.0
 */
export class OpenApiGenerator {
  readonly #options: OpenApiGeneratorOptions & {
    title: string;
    version: string;
  };
  readonly #transformer: ZodToOpenApi;
  /**
   * Excluded router paths as a set, built once at construction so
   * {@linkcode generate} costs a lookup per route rather than a scan.
   */
  readonly #excluded: ReadonlySet<string>;
  /** Plugin owners whose routes never reach the document. */
  readonly #excludedOwners: ReadonlySet<string>;
  /** Declared and derived operationIds already claimed in this `generate` call. */
  readonly #operationIds = new Set<string>();
  /**
   * Component names, per schema identity AND per side.
   *
   * One name per schema was enough while a schema had one shape. It no longer
   * is: a schema whose input and output views differ has two, and keying on
   * identity alone means whichever side hoisted first owns the entry — so the
   * other side finds a name it must not use, and (before this) fell back to
   * inlining, losing deduplication on that side entirely no matter how many
   * sites it had.
   */
  readonly #schemaMap: Map<unknown, { input?: string; output?: string }>;
  readonly #componentSchemas: Map<string, OpenApiSchemaObject>;
  /**
   * Per side, a schema that converts to a component `$ref` WITH keywords of its
   * own beside it (a `.describe()` copy, a `.default()` wrapper). The component
   * is not this schema's, so every site gets the whole answer, not its name.
   */
  readonly #annotatedRefs = new Map<
    unknown,
    { input?: OpenApiSchemaObject; output?: OpenApiSchemaObject }
  >();
  /**
   * Schemas registered through `addSchema`, as opposed to hoisted by a
   * `generate` call.
   *
   * `generate` must leave these alone and drop everything else: without the
   * split, a second call on the same instance emitted the FIRST document's
   * components (verified). The plugin builds a fresh generator per spec, so
   * only a direct consumer of this exported class could reach that — which is
   * exactly why it went unnoticed.
   */
  readonly #registered = new Set<unknown>();

  /** The component names `addSchema` registered; always emitted (D24). */
  readonly #registeredNames = new Set<string>();
  /**
   * Transformer WITH definition channels but WITHOUT the dedup hook, used at
   * the parameter sites (`params` / `query` / `headers`). The plain
   * transformer that served these sites before had NO channels, so the zod v4
   * path returned inline `$defs` + `#/$defs/__schemaN` pointers and the
   * builder — which keeps only `.properties` — left dangling references in
   * the emitted parameters (and no diagnostics for unrepresentable nodes).
   *
   * No hook deliberately, for two reasons: the caller must read
   * `.properties`/`.required` off the result to enumerate individual
   * parameters, so the ROOT must never be answered with a `$ref`; and routing
   * these sites through the counting/dedup hook would change which nodes zod
   * v3 documents inline versus reference there.
   */
  readonly #parameterTransformer: ZodToOpenApi;
  /**
   * How many sites reference each schema identity, filled by the counting pass
   * and split by io.
   *
   * Split because a schema used once as a request body and once as a response
   * is used ONCE in each shape — counting it as two would hoist a component
   * that no second site can share, since the shapes differ.
   */
  readonly #schemaCounts: Map<unknown, { input: number; output: number }>;
  /**
   * Component names claimed but not yet delivered.
   *
   * A single zod v4 conversion claims EVERY surviving `$def`'s name BEFORE
   * delivering any of them (`#adaptDocument` must know all names to rewrite
   * internal pointers first), so `#componentSchemas` is still empty when the
   * second claim runs — checking it alone handed two distinct definitions the
   * same name and the later delivery silently overwrote the earlier one. A
   * claimed name is reserved here until delivery lands it in
   * `#componentSchemas`, so two distinct `$defs` never share a component.
   * Cleared by `#dropPreviousDocument`, at the start of each `generate` and
   * `addSchema` call.
   */
  readonly #reservedNames = new Set<string>();
  /**
   * Every site's root component name (`<op>Body`, `<op>Response200`, …),
   * recorded on the count pass so a schema id can never take a name an
   * operation's own root will claim later in the emit pass (M131b audit F5).
   */
  readonly #siteRootNames = new Set<string>();
  /**
   * Component names delivered through the zod v4 `$defs` channel DURING the
   * current {@linkcode generate} call.
   *
   * These components are written straight to `#componentSchemas` and never
   * enter `#schemaMap`, so the map-based sweep in
   * `#dropPreviousDocument` cannot see them — without this tracking a second `generate()` leaked the
   * first document's `$defs` components (e.g. a repeated zod v4 child hoisted
   * as `PostFirstBody`) into a second, unrelated document. Purged on every
   * `generate` reset. Deliveries made OUTSIDE a `generate` call — by
   * `addSchema`, whose transformed output may legitimately reference them —
   * are deliberately NOT tracked, so contributor registrations survive.
   */
  readonly #perDocComponents = new Set<string>();
  /**
   * The one `$ref` every generated error response points at when
   * `errorSchema` is set. Shared and filled in after every operation is
   * built, so the component name is claimed last and an application schema
   * named `ProblemDetails` keeps its name (M137b §3.7).
   */
  #problemRef: { $ref: string } = { $ref: '' };
  /** Whether an emitted operation used {@linkcode #problemRef} this pass. */
  #problemUsed = false;
  /** Whether a `generate` call is in flight; gates `#perDocComponents` recording. */
  #generating = false;
  /** The components being built, by schema, so that a use inside one refers to it. */
  readonly #hoisting: Map<unknown, string>;
  /** The schema whose component is about to be built: it must transform normally. */
  #entering: unknown = undefined;
  /** Components referred to while they were built, which therefore must exist. */
  readonly #selfReferenced = new Set<string>();
  /** `'count'` fills `#schemaCounts`; `'emit'` hoists anything counted twice or carrying an id. */
  #pass: 'count' | 'emit';
  /** Name hint for the schema currently being resolved, e.g. `PostOrdersBody`. */
  #nameHint: string;
  /**
   * Which side the site currently being resolved describes.
   *
   * Held as a field rather than threaded through every helper, mirroring
   * {@linkcode #nameHint}: the two are set and restored together by the same
   * site methods, and the hook needs both without either being a parameter of
   * the transformer's own recursion.
   */
  #io: SchemaIo = 'output';
  /**
   * Hook-less, channel-less transformer used ONLY to ask whether a schema's
   * two views differ.
   *
   * It cannot be `#transformer`: that one's hook records counts and hoists
   * components, so probing through it would count nodes the document never
   * asked about. It cannot be `#parameterTransformer` either — that one has
   * channels, so a probe would DELIVER `$defs` components as a side effect.
   */
  readonly #viewProbe = new ZodToOpenApi();
  /**
   * Memoized answer to "do this schema's input and output views differ?".
   *
   * They agree for a schema carrying no default, transform, coercion
   * or object-mode difference. When they agree, everything below behaves
   * exactly as it did before io existed: one count, one component, every site
   * sharing it. The split is paid for only by documents that genuinely have two
   * shapes to describe.
   */
  readonly #viewsDifferCache = new Map<unknown, boolean>();
  /**
   * Diagnostics reported by the transformer for the operation CURRENTLY being
   * built; attached as the `x-setu-unrepresentable` extension and reset per
   * operation. Only the emit pass records — the counting pass runs the same
   * transforms and would double every entry.
   */
  readonly #operationDiagnostics: { at: string; reason: string }[] = [];
  /** The operationId of the operation currently being built. */
  #currentOperationId = '';
  /** The API version of the document being built, for its version-neutral routes. */
  #documentVersion: string | undefined;
  /** Reserved before a hoisted root descends into its children. */
  #pendingHoistName: string | undefined;
  /**
   * Distinct warning messages already delivered through
   * {@linkcode #warn}, so the count and emit passes (which both see the same
   * route) deliver each one once per generator instance.
   */
  readonly #warnedMessages = new Set<string>();

  /**
   * Creates a new OpenAPI generator.
   *
   * @param options - Generator options
   * @throws {OpenApiDocumentOptionsError} If license keys conflict, tag names repeat, `errorSchema` is unknown, or `deriveSecurity.headerParameter` names a scheme without an API-key header
   * @throws {TypeError} If an option has the wrong type
   */
  constructor(options: OpenApiGeneratorOptions) {
    checkGeneratorOptions(options);
    validateDocumentMetadata(options);
    validateHeaderParameter('The document', options.securitySchemes, options.deriveSecurity);
    this.#options = {
      title: options.title ?? 'API',
      version: options.version ?? '1.0.0',
      ...(options.description !== undefined ? { description: options.description } : {}),
      ...(options.contact !== undefined ? { contact: options.contact } : {}),
      ...(options.license !== undefined ? { license: options.license } : {}),
      ...(options.termsOfService !== undefined ? { termsOfService: options.termsOfService } : {}),
      ...(options.externalDocs !== undefined ? { externalDocs: options.externalDocs } : {}),
      ...(options.tags !== undefined ? { tags: options.tags } : {}),
      ...(options.servers !== undefined ? { servers: options.servers } : {}),
      ...(options.securitySchemes !== undefined
        ? { securitySchemes: options.securitySchemes }
        : {}),
      ...(options.security !== undefined ? { security: options.security } : {}),
      ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
      ...(options.deriveSecurity !== undefined ? { deriveSecurity: options.deriveSecurity } : {}),
      ...(options.excludeOwners !== undefined ? { excludeOwners: options.excludeOwners } : {}),
      ...(options.deriveRequestSchemas !== undefined
        ? { deriveRequestSchemas: options.deriveRequestSchemas }
        : {}),
      ...(options.deriveResponseStatus !== undefined
        ? { deriveResponseStatus: options.deriveResponseStatus }
        : {}),
      ...(options.deriveErrorResponses !== undefined
        ? { deriveErrorResponses: options.deriveErrorResponses }
        : {}),
      ...(options.errorSchema !== undefined ? { errorSchema: options.errorSchema } : {}),
      ...(options.onWarning !== undefined ? { onWarning: options.onWarning } : {}),
    } as OpenApiGeneratorOptions & {
      title: string;
      version: string;
    };
    this.#excluded = new Set(options.exclude ?? []);
    this.#excludedOwners = new Set(options.excludeOwners ?? DEFAULT_EXCLUDED_OWNERS);
    const channels = {
      // Zod v4 $defs surviving a transform are hoisted into components under
      // the CURRENT site's name hint. During the COUNT pass nothing may be
      // stored — the transformer still needs A name to rewrite pointers with,
      // so it gets a throwaway that `onDefinition` refuses to deliver.
      onDefinitionClaim: (
        hint: string,
        path: readonly (string | number)[] = [],
        root = false,
        whole = false,
      ): string => {
        if (this.#pass === 'count') return `\u0000count:${hint}`;
        // A use inside the component being built already refers to it by that
        // name, so a definition that the root adds something to needs another.
        const pending = this.#pendingHoistName;
        if (root && pending !== undefined && (whole || !this.#selfReferenced.has(pending))) {
          return pending;
        }
        const explicit = !root && !/^__schema\d+$/.test(hint) && isComponentName(hint);
        return explicit
          ? this.#claimIdName(hint)
          : this.#claimComponentName(
              toPascalCase(this.#nameHint) + schemaPathName(path),
              this.#otherSiteRoots(),
            );
      },
      onDefinition: (name: string, schema: OpenApiSchemaObject): void => {
        if (this.#pass === 'emit') {
          this.#componentSchemas.set(name, schema);
          if (this.#generating) this.#perDocComponents.add(name);
        }
      },
      onUnrepresentable: (diagnostic: { readonly reason: string }): void => {
        if (this.#pass === 'emit') {
          this.#operationDiagnostics.push({
            at: this.#currentOperationId,
            reason: diagnostic.reason,
          });
        }
      },
    };
    this.#transformer = new ZodToOpenApi((schema, path) => this.#hook(schema, path), {
      ...channels,
      isCounting: () => this.#pass === 'count',
    });
    this.#parameterTransformer = new ZodToOpenApi(undefined, channels);
    this.#schemaMap = new Map();
    this.#componentSchemas = new Map();
    this.#schemaCounts = new Map();
    this.#hoisting = new Map();
    this.#pass = 'emit';
    this.#nameHint = 'Schema';
  }

  /**
   * Delivers a warning through {@linkcode OpenApiGeneratorOptions.onWarning},
   * at most once per distinct message per generator instance.
   *
   * The count and emit passes both see the same route, so without this a
   * per-route warning would fire twice per document. An unset `onWarning`
   * discards the message rather than throwing.
   *
   * @param message - The warning text
   */
  #warn(message: string): void {
    if (this.#warnedMessages.has(message)) return;
    this.#warnedMessages.add(message);
    // A failing callback cannot stop the document from being built.
    observeCallback(
      () => this.#options.onWarning?.(message),
      () => undefined,
    );
  }

  /**
   * The `components.schemas` entries a document emits (D24): every component
   * a `$ref` reaches from `paths` — directly or through another emitted
   * component — plus every schema registered through `addSchema`, which the
   * application named. A component only the upload branch's flat inlining
   * stopped referencing is left out, so a generated client carries no type
   * nothing uses. The stored components are not changed.
   *
   * @param paths - The document's paths object
   * @returns The emitted components, in registration order
   */
  #referencedComponents(paths: unknown): Map<string, OpenApiSchemaObject> {
    const keep = new Set<string>(this.#registeredNames);
    const pending: unknown[] = [paths];
    for (const name of keep) pending.push(this.#componentSchemas.get(name));
    while (pending.length > 0) {
      const node = pending.pop();
      if (Array.isArray(node)) {
        pending.push(...node);
      } else if (node !== null && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (
            key === '$ref' &&
            typeof value === 'string' &&
            value.startsWith(COMPONENT_REF_PREFIX)
          ) {
            const name = value.slice(COMPONENT_REF_PREFIX.length);
            if (!keep.has(name)) {
              keep.add(name);
              pending.push(this.#componentSchemas.get(name));
            }
          } else {
            pending.push(value);
          }
        }
      }
    }
    const emitted = new Map<string, OpenApiSchemaObject>();
    for (const [name, schema] of this.#componentSchemas) {
      if (keep.has(name)) emitted.set(name, schema);
    }
    return emitted;
  }

  /**
   * Removes what a previous `generate` call left behind, before the next
   * document or registration can refer to it.
   */
  #dropPreviousDocument(): void {
    // Pre-registered schemas from `addSchema` must persist, so `#resolveSchema`
    // finds them by object identity and emits the contributor's chosen name.
    // Everything hoisted by a PREVIOUS `generate` call must not: it belongs to
    // that document, and keeping it both leaked those components into this one
    // and let names be allocated around them.
    for (const [schema, names] of [...this.#schemaMap]) {
      if (this.#registered.has(schema)) {
        // A contributor registration survives, but any INPUT twin built for
        // the previous document does not: its component is purged below, and
        // keeping the name would `$ref` a component that no longer exists.
        if (names.input !== undefined) {
          this.#componentSchemas.delete(names.input);
          const { input: _dropped, ...keep } = names;
          this.#schemaMap.set(schema, keep);
        }
        continue;
      }
      this.#schemaMap.delete(schema);
      for (const name of [names.input, names.output]) {
        // A wrapper such as `.optional()` is recorded under the component it
        // wraps, which may be a registered one.
        if (name !== undefined && !this.#registeredNames.has(name)) {
          this.#componentSchemas.delete(name);
        }
      }
    }
    this.#annotatedRefs.clear();

    // Zod v4 `$defs` components were delivered straight to `#componentSchemas`
    // without ever entering `#schemaMap`, so the sweep above cannot remove
    // them; purge the separately-tracked per-document names instead.
    for (const name of this.#perDocComponents) this.#componentSchemas.delete(name);
    this.#perDocComponents.clear();
    this.#schemaCounts.clear();
    this.#reservedNames.clear();
    this.#selfReferenced.clear();
    this.#siteRootNames.clear();
  }

  /**
   * Registers a named schema for deduplication.
   *
   * @param name - Schema name
   * @param schema - The schema to register
   * @throws {OpenApiDocumentOptionsError} reason `json-schema-defs` when the
   *   schema is branded with `withJsonSchema` and carries `$defs` or `definitions`
   */
  addSchema(name: string, schema: unknown): void {
    this.#dropPreviousDocument();
    this.#registered.add(schema);
    // A contributor registration names one component and says nothing about
    // which side uses it, so it keeps the output view it has always had. A
    // request site that reaches the same schema gets its own `<name>Input` twin
    // (`#sideSibling`) when the two views differ.
    const transformed = this.#transformAs(name, schema, 'output');
    this.#schemaMap.set(schema, { output: name });
    this.#componentSchemas.set(name, transformed);
    this.#registeredNames.add(name);
  }

  /**
   * Generates an OpenAPI document from routes.
   *
   * @param routes - Array of route information
   * @param apiVersion - The version the document describes; a version-neutral
   *   route is documented under it when the path does not name the version
   * @returns The complete OpenAPI 3.1 document
   * @throws {OperationIdError} If an included declared id is blank or duplicated
   * @throws {OpenApiDocumentOptionsError} reason `json-schema-defs` when a route
   *   schema branded with `withJsonSchema` carries `$defs` or `definitions`
   */
  generate(routes: readonly RouteInfo[], apiVersion?: string): OpenApiDocument {
    this.#dropPreviousDocument();
    this.#documentVersion = apiVersion;
    this.#generating = true;
    try {
      // Pass 1 counts how many sites reference each schema identity, INCLUDING
      // nested ones, because the counting hook is consulted at every node the
      // transformer visits. Pass 2 can then hoist on FIRST use: without the
      // count, the first occurrence has to be inlined and is never rewritten,
      // which is what made one shape appear both inline and as a `$ref`.
      this.#operationIds.clear();
      this.#pass = 'count';
      for (const route of routes) {
        if (this.#isExcluded(route)) continue;
        this.#createOperation(route, this.#convertPath(route.path));
      }
      this.#pass = 'emit';
      this.#problemRef = { $ref: '' };
      this.#problemUsed = false;

      // Declared ids win even when their routes follow a colliding derived route.
      for (const id of claimDeclaredOperationIds(routes, (route) => this.#isExcluded(route))) {
        this.#operationIds.add(id);
      }

      const paths: Record<
        string,
        {
          get?: OpenApiOperation;
          post?: OpenApiOperation;
          put?: OpenApiOperation;
          patch?: OpenApiOperation;
          delete?: OpenApiOperation;
          head?: OpenApiOperation;
          options?: OpenApiOperation;
        }
      > = {};

      // Group routes by path. Two routes whose templates differ only in their
      // parameter names (`/users/:id`, `/users/:userId`) share ONE path item
      // under the FIRST registered template: OpenAPI keys an operation by
      // `paths[path][method]`, so two items for one resource would document
      // the same operations twice under names that differ by a parameter name
      // only. The later route's operations join the first item with their
      // path parameters renamed to the first template's names, by position;
      // their operationIds stay derived from their own template.
      const shapeOwners = new Map<
        string,
        {
          readonly registered: string;
          readonly template: string;
          readonly parameters: readonly PathParameterSpec[];
        }
      >();
      // The first route of each documented path, by the path without its
      // parameter names: OpenAPI forbids two paths that differ only in those.
      const pathOwners = new Map<string, { readonly path: string; readonly registered: string }>();
      // Two patterns can be documented as the same path: `/files/*` and
      // `/files/:wildcard`, or a literal `/p/{x}` and `/p/:x`. The router
      // answers with the one that has more `:name` parts, so that one is shown.
      const answering = new Map<string, string>();
      for (const route of routes) {
        if (this.#isExcluded(route)) continue;
        const key = `${route.method} ${this.#convertPath(route.path)}`;
        const shown = answering.get(key);
        if (shown === undefined || namedParts(route.path) > namedParts(shown)) {
          answering.set(key, route.path);
        }
      }
      for (const route of routes) {
        // Excluded paths are dropped for every method registered on them. The
        // plugin's own `/docs` and `/openapi.json` arrive here pre-excluded, so
        // a document never advertises the endpoints that serve it.
        if (this.#isExcluded(route)) continue;

        const openApiPath = this.#convertPath(route.path);
        const method = route.method.toLowerCase() as keyof typeof paths;
        const shape = pathItemShape(route.path);
        const owner = shapeOwners.get(shape);

        if (owner === undefined || owner.template === openApiPath) {
          if (owner === undefined) {
            shapeOwners.set(shape, {
              registered: route.path,
              template: openApiPath,
              parameters: this.#pathParameters(route.path),
            });
            const nameless = openApiPath.replace(/\{[^{}]*\}/g, '{}');
            const twin = pathOwners.get(nameless);
            if (twin === undefined) {
              pathOwners.set(nameless, { path: openApiPath, registered: route.path });
            } else if (twin.path !== openApiPath) {
              this.#warn(
                `The routes ${JSON.stringify(twin.registered)} and ${JSON.stringify(route.path)} are ` +
                  `documented as ${JSON.stringify(twin.path)} and ${JSON.stringify(openApiPath)}, ` +
                  `which differ only in the parameter name. A strict OpenAPI validator can refuse ` +
                  `the document. To avoid it, set schema: { excludeFromDocument: true } on every route ` +
                  `of one of the two paths.`,
              );
            }
          }
          const shown = answering.get(`${route.method} ${openApiPath}`);
          if (shown !== undefined && namedParts(shown) > namedParts(route.path)) {
            this.#warn(
              `${method.toUpperCase()} of the path ${JSON.stringify(openApiPath)} is documented by ` +
                `the route ${JSON.stringify(shown)}, which answers it, so the ` +
                `${method.toUpperCase()} operation of ${JSON.stringify(route.path)} is left out.`,
            );
            continue;
          }
          const item = (paths[openApiPath] ??= {}) as Record<string, OpenApiOperation>;
          // Another pattern can already be documented here: one that joined this
          // path, or `/files/:wildcard` beside `/files/*`. The first one stays.
          if (item[method] !== undefined) {
            this.#warn(
              owner === undefined
                ? `${method.toUpperCase()} is already documented under the path ` +
                    `${JSON.stringify(openApiPath)}, so the ${method.toUpperCase()} operation of ` +
                    `${JSON.stringify(route.path)} is left out.`
                : `${method.toUpperCase()} is already documented under the path ` +
                    `${JSON.stringify(openApiPath)} by the route ` +
                    `${JSON.stringify(owner.registered)}, so the ${method.toUpperCase()} operation of ` +
                    `${JSON.stringify(route.path)} is left out.`,
            );
            continue;
          }
          item[method] = this.#createOperation(route, openApiPath);
          continue;
        }

        // A later template differing only in parameter names joins the first
        // one. The method the first template already documents stays; the
        // warning names both templates and says what happened.
        // The first template has no path item while its own route is left out.
        const item = (paths[owner.template] ??= {}) as Record<string, OpenApiOperation>;
        if (item[method] !== undefined) {
          this.#warn(
            `The route templates ${JSON.stringify(owner.registered)} and ` +
              `${JSON.stringify(route.path)} differ only in their path parameter names and share ` +
              `the path item ${JSON.stringify(owner.template)}: ${method.toUpperCase()} is already ` +
              `documented there, so the ${method.toUpperCase()} operation of ` +
              `${JSON.stringify(route.path)} is left out.`,
          );
          continue;
        }
        item[method] = withPathParameterNames(
          this.#createOperation(route, openApiPath),
          owner.parameters.map((spec) => spec.name),
        );
        this.#warn(
          `The route templates ${JSON.stringify(owner.registered)} and ` +
            `${JSON.stringify(route.path)} differ only in their path parameter names; the document ` +
            `keeps one path item under ${JSON.stringify(owner.template)} and documents the ` +
            `${method.toUpperCase()} operation of ${JSON.stringify(route.path)} there, with its ` +
            `path parameters renamed to the first template's names.`,
        );
      }

      if (this.#problemUsed) {
        const name = this.#claimComponentName('ProblemDetails');
        this.#componentSchemas.set(name, PROBLEM_DETAILS_SCHEMA as OpenApiSchemaObject);
        this.#perDocComponents.add(name);
        this.#problemRef.$ref = `#/components/schemas/${name}`;
      }

      // Build components section
      const components: Record<string, unknown> = {};
      const emitted = this.#referencedComponents(paths);
      if (emitted.size > 0) {
        components.schemas = Object.fromEntries(emitted);
      }
      if (this.#options.securitySchemes && Object.keys(this.#options.securitySchemes).length > 0) {
        components.securitySchemes = this.#options.securitySchemes;
      }

      const metadata = buildDocumentMetadata(this.#options);
      return {
        openapi: '3.1.0',
        info: {
          title: this.#options.title,
          version: this.#options.version,
          ...(this.#options.description !== undefined
            ? { description: this.#options.description }
            : {}),
          ...metadata.info,
        },
        ...(this.#options.servers !== undefined ? { servers: this.#options.servers } : {}),
        ...(this.#options.security !== undefined ? { security: this.#options.security } : {}),
        paths,
        ...(Object.keys(components).length > 0 ? { components } : {}),
        ...metadata.top,
      };
    } finally {
      // Restored even when a schema throws mid-pass. A stranded
      // `#pass === 'count'` makes a later `addSchema` claim the count-pass
      // sentinel name and emit it as a `$ref` — a literal NUL byte in the
      // document — while a stranded `#generating` makes that registration
      // look per-document, so the next `generate` purges components the
      // registration still points at.
      this.#pass = 'emit';
      this.#generating = false;
    }
  }

  /**
   * Converts a router-style path to the OpenAPI path template syntax, naming
   * the parameter every `*` wildcard segment matches — see
   * {@linkcode openApiPathOf}.
   *
   * @param path - Router-style path (e.g., `/users/:id`, `/files/*`)
   * @returns OpenAPI path template (e.g., `/users/{id}`, `/files/{wildcard}`)
   */
  #convertPath(path: string): string {
    return openApiPathOf(path).template;
  }

  /**
   * Creates an OpenAPI operation from route information.
   *
   * @param route - Route information
   * @param openApiPath - Converted OpenAPI path
   * @returns The operation object
   */
  #createOperation(route: RouteInfo, openApiPath: string): OpenApiOperation {
    const operationId =
      route.definition.schema?.operationId ?? this.#generateOperationId(route.method, openApiPath);
    // Diagnostics reported while THIS operation's schemas are resolved are
    // attached to it; reset per operation (and per pass — the emit pass is
    // the only one that records).
    this.#currentOperationId = operationId;
    this.#operationDiagnostics.length = 0;

    // Declared schema merged with what the route's validation middleware
    // enforces; declared wins per field.
    const { schema, validated } = this.#effectiveSchema(route);

    // Build parameters from params and query schemas
    const parameters = this.#buildParameters(route, schema, operationId);
    // The operation's version, when the path does not name it. A neutral route
    // takes the document's, so a `defaultVersion` cannot send it elsewhere.
    const selector = route.versionSelector;
    const version = route.definition.version ?? this.#documentVersion;
    if (selector?.in === 'header' && version !== undefined) {
      if (RESERVED_HEADER_NAMES.has(selector.name.toLowerCase())) {
        this.#warn(
          `The API version header '${selector.name}' is not in the document: OpenAPI 3.1 ` +
            `requires tooling to ignore a parameter with that name. Generated clients cannot ` +
            `select a version; read it from another header.`,
        );
      } else parameters.push(...versionHeader(selector.name, version, parameters));
    }

    // Build request body from body schema
    let requestBody: OpenApiRequestBody | undefined;
    const resolved =
      schema?.body === undefined
        ? undefined
        : this.#resolveSchema(schema.body, `${operationId}Body`, 'input');
    // Every upload brand on the route (M143l §3.2) documents the route as
    // multipart only: the middleware knows the field it accepts, so the
    // document derives it the way springdoc derives it from the upload
    // parameter. A validation body brand without `forms: true` does not change
    // the document — the upload branch wins — but the generator warns once
    // through `onWarning`, naming the route and saying its body validator does
    // not accept form bodies (`forms: true`); until it does, that validator
    // answers a multipart request `415`.
    const uploads = (route.definition.middleware ?? [])
      .map(uploadMetadataOf)
      .filter((brand) => brand !== undefined);
    if (uploads.length > 0) {
      const fileFields = uploads.map((upload) => {
        const binary: OpenApiSchemaObject = binaryField();
        // `maxFiles` exactly 1 means one file; unset (or more) means an array
        // (the middleware accepts any count when it is unset).
        const field: OpenApiSchemaObject =
          upload.maxFiles === 1 ? binary : { type: 'array', items: binary };
        return { upload, field };
      });
      // The file field is not required (the middleware accepts zero files)
      // unless the declared body itself lists the field as required. The body
      // is written as ONE flat object, never `allOf`: the SDK codegen refuses
      // `allOf` in a multipart body, and two upload routes sharing a body
      // schema must stay accepted, so an intersection is merged. A body that is
      // not a plain object (a union or a nullable object) cannot be: the file
      // fields are documented alone. What cannot be merged of an intersection is
      // left out. Either way the generator warns once, naming the route. It does
      // so in the emit pass only: in the counting pass a body already seen
      // resolves to a placeholder, which would read as "not a plain object" and
      // stick through `#warn`'s dedupe.
      const read = resolved === undefined ? undefined : this.#objectFields(resolved);
      const inline = read?.schema;
      const plain = inline !== undefined && isObjectSchema(inline);
      const properties: Record<string, OpenApiSchemaObject> = {};
      const required: string[] = [];
      if (plain && inline !== undefined) {
        for (const [key, value] of Object.entries(inline.properties ?? {})) {
          properties[key] = value;
        }
        if (Array.isArray(inline.required)) {
          for (const key of inline.required) {
            if (typeof key === 'string') required.push(key);
          }
        }
        if (read?.complete === false && this.#pass === 'emit') {
          this.#warn(
            `${route.method} ${route.path}: something that a part of the declared body says could not be merged into one object, so it is not in the document.`,
          );
        }
      } else if (inline !== undefined && this.#pass === 'emit') {
        this.#warn(
          `${route.method} ${route.path}: the declared body is not a plain object, so its fields are not in the document — the upload field(s) are.`,
        );
      }
      const fileNames = new Set<string>();
      for (const { upload, field } of fileFields) {
        properties[upload.fieldname] = field;
        fileNames.add(upload.fieldname);
      }
      // The declared body's own closure is kept: a body that refuses unknown
      // fields (`additionalProperties: false`) still refuses them with the
      // upload fields added, since those are declared properties too.
      const closure =
        plain && inline !== undefined && inline.additionalProperties !== undefined
          ? { additionalProperties: inline.additionalProperties }
          : {};
      // Every other keyword of the declared body is kept too — `propertyNames`
      // (a `z.record` key pattern), `dependentRequired`, `minProperties`,
      // `description`, `title`… — so the upload body refuses what the declared
      // body refuses. The body stays one flat object, which the multipart
      // client generator reads.
      const keywords: Record<string, unknown> = {};
      if (plain && inline !== undefined) {
        for (const [key, value] of Object.entries(inline)) {
          if (!UPLOAD_BODY_OWN_KEYWORDS.has(key)) keywords[key] = value;
        }
      }
      const bodySchema: OpenApiSchemaObject = {
        ...keywords,
        type: 'object',
        properties,
        ...(required.length === 0 ? {} : { required }),
        ...closure,
      };
      const encoding: Record<string, { contentType: string }> = {};
      for (const { upload } of fileFields) {
        if (upload.mimeTypes !== undefined) {
          encoding[upload.fieldname] = { contentType: upload.mimeTypes.join(', ') };
        }
      }
      // The encodings the body's own file fields would get, merged under the
      // upload fields' (a file field under an upload field's name is the
      // upload's own field, so the upload wins).
      if (schema?.body !== undefined) {
        // A field of a part that is left out is not in the document.
        const documented = (key: string) => !fileNames.has(key) && Object.hasOwn(properties, key);
        for (const shape of bodyShapesOf(schema.body)) {
          for (const [key, metadata] of fileFieldsIn(shape)) {
            if (documented(key) && metadata.mimeTypes !== undefined) {
              encoding[key] = { contentType: metadata.mimeTypes.join(', ') };
            }
          }
          for (const key of jsonFieldsIn(shape).keys()) {
            if (documented(key)) encoding[key] = { contentType: 'application/json' };
          }
        }
      }
      // D19: a validation body brand without `forms: true` no longer changes
      // the document, but the route answers a multipart request with `415`
      // until the application adds `forms: true`.
      const brands = (route.definition.middleware ?? [])
        .map(validationMetadataOf)
        .filter((brand) => brand?.target === 'body');
      if (brands.some((brand) => brand?.forms !== true)) {
        this.#warn(
          `route ${route.method} ${route.path} takes an upload but its body validator does not accept form bodies (\`forms: true\`)`,
        );
      }
      requestBody = {
        required: true,
        content: {
          'multipart/form-data': {
            schema: bodySchema,
            ...(Object.keys(encoding).length === 0 ? {} : { encoding }),
          },
        },
      };
    } else if (schema?.body !== undefined && resolved !== undefined) {
      const brands = (route.definition.middleware ?? [])
        .map(validationMetadataOf)
        .filter((brand) => brand?.target === 'body');
      const forms = brands.length > 0 && brands.every((brand) => brand?.forms === true);
      const files = formFileFieldsOf(schema.body);
      const jsons = formJsonFieldsOf(schema.body);
      const media = { schema: resolved };
      // A body whose outermost zod wrapper accepts `undefined` — `.optional()`,
      // `.default()`, `.prefault()`, `.catch()`, through the transparent
      // `.nullable()`/`.readonly()`/`.lazy()`/`.pipe()` wrappers — is
      // documented optional; every other schema stays required. The multipart
      // upload arm above and the file-field arm below stay required.
      // Every body validator checks the request, so one that needs a body is
      // enough; a declared schema decides alone.
      const checked =
        route.definition.schema?.body !== undefined
          ? [schema.body]
          : brands.flatMap((brand) => (brand?.schema === undefined ? [] : [brand.schema]));
      const bodyRequired = !checked.every(zodAcceptsUndefined);
      if (!forms) {
        requestBody = { required: bodyRequired, content: { 'application/json': media } };
      } else if (files.size === 0) {
        // No file field: the body is accepted as JSON, urlencoded and multipart
        // (a formJson part validates the object directly on the JSON arm and a
        // string part on the urlencoded arm). A JSON part is documented as the
        // object it parses to, so the multipart and urlencoded arms name its
        // content type (OpenAPI 3.1.1: `encoding` applies to both); the JSON
        // arm shares `media` and carries no encoding.
        const encoding = Object.fromEntries(
          [...jsons.keys()].map((key) => [key, { contentType: 'application/json' }]),
        );
        requestBody = {
          required: bodyRequired,
          content: {
            'application/json': media,
            'application/x-www-form-urlencoded': {
              ...media,
              ...(Object.keys(encoding).length === 0 ? {} : { encoding }),
            },
            'multipart/form-data': {
              ...media,
              ...(Object.keys(encoding).length === 0 ? {} : { encoding }),
            },
          },
        };
      } else {
        // A file field makes the body multipart-only. A JSON part is documented
        // as the object it parses to, so the multipart arm names its content
        // type; the JSON arm is not present and carries no encoding.
        const encoding = Object.fromEntries(
          [...files].flatMap(([key, metadata]) =>
            metadata.mimeTypes === undefined
              ? []
              : [[key, { contentType: metadata.mimeTypes.join(', ') }]],
          ),
        );
        for (const key of jsons.keys()) encoding[key] = { contentType: 'application/json' };
        requestBody = {
          required: true,
          content: {
            'multipart/form-data': {
              ...media,
              ...(Object.keys(encoding).length === 0 ? {} : { encoding }),
            },
          },
        };
      }
    }

    // Build responses from response schema. A route carrying a validation
    // brand with a schema answers 400 when validation fails — whether or not
    // the route also declares that target's schema — so the document says so
    // unless the route declares its own 400. Redocly flags an operation with
    // no 4XX and is right.
    // Statuses whose DECLARED response named only a bare schema, so the
    // `errorSchema` pass can document their body under both media types.
    const bareStatuses = new Set<string>();
    const responses = this.#buildResponses(route, schema?.response, operationId, bareStatuses);
    // Statuses the generator adds, as opposed to ones the route declared; only
    // these carry the `errorSchema` body (M137b §3.7).
    const generated = new Set<string>();
    if (validated && responses['400'] === undefined) {
      responses['400'] = { description: 'Bad request' };
      generated.add('400');
    }
    // Re-key the default `200` when the handler declared a different success
    // status. Done here rather than inside `#buildResponses`, which receives no
    // route and so cannot read the brand — the same reason `#deriveSecurity` is
    // reached from this call site.
    const derivedStatus = this.#deriveResponseStatus(route, schema);
    if (derivedStatus !== undefined) {
      delete responses['200'];
      responses[String(derivedStatus)] = {
        description: this.#getStatusDescription(derivedStatus),
      };
    }
    this.#addDerivedErrorResponses(route, responses, generated, bareStatuses);
    const accept =
      selector?.in === 'media-type' && version !== undefined
        ? versionMediaTypes(selector, version, responses, (status, type, kept) =>
            this.#warn(
              `${route.method} ${route.path}: response ${status} declares both '${type}' and ` +
                `'${kept}', which are the same media type for this version; the document keeps ` +
                `'${kept}'.`,
            ),
          )
        : undefined;
    // Precedence: a DECLARED requirement wins, then a DERIVED one, then
    // nothing — which leaves the operation inheriting the document-level
    // default. The declared test is deliberately `!== undefined` rather than
    // a length check, because an empty array is the specification's way of
    // marking an operation public and is what lets a route opt out.
    const security = schema?.security ?? this.#deriveSecurity(route);
    if (this.#options.deriveSecurity?.headerParameter === true && security !== undefined)
      parameters.push(
        ...apiKeyHeaderParameters(security, this.#options.securitySchemes, parameters),
      );

    return {
      operationId,
      ...(schema?.summary ? { summary: schema.summary } : {}),
      ...(schema?.description !== undefined ? { description: schema.description } : {}),
      ...(schema?.tags && schema.tags.length > 0 ? { tags: schema.tags } : {}),
      ...(schema?.deprecated === true ? { deprecated: true } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses: sortResponses(responses),
      ...(accept === undefined ? {} : { 'x-setu-accept': accept }),
      // Absent when empty, so a document full of representable schemas is
      // byte-identical with the pre-annotation output.
      ...(this.#operationDiagnostics.length > 0
        ? { 'x-setu-unrepresentable': [...this.#operationDiagnostics] }
        : {}),
      ...(security === undefined ? {} : { security }),
    };
  }

  /**
   * Whether a route is left out of the document entirely — by path, or by the
   * plugin that owns it.
   *
   * @param route - The route being considered
   * @returns `true` when the route contributes no operation
   */
  #isExcluded(route: RouteInfo): boolean {
    return isRouteExcluded(route, this.#excluded, this.#excludedOwners);
  }

  /**
   * Adds the error statuses and headers the route's branded middleware answers
   * with (M137b §3.2–§3.6), then attaches the Problem Details body when
   * `errorSchema` is set: to every generated error response, and — beside its
   * `application/json` arm — to every DECLARED response that named only a bare
   * schema at a status from 400 to 599, under both media types with the same
   * schema (a thrown error is answered as `application/problem+json`, the
   * handler's own `json()` answer as `application/json`). A declared error
   * response naming neither a schema nor `content` gets the Problem Details
   * body. A response that declares `content` itself, and every 2xx/3xx, are
   * untouched.
   *
   * A status already in `responses` — declared by the route, or the derived
   * validation `400` — is never replaced. Derived success-response headers
   * (`RateLimit`, `Idempotent-Replayed`) join every `2xx`, a declared header of
   * the same name (case-insensitive) winning.
   *
   * @param route - The route being documented
   * @param responses - The operation's responses so far, mutated in place
   * @param generated - Statuses the generator added, extended in place
   * @param bareStatuses - Statuses whose declared response named only a bare
   *   schema (see {@linkcode #buildResponses})
   */
  #addDerivedErrorResponses(
    route: RouteInfo,
    responses: Record<string, OpenApiResponse>,
    generated: Set<string>,
    bareStatuses: ReadonlySet<string>,
  ): void {
    if (this.#options.deriveErrorResponses !== false) {
      const challenge = documentsBearerChallenge(
        this.#options.deriveSecurity?.scheme,
        this.#options.securitySchemes,
      );
      const { errors, successHeaders } = deriveErrorStatuses(collectErrorFacts(route), challenge);
      for (const { status, headers } of errors) {
        const key = String(status);
        if (responses[key] !== undefined) continue;
        responses[key] = {
          description: this.#getStatusDescription(status),
          ...(Object.keys(headers).length > 0 ? { headers: sortHeaders(headers) } : {}),
        };
        generated.add(key);
      }
      if (Object.keys(successHeaders).length > 0) {
        for (const [key, response] of Object.entries(responses)) {
          if (!/^2\d\d$/.test(key)) continue;
          const merged: Record<string, OpenApiHeader> = { ...successHeaders };
          for (const [name, header] of Object.entries(response.headers ?? {})) {
            for (const existing of Object.keys(merged)) {
              if (existing.toLowerCase() === name.toLowerCase()) delete merged[existing];
            }
            merged[name] = header;
          }
          responses[key] = withHeaders(response, sortHeaders(merged));
        }
      }
    }
    if (this.#options.errorSchema === 'rfc9457') {
      for (const [key, response] of Object.entries(responses)) {
        const isError = /^[45]\d\d$/.test(key);
        // A DECLARED response that named only a bare schema documents the same
        // body under both media types: a thrown error is answered as
        // `application/problem+json`, the handler's own `json()` answer as
        // `application/json`. One media type object is shared, so both keys
        // carry the same schema.
        const media = response.content?.['application/json'];
        if (isError && bareStatuses.has(key) && media !== undefined) {
          responses[key] = {
            ...response,
            content: { 'application/problem+json': media, 'application/json': media },
          };
        } else if (generated.has(key) || (isError && response.content === undefined)) {
          // Added by the generator, or declared without naming a body: the
          // error handler's Problem Details body.
          this.#problemUsed = true;
          responses[key] = {
            ...response,
            content: {
              'application/problem+json': { schema: this.#problemRef as OpenApiSchemaObject },
            },
          };
        }
      }
    }
  }

  /**
   * Merges the route's DECLARED schema with what its validation middleware
   * enforces, per field, declared winning.
   *
   * `cookies` brands are read and dropped — see
   * {@linkcode OpenApiGeneratorOptions.deriveRequestSchemas} for why.
   *
   * @param route - The route being documented
   * @returns The effective schema, and whether any brand validates the request
   *   against a schema (so the route answers a validation `400`)
   */
  #effectiveSchema(route: RouteInfo): { schema: RouteSchema | undefined; validated: boolean } {
    const declared = route.definition.schema;
    if (this.#options.deriveRequestSchemas === false) {
      return { schema: declared, validated: false };
    }

    const brands: RouteValidationMetadata[] = [];
    for (const middleware of route.definition.middleware ?? []) {
      const metadata = validationMetadataOf(middleware);
      if (metadata !== undefined) brands.push(metadata);
    }
    if (brands.length === 0) return { schema: declared, validated: false };

    let validated = false;
    const additions: {
      body?: unknown;
      query?: unknown;
      params?: unknown;
      headers?: unknown;
    } = {};
    for (const { target, schema } of brands) {
      // `cookies` deliberately contributes nothing.
      if (target === 'cookies') continue;
      // Neither does a brand carrying no schema. Assigning `undefined` still
      // creates an OWN key, which counted as a derivation and added a `400` to
      // an operation whose request shape had not changed at all.
      if (schema === undefined) continue;
      // From here the brand validates against a schema, so the route answers
      // a validation `400` even when its declared schema wins the field.
      validated = true;
      // A route may carry two brands for one target (a merged chain). The LAST
      // one wins, because that is what the handler actually receives: each
      // middleware writes `validated:<target>` on its way through, so the final
      // writer's parsed value is the one in `ctx.state` by the time the handler
      // runs — verified against a real chain, where a second, narrower body
      // schema stripped a field the first had kept. Note the request must still
      // satisfy EVERY brand, since any of them can short-circuit with a 400;
      // the document shows the shape the handler sees, not that conjunction.
      if (declared?.[target] !== undefined) continue;
      additions[target] = schema;
    }

    const keys = Object.keys(additions);
    if (keys.length === 0) return { schema: declared, validated };
    return { schema: { ...declared, ...additions }, validated };
  }

  /**
   * Derives an operation's security requirement from the guards on its route.
   *
   * `authenticated: true` wins over `false` when both are present, because
   * that is what the middleware chain does — `publicRoute()` only calls
   * `next()`, so a route carrying it alongside `requireAuth()` still rejects
   * an anonymous caller.
   *
   * @param route - The route being documented
   * @returns The requirement, or `undefined` when no guard says anything, which
   * leaves the document-level default to apply
   */
  #deriveSecurity(route: RouteInfo): readonly SecurityRequirement[] | undefined {
    const derive = this.#options.deriveSecurity;
    if (derive === undefined) return undefined;

    let sawBrand = false;
    let authenticated = false;
    const scopes = new Set<string>();
    for (const middleware of route.definition.middleware ?? []) {
      const metadata = securityMetadataOf(middleware);
      if (metadata === undefined) continue;
      sawBrand = true;
      if (metadata.authenticated) {
        authenticated = true;
        for (const scope of metadata.scopes ?? []) scopes.add(scope);
      }
    }

    if (!sawBrand) return undefined;
    // Sorted and unique so the document does not depend on guard order; an
    // authenticated route with no scope guard keeps the empty list.
    return authenticated ? [{ [derive.scheme]: [...scopes].sort() }] : [];
  }

  /**
   * Derives an operation's success status from the status its handler declared.
   *
   * Returns `undefined` — meaning "leave the default `200` alone" — when the
   * option is off, when the route declares its own `response` map, when the
   * handler carries no brand, and when the declared status IS `200`, where
   * re-keying would produce an identical entry.
   *
   * @param route - The route being documented
   * @param schema - The effective schema, whose declared `response` wins
   * @returns The status to re-key the default response under, or `undefined`
   */
  #deriveResponseStatus(route: RouteInfo, schema: RouteSchema | undefined): number | undefined {
    if (this.#options.deriveResponseStatus === false) return undefined;
    // Precedence mirrors `#deriveSecurity`: a DECLARED value wins, tested
    // `!== undefined` rather than by length, because an empty map is a caller
    // saying "no documented responses" rather than "I did not say".
    if (schema?.response !== undefined) return undefined;
    const status = responseMetadataOf(route.definition.handler)?.status;
    return status === undefined || status === 200 ? undefined : status;
  }

  /**
   * Generates an operationId from method and path.
   *
   * @param method - HTTP method
   * @param path - OpenAPI path template
   * @returns Operation ID
   */
  #generateOperationId(method: string, path: string): string {
    const methodLower = method.toLowerCase();
    // `{id}` becomes `by-id` rather than surviving verbatim: OpenAPI puts no
    // character restriction on `operationId`, but braces are URL-unsafe, and a
    // tool that uses the id in an anchor, a filename or a URL — Redocly's
    // recommended ruleset flags exactly this — is entitled to break on them.
    const pathSlug = path
      .split('/')
      .filter(Boolean)
      .map((segment) => segment.replace(/\{([^}]*)\}/g, (_m, name: string) => `by-${name}`))
      .join('-');
    const base = `${methodLower}-${pathSlug || 'root'}`;
    // Unwrapping `{id}` to `by-id` costs injectivity: a LITERAL `by-id` segment
    // slugs identically, so `GET /users/{id}` and `GET /users/by-id` both derive
    // `get-users-by-id`. A duplicate `operationId` is invalid per the
    // specification and makes a generated client emit two methods with one
    // name, so a repeat is suffixed. Only the emit pass claims a name — the
    // counting pass runs the same code and would otherwise consume every id.
    if (this.#pass === 'count') return base;
    // Counting per base is not enough: a suffixed candidate can collide with
    // another route's NATURAL base id. `/users/:id`, `/users/by-id` and
    // `/users/by-id-2` derive `get-users-by-id`, `get-users-by-id-2` and
    // `get-users-by-id-2` — a duplicate. Every emitted id is therefore claimed
    // in one set and a candidate advances until it is unclaimed.
    let candidate = base;
    let n = 1;
    while (this.#operationIds.has(candidate)) {
      n += 1;
      candidate = `${base}-${n}`;
    }
    this.#operationIds.add(candidate);
    return candidate;
  }

  /**
   * Builds parameters from the route's `params`, `query`, and `headers`
   * schemas, in that order.
   *
   * @param route - Route information
   * @returns Array of parameters
   */
  #buildParameters(
    route: RouteInfo,
    schema: RouteSchema | undefined,
    operationId: string,
  ): OpenApiParameter[] {
    const parameters: OpenApiParameter[] = [];

    // Extract path parameters from the path template
    const pathParams = this.#pathParameters(route.path);

    // Hoist transform of params schema to avoid repeated transforms
    let paramsTransformed: Record<string, OpenApiSchemaObject> | undefined;
    if (schema?.params) {
      const paramsObj = this.#parameterFields(
        route,
        'params',
        schema.params,
        `${operationId}Params`,
      );
      paramsTransformed = paramsObj.properties ?? {};
    }

    // Add path parameters. One that the route's `params` schema does not list,
    // or gives no keyword that restricts it, is a string rather than the empty
    // schema, which OpenAPI reads as "any type": every path segment arrives as
    // a string, so an untyped parameter renders as `any` in Swagger UI and
    // generates an `unknown` argument in client codegen for no reason.
    //
    // A `*` wildcard parameter carries what the segment matches as its
    // description (the rest of the path, or one segment) and, for the rest
    // form, the `x-setu-wildcard` extension. A params schema addresses the
    // star under the `'*'` key, which supplies that parameter's schema — and
    // only that one, never a second parameter.
    for (const spec of pathParams) {
      const declared = declaredPathParamSchema(spec, paramsTransformed);
      const paramSchema = constrains(declared)
        ? declared
        : { ...defaultPathParamSchema(), ...declared };
      let description =
        spec.wildcard === undefined
          ? undefined
          : spec.wildcard === 'rest'
            ? 'The rest of the path. It may contain slashes.'
            : 'One path segment.';
      if (spec.optional === true) {
        const sentence = 'Optional: the route also answers without it.';
        description = description === undefined ? sentence : `${description} ${sentence}`;
      }

      parameters.push({
        name: spec.name,
        in: 'path',
        required: true,
        schema: paramSchema,
        ...(description === undefined ? {} : { description }),
        ...(spec.wildcard === 'rest' ? { 'x-setu-wildcard': true } : {}),
      });
    }

    // Hoist transform of query schema to avoid repeated transforms
    if (schema?.query) {
      const queryObj = this.#parameterFields(route, 'query', schema.query, `${operationId}Query`);
      const queryProps = queryObj.properties ?? {};
      const queryRequired = queryObj.required ?? [];
      for (const [name, propSchema] of Object.entries(queryProps)) {
        const isOptional = !queryRequired.includes(name);
        parameters.push({
          name,
          in: 'query',
          required: !isOptional,
          schema: propSchema,
        });
      }
    }

    // Header parameters, from the route's `headers` schema. A property named
    // `Authorization`, `Accept` or `Content-Type` (case-insensitive) is LEFT
    // OUT: per OpenAPI 3.1 such a parameter "SHALL be ignored" by tooling, and
    // Swagger UI draws it but never sends it, so emitting it would document a
    // parameter no client can use — the way out is a security scheme. Each
    // route warns once, naming the route and the dropped names (M143l §3.16).
    if (schema?.headers) {
      const headerObj = this.#parameterFields(
        route,
        'headers',
        schema.headers,
        `${operationId}Headers`,
      );
      const headerProps = headerObj.properties ?? {};
      const headerRequired = headerObj.required ?? [];
      const dropped: string[] = [];
      for (const [name, propSchema] of Object.entries(headerProps)) {
        if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) {
          dropped.push(name);
          continue;
        }
        parameters.push({
          name,
          in: 'header',
          required: headerRequired.includes(name),
          schema: propSchema,
        });
      }
      if (dropped.length > 0) {
        this.#warn(
          `${route.method} ${route.path}: dropped header parameter(s) ${dropped.join(
            ', ',
          )} — OpenAPI 3.1 requires tooling to ignore a parameter named ` +
            `Authorization, Accept or Content-Type; document the credential ` +
            `through a security scheme instead.`,
        );
      }
    }

    parameters.push(...this.#deriveIdempotencyKeyHeaders(route, parameters));

    return parameters;
  }

  /**
   * The key headers the route's `idempotent()` brands read, as header
   * parameters, so a client (and Swagger UI) knows to send them. One parameter
   * per distinct header (names compare case-insensitively), required when any
   * brand naming it requires a key. Nothing is derived for a safe method, which
   * the middleware passes through; for a key read from a body field or a
   * function, which has no header; or for a header the route already declares,
   * which wins. The schema is the unquoted form the middleware accepts: 1–255
   * characters from `0x21`–`0x7E`, not `"`.
   *
   * @param route - The route being documented
   * @param declared - The parameters built from the route's own schemas
   * @returns The parameters, possibly none
   */
  #deriveIdempotencyKeyHeaders(
    route: RouteInfo,
    declared: readonly OpenApiParameter[],
  ): OpenApiParameter[] {
    const method = route.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return [];
    const taken = new Set(
      declared.filter((p) => p.in === 'header').map((p) => p.name.toLowerCase()),
    );
    const derived = new Map<string, OpenApiParameter>();
    for (const middleware of route.definition.middleware ?? []) {
      const metadata = idempotencyMetadataOf(middleware);
      if (metadata?.keyHeader === undefined) continue;
      const key = metadata.keyHeader.toLowerCase();
      if (taken.has(key)) continue;
      const required = metadata.required !== false || derived.get(key)?.required === true;
      derived.set(key, {
        name: derived.get(key)?.name ?? metadata.keyHeader,
        in: 'header',
        required,
        description: 'A unique key per operation; send the same key when retrying it.',
        schema: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[!#-~]+$' },
        // The vendor extension the generated client reads to supply the key
        // the server requires (M143l §3.13); `required` is unchanged.
        'x-setu-idempotency-key': true,
      });
    }
    return [...derived.values()];
  }

  /**
   * The path parameters a route template documents, in path order: one per
   * `:name` segment, and one per `*` wildcard segment named `wildcard` (then
   * `wildcard2`, …) and marked with what it matches — see
   * {@linkcode openApiPathOf}.
   *
   * @param path - Route path
   * @returns The path parameter specs
   */
  #pathParameters(path: string): readonly PathParameterSpec[] {
    return openApiPathOf(path).parameters;
  }

  /**
   * Builds responses from response schema.
   *
   * A declared response may name its own media types through `content`
   * (M143l §3.1); a bare schema is documented under `application/json`.
   * `schema` and `content` together are refused, naming the route and status.
   *
   * @param route - The route being documented (named in the refusal)
   * @param responseSchema - Response schema map
   * @param operationId - The operation's id (name hint for resolved schemas)
   * @param bareStatuses - Filled with the statuses whose declared response
   *   named only a bare schema, for the `errorSchema` pass
   * @returns Responses object
   * @throws {OpenApiDocumentOptionsError} If a response carries both a schema and content
   */
  #buildResponses(
    route: RouteInfo,
    responseSchema: Readonly<Record<number, unknown>> | undefined,
    operationId: string,
    bareStatuses: Set<string>,
  ): Record<string, OpenApiResponse> {
    const responses: Record<string, OpenApiResponse> = {};

    if (responseSchema) {
      for (const [status, value] of Object.entries(responseSchema)) {
        const statusCode = parseInt(status, 10);
        const { schema, description, headers, content } = this.#normalizeResponse(
          value,
          statusCode,
        );
        if (schema !== undefined && content !== undefined) {
          throw new OpenApiDocumentOptionsError(
            'response-schema-and-content',
            `${route.method} ${route.path} status ${statusCode}: a response may carry a ` +
              `schema OR content, not both — two answers to one question would ` +
              `silently lose one.`,
          );
        }
        const builtHeaders =
          headers === undefined
            ? undefined
            : this.#buildHeaders(headers, `${operationId}Response${statusCode}`);

        const contentOut =
          content !== undefined
            ? this.#buildResponseContent(content, `${operationId}Response${statusCode}`)
            : schema !== undefined
              ? {
                  'application/json': {
                    schema: this.#resolveSchema(
                      schema,
                      `${operationId}Response${statusCode}`,
                      'output',
                    ),
                  },
                }
              : undefined;
        // Only the bare-schema arm counts for the `errorSchema` pass: a
        // response that declares `content` itself keeps exactly what it named.
        if (contentOut !== undefined && content === undefined && schema !== undefined) {
          bareStatuses.add(String(statusCode));
        }

        responses[String(statusCode)] = {
          description,
          ...(builtHeaders !== undefined ? { headers: builtHeaders } : {}),
          ...(contentOut !== undefined ? { content: contentOut } : {}),
        };
      }
    } else {
      // Default response
      responses['200'] = {
        description: 'Successful response',
      };
    }

    return responses;
  }

  /**
   * Builds a declared response's `content` map, keyed by media type.
   *
   * An entry with a `schema` resolves it like a body schema; an entry without
   * one is written as an empty media type object — the OpenAPI 3.1 form for
   * raw bytes (M143l §3.1).
   *
   * @param content - Declared media types keyed by media type
   * @param hint - Name hint prefix for resolved media type schemas
   * @returns The media type objects
   */
  #buildResponseContent(
    content: Readonly<Record<string, unknown>>,
    hint: string,
  ): Record<string, OpenApiResponseMediaTypeObject> {
    const built: Record<string, OpenApiResponseMediaTypeObject> = {};
    for (const [mediaType, entry] of Object.entries(content)) {
      const raw =
        typeof entry === 'object' && entry !== null ? (entry as { schema?: unknown }) : {};
      built[mediaType] =
        raw.schema === undefined
          ? {}
          : {
              schema: this.#resolveSchema(raw.schema, hint, 'output'),
            };
    }
    return built;
  }

  /**
   * Normalizes a response schema value into a schema + description pair.
   *
   * Programmatic routes store the response schema directly (a Zod schema,
   * identified by its public `toJSONSchema` method). Decorator routes
   * (`@ApiResponse`) store a `{ schema?, description? }` wrapper (`buildResponseSchemas` in the
   * decorator plugin); this unwraps that shape so the inner schema is
   * transformed instead of collapsing to `{}`, and prefers the
   * decorator-provided description over the status-code default.
   *
   * @param value - The raw response schema value from `RouteSchema.response`
   * @param statusCode - The HTTP status code (for the default description)
   * @returns The inner schema (if any), the resolved description, the declared
   *   headers (if any) and the declared media types (if any)
   */
  #normalizeResponse(
    value: unknown,
    statusCode: number,
  ): {
    schema: unknown;
    description: string;
    headers?: Readonly<Record<string, unknown>>;
    content?: Readonly<Record<string, unknown>>;
  } {
    const fallback = this.#getStatusDescription(statusCode);

    if (value === null || typeof value !== 'object') {
      // Falsy / non-object — no schema to render.
      return { schema: undefined, description: fallback };
    }

    // Recognize supported schemas first; other bare objects still reach the
    // transformer's unrecognized-schema diagnostic without inspecting internals.
    // An object with a `content` key is documentation (M143l §3.1), not a
    // schema, so it is unwrapped like a `{ schema, description }` wrapper. A
    // branded JSON Schema is a schema even when it carries a `description`
    // keyword (a common JSON Schema keyword), so the brand wins over the
    // wrapper read — otherwise the body would be lost.
    if (
      typeof (value as { toJSONSchema?: unknown }).toJSONSchema === 'function' ||
      jsonSchemaOf(value) !== undefined ||
      (!Object.hasOwn(value, 'schema') &&
        !Object.hasOwn(value, 'description') &&
        !Object.hasOwn(value, 'headers') &&
        !Object.hasOwn(value, 'content'))
    ) {
      return { schema: value, description: fallback };
    }

    // `{ schema?, description?, headers?, content? }` wrapper
    // (`RouteResponseDocumentation`, `@ApiResponse`).
    const wrapper = value as {
      schema?: unknown;
      description?: unknown;
      headers?: unknown;
      content?: unknown;
    };
    const description = typeof wrapper.description === 'string' ? wrapper.description : fallback;
    const headers =
      typeof wrapper.headers === 'object' && wrapper.headers !== null
        ? (wrapper.headers as Readonly<Record<string, unknown>>)
        : undefined;
    const content =
      typeof wrapper.content === 'object' && wrapper.content !== null
        ? (wrapper.content as Readonly<Record<string, unknown>>)
        : undefined;
    return {
      schema: wrapper.schema,
      description,
      ...(headers !== undefined ? { headers } : {}),
      ...(content !== undefined ? { content } : {}),
    };
  }

  /**
   * Builds a response's `headers` object from declared
   * `RouteResponseHeader` values: the schema resolved like a body schema (a
   * string when absent), `description` and `required` copied when set.
   *
   * @param headers - Declared headers keyed by name
   * @param hint - Name hint prefix for hoisted header schemas
   * @returns The header objects, sorted by name; `undefined` when empty
   */
  #buildHeaders(
    headers: Readonly<Record<string, unknown>>,
    hint: string,
  ): Record<string, OpenApiHeader> | undefined {
    const built: Record<string, OpenApiHeader> = {};
    for (const [name, raw] of Object.entries(headers)) {
      const header =
        typeof raw === 'object' && raw !== null
          ? (raw as { schema?: unknown; description?: unknown; required?: unknown })
          : {};
      built[name] = {
        ...(typeof header.description === 'string' ? { description: header.description } : {}),
        ...(typeof header.required === 'boolean' ? { required: header.required } : {}),
        schema:
          header.schema === undefined
            ? { type: 'string' }
            : this.#resolveSchema(header.schema, `${hint}${toPascalCase(name)}Header`, 'output'),
      };
    }
    return Object.keys(built).length > 0 ? sortHeaders(built) : undefined;
  }

  /**
   * Gets a description for HTTP status code.
   *
   * @param status - Status code
   * @returns Description
   */
  #getStatusDescription(status: number): string {
    const descriptions: Record<number, string> = {
      200: 'Successful response',
      201: 'Resource created',
      204: 'No content',
      // The redirect statuses `@Redirect` can derive. Without them a derived
      // `301` was documented as the bare fallback `'Response'`, which says
      // nothing a reader could not see from the key.
      301: 'Moved permanently',
      302: 'Found',
      303: 'See other',
      307: 'Temporary redirect',
      308: 'Permanent redirect',
      400: 'Bad request',
      401: 'Unauthorized',
      403: 'Forbidden',
      404: 'Not found',
      409: 'Conflict',
      415: 'Unsupported media type',
      422: 'Unprocessable content',
      429: 'Too many requests',
      500: 'Internal server error',
    };
    return descriptions[status] ?? 'Response';
  }

  /**
   * Resolves a schema, potentially creating a $ref for deduplication.
   *
   * An anonymous schema referenced by two or more sites is hoisted to
   * `components/schemas` under its own Zod id, or its FIRST site's name plus
   * the node's path inside that schema (never `Schema<n>`) and every one of
   * those sites emits a `$ref`; one used exactly once is inlined, unless it
   * refers to itself. A schema with an id is a component at any
   * count. Reuse is keyed on schema object IDENTITY, so two
   * structurally identical but separately constructed schemas are two schemas.
   * Only structural shapes are hoisted — see `isStructuralShape`. Parameter
   * sites go through `#parameterTransformer` instead, whose results carry no
   * dedup identity.
   *
   * Pre-registered named schemas (from addSchema/OPENAPI_SCHEMA contributions)
   * keep their contributor-chosen name and are always hoisted.
   *
   * @param schema - The schema to resolve
   * @returns The schema or a $ref
   */
  #resolveSchema(schema: unknown, nameHint: string, io: SchemaIo): OpenApiSchemaObject {
    const previous = this.#nameHint;
    const previousIo = this.#io;
    this.#nameHint = nameHint;
    this.#io = io;
    if (this.#pass === 'count') this.#siteRootNames.add(toPascalCase(nameHint));
    try {
      return this.#recordHoistedRoot(schema, this.#transformer.transform(schema, io));
    } finally {
      this.#nameHint = previous;
      this.#io = previousIo;
    }
  }

  /**
   * Transforms a parameter-site schema (`params` / `query` / `headers`)
   * through {@linkcode #parameterTransformer}, setting the name hint first so
   * any `$def` the zod v4 path hoists claims a name derived from THIS site
   * rather than from whichever body/response was resolved last.
   *
   * @param schema - The parameter-site schema to convert
   * @param nameHint - Name hint derived from the owning operation
   * @returns The transformed schema object
   */
  #transformParameterSchema(schema: unknown, nameHint: string): OpenApiSchemaObject {
    const previous = this.#nameHint;
    const previousIo = this.#io;
    this.#nameHint = nameHint;
    // Every parameter site is request-side: a path parameter, a query string
    // and a header are all things a CLIENT sends.
    this.#io = 'input';
    if (this.#pass === 'count') this.#siteRootNames.add(toPascalCase(nameHint));
    try {
      return this.#parameterTransformer.transform(schema, 'input');
    } finally {
      this.#nameHint = previous;
      this.#io = previousIo;
    }
  }

  /**
   * Reads a schema's own fields, with its references followed and its
   * intersections merged.
   *
   * @param schema - The transformed schema
   * @returns The object's schema, and whether every part is in it
   */
  #objectFields(schema: OpenApiSchemaObject): ObjectFields {
    return objectFieldsOf(schema, (reference) => this.#unwrapComponentRef(reference));
  }

  /**
   * Reads the fields of a `params`, `query` or `headers` schema, and warns once
   * about the ones it cannot read. OpenAPI lists parameters one by one, so a
   * union has no form there.
   *
   * @param route - The route being documented
   * @param site - Which schema it is
   * @param schema - The declared schema
   * @param nameHint - Name hint derived from the owning operation
   * @returns The object schema that holds the fields
   */
  #parameterFields(
    route: RouteInfo,
    site: 'params' | 'query' | 'headers',
    schema: unknown,
    nameHint: string,
  ): OpenApiSchemaObject {
    const fields = this.#objectFields(this.#transformParameterSchema(schema, nameHint));
    // As for an upload body: in the counting pass a schema already seen is a
    // placeholder, which would read as no object.
    if (this.#pass === 'emit') {
      const where = `${route.method} ${route.path}: `;
      if (constrains(fields.schema) && !isObjectSchema(fields.schema)) {
        this.#warn(
          `${where}the declared ${site} schema is not a plain object, so its fields are not in the document.`,
        );
      } else if (!fields.complete) {
        this.#warn(
          `${where}something that a part of the declared ${site} schema says could not be merged into one object, so it is not in the document.`,
        );
      }
    }
    return fields.schema;
  }

  /**
   * Follows `#/components/schemas/<name>` references to the schema they end at,
   * and keeps what each step adds beside its `$ref`.
   *
   * A RECURSIVE parameter-site schema triggers the transformer's root-cycle
   * force-hoist, which hands back a bare `$ref` instead of an object — reading
   * `.properties` off THAT would silently drop every parameter. The delivered
   * component carries the actual object shape, so dereference it before
   * destructuring. A copy with an id of its own (`Address.meta({ id: 'Shipping' })`)
   * is a component that only refers to the next one.
   *
   * @param schema - The transformed schema
   * @returns The dereferenced component, or the input unchanged
   */
  #unwrapComponentRef(schema: OpenApiSchemaObject): OpenApiSchemaObject {
    let current = schema;
    const seen = new Set<string>();
    while (current.$ref?.startsWith(COMPONENT_REF_PREFIX) === true && !seen.has(current.$ref)) {
      seen.add(current.$ref);
      const { $ref, ...added } = current;
      const target = this.#componentSchemas.get($ref.slice(COMPONENT_REF_PREFIX.length));
      if (target === undefined) break;
      current = { ...target, ...added };
    }
    return current;
  }

  /**
   * Records a force-hoisted root so its identity dedups.
   *
   * When the zod v4 adapter hits a root-cycle pointer it hoists the WHOLE
   * schema into `components/schemas` itself and hands back a bare `$ref` —
   * the per-node hook never sees that decision, so without this record the
   * mapping from schema identity to component name is lost and a second site
   * re-converts and re-hoists a byte-identical copy under a fresh name.
   *
   * Count-pass results are never recorded: their claimed names are throwaways
   * (`onDefinition` refuses delivery), so a recorded ref would dangle.
   *
   * @param schema - The schema identity that was transformed
   * @param result - The transform result
   * @returns The result unchanged
   */
  #recordHoistedRoot(schema: unknown, result: OpenApiSchemaObject): OpenApiSchemaObject {
    if (this.#pass !== 'emit') return result;
    const ref = typeof result.$ref === 'string' ? result.$ref : undefined;
    if (ref === undefined || !ref.startsWith(COMPONENT_REF_PREFIX)) return result;
    const bucket = this.#bucket(schema);
    if (Object.keys(result).length > 1) {
      this.#annotatedRefs.set(schema, { ...this.#annotatedRefs.get(schema), [bucket]: result });
      return result;
    }
    const names = this.#schemaMap.get(schema) ?? {};
    if (names[bucket] === undefined) {
      this.#schemaMap.set(schema, { ...names, [bucket]: ref.slice(COMPONENT_REF_PREFIX.length) });
    }
    return result;
  }

  /**
   * Transforms a schema as the content of its component. The hook leaves the
   * schema itself alone and answers every use inside it with the component.
   *
   * @param name - The component's name
   * @param schema - The schema
   * @param io - The side the component describes
   * @returns The component's content
   */
  #transformAs(name: string, schema: unknown, io: SchemaIo): OpenApiSchemaObject {
    this.#hoisting.set(schema, name);
    this.#entering = schema;
    try {
      return this.#transformer.transform(schema, io);
    } finally {
      this.#hoisting.delete(schema);
    }
  }

  /**
   * The per-node hook the deduplicating transformer consults.
   *
   * In the counting pass it records the identity and returns `undefined`, so
   * the transformer walks the whole tree and every NESTED schema is counted
   * exactly as a top-level one is. In the emit pass it answers with a `$ref`
   * for any schema referenced by two or more sites — on FIRST use, which is
   * what stops one shape appearing inline at one site and as a `$ref` at
   * another — and for a schema carrying a valid id at ANY count, so an id
   * names its component even where an anonymous schema would inline.
   *
   * @param schema - The node the transformer is about to convert
   * @param path - JSON Schema path from the current conversion root
   * @returns A `$ref`, or `undefined` to transform normally
   */
  #hook(schema: unknown, path: readonly (string | number)[] = []): OpenApiSchemaObject | undefined {
    if (this.#entering === schema) {
      this.#entering = undefined;
      return undefined;
    }
    const building = this.#hoisting.get(schema);
    if (building !== undefined) {
      this.#selfReferenced.add(building);
      return { $ref: `${COMPONENT_REF_PREFIX}${building}` };
    }

    if (fileMetadataOf(schema) !== undefined) {
      return binaryField(schemaMetadata(schema));
    }

    // A `formJson` node is a `z.preprocess` over the inner schema, so its
    // `toJSONSchema` natively produces the INNER schema (not a wrapper string):
    // a single-use inner inlines and a reused inner becomes a `$defs` pointer
    // that `#adaptDocument` hoists to a component. No splice is needed — and a
    // splice would re-enter the transformer and double-count the inner, hoisting
    // a single-use inner (the deviation the old union-based `formJson` had).
    // A `.describe()`/`.meta()` clone of the node documents the inner plus its
    // annotation through the same native conversion.

    if (this.#pass === 'count') {
      const bucket = this.#bucket(schema);
      const seen = this.#schemaCounts.get(schema) ?? { input: 0, output: 0 };
      this.#schemaCounts.set(schema, { ...seen, [bucket]: seen[bucket] + 1 });
      // Descend only on the FIRST sighting, mirroring the emit pass, where a
      // hoisted schema is transformed once and every later site gets a `$ref`
      // that descends into nothing. Without this the children of a twice-used
      // parent are counted twice as well and hoist into components with a
      // single reference each — and the child claims the name the parent
      // wanted, since both derive it from the same site.
      //
      // Per io, for the same reason the counts are: the emit pass hoists per
      // side, so the first sighting on THIS side is the one that must descend.
      return seen[bucket] === 0 ? undefined : {};
    }

    // Pre-registered (addSchema / OPENAPI_SCHEMA) or already hoisted: the
    // contributor-chosen or previously-claimed name wins.
    const bucket = this.#bucket(schema);
    const names = this.#schemaMap.get(schema);
    // This side already has a component: every later site shares it, which is
    // M70m's property, now held per side rather than per schema.
    const mine = names?.[bucket];
    if (mine !== undefined) return { $ref: `#/components/schemas/${mine}` };
    const annotated = this.#annotatedRefs.get(schema)?.[bucket];
    if (annotated !== undefined) return structuredClone(annotated);

    // A CONTRIBUTOR-registered schema reached from the request side gets a twin
    // that keeps the chosen name: `addSchema`'s whole point is the name, and
    // falling back to an anonymous site-derived component would discard it.
    if (names?.output !== undefined && this.#registered.has(schema) && bucket === 'input') {
      return { $ref: `#/components/schemas/${this.#sideSibling(schema, names.output)}` };
    }

    // The id is read BEFORE the use-count gate: a schema carrying a valid
    // component name as its id is hoisted under it at ANY count of one or
    // more. `addSchema`'s whole point is the name, and so is `.meta({ id })` —
    // a schema one route uses would otherwise be named after that route.
    // Schemas without an id keep the gate: one use inlines. So does every
    // schema `addSchema` reaches outside a `generate` call: a component hoisted
    // there belongs to no document, so `generate` would purge it and leave the
    // registered parent's `$ref` pointing at nothing.
    const declared = schemaId(schema);
    const id = declared !== undefined && isComponentName(declared) ? declared : undefined;
    const counted = (this.#schemaCounts.get(schema)?.[bucket] ?? 0) >= 2;
    if (!counted && (id === undefined || !this.#generating)) {
      return undefined;
    }

    const preferred = id ?? toPascalCase(this.#nameHint) + schemaPathName(path);
    const name =
      id === undefined
        ? this.#claimComponentName(preferred, this.#otherSiteRoots())
        : this.#claimIdName(id);
    const previousName = this.#pendingHoistName;
    const previousHint = this.#nameHint;
    this.#pendingHoistName = name;
    this.#nameHint = preferred;
    // `this.#io`, not the default: this is the component the hoisting site
    // will reference, so it must carry THAT site's side. Defaulting here gave
    // a hoisted request body the output shape while an inline one — the only
    // case a single-use schema produces — was correct, which is why it took a
    // reused request schema to surface.
    let transformed: OpenApiSchemaObject;
    try {
      transformed = this.#recordHoistedRoot(schema, this.#transformAs(name, schema, this.#io));
    } finally {
      this.#pendingHoistName = previousName;
      this.#nameHint = previousHint;
    }

    // Only a structural shape earns a component. A `$ref` to `{type:'string'}`
    // is larger than the schema it replaces, and `components/schemas` is where
    // a reader looks for MODELS — a reused `z.string().uuid()` hoisted under a
    // name taken from whichever route happened to reach it first is noise.
    // A schema with an id of its own keeps that name when all it holds is a
    // reference to another component, as `Address.meta({ id: 'Shipping' })` does.
    const isNamedReference =
      id !== undefined &&
      transformed.$ref !== undefined &&
      transformed.$ref !== `${COMPONENT_REF_PREFIX}${name}`;
    if (!isStructuralShape(transformed) && !isNamedReference && !this.#mustExist(name)) {
      if (!this.#componentSchemas.has(name)) this.#reservedNames.delete(name);
      return transformed;
    }

    this.#schemaMap.set(schema, { ...this.#schemaMap.get(schema), [bucket]: name });
    this.#componentSchemas.set(name, transformed);
    return { $ref: `#/components/schemas/${name}` };
  }

  /** Whether a component that was not delivered yet is already referred to. */
  #mustExist(name: string): boolean {
    return this.#selfReferenced.has(name) && !this.#componentSchemas.has(name);
  }

  /**
   * Whether a schema's input and output views differ.
   *
   * @param schema - The schema to probe
   * @returns `true` when the two sides would document different shapes
   */
  #viewsDiffer(schema: unknown): boolean {
    const cached = this.#viewsDifferCache.get(schema);
    if (cached !== undefined) return cached;
    const differs =
      JSON.stringify(this.#viewProbe.transform(schema, 'input')) !==
      JSON.stringify(this.#viewProbe.transform(schema, 'output'));
    this.#viewsDifferCache.set(schema, differs);
    return differs;
  }

  /**
   * The dedup bucket a site's references land in.
   *
   * One bucket per schema while its two views agree, and one per side when
   * they do not, because two sites describing different shapes cannot share
   * a component.
   *
   * @param schema - The schema being referenced
   * @returns The io to bucket under
   */
  #bucket(schema: unknown): SchemaIo {
    return this.#viewsDiffer(schema) ? this.#io : 'output';
  }

  /**
   * Builds (once) and names the other-side twin of a contributor-registered
   * component.
   *
   * `addSchema('Address', …)` registers ONE name, and the same schema may be
   * referenced from a request body and from a response — two genuinely
   * different shapes. The registered name keeps the output side it was
   * transformed under; the request side gets `<name>Input`, so the
   * contributor's name still appears in both and neither side documents the
   * other's shape.
   *
   * @param schema - The contributor-registered schema
   * @param registeredName - The name `addSchema` claimed
   * @returns The component name to reference for the CURRENT side
   */
  #sideSibling(schema: unknown, registeredName: string): string {
    // Always the INPUT twin: `addSchema` records its name under `output`, and
    // the only side that can then find no name of its own is the request side.
    // An `Output` arm would be a branch no input can reach.
    // `<name>Input` is a PREFERENCE, not a claim. A contributor may register
    // both `Address` and an unrelated `AddressInput`, and adopting that one
    // would document a request body with a schema that has nothing to do with
    // it — so this goes through the same allocator every other component name
    // does, which suffixes when the preference is taken and consults the
    // reserved set as well as the delivered one.
    const name = this.#claimComponentName(`${registeredName}Input`);
    // A parent may be mid-hoist, and the name waiting for it must not go to a
    // definition of this schema.
    const pendingName = this.#pendingHoistName;
    this.#pendingHoistName = undefined;
    const transformed = this.#transformAs(name, schema, this.#io);
    this.#pendingHoistName = pendingName;
    this.#componentSchemas.set(name, transformed);
    // Recorded against the SCHEMA, so a second request site finds it by
    // identity rather than by rebuilding or by guessing at a name.
    this.#schemaMap.set(schema, { ...this.#schemaMap.get(schema), input: name });
    // Unconditional, unlike `addSchema`'s delivery: a twin is only ever built
    // from the emit path, which runs inside `generate`, so it always belongs to
    // the current document and must be purged with it. A `#generating` guard
    // here would be a branch no input can take.
    this.#perDocComponents.add(name);
    return name;
  }

  /**
   * Claims a component name for a schema's own (valid) id, never a name
   * another site's root will claim (M131b audit F5), so an id equal to
   * `PostOrdersBody` cannot push that operation's body to `PostOrdersBody2`.
   * The current site's own root stays available, so a root schema with an id
   * still takes it.
   *
   * @param id - The schema's Zod id or `$defs` key
   * @returns A reserved component name
   */
  #claimIdName(id: string): string {
    return this.#claimComponentName(id, this.#otherSiteRoots());
  }

  /**
   * Every site root name except the current site's own, so a nested or id-named
   * component can never take another operation's root, whatever the route order
   * (M131b re-audit R2); the current root stays available to the site itself.
   *
   * @returns The root names to treat as taken
   */
  #otherSiteRoots(): ReadonlySet<string> {
    const current = toPascalCase(this.#nameHint);
    return new Set([...this.#siteRootNames].filter((root) => root !== current));
  }

  /**
   * Claims a free component name derived from the site that first hoisted the
   * schema (`PostOrdersResponse409`), suffixing on collision.
   *
   * The old `Schema<n>` was derived from nothing and landed in every generated
   * client as an equally meaningless exported type. A Zod `.describe()` was
   * considered and rejected: a description is prose, so it makes a poor type
   * name.
   *
   * Takes the base as an argument so the twin namer shares this rule rather
   * than restating it. A name is free only when it is in NEITHER
   * `#componentSchemas` nor `#reservedNames`: the zod v4 `$defs` path claims
   * every surviving definition's name BEFORE delivering any of them, so a
   * claimed-but-undelivered name is absent from the component map and a
   * presence check alone would hand it out twice.
   *
   * @param preferred - The name to try first; defaults to the current site's hint
   * @param avoid - Further names to treat as taken
   * @returns A component name not already in use, reserved before it is returned
   */
  #claimComponentName(preferred?: string, avoid?: ReadonlySet<string>): string {
    const taken = (candidate: string): boolean =>
      this.#componentSchemas.has(candidate) ||
      this.#reservedNames.has(candidate) ||
      avoid?.has(candidate) === true;
    const reserve = (candidate: string): string => {
      this.#reservedNames.add(candidate);
      return candidate;
    };
    const base = preferred ?? toPascalCase(this.#nameHint);
    if (!taken(base)) return reserve(base);
    for (let n = 2; ; n++) {
      const candidate = `${base}${n}`;
      if (!taken(candidate)) return reserve(candidate);
    }
  }
}

/**
 * Orders an operation's responses by ascending numeric status, keeping any
 * non-numeric key (`default`, a range) after them in its original order
 * (M137b §3.9).
 *
 * @param responses - The responses to order
 * @returns A new object in document order
 */
function sortResponses(
  responses: Readonly<Record<string, OpenApiResponse>>,
): Record<string, OpenApiResponse> {
  const keys = Object.keys(responses);
  const numeric = keys.filter((key) => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b));
  const rest = keys.filter((key) => !/^\d+$/.test(key));
  const sorted: Record<string, OpenApiResponse> = {};
  for (const key of [...numeric, ...rest]) sorted[key] = responses[key] as OpenApiResponse;
  return sorted;
}

/**
 * Orders headers by name, case-insensitively, by UTF-16 code unit rather
 * than by locale, so the served document is the same bytes on every host.
 *
 * @param headers - Headers keyed by name
 * @returns A new object in name order
 */
function sortHeaders<T>(headers: Readonly<Record<string, T>>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const name of Object.keys(headers).sort((a, b) => {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  })) {
    sorted[name] = headers[name] as T;
  }
  return sorted;
}

/**
 * Rebuilds a response with `headers` between `description` and `content`, the
 * key order every response uses.
 *
 * @param response - The response
 * @param headers - Its new headers
 * @returns The rebuilt response
 */
function withHeaders(
  response: OpenApiResponse,
  headers: Readonly<Record<string, OpenApiHeader>>,
): OpenApiResponse {
  return {
    description: response.description,
    headers,
    ...(response.content !== undefined ? { content: response.content } : {}),
  };
}
