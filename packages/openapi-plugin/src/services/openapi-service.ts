import { observeCallback } from '@setu-ts/common';
import type { IApplication } from '@setu-ts/common';

import type { OpenApiDocument, OpenApiGeneratorOptions } from '../generators/openapi-generator.ts';
import { OpenApiGenerator } from '../generators/openapi-generator.ts';
import { validateDocumentMetadata } from '../generators/document-metadata.ts';
import { checkGeneratorOptions, checkObjects, checks } from '../generators/read-options.ts';
import {
  assertOneVersionPerOperation,
  memberRoutes,
  validateDocuments,
  validateDocumentSecurity,
  validateOperationSecurity,
  versionedRoutes,
  type OpenApiDocumentDefinition,
} from '../generators/documents.ts';
import { DEFAULT_EXCLUDED_OWNERS, isRouteExcluded } from '../generators/declared-operation-ids.ts';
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
   * The warning channel, deduplicated per message for the life of the service.
   * Each build makes a fresh generator (and a fresh per-generator dedup), so
   * without this the same message repeats across an `addSchema` rebuild and
   * across documents. `undefined` when no channel was given.
   * @since 0.14.0
   */
  readonly #onWarning: ((message: string) => void) | undefined;
  /** Messages already delivered through {@linkcode #onWarning}. */
  readonly #warnedMessages = new Set<string>();
  /**
   * Bumped by every {@linkcode addSchema}. A build snapshots it and caches its
   * result only when it is unchanged afterwards: a warning callback that calls
   * `addSchema` mid-build clears the caches, and the build in progress — seeded
   * before the new schema — must not be stored over that invalidation.
   */
  #revision = 0;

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
    // Route the generator's warnings through the service-level dedup, so a
    // message is delivered at most once per service instance rather than once
    // per generator (each build makes a fresh one).
    if (this.#onWarning !== undefined)
      base.onWarning = (message: string): void => this.#warn(message);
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
    // `false` turns derivation off for this document rather than inheriting.
    const deriveSecurity =
      def.deriveSecurity === false
        ? undefined
        : (def.deriveSecurity ?? this.#options.deriveSecurity);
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
    if (this.#onWarning !== undefined)
      base.onWarning = (message: string): void => this.#warn(message);
    return base as OpenApiGeneratorOptions;
  }

  /**
   * Creates a new OpenAPI service.
   *
   * @param options - Service options
   * @throws {OpenApiDocumentOptionsError} If license keys conflict, tag names repeat, `errorSchema` is unknown, a named document is invalid, or a named document requires a security scheme it does not declare (`document-security`)
   * @throws {TypeError} If an option has the wrong type
   */
  constructor(options: OpenApiServiceOptions) {
    checkGeneratorOptions(options);
    checks.required.object('app', options.app);
    validateDocumentMetadata(options);
    // Named documents are validated here too, not only in the plugin: the
    // service is exported and a direct user can construct it, so an invalid
    // name or a prefix that would match nothing is refused before any document
    // is published.
    validateDocuments(options.documents);
    // The undeclared-scheme rule the whole document is held to, applied to
    // each named document's effective (own or inherited) security.
    validateDocumentSecurity(options.documents ?? {}, options);
    this.#options = options;
    this.#onWarning = options.onWarning;

    // Seed pre-registered schemas so they are present regardless of whether
    // addSchema() is called before getSpec().
    checkObjects('schemas', options.schemas, (entry, { name, schema }) => {
      this.#namedSchemas.set(checks.required.text(`${entry}.name`, name), schema);
    });
  }

  /**
   * Delivers a warning through the service's {@linkcode #onWarning} at most
   * once per distinct message per service instance. Each build makes a fresh
   * generator (and a fresh per-generator dedup), so the service-level dedup is
   * what keeps an `addSchema` rebuild and the named documents from repeating a
   * message the generator already reported. An unset channel discards the
   * message.
   */
  #warn(message: string): void {
    if (this.#warnedMessages.has(message)) return;
    this.#warnedMessages.add(message);
    // A failing callback cannot stop a document from being built or served.
    observeCallback(
      () => this.#onWarning?.(message),
      () => undefined,
    );
  }

  /**
   * Returns the generated OpenAPI specification.
   *
   * Builds the spec lazily on first call and caches it for subsequent calls.
   *
   * @returns The complete OpenAPI document
   * @throws {OpenApiDocumentOptionsError} reason `document-security` when an operation's security requirement names a scheme the document's `securitySchemes` does not declare, or `document-version` when two versions of one operation would collide
   */
  getSpec(): Readonly<Record<string, unknown>> {
    if (this.#cachedSpec !== null) {
      return this.#cachedSpec as unknown as Readonly<Record<string, unknown>>;
    }
    const revision = this.#revision;
    const spec = this.#buildSpec();
    if (revision === this.#revision) this.#cachedSpec = spec;
    return spec as unknown as Readonly<Record<string, unknown>>;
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
   * @throws {OpenApiDocumentOptionsError} reason `unknown-document` when the name is not registered, `document-security` when an operation's security requirement names a scheme the document's `securitySchemes` does not declare, or `document-version` when no `apiVersion` filter is set and two versions of one operation would collide
   * @since 0.14.0
   */
  getDocument(name: string): Readonly<Record<string, unknown>> {
    const documents = this.#options.documents;
    // An OWN-property check, so a name like `constructor` (a prototype
    // property) is refused as unknown rather than read through the prototype
    // chain.
    if (documents === undefined || !Object.hasOwn(documents, name)) {
      const registered = documents === undefined ? [] : Object.keys(documents);
      throw new OpenApiDocumentOptionsError(
        'unknown-document',
        `OpenAPI document ${JSON.stringify(name)} is not registered in documents. Registered: ` +
          `${registered.length > 0 ? registered.join(', ') : '(none)'}.`,
      );
    }
    const def = documents[name]!;
    const cached = this.#documentCache.get(name);
    if (cached !== undefined) {
      return cached as unknown as Readonly<Record<string, unknown>>;
    }
    const revision = this.#revision;
    const doc = this.#buildDocument(name, def);
    if (revision === this.#revision) this.#documentCache.set(name, doc);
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
    // the new schema, and mark any build in progress as stale.
    this.#revision += 1;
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
    // The whole document holds every version; of two routes for one
    // operation only the first would be in it, so it refuses instead. Exclusions run
    // first, with the generator's own rule, so `exclude` is a real way out.
    const excludedPaths = new Set(this.#options.exclude ?? []);
    const excludedOwners = new Set(this.#options.excludeOwners ?? DEFAULT_EXCLUDED_OWNERS);
    assertOneVersionPerOperation(
      routes.filter((route) => !isRouteExcluded(route, excludedPaths, excludedOwners)),
      undefined,
    );

    // Generate the document, then refuse it if an operation names a scheme it
    // does not declare (the same build check every named document runs).
    const doc = generator.generate(routes);
    validateOperationSecurity(doc, undefined);
    return doc;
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
    const routes = versionedRoutes(members, def.apiVersion);
    assertOneVersionPerOperation(routes, name);
    const doc = generator.generate(routes, def.apiVersion);
    validateOperationSecurity(doc, name);

    if (members.length === 0) {
      // `#warn` dedupes per message for the life of the service, so a rebuild
      // after `addSchema` does not re-warn an empty document.
      this.#warn(`OpenAPI document ${JSON.stringify(name)} matches no route; it is empty.`);
    } else if (routes.length === 0) {
      // The prefixes matched, but the version filter kept nothing: a mismatch
      // between the routes' `version` values and the document's `apiVersion`.
      // Same once-per-message channel as the empty-document warning.
      this.#warn(
        `OpenAPI document ${JSON.stringify(name)} declares apiVersion ${JSON.stringify(
          def.apiVersion,
        )}, which none of its ${members.length} member route(s) declare; it is empty.`,
      );
    }
    return doc;
  }
}
