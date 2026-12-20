/**
 * Validation contract, fulfilled by the ValidationPlugin under
 * `CAPABILITIES.VALIDATION`.
 *
 * Schemas are `unknown` at this layer so `common` carries no validator
 * dependency; the validation plugin narrows them (Zod by default).
 *
 * @module
 */
import type { Result } from '../result.ts';
import type { MiddlewareFunction } from '../http.ts';

/**
 * The request part a validation middleware targets.
 *
 * @since 0.1.0
 */
export type ValidationTarget = 'body' | 'query' | 'params' | 'headers' | 'cookies';

/**
 * Builds the `ctx.state` key under which the validated value for a target is
 * stored — the cross-package wire format between the writer
 * (`validation-plugin`'s middleware) and any reader (e.g. `decorator-plugin`'s
 * parameter resolvers). Both sides import this helper so the key can never
 * drift between the package that writes it and the one that reads it back.
 *
 * @example
 * ```typescript
 * ctx.state.set(validatedStateKey('body'), parsedValue);
 * const validated = ctx.state.get(validatedStateKey('body'));
 * ```
 *
 * @param target - The request part the value was validated from
 * @returns The state key — `` `validation-plugin:validated-${target}` ``
 * @since 0.2.0
 */
export function validatedStateKey(target: ValidationTarget): string {
  return `validation-plugin:validated-${target}`;
}

/**
 * A single validation failure.
 *
 * @since 0.1.0
 */
export interface ValidationIssue {
  /** Dot-path of the offending field (e.g. `"address.zip"`). */
  readonly path: string;
  /** Human-readable description of the failure. */
  readonly message: string;
  /** Machine-readable failure code, when the validator provides one. */
  readonly code?: string;
}

/**
 * Data validation service.
 *
 * @example
 * ```typescript
 * const validation = ctx.services.get<IValidationService>(CAPABILITIES.VALIDATION);
 * const result = validation.validate<User>(UserSchema, await ctx.request.json());
 * if (result.success) {
 *   save(result.value);
 * }
 * ```
 * @since 0.1.0
 */
export interface IValidationService {
  /**
   * Validates data against a schema.
   *
   * Synchronous: a schema with an asynchronous rule is refused with a `TypeError`;
   * use `validateAsync` (the validation middleware does). Zod has already started
   * those rules by then and does not watch their promises, so a rule that later
   * rejects is an unhandled rejection: never pass such a schema to `validate()`.
   *
   * @typeParam T - The validated output type
   * @param schema - The schema (Zod schema by default)
   * @param data - The value to validate
   * @returns `Ok` with the parsed value, or `Err` with the issues
   * @throws {TypeError} When the schema has an asynchronous rule
   */
  validate<T>(schema: unknown, data: unknown): Result<T, readonly ValidationIssue[]>;
  /**
   * Validates data against a schema, honouring asynchronous rules.
   *
   * Optional, so an implementation written before it existed still satisfies the interface. The
   * validation middleware calls it when present; otherwise it parses a schema that exposes
   * `safeParseAsync` asynchronously itself and calls `validate` only for other schemas.
   *
   * @typeParam T - The validated output type
   * @param schema - The schema (Zod schema by default)
   * @param data - The value to validate
   * @returns `Ok` with the parsed value, or `Err` with the issues
   * @since 0.14.0
   */
  validateAsync?<T>(schema: unknown, data: unknown): Promise<Result<T, readonly ValidationIssue[]>>;
  /**
   * Creates middleware that validates one part of the request and stores
   * the parsed value in request state.
   *
   * @param schema - The schema (Zod schema by default)
   * @param target - Which request part to validate
   * @param options - Per-validator options. Optional, so a two-parameter
   *   implementation remains assignable; omitted means JSON-only bodies.
   * @returns The validation middleware
   */
  middleware(
    schema: unknown,
    target: ValidationTarget,
    options?: ValidationMiddlewareOptions,
  ): MiddlewareFunction;
}

/**
 * Per-validator options for {@linkcode IValidationService.middleware}.
 *
 * @example
 * ```typescript
 * // Accept a server-rendered <form> post as well as JSON on this route only.
 * const middleware = validation.middleware(ContactSchema, 'body', { forms: true });
 * ```
 * @since 0.10.0
 */
export interface ValidationMiddlewareOptions {
  /**
   * Validate `application/x-www-form-urlencoded` and `multipart/form-data`
   * bodies with the same schema. The first-party service otherwise requires
   * `application/json` or `application/*+json`; an unsupported or absent type
   * answers 415 before any body read. Replacement services own their media-type
   * handling. Cookie-authenticated routes still need `csrfMiddleware` or
   * `csrfFormMiddleware`; pair opted-in forms with the latter. Read only for
   * the `body` target.
   */
  readonly forms?: boolean;
}
