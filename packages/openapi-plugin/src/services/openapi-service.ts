import type { IApplication } from '@setu-ts/common';

import type { OpenApiDocument, OpenApiGeneratorOptions } from '../generators/openapi-generator.ts';
import { OpenApiGenerator } from '../generators/openapi-generator.ts';
import { validateDocumentMetadata } from '../generators/document-metadata.ts';
import { memberRoutes, type OpenApiDocumentDefinition } from '../generators/documents.ts';
import { DEFAULT_EXCLUDED_OWNERS } from '../generators/declared-operation-ids.ts';
import { OpenApiDocumentOptionsError } from '../errors.ts';
import type { IOpenApiService } from '../interfaces/openapi-service.ts';

/**
 * Options for the OpenAPI service.
 *
 * @since 0.1.0
 */
export interface OpenApiServiceOptions extends OpenApiGeneratorOptions {
  /** The application context for accessing routes. */
  readonly app: IApplication;
  /** Pre-registered schemas from other plugins. */
  readonly schemas?: readonly {
    readonly name: string;
    readonly schema: unknown;
  }[];
  /**
   * Named documents, each a slice of the whole document served at its own
   * endpoint and listed in the Swagger UI. Unset fields inherit the plugin's.
   * @since 0.14.0
   */
  readonly documents?: Readonly<Record<string, OpenApiDocumentDefinition>>;
}

/**
 * Service for generating and caching OpenAPI specifications.
 *
 * @since 0.1.0
 */
export class OpenApiService implements IOpenApiService {
  readonly #options: OpenApiServiceOptions;
  /**
   * Accumulated named-schema contributions. A fresh generator is seeded from
   * this map on every build, so a rebuild after {@linkcode addSchema} is
   * deterministic — {@linkcode OpenApiGenerator.generate} mutates per-call
   * dedup state and is not safe to reuse across builds.
   */
  readonly #namedSchemas = new Map<string, unknown>();
  #cachedSpec: OpenApiDocument | null = null;
  /**
   * Per-document build cache. A named document is built on first
   * {@linkcode getDocument} and served from here; {@linkcode addSchema}
   * clears it so the next build picks up the new schema.
   * @since 0.14.0
   */
  readonly #documentCache = new Map<string, OpenApiDocument>();
  /**
   * Documents already warned about as empty. A document whose prefixes match
   * no route is warned about at most once per service instance, so a rebuild
   * after {@linkcode addSchema} does not re-warn.
   * @since 0.14.0
   */
  readonly #warnedDocuments = new Set<string>();

  /**
   * Builds generator options from service options, omitting undefined fields.
   */
  #makeGeneratorOptions(): OpenApiGeneratorOptions {
    const base: Record<string, unknown> = {
      title: this.#options.title ?? 'API',
      version: this.#options.version ?? '1.0.0',
    };
    if (this.#options.description !== undefined) base.description = this.#options.description;
    if (this.#options.contact !== undefined) base.contact = this.#options.contact;
    if (this.#options.license !== undefined) base.license = this.#options.license;
    if (this.#options.termsOfService !== undefined)
      base.termsOfService = this.#options.termsOfService;
    if (this.#options.externalDocs !== undefined) base.externalDocs = this.#options.externalDocs;
    if (this.#options.tags !== undefined) base.tags = this.#options.tags;
    if (this.#options.servers !== undefined) base.servers = this.#options.servers;
    if (this.#options.securitySchemes !== undefined) {
      base.securitySchemes = this.#options.securitySchemes;
    }
    if (this.#options.security !== undefined) base.security = this.#options.security;
    if (this.#options.exclude !== undefined) base.exclude = this.#options.exclude;
    if (this.#options.deriveSecurity !== undefined) {
      base.deriveSecurity = this.#options.deriveSecurity;
    }
    if (this.#options.excludeOwners !== undefined) {
      base.excludeOwners = this.#options.excludeOwners;
    }
    if (this.#options.deriveRequestSchemas !== undefined) {
      base.deriveRequestSchemas = this.#options.deriveRequestSchemas;
    }
    if (this.#options.deriveResponseStatus !== undefined) {
      base.deriveResponseStatus = this.#options.deriveResponseStatus;
    }
    if (this.#options.deriveErrorResponses !== undefined) {
      base.deriveErrorResponses = this.#options.deriveErrorResponses;
    }
    if (this.#options.errorSchema !== undefined) base.errorSchema = this.#options.errorSchema;
    if (this.#options.onWarning !== undefined) base.onWarning = this.#options.onWarning;
    return base as OpenApiGeneratorOptions;
  }

  /**
   * Builds generator options for a named document: the document's own fields
   * win, falling back to the plugin's for every field it leaves unset.
   *
   * The plugin's `exclude` (paths) and `excludeOwners` are always applied so
   * the generator's internal exclusion matches {@linkcode memberRoutes}; a
   * document therefore excludes the same operational and doc routes the whole
   * document does.
   */
  #makeDocumentGeneratorOptions(def: OpenApiDocumentDefinition): OpenApiGeneratorOptions {
    const description = def.description ?? this.#options.description;
    const servers = def.servers ?? this.#options.servers;
    const securitySchemes = def.securitySchemes ?? this.#options.securitySchemes;
    const security = def.security ?? this.#options.security;
    const deriveSecurity = def.deriveSecurity ?? this.#options.deriveSecurity;
    const base: Record<string, unknown> = {
      title: def.title ?? this.#options.title ?? 'API',
      version: def.version ?? this.#options.version ?? '1.0.0',
    };
    if (description !== undefined) base.description = description;
    if (this.#options.contact !== undefined) base.contact = this.#options.contact;
    if (this.#options.license !== undefined) base.license = this.#options.license;
    if (this.#options.termsOfService !== undefined)
      base.termsOfService = this.#options.termsOfService;
    if (this.#options.externalDocs !== undefined) base.externalDocs = this.#options.externalDocs;
    if (this.#options.tags !== undefined) base.tags = this.#options.tags;
    if (servers !== undefined) base.servers = servers;
    if (securitySchemes !== undefined) base.securitySchemes = securitySchemes;
    if (security !== undefined) base.security = security;
    if (this.#options.exclude !== undefined) base.exclude = this.#options.exclude;
    if (deriveSecurity !== undefined) base.deriveSecurity = deriveSecurity;
    if (this.#options.excludeOwners !== undefined) {
      base.excludeOwners = this.#options.excludeOwners;
    }
    if (this.#options.deriveRequestSchemas !== undefined) {
      base.deriveRequestSchemas = this.#options.deriveRequestSchemas;
    }
    if (this.#options.deriveResponseStatus !== undefined) {
      base.deriveResponseStatus = this.#options.deriveResponseStatus;
    }
    if (this.#options.deriveErrorResponses !== undefined) {
      base.deriveErrorResponses = this.#options.deriveErrorResponses;
    }
    if (this.#options.errorSchema !== undefined) base.errorSchema = this.#options.errorSchema;
    if (this.#options.onWarning !== undefined) base.onWarning = this.#options.onWarning;
    return base as OpenApiGeneratorOptions;
  }

  /**
   * Creates a new OpenAPI service.
   *
   * @param options - Service options
   * @throws {OpenApiDocumentOptionsError} If license keys conflict, tag names repeat or `errorSchema` is unknown
   */
  constructor(options: OpenApiServiceOptions) {
    validateDocumentMetadata(options);
    this.#options = options;

    // Seed pre-registered schemas so they are present regardless of whether
    // addSchema() is called before getSpec().
    if (options.schemas) {
      for (const { name, schema } of options.schemas) {
        this.#namedSchemas.set(name, schema);
      }
    }
  }

  /**
   * Returns the generated OpenAPI specification.
   *
   * Builds the spec lazily on first call and caches it for subsequent calls.
   *
   * @returns The complete OpenAPI document
   */
  getSpec(): Readonly<Record<string, unknown>> {
    if (!this.#cachedSpec) {
      this.#cachedSpec = this.#buildSpec();
    }
    return this.#cachedSpec as unknown as Readonly<Record<string, unknown>>;
  }

  /**
   * Returns a named document: the slice of the whole document whose routes
   * are members of the document's prefixes.
   *
   * Builds the document lazily on first call and caches it; a later
   * {@linkcode addSchema} invalidates the cache so the next call rebuilds.
   *
   * @param name - The document name, as registered in `documents`
   * @returns The named OpenAPI document
   * @throws {OpenApiDocumentOptionsError} reason `unknown-document` when the name is not registered
   * @since 0.14.0
   */
  getDocument(name: string): Readonly<Record<string, unknown>> {
    const def = this.#options.documents?.[name];
    if (def === undefined) {
      throw new OpenApiDocumentOptionsError(
        'unknown-document',
        `OpenAPI document ${JSON.stringify(name)} is not registered in documents.`,
      );
    }
    const cached = this.#documentCache.get(name);
    if (cached !== undefined) {
      return cached as unknown as Readonly<Record<string, unknown>>;
    }
    const doc = this.#buildDocument(name, def);
    this.#documentCache.set(name, doc);
    return doc as unknown as Readonly<Record<string, unknown>>;
  }

  /**
   * Registers a named schema for deduplication.
   *
   * @param name - Schema name
   * @param schema - The schema to register
   */
  addSchema(name: string, schema: unknown): void {
    this.#namedSchemas.set(name, schema);
    // Invalidate both caches so the next getSpec()/getDocument() rebuild with
    // the new schema.
    this.#cachedSpec = null;
    this.#documentCache.clear();
  }

  /**
   * Builds the OpenAPI specification from registered routes.
   *
   * A new generator is created per build and seeded with the accumulated
   * named schemas, so repeated builds (e.g. getSpec → addSchema → getSpec)
   * are deterministic and never inherit stale dedup state.
   *
   * @returns The complete OpenAPI document
   */
  #buildSpec(): OpenApiDocument {
    const generator = new OpenApiGenerator(this.#makeGeneratorOptions());
    for (const [name, schema] of this.#namedSchemas) {
      generator.addSchema(name, schema);
    }

    // Get routes from the application
    const routes = this.#options.app.router.listRoutes();

    // Generate the document
    return generator.generate(routes);
  }

  /**
   * Builds a named document from the member routes.
   *
   * A fresh generator is seeded with the accumulated named schemas and
   * generated over the routes that are members of the document (per
   * {@linkcode memberRoutes}), minus the routes excluded from the whole
   * document. A document whose prefixes match no route is built empty and
   * warned about once, so a typo cannot publish an empty document silently.
   *
   * @param name - The document name (named in the empty-document warning)
   * @param def - The document definition
   * @returns The named OpenAPI document
   */
  #buildDocument(name: string, def: OpenApiDocumentDefinition): OpenApiDocument {
    const generator = new OpenApiGenerator(this.#makeDocumentGeneratorOptions(def));
    for (const [schemaName, schema] of this.#namedSchemas) {
      generator.addSchema(schemaName, schema);
    }

    const allRoutes = this.#options.app.router.listRoutes();
    const excludedPaths = new Set(this.#options.exclude ?? []);
    const excludedOwners = new Set(this.#options.excludeOwners ?? DEFAULT_EXCLUDED_OWNERS);
    const members = memberRoutes(allRoutes, def.prefixes, excludedPaths, excludedOwners);
    const doc = generator.generate(members);

    if (members.length === 0 && !this.#warnedDocuments.has(name)) {
      this.#warnedDocuments.add(name);
      this.#options.onWarning?.(
        `OpenAPI document ${JSON.stringify(name)} matches no route; it is empty.`,
      );
    }
    return doc;
  }
}
