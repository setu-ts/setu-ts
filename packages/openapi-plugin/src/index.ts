/**
 * @module
 *
 * OpenAPI plugin for Setu-TS.
 *
 * Auto-generates OpenAPI 3.1 documentation from registered routes and serves
 * it (with optional Swagger UI) over HTTP.
 */

// Plugin
export { OpenApiPlugin } from './plugin/openapi-plugin.ts';
export type { OpenApiPluginOptions } from './plugin/openapi-plugin.ts';

// Service
export { OpenApiService } from './services/openapi-service.ts';
export type { OpenApiServiceOptions } from './services/openapi-service.ts';
export type { IOpenApiService } from './interfaces/openapi-service.ts';

// Generator
export { OpenApiDocumentOptionsError, OperationIdError } from './errors.ts';
export { OpenApiGenerator } from './generators/openapi-generator.ts';
export type {
  OpenApiDocument,
  OpenApiExternalDocs,
  OpenApiGeneratorOptions,
  OpenApiOperation,
  OpenApiParameter,
  OpenApiRequestBody,
  OpenApiMediaTypeObject,
  OpenApiEncoding,
  OpenApiHeader,
  OpenApiResponse,
  OpenApiTag,
} from './generators/openapi-generator.ts';

// Named documents (M143l §3.6)
export { documentContains, memberRoutes, validateDocuments } from './generators/documents.ts';
export type { OpenApiDocumentDefinition } from './generators/documents.ts';

// Transformer
export { ZodToOpenApi, zodToOpenApi } from './transformers/zod-to-openapi.ts';
export type {
  OpenApiSchemaObject,
  SchemaIo,
  SchemaNodeHook,
} from './transformers/zod-to-openapi.ts';

// UI
export { swaggerUiHtml } from './ui/swagger-ui.ts';
export type { SwaggerUiOptions, SwaggerOptions } from './ui/swagger-ui.ts';
