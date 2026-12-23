/**
 * @module
 *
 * Exception factory functions, `HttpError`, error formatters, and the global
 * error handler middleware.
 *
 * This is a **plain package** (not a plugin) — it depends on
 * `@setu-ts/common` only and exposes types, factories, and a
 * middleware factory. Register the middleware via the application's pipeline:
 *
 * ```typescript
 * import { errorHandler } from '@setu-ts/exceptions';
 *
 * app.middleware.add(errorHandler({ format: 'rfc9457' }), {
 *   priority: 0,
 *   name: 'error-handler',
 * });
 * ```
 *
 * Every export here is public API and documented in PUBLIC_API.md
 * (AI_GUIDELINES §10).
 */

// Error type
export { HttpError } from './errors/http-error.ts';
export type { HttpErrorInit, ValidationError } from './errors/http-error.ts';

// Exception factories
export {
  badRequest,
  conflict,
  forbidden,
  internalServerError,
  notFound,
  notImplemented,
  payloadTooLarge,
  serviceUnavailable,
  STATUS_TITLES,
  statusTitle,
  tooManyRequests,
  unauthorized,
  unsupportedMediaType,
  validationError,
} from './errors/exceptions.ts';

// Formatters
export { defaultFormatter, selectFormatter } from './formatters/error-formatter.ts';
export type {
  DefaultErrorBody,
  ErrorFormat,
  ErrorHandlerFormatter,
} from './formatters/error-formatter.ts';
export { ERROR_TYPE_BASE, rfc9457Formatter } from './formatters/rfc9457-formatter.ts';
export type { ProblemDetails } from './formatters/rfc9457-formatter.ts';
export { rfc7807Formatter } from './formatters/rfc7807-formatter.ts';

// Middleware
export { errorHandler } from './middleware/error-handler.ts';
export type { ErrorHandlerOptions } from './middleware/error-handler.ts';
