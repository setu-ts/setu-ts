/**
 * Error formatter selector — resolves the error format to a concrete
 * {@link FormatValidationErrors} function.
 *
 * Supported formats:
 * - `'default'` — Framework-standard error shape (from default-formatter)
 * - `'rfc9457'` — RFC 9457 Problem Details (from rfc9457-formatter)
 * - `'rfc7807'` — deprecated alias of `'rfc9457'`; RFC 7807 was obsoleted by
 *   RFC 9457 and the emitted body is identical
 * - `'nestjs'` — compatibility error shape,
 *   `{ statusCode, message: string[], error, errors }` (from default-formatter)
 * - A custom function — used as-is
 *
 * @module
 */
import type { IRequestContext, ValidationIssue } from '@setu-ts/common';
import { defaultFormatter, nestjsFormatter } from './default-formatter.ts';
import { rfc9457Formatter } from './rfc9457-formatter.ts';
import { rfc7807Formatter } from './rfc7807-formatter.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The shaped error body produced by a validation error formatter.
 *
 * @since 0.1.0
 */
export interface FormatValidationErrors {
  /** Array of formatted error entries. */
  errors: readonly FormattedError[];
  /** Human-readable summary message (optional; present on default/nestjs, omitted on rfc7807). */
  message?: string | string[];
  /** Additional formatter-specific properties. */
  [key: string]: unknown;
}

/**
 * A single formatted error entry.
 *
 * @since 0.1.0
 */
export interface FormattedError {
  /** Dot-separated field path. */
  field: string;
  /** Human-readable message. */
  message: string;
  /** Optional machine-readable error code. */
  code?: string;
}

/**
 * The built-in error format identifiers for `@setu-ts/validation-plugin`.
 *
 * `'rfc7807'` is retained for backward compatibility and resolves to the same
 * formatter as `'rfc9457'`; prefer `'rfc9457'`.
 *
 * @since 0.1.0
 */
export type ErrorFormat = 'default' | 'rfc9457' | 'rfc7807' | 'nestjs';

/**
 * A function that formats validation issues into a structured error body.
 *
 * The answer may be a promise; the validation middleware awaits it.
 *
 * @param issues - The validation issues to format
 * @param ctx - Optional request context (allows formatters to set dynamic fields like `instance`)
 * @returns The formatted error body
 * @since 0.1.0
 */
export type ValidationErrorFormatter = (
  issues: readonly ValidationIssue[],
  ctx?: IRequestContext,
) => FormatValidationErrors | Promise<FormatValidationErrors>;

/**
 * A built-in formatter, which answers at once. Narrower than
 * {@linkcode ValidationErrorFormatter}, so code that calls a built-in
 * formatter reads the body without awaiting it.
 *
 * @param issues - The validation issues to format
 * @param ctx - Optional request context
 * @returns The formatted error body
 * @since 0.15.0
 */
export type BuiltInErrorFormatter = (
  issues: readonly ValidationIssue[],
  ctx?: IRequestContext,
) => FormatValidationErrors;

// ---------------------------------------------------------------------------
// Formatter selector
// ---------------------------------------------------------------------------

/**
 * Resolve the error format configuration to a concrete formatter function.
 *
 * - When `format` is `'default'`, `'rfc9457'`, the deprecated `'rfc7807'`, or
 *   `'nestjs'`, the corresponding built-in formatter is returned.
 * - When `format` is already a function, it is returned as-is.
 * - Otherwise a `TypeError` is thrown.
 *
 * @param format - The error format identifier or custom formatter function
 * @returns The resolved formatter function
 * @throws {TypeError} When an unknown format is provided
 */
export function resolveFormatter(
  format: ErrorFormat | ValidationErrorFormatter = 'default',
): ValidationErrorFormatter {
  if (typeof format === 'function') {
    return format;
  }

  switch (format) {
    case 'default':
      return defaultFormatter;
    case 'rfc9457':
      return rfc9457Formatter;
    case 'rfc7807':
      return rfc7807Formatter;
    case 'nestjs':
      return nestjsFormatter;
    default:
      throw new TypeError(`Unknown error format: "${format}"`);
  }
}
