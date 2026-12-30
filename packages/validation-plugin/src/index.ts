/**
 * @module
 *
 * Zod-compatible request validation plugin with RFC 9457 error formatting,
 * input sanitization, and middleware helpers.
 *
 * @example
 * ```typescript
 * import { validatedStateKey } from '@setu-ts/common';
 * import { ValidationPlugin, validateBody, validateQuery } from '@setu-ts/validation-plugin';
 *
 * app.register(ValidationPlugin({ errorFormat: 'rfc9457' }));
 *
 * app.router.post('/users', {
 *   middleware: [validateBody(CreateUserSchema)],
 *   handler: async (ctx) => {
 *     const body = ctx.state.get(validatedStateKey('body'));
 *     // body is validated
 *   },
 * });
 * ```
 */

// Plugin factory
export { ValidationPlugin } from './plugin/validation-plugin.ts';
export type { ValidationPluginOptions } from './plugin/validation-plugin.ts';

// Service
export { ValidationService } from './services/validation-service.ts';

// Middleware helpers
export type { ValidatedOutput, ValidatorMiddleware } from './middleware/validator-reader.ts';
export {
  createValidationMiddleware,
  validateBody,
  validateCookies,
  validateHeaders,
  validateParams,
  validateQuery,
} from './middleware/validation-middleware.ts';

// Sanitizer
export { createSanitizer, sanitize } from './sanitizers/sanitizer.ts';
export type { SanitizationRules } from './sanitizers/sanitizer.ts';

// Formatters
export { defaultFormatter, nestjsFormatter } from './formatters/default-formatter.ts';
export { rfc9457Formatter } from './formatters/rfc9457-formatter.ts';
export { rfc7807Formatter } from './formatters/rfc7807-formatter.ts';
export { resolveFormatter } from './formatters/error-formatter.ts';
export type {
  ErrorFormat,
  FormattedError,
  FormatValidationErrors,
  ValidationErrorFormatter,
  ValidationErrorInfo,
  BuiltInErrorFormatter,
} from './formatters/error-formatter.ts';
