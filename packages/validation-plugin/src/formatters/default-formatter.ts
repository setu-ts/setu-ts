/**
 * Default and compatibility error formatters.
 *
 * The **default** formatter produces the framework-standard error shape.
 * The **compatibility** formatter produces a body shaped as
 * `{ statusCode, message: string[], error, errors }`, where `errors` lists each
 * issue as `{ field, message, code? }`.
 *
 * When the validation middleware passes {@linkcode ValidationErrorInfo}, every
 * `errors` entry also carries the request part the issue came from
 * (`location`), each summary count covers the omitted issues as well, and a
 * body with omitted issues carries an `omittedErrors` member with their number.
 *
 * @module
 */
import type { IRequestContext, ValidationIssue } from '@setu-ts/common';
import type {
  BuiltInErrorFormatter,
  FormatValidationErrors,
  ValidationErrorInfo,
} from './error-formatter.ts';

/** The total issue count a summary text reports: the listed plus the omitted. */
function totalIssues(issues: readonly ValidationIssue[], info?: ValidationErrorInfo): number {
  return issues.length + (info?.omitted ?? 0);
}

/**
 * Framework-standard validation error formatter.
 *
 * Returns a body shaped as:
 *
 * ```json
 * {
 *   "message": "Validation failed with N issue(s).",
 *   "errors": [ { "field": "email", "message": "Invalid email", "code": "invalid_type" } ]
 * }
 * ```
 *
 * The count in `message` is the TOTAL number of issues — the ones listed plus
 * any the middleware omitted — and a body with omitted issues also carries
 * `omittedErrors`. When the middleware passes {@linkcode ValidationErrorInfo},
 * every entry of `errors` also carries the request part as `location`.
 *
 * @param issues - The validation issues to format
 * @param ctx - Accepted so the formatter is a `BuiltInErrorFormatter`; not read
 * @param info - What the middleware limited; left out, the body is formatted exactly as before
 * @returns The default formatted error body
 */
export const defaultFormatter: BuiltInErrorFormatter = (
  issues: readonly ValidationIssue[],
  _ctx?: IRequestContext,
  info?: ValidationErrorInfo,
): FormatValidationErrors => {
  return {
    message: `Validation failed with ${totalIssues(issues, info)} issue(s).`,
    ...(info !== undefined && info.omitted > 0 && { omittedErrors: info.omitted }),
    errors: issues.map((issue) => ({
      field: issue.path,
      message: issue.message,
      ...(issue.code !== undefined && { code: issue.code }),
      ...(info !== undefined && { location: info.location }),
    })),
  };
};

/**
 * Compatibility validation error formatter.
 *
 * Returns a body shaped as:
 *
 * ```json
 * {
 *   "statusCode": 400,
 *   "message": [ "email: Invalid email" ],
 *   "error": "Bad Request",
 *   "errors": [ { "field": "email", "message": "Invalid email", "code": "invalid_string" } ]
 * }
 * ```
 *
 * When multiple issues exist, the `message` array contains one entry per
 * listed issue in the format `"field: message"`. The `errors` entries carry
 * `location` when the middleware passes {@linkcode ValidationErrorInfo}, and a
 * body with omitted issues also carries `omittedErrors`.
 *
 * @param issues - The validation issues to format
 * @param ctx - Accepted so the formatter is a `BuiltInErrorFormatter`; not read
 * @param info - What the middleware limited; left out, the body is formatted exactly as before
 * @returns The compatibility-formatted error body
 */
export const nestjsFormatter: BuiltInErrorFormatter = (
  issues: readonly ValidationIssue[],
  _ctx?: IRequestContext,
  info?: ValidationErrorInfo,
): FormatValidationErrors => {
  return {
    statusCode: 400,
    message: issues.map((issue) =>
      issue.path ? `${issue.path}: ${issue.message}` : issue.message,
    ),
    error: 'Bad Request',
    ...(info !== undefined && info.omitted > 0 && { omittedErrors: info.omitted }),
    errors: issues.map((issue) => ({
      field: issue.path,
      message: issue.message,
      ...(issue.code !== undefined && { code: issue.code }),
      ...(info !== undefined && { location: info.location }),
    })),
  };
};
