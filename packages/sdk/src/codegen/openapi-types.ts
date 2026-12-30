/**
 * Structural OpenAPI 3.1 subset accepted by the pure SDK generator.
 *
 * These types use the {@code SdkOpenApi*} prefix deliberately to avoid barrel
 * collisions with the openapi-plugin types that share the {@code OpenApi*}
 * prefix but carry different shapes (see plan §1 collision rows).
 *
 * The types are deliberately WIDER than M21's emitted output so every
 * diagnostic in §3.7 is reachable and coverable rather than dead code.
 *
 * @module
 * @since 0.1.0
 */

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

/**
 * Top-level OpenAPI 3.1 document consumed by {@code generateOpenApiClient}.
 *
 * @since 0.1.0
 */
export interface SdkOpenApiDocument {
  /** OpenAPI spec version string (expected {@code '3.1.0'}). */
  readonly openapi: string;

  /** API paths keyed by path template. */
  readonly paths: Record<string, SdkOpenApiPathItem>;

  /** Optional component definitions (schemas, parameters, etc.). */
  readonly components?: {
    readonly schemas?: Record<string, SdkOpenApiSchema>;
    /** Reusable operation parameters. @since 0.15.0 */
    readonly parameters?: Record<string, SdkOpenApiParameter | Reference>;
    /** Reusable operation request bodies. @since 0.15.0 */
    readonly requestBodies?: Record<string, SdkOpenApiRequestBody | RequestBodyReference>;
    /** Reusable operation responses. @since 0.15.0 */
    readonly responses?: Record<string, SdkOpenApiResponse | Reference>;
  };
}

/** A reference to a reusable OpenAPI component. @since 0.15.0 */
interface Reference {
  /** URI of the reusable definition. @since 0.15.0 */
  readonly $ref: string;
  /** Short annotation on the reference. @since 0.15.0 */
  readonly summary?: string;
  /** Description annotation on the reference. @since 0.15.0 */
  readonly description?: string;
}

/** A request-body reference has no inline content or required flag. */
interface RequestBodyReference extends Reference {
  /** The content comes from the referenced request body. @since 0.15.0 */
  readonly content?: never;
  /** The required flag comes from the referenced request body. @since 0.15.0 */
  readonly required?: never;
}

// ---------------------------------------------------------------------------
// Path item
// ---------------------------------------------------------------------------

/**
 * A single path item containing HTTP operation entries.
 *
 * @since 0.1.0
 */
export interface SdkOpenApiPathItem {
  /** Path-item reference, which the generator refuses. @since 0.15.0 */
  readonly $ref?: string;
  readonly get?: SdkOpenApiOperation;
  readonly put?: SdkOpenApiOperation;
  readonly post?: SdkOpenApiOperation;
  readonly delete?: SdkOpenApiOperation;
  readonly options?: SdkOpenApiOperation;
  readonly head?: SdkOpenApiOperation;
  readonly patch?: SdkOpenApiOperation;
  readonly trace?: SdkOpenApiOperation;
  /** Parameters, including references to reusable definitions. */
  readonly parameters?: (SdkOpenApiParameter | Reference)[];
}

// ---------------------------------------------------------------------------
// Operation
// ---------------------------------------------------------------------------

/**
 * An HTTP operation (method handler) on a path.
 *
 * {@code operationId} is optional here (wider than M21 which always emits one)
 * so the diagnostic for a missing operationId is reachable in tests.
 *
 * @since 0.1.0
 */
export interface SdkOpenApiOperation {
  readonly operationId?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly tags?: string[];
  /** Marks the generated interface member deprecated when true. @since 0.13.0 */
  readonly deprecated?: boolean;
  /** Parameters, including references to reusable definitions. */
  readonly parameters?: (SdkOpenApiParameter | Reference)[];
  /** Inline or referenced operation request body. */
  readonly requestBody?: SdkOpenApiRequestBody | RequestBodyReference;
  /** Inline or referenced operation responses by status. */
  readonly responses?: Record<string, SdkOpenApiResponse | Reference>;
  /**
   * The `Accept` value the generated client sends, which selects the operation's API version.
   *
   * @since 0.15.0
   */
  readonly 'x-setu-accept'?: string;
}

// ---------------------------------------------------------------------------
// Parameter
// ---------------------------------------------------------------------------

/**
 * A single operation parameter.
 *
 * {@code in} retains the {@code 'cookie'} arm (M21's type has it) even though
 * M21's generator never emits it, so the unsupported-location diagnostic is
 * reachable and coverable.
 *
 * @since 0.1.0
 */
export interface SdkOpenApiParameter {
  readonly name: string;
  readonly in: 'path' | 'query' | 'header' | 'cookie';
  readonly required?: boolean;
  readonly schema?: SdkOpenApiSchema;
  /** Parameter media types. Query content is unsupported. @since 0.15.0 */
  readonly content?: Record<string, SdkOpenApiMediaType>;
  /** Query serialization style. Defaults to form. @since 0.15.0 */
  readonly style?: string;
  /** Whether form query lists repeat the key. Defaults to true. @since 0.15.0 */
  readonly explode?: boolean;
  /** Whether a path argument preserves its segment separators. @since 0.15.0 */
  readonly 'x-setu-wildcard'?: boolean;
  readonly description?: string;
  /**
   * Marks an idempotency-key header. When also required, the generated client supplies it.
   *
   * @since 0.14.0
   */
  readonly 'x-setu-idempotency-key'?: boolean;
  /**
   * Marks the header that selects the operation's API version. With one allowed string value, the
   * generated client sends it by itself.
   *
   * @since 0.15.0
   */
  readonly 'x-setu-api-version'?: boolean;
}

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

/**
 * Operation request body.
 *
 * @since 0.1.0
 */
export interface SdkOpenApiRequestBody {
  readonly content?: Record<string, SdkOpenApiMediaType>;
  readonly required?: boolean;
  readonly description?: string;
}

/**
 * Media-type entry inside a request body or response.
 *
 * @since 0.1.0
 */
export interface SdkOpenApiMediaType {
  readonly schema?: SdkOpenApiSchema;
  /**
   * Encodings by multipart field name. The generated client uses JSON content types
   * to serialize non-file fields as JSON parts.
   *
   * @since 0.14.0
   */
  readonly encoding?: Readonly<Record<string, { readonly contentType?: string }>>;
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

/**
 * A single response description keyed by status code or range.
 *
 * @since 0.1.0
 */
export interface SdkOpenApiResponse {
  readonly content?: Record<string, SdkOpenApiMediaType>;
  readonly description?: string;
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * OpenAPI schema supporting the M21 emitted vocabulary:
 *
 * - Primitive types: {@code string}, {@code number}, {@code integer}, {@code boolean}, {@code null}
 * - Arrays and tuples: {@code type: 'array'} with {@code items} or {@code prefixItems}
 * - Objects: {@code type: 'object'} with {@code properties}/{@code required}/{@code additionalProperties}
 * - Enums: {@code enum} array of literals
 * - Const: {@code const} single literal
 * - Local schema references: {@code $ref}, with sibling constraints intersected
 * - Unions: {@code anyOf} (used for nullable schemas)
 * - Intersections: {@code allOf}
 * - {@code oneOf} (union, mapped like {@code anyOf})
 * - Empty schema → {@code unknown}
 *
 * @since 0.1.0
 */
export interface SdkOpenApiSchema {
  readonly type?: string | string[];
  readonly $ref?: string;
  readonly properties?: Record<string, SdkOpenApiSchema>;
  readonly required?: string[];
  readonly additionalProperties?: boolean | SdkOpenApiSchema;
  /** Schema or boolean controlling items after the tuple prefix. */
  readonly items?: SdkOpenApiSchema | boolean;
  /** Positional schemas in a tuple. @since 0.15.0 */
  readonly prefixItems?: SdkOpenApiSchema[];
  /** Minimum array length, used to mark tuple positions required. @since 0.15.0 */
  readonly minItems?: number;
  /** Maximum array length, used to close a tuple. @since 0.15.0 */
  readonly maxItems?: number;
  readonly enum?: unknown[];
  readonly const?: unknown;
  readonly anyOf?: SdkOpenApiSchema[];
  readonly allOf?: SdkOpenApiSchema[];
  readonly oneOf?: SdkOpenApiSchema[];
  readonly description?: string;
  readonly format?: string;
  /** Display title. @since 0.15.0 */
  readonly title?: string;
  /** Default value annotation. @since 0.15.0 */
  readonly default?: unknown;
  /** Example value annotations. @since 0.15.0 */
  readonly examples?: unknown[];
  /** Deprecation annotation. @since 0.15.0 */
  readonly deprecated?: boolean;
  /** Read-only annotation. @since 0.15.0 */
  readonly readOnly?: boolean;
  /** Write-only annotation. @since 0.15.0 */
  readonly writeOnly?: boolean;
  /** OpenAPI extension annotations. @since 0.15.0 */
  readonly [extension: `x-${string}`]: unknown;
}
