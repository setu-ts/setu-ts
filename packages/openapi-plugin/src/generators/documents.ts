/**
 * M143l §3.6 (D6): several documents in one Swagger UI.
 *
 * A named document is a slice of the whole document: the routes whose
 * registered pattern is a member of it (by `prefixes`), minus the routes
 * excluded from the whole document. This module owns the pure membership and
 * validation helpers; `OpenApiService.getDocument` builds the slice, and
 * `OpenApiPlugin` serves it and lists it in the Swagger UI.
 *
 * @module
 */
import type { RouteInfo, SecurityRequirement } from '@setu-ts/common';
import { isRouteExcluded } from './declared-operation-ids.ts';
import { OpenApiDocumentOptionsError } from '../errors.ts';

/**
 * A named document: a slice of the whole document served at its own endpoint
 * and listed in the Swagger UI through `urls`.
 *
 * Unset fields inherit the plugin's — `OpenApiService` merges them, falling
 * back to the plugin options for any field the document leaves unset.
 *
 * @since 0.14.0
 */
export interface OpenApiDocumentDefinition {
  /**
   * Registered route patterns this document contains, matched at a segment
   * boundary. A string prefix matches a registered pattern that equals it or
   * has it as a leading segment (`'/api/v1'` matches `/api/v1` and
   * `/api/v1/x`, not `/api/v10`); a `RegExp` prefix matches with `test()`.
   * A string prefix must not end with `/` or contain `*` — the springdoc
   * `'/api/v1/**'` habit is refused at construction rather than matching
   * nothing.
   */
  readonly prefixes: readonly (string | RegExp)[];
  /** The spec route for this document. Defaults to `/openapi/<name>.json`. */
  readonly endpoint?: string;
  /** Document title. Inherits the plugin's when unset. */
  readonly title?: string;
  /** Document version. Inherits the plugin's when unset. */
  readonly version?: string;
  /** Document description. Inherits the plugin's when unset. */
  readonly description?: string;
  /** Server URLs. Inherits the plugin's when unset. */
  readonly servers?: readonly { readonly url: string; readonly description?: string }[];
  /** Security schemes. Inherits the plugin's when unset. */
  readonly securitySchemes?: Record<string, unknown>;
  /** Document-level security requirements. Inherits the plugin's when unset. */
  readonly security?: readonly SecurityRequirement[];
  /** Derives operation security from guards. Inherits the plugin's when unset. */
  readonly deriveSecurity?: { readonly scheme: string };
}

/**
 * Validates a set of named documents, refusing an invalid name or a string
 * prefix that would match nothing.
 *
 * A name must match `^[a-z][a-z0-9-]*$` and not be `default` (the reserved
 * name of the whole document). A string prefix must not end with `/` or
 * contain `*`: in the segment-boundary scheme a trailing `/` or a glob
 * matches nothing, so the springdoc `'/api/v1/**'` habit fails loudly here
 * instead of silently publishing an empty document. `RegExp` prefixes are
 * allowed as-is.
 *
 * When `onWarn` is set, a document that declares no prefixes at all is warned
 * about: it can never contain a route. The plugin does not pass `onWarn` at
 * construction (there is no logger yet); the build-time empty-document warning
 * is the one that reaches the logger.
 *
 * @param documents - The named documents to validate
 * @param onWarn - Optional warning channel for a prefix-less document
 * @throws {OpenApiDocumentOptionsError} reason `document-name` for a bad name,
 *   reason `document-prefix` for a bad string prefix
 * @since 0.14.0
 */
export function validateDocuments(
  documents: Readonly<Record<string, OpenApiDocumentDefinition>>,
  onWarn?: (message: string) => void,
): void {
  for (const [name, def] of Object.entries(documents)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || name === 'default') {
      throw new OpenApiDocumentOptionsError(
        'document-name',
        `OpenAPI document name ${JSON.stringify(name)} is invalid: it must match ` +
          `^[a-z][a-z0-9-]*$ and must not be 'default'.`,
      );
    }
    for (const prefix of def.prefixes) {
      if (typeof prefix === 'string' && (prefix.endsWith('/') || prefix.includes('*'))) {
        throw new OpenApiDocumentOptionsError(
          'document-prefix',
          `OpenAPI document ${JSON.stringify(name)} prefix ${JSON.stringify(prefix)} is ` +
            `invalid: a string prefix must not end with '/' or contain '*' — the ` +
            `springdoc '/api/v1/**' habit matches nothing in the segment-boundary ` +
            `scheme, so it is refused rather than silently publishing an empty document.`,
        );
      }
    }
    if (def.prefixes.length === 0) {
      onWarn?.(`OpenAPI document ${JSON.stringify(name)} declares no prefixes; it will be empty.`);
    }
  }
}

/**
 * Whether a registered route pattern is a member of a document's prefixes.
 *
 * A string prefix matches at a SEGMENT BOUNDARY: the pattern equals the
 * prefix or has the prefix followed by `/` as a leading segment. So
 * `'/api/v1'` matches `/api/v1` and `/api/v1/x` but NOT `/api/v10`. A string
 * prefix never has a trailing `/` (refused by {@linkcode validateDocuments}),
 * so the boundary is `path === prefix || path.startsWith(prefix + '/')`. A
 * `RegExp` prefix matches with `test()`.
 *
 * @param prefixes - The document's prefixes
 * @param registeredPath - A registered route pattern, as `listRoutes()` reports it
 * @returns `true` when any prefix matches the pattern
 * @since 0.14.0
 */
export function documentContains(
  prefixes: readonly (string | RegExp)[],
  registeredPath: string,
): boolean {
  for (const prefix of prefixes) {
    if (typeof prefix === 'string') {
      if (registeredPath === prefix || registeredPath.startsWith(`${prefix}/`)) return true;
    } else if (prefix.test(registeredPath)) {
      return true;
    }
  }
  return false;
}

/**
 * The routes that are members of a document: those NOT excluded from the whole
 * document (per {@linkcode isRouteExcluded}) whose registered pattern matches
 * one of the document's prefixes.
 *
 * @param routes - Every registered route, as `listRoutes()` reports it
 * @param prefixes - The document's prefixes
 * @param excludedPaths - Paths excluded from the whole document
 * @param excludedOwners - Plugin owners excluded from the whole document
 * @returns The member routes, in registration order
 * @since 0.14.0
 */
export function memberRoutes(
  routes: readonly RouteInfo[],
  prefixes: readonly (string | RegExp)[],
  excludedPaths: ReadonlySet<string>,
  excludedOwners: ReadonlySet<string>,
): readonly RouteInfo[] {
  const members: RouteInfo[] = [];
  for (const route of routes) {
    if (isRouteExcluded(route, excludedPaths, excludedOwners)) continue;
    if (documentContains(prefixes, route.path)) members.push(route);
  }
  return members;
}
