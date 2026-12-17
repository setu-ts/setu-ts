/**
 * The error a route's own JSON body raises when it fails its declared response
 * schema, or when shaping itself throws.
 *
 * The message names only the route and the status: it never carries the body,
 * a field value, or a validator message, so the kernel can log and report it
 * without echoing a response body.
 *
 * @module
 */
import type { ValidationIssue } from '../services/validation.ts';

/**
 * A declared response schema refused the body, or could not run. Raised by
 * `json()` or when a handler, middleware, or `onResponse` hook returns with a
 * body that failed a later `status()` re-check.
 *
 * @example
 * ```typescript
 * import { ResponseSchemaError } from '@setu-ts/common';
 * import type { IRequestContext } from '@setu-ts/common';
 *
 * function sendUser(ctx: IRequestContext, user: unknown) {
 *   try {
 *     return ctx.response.json(user);
 *   } catch (error) {
 *     if (!(error instanceof ResponseSchemaError)) throw error;
 *     return ctx.response.status(500).text('Could not render the user');
 *   }
 * }
 * ```
 * @since 0.14.0
 */
export class ResponseSchemaError extends Error {
  /** The matched route, as `METHOD path`. */
  readonly route: string;
  /** The HTTP status whose response schema check failed. */
  readonly status: number;
  /**
   * The validator's failures, with their field paths. Empty when the schema
   * itself threw rather than returning a failure.
   */
  readonly issues: readonly ValidationIssue[];

  /**
   * @param route - The matched route, as `METHOD path`
   * @param status - The HTTP status whose response schema check failed
   * @param issues - The validator's failures, or an empty array when it threw
   * @param options - Original failure when shaping threw
   */
  constructor(
    route: string,
    status: number,
    issues: readonly ValidationIssue[],
    options?: ErrorOptions,
  ) {
    super(`Response schema validation failed for route '${route}' at status ${status}.`, options);
    this.name = 'ResponseSchemaError';
    this.route = route;
    this.status = status;
    this.issues = issues;
  }
}
