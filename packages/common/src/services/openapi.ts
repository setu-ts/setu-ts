/**
 * OpenAPI service interface for generating and retrieving OpenAPI specifications.
 *
 * @module
 */

/**
 * Service for generating and retrieving OpenAPI 3.1 specifications.
 *
 * @since 0.12.0
 */
export interface IOpenApiService {
  /**
   * Returns the generated OpenAPI 3.1 document.
   *
   * Builds the spec lazily on first call and caches it for subsequent calls.
   *
   * @returns The complete OpenAPI document as a readonly record
   */
  getSpec(): Readonly<Record<string, unknown>>;
  /**
   * Returns one named document: the slice of the whole document registered
   * under that name in the plugin's `documents` option.
   *
   * Builds the document lazily on first call and caches it, like
   * {@linkcode IOpenApiService.getSpec}. An app that publishes one document
   * per API version serves its clients from here instead of `getSpec()`.
   *
   * @param name - The document's registered name
   * @returns The named OpenAPI document as a readonly record
   * @throws {Error} When no document is registered under the name (the plugin's
   *   `unknown-document` refusal)
   * @since 0.14.0
   */
  getDocument(name: string): Readonly<Record<string, unknown>>;
  /**
   * Registers a named schema for deduplication.
   *
   * @param name - Schema name
   * @param schema - The schema to register
   */
  addSchema(name: string, schema: unknown): void;
}
