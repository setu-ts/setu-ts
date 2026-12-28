import {
  CAPABILITIES,
  cspNonceOf,
  CSRF_EXEMPT_STATE_KEY,
  CSRF_TOKEN_ACCESS_STATE_KEY,
  observeCallback,
  OptionalDependencyUnavailableError,
  PLUGIN_PRIORITY,
  guardLogger,
} from '@setu-ts/common';
import type {
  ICsrfTokenAccess,
  ILogger,
  IPlugin,
  IPluginContext,
  IRequestContext,
} from '@setu-ts/common';
import {
  claimDeclaredOperationIds,
  DEFAULT_EXCLUDED_OWNERS,
  isRouteExcluded,
} from '../generators/declared-operation-ids.ts';
import { validateDocumentSecurity, validateDocuments } from '../generators/documents.ts';
import { checkGeneratorOptions, checks } from '../generators/read-options.ts';
import type { OpenApiDocumentDefinition } from '../generators/documents.ts';
import { OpenApiDocumentOptionsError } from '../errors.ts';

import type { OpenApiGeneratorOptions } from '../generators/openapi-generator.ts';
import type { IOpenApiService } from '../interfaces/openapi-service.ts';
import { OpenApiService } from '../services/openapi-service.ts';
import {
  nonceAttribute,
  resolveSwaggerAssets,
  SWAGGER_ASSETS,
  swaggerUiPageParts,
} from '../ui/swagger-ui.ts';
import type { SwaggerOptions } from '../ui/swagger-ui.ts';
import { VERSION } from '../version.ts';

/**
 * Options for the OpenAPI plugin.
 *
 * @since 0.1.0
 */
export interface OpenApiPluginOptions extends OpenApiGeneratorOptions {
  /**
   * Whether to serve Swagger UI; options select self-hosted (default), pinned
   * CDN, or custom-base assets. Self-hosting requires swagger-ui-dist and fs.
   *
   * @defaultValue true
   */
  readonly swagger?: boolean | SwaggerOptions;

  /**
   * Path for the Swagger UI HTML page.
   *
   * @defaultValue '/docs'
   */
  readonly endpoint?: string;

  /**
   * Path for the JSON spec endpoint, or `false` to turn the whole document
   * off: no route for it is registered, it is not built at start, and the
   * Swagger UI lists only the named `documents`. `false` needs at least one
   * named document.
   *
   * @defaultValue '/openapi.json'
   */
  readonly specEndpoint?: string | false;

  /**
   * Named documents, each a slice of the whole document served at its own
   * endpoint (default `/openapi/<name>.json`) and listed in the Swagger UI
   * through `urls`. A name must match `^[a-z][a-z0-9-]*$` and not be
   * `default`; a string prefix must not end with `/` or contain `*`.
   * @since 0.14.0
   */
  readonly documents?: Readonly<Record<string, OpenApiDocumentDefinition>>;
}

/**
 * Creates an OpenAPI plugin that auto-generates OpenAPI 3.1 documentation
 * from registered routes and serves it (with optional Swagger UI).
 *
 * The plugin:
 * - Registers an `IOpenApiService` under `CAPABILITIES.OPENAPI`
 * - Drains `CAPABILITIES.OPENAPI_SCHEMA` contributions at registration
 * - Serves the spec at `specEndpoint` (default `/openapi.json`), or not at all
 *   when it is `false`
 * - Serves Swagger UI at `endpoint` (default `/docs`) when `swagger !== false`
 * - Omits its own two endpoints from the document, plus anything named in
 *   {@linkcode OpenApiGeneratorOptions.exclude}
 *
 * Declaring `securitySchemes` is what gives Swagger UI its **Authorize**
 * button. Pair it with `security` to state that operations require
 * authentication by default; an individual route opts out with
 * `schema: { security: [] }`.
 *
 * @param options - Plugin options
 * @returns An `IPlugin` instance
 * @throws {TypeError} If an option has the wrong type, or Swagger asset options are invalid
 * @throws {OptionalDependencyUnavailableError} At registration if self-hosting cannot load swagger-ui-dist
 * @throws {OperationIdError} At bootstrap if an included declared operation id is blank or duplicated
 *
 * @example
 * ```typescript
 * app.register(OpenApiPlugin({
 *   title: 'My API',
 *   version: '1.0.0',
 *   endpoint: '/docs',
 *   specEndpoint: '/openapi.json',
 *   securitySchemes: {
 *     bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
 *   },
 *   security: [{ bearerAuth: [] }],
 *   exclude: ['/health', '/live', '/ready', '/metrics'],
 * }));
 * ```
 *
 * @since 0.1.0
 */
export function OpenApiPlugin(options: OpenApiPluginOptions = {}): IPlugin {
  checkGeneratorOptions(options);
  const {
    title,
    version,
    description,
    contact,
    license,
    termsOfService,
    externalDocs,
    tags,
    servers,
    securitySchemes,
    security,
    deriveSecurity,
    excludeOwners,
    deriveRequestSchemas,
    deriveResponseStatus,
    deriveErrorResponses,
    errorSchema,
    exclude,
    onWarning,
    swagger = true,
    endpoint = '/docs',
    specEndpoint = '/openapi.json',
    documents,
  } = options;
  checks.path('endpoint', endpoint);
  if (specEndpoint !== false) checks.path('specEndpoint', specEndpoint);
  const assets = resolveSwaggerAssets(swagger);
  const assetBase = endpoint.replace(/\/+$/, '');
  const csrfTokenRoute = `${assetBase}/csrf-token`;
  // The swagger options object, or `undefined` when swagger is a boolean.
  const swaggerOpts = typeof swagger === 'object' ? swagger : undefined;
  checks.text('swagger.primary', swaggerOpts?.primary);
  checks.boolean('swagger.persistAuthorization', swaggerOpts?.persistAuthorization);

  // Named documents are validated at construction: a bad name or a string
  // prefix that would match nothing is refused before the plugin registers,
  // so it cannot ship a broken or silently-empty document.
  validateDocuments(documents);
  // A named document whose effective security names an undeclared scheme is
  // refused here too, with the whole document's rule (the service repeats the
  // check for a direct user).
  validateDocumentSecurity(documents ?? {}, {
    ...(securitySchemes !== undefined ? { securitySchemes } : {}),
    ...(security !== undefined ? { security } : {}),
    ...(deriveSecurity !== undefined ? { deriveSecurity } : {}),
  });
  // Turning the whole document off leaves only the named ones; with none,
  // the plugin would serve no spec at all.
  if (specEndpoint === false && (documents === undefined || Object.keys(documents).length === 0)) {
    throw new OpenApiDocumentOptionsError(
      'spec-endpoint',
      `OpenApiPlugin specEndpoint: false turns off the whole document, but documents declares no ` +
        `named document to serve instead. Add documents: { <name>: { prefixes } } or drop ` +
        `specEndpoint: false.`,
    );
  }
  // An unknown `swagger.primary` is refused at construction too: it would name
  // a spec the selector cannot load, and there is no later point that can
  // detect it — the page still answers 200. The lookup is an OWN-property
  // check, so a name like `constructor` (a prototype property) is refused
  // rather than passing through the prototype chain. With `specEndpoint:
  // false` the whole document is not served, so `'default'` names nothing.
  if (swaggerOpts?.primary !== undefined) {
    if (swaggerOpts.primary === 'default' && specEndpoint === false) {
      throw new OpenApiDocumentOptionsError(
        'unknown-document',
        `OpenApiPlugin swagger.primary 'default' names the whole document, but specEndpoint is ` +
          `false: name a registered document instead, or drop specEndpoint: false.`,
      );
    }
    const known =
      (specEndpoint !== false && swaggerOpts.primary === 'default') ||
      (documents !== undefined && Object.hasOwn(documents, swaggerOpts.primary));
    if (!known) {
      // With the whole document off, "name 'default'" cannot work, so only the
      // registered documents are named.
      const registered = documents === undefined ? [] : Object.keys(documents);
      throw new OpenApiDocumentOptionsError(
        'unknown-document',
        `OpenApiPlugin swagger.primary ${JSON.stringify(swaggerOpts.primary)} is not a registered ` +
          `document name. Registered: ${registered.length > 0 ? registered.join(', ') : '(none)'}` +
          `${
            specEndpoint === false
              ? '.'
              : `. Register it in documents, or name 'default' for the ` + `whole document.`
          }`,
      );
    }
  }

  // Each named document is served at its own endpoint (default
  // `/openapi/<name>.json`) and excluded from every document, like the whole
  // document's spec route.
  const documentEndpoints = new Map<string, string>();
  if (documents !== undefined) {
    for (const name of Object.keys(documents)) {
      documentEndpoints.set(name, documents[name]!.endpoint ?? `/openapi/${name}.json`);
    }
  }

  // The documentation endpoints are not part of the API being documented, so
  // they are always excluded — a spec that lists `/openapi.json` and `/docs`
  // as operations describes its own delivery mechanism, and those entries flow
  // into every generated client. Caller exclusions are added on top.
  const excludedPaths = [
    ...(specEndpoint === false ? [] : [specEndpoint]),
    ...documentEndpoints.values(),
    ...(swagger ? [endpoint, csrfTokenRoute] : []),
    // Asset routes exist only when self-hosting; in the external modes an
    // application route at the same path is the application's own.
    ...(swagger && assets === 'self'
      ? SWAGGER_ASSETS.map(({ file }) => `${assetBase}/${file}`)
      : []),
    ...(exclude ?? []),
  ];

  return {
    name: 'openapi-plugin',
    version: VERSION,
    provides: [CAPABILITIES.OPENAPI],
    optionalDependencies: [CAPABILITIES.LOGGER],
    priority: PLUGIN_PRIORITY.OPENAPI,

    async register(ctx: IPluginContext): Promise<void> {
      // A security requirement may only name a scheme the document declares.
      // Emitting one that does not produces a document that is invalid per the
      // OpenAPI specification: Swagger UI shows a lock on every operation with
      // no Authorize button to satisfy it, and strict validators and client
      // generators reject it outright. Nothing downstream can detect this —
      // the spec endpoint still answers 200 — so it is refused here, with the
      // offending name, rather than shipped as a broken document.
      const declaredSchemes = Object.keys(securitySchemes ?? {});
      const requiredSchemes = [
        ...(security ?? []).flatMap((requirement) => Object.keys(requirement)),
        // `deriveSecurity` names a scheme the same way, so it is subject to the
        // same check — an undeclared name there produces the identical invalid
        // document, on every guarded route rather than document-wide.
        ...(deriveSecurity !== undefined ? [deriveSecurity.scheme] : []),
      ];
      for (const schemeName of requiredSchemes) {
        if (!declaredSchemes.includes(schemeName)) {
          throw new Error(
            `OpenApiPlugin: security requires the scheme '${schemeName}', which is not declared ` +
              `in securitySchemes. Declared: ${
                declaredSchemes.length > 0 ? declaredSchemes.join(', ') : '(none)'
              }.`,
          );
        }
      }

      // A user-supplied `onWarning` is honoured; the plugin wires the
      // registered logger's `warn` only when none was given. Without either,
      // warnings are discarded (the generator's default).
      const logger = ctx.services.has(CAPABILITIES.LOGGER)
        ? guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER))
        : undefined;
      let reported = false;
      // Create the OpenAPI service
      const openApiService = new OpenApiService({
        app: ctx.app,
        title: title ?? 'API',
        version: version ?? '1.0.0',
        ...(description !== undefined ? { description } : {}),
        ...(contact !== undefined ? { contact } : {}),
        ...(license !== undefined ? { license } : {}),
        ...(termsOfService !== undefined ? { termsOfService } : {}),
        ...(externalDocs !== undefined ? { externalDocs } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(servers !== undefined ? { servers } : {}),
        ...(securitySchemes !== undefined ? { securitySchemes } : {}),
        ...(security !== undefined ? { security } : {}),
        ...(deriveSecurity !== undefined ? { deriveSecurity } : {}),
        ...(excludeOwners !== undefined ? { excludeOwners } : {}),
        ...(deriveRequestSchemas !== undefined ? { deriveRequestSchemas } : {}),
        ...(deriveResponseStatus !== undefined ? { deriveResponseStatus } : {}),
        ...(deriveErrorResponses !== undefined ? { deriveErrorResponses } : {}),
        ...(errorSchema !== undefined ? { errorSchema } : {}),
        ...(onWarning !== undefined
          ? {
              onWarning: (message: string): void =>
                observeCallback(
                  () => onWarning(message),
                  () => {
                    // Reported once: it fails for every warning alike.
                    if (reported) return;
                    reported = true;
                    logger?.warn("openapi-plugin: the 'onWarning' callback failed.");
                  },
                ),
            }
          : logger !== undefined
            ? { onWarning: (message: string): void => logger.warn(message) }
            : {}),
        exclude: excludedPaths,
        ...(documents !== undefined ? { documents } : {}),
        schemas: [], // Will be populated at onInit
      });

      // Register the service
      ctx.services.register<IOpenApiService>(CAPABILITIES.OPENAPI, openApiService);

      // Drain contributed schemas at onInit (after all plugins have registered)
      ctx.lifecycle.onInit(() => {
        const schemas = ctx.services.getAll(CAPABILITIES.OPENAPI_SCHEMA) as {
          name: string;
          schema: unknown;
        }[];
        // Add each contributed schema to the generator
        for (const { name, schema } of schemas) {
          openApiService.addSchema(name, schema);
        }
      });

      // Register the spec endpoint, unless the whole document is turned off.
      if (specEndpoint !== false) {
        ctx.router.get(specEndpoint, (ctx) => {
          startsNoSession(ctx);
          const spec = openApiService.getSpec();
          return ctx.response.status(200).header('Content-Type', 'application/json').json(spec);
        });
      }

      // Register each named document's spec endpoint. The document is served
      // from the service's per-document cache (built at bootstrap); a
      // later addSchema invalidates it, as with the whole document.
      for (const [name, docEndpoint] of documentEndpoints) {
        ctx.router.get(docEndpoint, (ctx) => {
          startsNoSession(ctx);
          const doc = openApiService.getDocument(name);
          return ctx.response.status(200).header('Content-Type', 'application/json').json(doc);
        });
      }

      // Register the Swagger UI endpoint
      if (swagger) {
        if (assets === 'self') {
          const fs = ctx.runtime.fs;
          if (fs === undefined) {
            throw new Error(
              "OpenApiPlugin self-hosted Swagger requires runtime.fs. Choose swagger: { assets: 'cdn' } or swagger: { assets: { baseUrl: '/assets' } }.",
            );
          }
          let directory: string;
          try {
            const mod = await import('swagger-ui-dist/absolute-path.js');
            directory = mod.default();
          } catch (cause) {
            const error = new OptionalDependencyUnavailableError('swagger-ui-dist', {
              requiredBy: '@setu-ts/openapi-plugin',
              cause,
            });
            error.message += " Install swagger-ui-dist, or choose swagger: { assets: 'cdn' }.";
            throw error;
          }
          for (const asset of SWAGGER_ASSETS) {
            const bytes = await fs.readFile(`${directory}/${asset.file}`);
            ctx.router.get(`${assetBase}/${asset.file}`, (ctx) => {
              startsNoSession(ctx);
              return ctx.response
                .status(200)
                .header('Content-Type', asset.contentType)
                .header('Cache-Control', 'public, max-age=3600')
                .send(bytes);
            });
          }
        }
        // The spec selector lists the whole document first (name 'default'),
        // then each named document. With no named document (`documents`
        // absent or `{}`) the page keeps the single `url:` line;
        // `primaryName` and `persistAuthorization` still reach the page (a
        // single-document app may set either).
        const specOptions: {
          urls?: readonly { readonly name: string; readonly url: string }[];
          primaryName?: string;
          persistAuthorization?: boolean;
        } = {};
        if (documentEndpoints.size > 0) {
          specOptions.urls = [
            ...(specEndpoint === false ? [] : [{ name: 'default', url: specEndpoint }]),
            ...[...documentEndpoints].map(([name, url]) => ({ name, url })),
          ];
          // With the whole document off there is no 'default' entry to select;
          // Swagger UI then opens the first named document unless one is named.
          const primary = swaggerOpts?.primary ?? (specEndpoint === false ? undefined : 'default');
          if (primary !== undefined) specOptions.primaryName = primary;
        } else if (swaggerOpts?.primary !== undefined) {
          specOptions.primaryName = swaggerOpts.primary;
        }
        if (swaggerOpts?.persistAuthorization !== undefined) {
          specOptions.persistAuthorization = swaggerOpts.persistAuthorization;
        }
        // Built once; a request only joins its CSP nonce in.
        const uiParts = swaggerUiPageParts({
          // The single-document `url:` line is the only reader of this value,
          // and it is never emitted when `specEndpoint` is false (`urls` is
          // always set there, since at least one named document exists).
          specUrl:
            specEndpoint === false ? ([...documentEndpoints.values()][0] ?? '') : specEndpoint,
          title: `${title ?? 'API'} - Documentation`,
          assets,
          endpoint,
          csrfTokenUrl: csrfTokenRoute,
          ...specOptions,
        });

        ctx.router.get(endpoint, (ctx) => {
          startsNoSession(ctx);
          const result = ctx.response
            .status(200)
            .text(uiParts.join(nonceAttribute(cspNonceOf(ctx))));
          // Override content-type to HTML after text() sets it to text/plain
          ctx.response.header('Content-Type', 'text/html; charset=utf-8');
          return result;
        });

        // The form-CSRF token for Swagger UI's Try-it-out calls: the token of a
        // session this request restored, or 204 (and no session) otherwise.
        ctx.router.get(csrfTokenRoute, (ctx) => {
          const access = ctx.state.get(CSRF_TOKEN_ACCESS_STATE_KEY) as ICsrfTokenAccess | undefined;
          const token = access?.tokenForExistingSession();
          if (access === undefined || token === undefined) {
            startsNoSession(ctx);
            return ctx.response.status(204).header('Cache-Control', 'no-store').send();
          }
          return ctx.response.status(200).json({ headerName: access.headerName, token });
        });
      }

      const excludedPathSet = new Set(excludedPaths);
      const excludedOwnerSet = new Set(excludeOwners ?? DEFAULT_EXCLUDED_OWNERS);
      ctx.lifecycle.onBootstrap(() => {
        claimDeclaredOperationIds(ctx.router.listRoutes(), (route) =>
          isRouteExcluded(route, excludedPathSet, excludedOwnerSet),
        );
        // Build the whole document (unless it is turned off) and every
        // named document once, at start-up, after the operation-id claim. A
        // `schema`+`content` refusal therefore fails the start rather than
        // the first request, and the empty-document warning fires at start-up.
        // The built documents are the cached ones the spec routes serve; a
        // later addSchema invalidates them as today.
        if (specEndpoint !== false) {
          openApiService.getSpec();
        }
        for (const name of documentEndpoints.keys()) {
          openApiService.getDocument(name);
        }
      });
    },
  };
}

/**
 * Marks a documentation route as one that never commits a session. The docs page, the spec and the
 * self-hosted assets are safe-method reads that need no session, so an anonymous visitor gets no
 * session cookie from them (and a tenant-sealed first visit starts none).
 */
function startsNoSession(ctx: IRequestContext): void {
  ctx.state.set(CSRF_EXEMPT_STATE_KEY, true);
}
