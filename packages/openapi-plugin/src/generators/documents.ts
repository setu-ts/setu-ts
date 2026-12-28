/**
 * Named OpenAPI documents and document membership.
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
import { checkDocumentDefinition, checks } from './read-options.ts';
import { validateHeaderParameter } from './security-header.ts';
import type { OpenApiDocument } from './openapi-generator.ts';

/**
 * A named document: a slice of the whole document served at its own endpoint
 * and listed in the Swagger UI through `urls`.
 *
 * Unset fields inherit the plugin's — `OpenApiService` merges them, falling
 * back to the plugin options for any field the document leaves unset.
 *
 * @since 0.14.1
 */
export interface OpenApiDocumentDefinition {
  /**
   * Registered route patterns this document contains, matched at a segment
   * boundary. A string prefix matches a registered pattern that equals it or
   * has it as a leading segment (`'/api/v1'` matches `/api/v1` and
   * `/api/v1/x`, not `/api/v10`); a `RegExp` prefix matches with `test()`.
   * A string prefix must not end with `/` or contain `*`. Use a regular
   * expression for pattern matching.
   */
  readonly prefixes: readonly (string | RegExp)[];
  /** The spec route for this document. Defaults to `/openapi/<name>.json`. */
  readonly endpoint?: string;
  /** Document title. Inherits the plugin's when unset. */
  readonly title?: string;
  /** Document version. Inherits the plugin's when unset. */
  readonly version?: string;
  /**
   * Keeps only routes of this API version, matching how the kernel selects a
   * route: a route of this version shadows a version-neutral sibling for the
   * same method and path (the neutral one stays only where no route of this
   * version exists), so the document documents the operation once. A filter
   * that keeps no route warns at build.
   * @since 0.14.0
   */
  readonly apiVersion?: string;
  /** Document description. Inherits the plugin's when unset. */
  readonly description?: string;
  /** Server URLs. Inherits the plugin's when unset. */
  readonly servers?: readonly { readonly url: string; readonly description?: string }[];
  /** Security schemes. Inherits the plugin's when unset. */
  readonly securitySchemes?: Record<string, unknown>;
  /** Document-level security requirements. Inherits the plugin's when unset. */
  readonly security?: readonly SecurityRequirement[];
  /**
   * Derives operation security from guards. Inherits the plugin's when unset;
   * `false` turns derivation off for this document (the way out when the
   * plugin's derived scheme is not among this document's `securitySchemes`).
   */
  readonly deriveSecurity?: { readonly scheme: string; readonly headerParameter?: boolean } | false;
}

/** The plugin-level security fields a named document inherits when it leaves them unset. */
export interface InheritedDocumentSecurity {
  /** The plugin's security schemes. */
  readonly securitySchemes?: Record<string, unknown>;
  /** The plugin's document-level security requirements. */
  readonly security?: readonly SecurityRequirement[];
  /** The plugin's guard-derived security scheme. */
  readonly deriveSecurity?: { readonly scheme: string; readonly headerParameter?: boolean };
}

/**
 * Refuses a named document whose effective security names a scheme its
 * effective `securitySchemes` does not declare — the same rule the whole
 * document is held to. A document's unset field inherits the plugin's, so a
 * document that declares its own `securitySchemes` but inherits `security` (or
 * `deriveSecurity`) can end up requiring a scheme it does not declare; such a
 * document has no Authorize entry for that requirement, and strict validators
 * and client generators reject it. `deriveSecurity.headerParameter` is held to
 * its rule here as well, for the whole document and for each named one.
 *
 * @param documents - The named documents
 * @param inherited - The plugin-level fields a document inherits
 * @throws {OpenApiDocumentOptionsError} reason `document-security`, naming the
 *   document, the scheme and which field it was inherited through
 * @since 0.14.1
 */
export function validateDocumentSecurity(
  documents: Readonly<Record<string, OpenApiDocumentDefinition>>,
  inherited: InheritedDocumentSecurity,
): void {
  validateHeaderParameter('The document', inherited.securitySchemes, inherited.deriveSecurity);
  for (const [name, def] of Object.entries(documents)) {
    const schemesOwn = def.securitySchemes !== undefined;
    const declared = Object.keys(def.securitySchemes ?? inherited.securitySchemes ?? {});
    const derive =
      def.deriveSecurity === false ? undefined : (def.deriveSecurity ?? inherited.deriveSecurity);
    const required: { readonly scheme: string; readonly field: string }[] = [
      ...(def.security ?? inherited.security ?? []).flatMap((requirement) =>
        Object.keys(requirement).map((scheme) => ({
          scheme,
          field: def.security !== undefined ? 'its security' : "the plugin's security",
        })),
      ),
      ...(derive === undefined
        ? []
        : [
            {
              scheme: derive.scheme,
              field:
                def.deriveSecurity !== undefined
                  ? 'its deriveSecurity'
                  : "the plugin's deriveSecurity",
            },
          ]),
    ];
    for (const { scheme, field } of required) {
      if (declared.includes(scheme)) continue;
      throw new OpenApiDocumentOptionsError(
        'document-security',
        `OpenAPI document ${JSON.stringify(name)} requires the scheme '${scheme}' through ` +
          `${field}, which ${schemesOwn ? 'its securitySchemes' : "the plugin's securitySchemes"} ` +
          `do not declare. Declared: ${declared.length > 0 ? declared.join(', ') : '(none)'}. ` +
          `Declare the scheme, set the document's own security, or set deriveSecurity: false.`,
      );
    }
    validateHeaderParameter(
      `OpenAPI document ${JSON.stringify(name)}`,
      def.securitySchemes ?? inherited.securitySchemes,
      derive,
    );
  }
}

/**
 * Refuses a built document in which an operation's security requirement names
 * a scheme the document's `components.securitySchemes` does not declare.
 *
 * The option-level checks ({@linkcode validateDocumentSecurity} and the
 * plugin's own) see only the document's `security` and `deriveSecurity`. A
 * route's own `schema.security` is copied into every document the route is a
 * member of, so a named document with its own `securitySchemes` (or a whole
 * document with none) can still carry a requirement it does not declare — an
 * invalid document with a lock and no Authorize entry. This walks the emitted
 * operations, so it covers declared and derived requirements alike, and is the
 * one check both the whole document and every named document run at build.
 *
 * @param document - The built document
 * @param documentName - The named document's name, or `undefined` for the whole document
 * @throws {OpenApiDocumentOptionsError} reason `document-security`, naming the
 *   document, the method and path, and the scheme
 * @since 0.14.1
 */
export function validateOperationSecurity(
  document: OpenApiDocument,
  documentName: string | undefined,
): void {
  const declared = Object.keys(document.components?.securitySchemes ?? {});
  for (const [path, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      for (const requirement of operation?.security ?? []) {
        for (const scheme of Object.keys(requirement)) {
          if (declared.includes(scheme)) continue;
          throw new OpenApiDocumentOptionsError(
            'document-security',
            `OpenAPI document ${
              documentName === undefined
                ? '"default" (the whole document)'
                : JSON.stringify(documentName)
            }: ${method.toUpperCase()} ${path} requires the scheme '${scheme}' through its ` +
              `operation security, which is not declared in the document's securitySchemes. ` +
              `Declared: ${declared.length > 0 ? declared.join(', ') : '(none)'}. Declare the ` +
              `scheme, or name a declared one in the route's schema.security.`,
          );
        }
      }
    }
  }
}

/**
 * Validates a set of named documents, refusing an invalid name or a string
 * prefix that would match nothing.
 *
 * A name must match `^[a-z][a-z0-9-]*$` and not be `default` (the reserved
 * name of the whole document). A string prefix must not end with `/` or
 * contain `*`: in the segment-boundary scheme a trailing `/` or a glob
 * matches nothing, so wildcard strings are refused here
 * instead of silently publishing an empty document. `RegExp` prefixes are
 * allowed as-is.
 *
 * @param documents - The named documents to validate
 * @throws {OpenApiDocumentOptionsError} reason `document-name` for a bad name,
 *   reason `document-prefix` for a bad string prefix
 * @throws {TypeError} When a definition or one of its members has the wrong type
 * @since 0.14.1
 */
export function validateDocuments(
  documents: Readonly<Record<string, OpenApiDocumentDefinition>> | undefined,
): void {
  for (const [name, def] of Object.entries(checks.object('documents', documents) ?? {})) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || name === 'default') {
      throw new OpenApiDocumentOptionsError(
        'document-name',
        `OpenAPI document name ${JSON.stringify(name)} is invalid: it must match ` +
          `^[a-z][a-z0-9-]*$ and must not be 'default'.`,
      );
    }
    checks.required.object(`documents.${name}`, def);
    for (const prefix of Array.isArray(def.prefixes) ? def.prefixes : []) {
      if (typeof prefix === 'string' && (prefix.endsWith('/') || prefix.includes('*'))) {
        throw new OpenApiDocumentOptionsError(
          'document-prefix',
          `OpenAPI document ${JSON.stringify(name)} prefix ${JSON.stringify(prefix)} is ` +
            `invalid: a string prefix must not end with '/' or contain '*' — the ` +
            `'/api/v1/**' glob habit matches nothing in the segment-boundary ` +
            `scheme, so it is refused rather than silently publishing an empty document.`,
        );
      }
    }
    checkDocumentDefinition(name, def);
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
 * `RegExp` prefix matches with a fresh copy without its `g` flag, so a stored
 * `lastIndex` cannot skip routes; a `y` flag is kept, so a sticky prefix stays
 * anchored at the start of the pattern (`/\/api/y` matches `/api/users`, not
 * `/internal/api/users`).
 *
 * @param prefixes - The document's prefixes
 * @param registeredPath - A registered route pattern, as `listRoutes()` reports it
 * @returns `true` when any prefix matches the pattern
 * @since 0.14.1
 */
export function documentContains(
  prefixes: readonly (string | RegExp)[],
  registeredPath: string,
): boolean {
  for (const prefix of prefixes) {
    if (typeof prefix === 'string') {
      if (registeredPath === prefix || registeredPath.startsWith(`${prefix}/`)) return true;
    } else {
      // `test()` on the caller's regex would read and advance its stored
      // `lastIndex`, so successive calls could skip routes. A fresh copy starts
      // at `lastIndex` 0 every time, which makes membership stateless. Only `g`
      // is dropped (it has no meaning for one `test()`); `y` is kept because it
      // changes what matches — it anchors the match at index 0.
      const flags = prefix.flags.replace(/g/g, '');
      if (new RegExp(prefix.source, flags).test(registeredPath)) return true;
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
 * @since 0.14.1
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

/**
 * Applies a document's `apiVersion` filter, matching the kernel's route
 * selection: with one set, routes of that version stay, and a version-neutral
 * route stays only where no route of that version exists for its operation
 * (the kernel serves the requested version over a neutral sibling). Without a
 * filter, every route stays.
 *
 * @param routes - The document's member routes
 * @param apiVersion - The document's version filter, or `undefined`
 * @returns The routes the document holds
 * @since 0.14.1
 */
export function versionedRoutes(
  routes: readonly RouteInfo[],
  apiVersion: string | undefined,
): readonly RouteInfo[] {
  if (apiVersion === undefined) return routes;
  // The operations that carry a route OF THIS VERSION: their neutral siblings
  // are shadowed, exactly as dispatch prefers the requested version.
  const versioned = new Set(
    routes
      .filter((route) => route.definition.version === apiVersion)
      .map((route) => `${route.method} ${route.path}`),
  );
  return routes.filter(
    (route) =>
      route.definition.version === apiVersion ||
      (route.definition.version === undefined && !versioned.has(`${route.method} ${route.path}`)),
  );
}

/**
 * Refuses a document that would hold two routes for one operation.
 *
 * The generator keys operations by `paths[path][method]`
 * (`openapi-generator.ts:1036-1050`), so the second route would silently
 * replace the first. Two entries collide when they differ in version
 * (a neutral entry counts as its own version). Within one `apiVersion`
 * document the filter has already shadowed neutral siblings, so it never
 * refuses; two routes of the same version are refused by the kernel at
 * registration, not here. The whole document and a named document without
 * `apiVersion` hold every version, so a neutral + versioned pair or two
 * versions collide there.
 *
 * The advice names what works for the document being refused: for the whole
 * document, `specEndpoint: false` with one named document per version; for a
 * named document, set `apiVersion` or narrow its `prefixes` (`specEndpoint:
 * false` is already in effect there, and `exclude` applies to every
 * document).
 *
 * @param routes - The document's routes, after exclusions and any filter
 * @param documentName - The named document, or `undefined` for the whole document
 * @throws {OpenApiDocumentOptionsError} reason `document-version`, naming the
 *   operation and both entries
 * @since 0.14.1
 */
export function assertOneVersionPerOperation(
  routes: readonly RouteInfo[],
  documentName: string | undefined,
): void {
  const seen = new Map<string, string | undefined>();
  for (const route of routes) {
    const version = route.definition.version;
    const operation = `${route.method} ${route.path}`;
    if (seen.has(operation) && seen.get(operation) !== version) {
      const document =
        documentName === undefined
          ? '"default" (the whole document)'
          : JSON.stringify(documentName);
      const advice =
        documentName === undefined
          ? `Set specEndpoint: false and declare one named document per version ` +
            `(documents: { <name>: { prefixes, apiVersion } })`
          : `Set apiVersion on this document, or narrow its prefixes`;
      throw new OpenApiDocumentOptionsError(
        'document-version',
        `OpenAPI document ${document} would hold two routes for ${operation}: ` +
          `${versionLabel(seen.get(operation))} and ${versionLabel(version)}. ${advice} ` +
          `so ${operation} is documented once.`,
      );
    }
    seen.set(operation, version);
  }
}

/**
 * Names one side of a version collision.
 *
 * @param version - The route's declared version, or `undefined`
 * @returns Human-readable text for the refusal
 */
function versionLabel(version: string | undefined): string {
  return version === undefined ? 'a version-neutral route' : `version '${version}'`;
}
