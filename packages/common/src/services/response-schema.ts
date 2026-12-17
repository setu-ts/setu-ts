/**
 * Response-schema contract, fulfilled by the ValidationPlugin under
 * `CAPABILITIES.RESPONSE_SCHEMA`.
 *
 * The application compiles a route's schemas at registration or startup.
 * `json()` calls the shaper for the current status. A later change through
 * `status()` shapes the original JSON value against the new status. A failed
 * re-check surfaces when a handler, middleware, or `onResponse` hook returns
 * without replacing the rejected body.
 *
 * @module
 */
import type { Result } from '../result.ts';
import type { ValidationIssue } from './validation.ts';

/**
 * A schema compiled once at application start, ready to shape response bodies.
 *
 * @since 0.14.0
 */
export interface CompiledResponseSchema {
  /**
   * Parses a response body, applying the validator's strip policy.
   *
   * @param body - The handler's JSON value
   * @returns `Ok` with the value to serialize, or `Err` with the first failure set
   */
  shape(body: unknown): Result<unknown, readonly ValidationIssue[]>;
}

/**
 * Compiles declared response schemas for the kernel.
 *
 * Implementations narrow the `unknown` schema themselves (Zod by default), so
 * `common` carries no validator dependency.
 *
 * @since 0.14.0
 */
export interface IResponseSchemaService {
  /**
   * Compiles a declared response schema.
   *
   * @param schema - The declared schema value
   * @returns The compiled schema, or `undefined` when the value is not a
   *   validator schema (a JSON Schema or documentation-only declaration)
   */
  compile(schema: unknown): CompiledResponseSchema | undefined;
}
