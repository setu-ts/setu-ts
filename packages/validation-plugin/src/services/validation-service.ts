/**
 * ValidationService — default implementation of {@link IValidationService}.
 *
 * Duck-types the schema via a structural `safeParse` interface (no hard Zod
 * dependency). Maps validator issues to the framework-standard
 * {@link ValidationIssue} shape.
 *
 * The error formatter is injected at construction time (hoisted by the plugin
 * so it is resolved once, not per-request).
 *
 * @module
 */
import { optionChecks } from '@setu-ts/common';
import type { Result } from '@setu-ts/common';
import type {
  IValidationService,
  MiddlewareFunction,
  ValidationIssue,
  ValidationMiddlewareOptions,
  ValidationTarget,
} from '@setu-ts/common';

import type { ValidationErrorFormatter } from '../formatters/error-formatter.ts';
import { registerServiceMiddleware } from '../middleware/validator-reader.ts';
import {
  buildValidationMiddleware,
  resolveMaxErrors,
} from '../middleware/validation-middleware.ts';
import { parseSync, toValidationResult, validateSchemaAsync } from './schema-parse.ts';

const checks = optionChecks('validation-plugin');

// ---------------------------------------------------------------------------
// ValidationService
// ---------------------------------------------------------------------------

/**
 * Default validation service.
 *
 * The error formatter is resolved once at plugin construction time and passed
 * in here, avoiding per-request formatter resolution.
 *
 * @since 0.1.0
 */
export class ValidationService implements IValidationService {
  private readonly schemaPolicy: SchemaPolicy;
  private readonly maxErrors: number;

  constructor(
    private readonly formatter: ValidationErrorFormatter,
    schemaPolicy: SchemaPolicy = {},
    maxErrors?: number,
  ) {
    // The same check the plugin runs, so a service built directly refuses the
    // policy values the plugin refuses.
    this.schemaPolicy = resolveSchemaPolicy(schemaPolicy);
    // The same issue limit the plugin reads, so a service built directly
    // refuses the values the plugin refuses and defaults the same way.
    this.maxErrors = resolveMaxErrors(maxErrors);
    if (this.middleware === ValidationService.prototype.middleware) {
      registerServiceMiddleware(this, (schema, target, token, options) =>
        this.buildMiddleware(schema, target, token, options),
      );
    }
  }

  /**
   * Validate `data` against the given schema.
   *
   * The schema is expected to expose a `safeParse` method (Zod-compatible).
   * On success the parsed value is returned wrapped in `ok()`; on failure
   * the validator issues are mapped to {@link ValidationIssue} elements and
   * returned via `err()`.
   *
   * Synchronous: a schema with an asynchronous rule is refused with a `TypeError`;
   * use {@linkcode ValidationService.validateAsync} (the validation middleware does).
   *
   * @typeParam T - The validated output type
   * @param schema - The schema object (must have `safeParse`)
   * @param data - The value to validate
   * @returns `Ok` with the parsed value or `Err` with the issues
   * @throws {TypeError} When the schema does not expose a `safeParse` method,
   *   or when the schema has an asynchronous rule
   */
  validate<T>(schema: unknown, data: unknown): Result<T, readonly ValidationIssue[]> {
    return toValidationResult<T>(parseSync(schema, data));
  }

  /**
   * Validate `data` against the given schema, honouring asynchronous rules.
   *
   * When the schema exposes `safeParseAsync` it is awaited; otherwise the
   * synchronous `safeParse` path is used (with the same refusals as
   * {@linkcode ValidationService.validate}). The result is mapped exactly as
   * `validate` maps it.
   *
   * A throw from inside the schema (e.g. a refinement that throws) propagates.
   *
   * @typeParam T - The validated output type
   * @param schema - The schema object (must have `safeParse` or `safeParseAsync`)
   * @param data - The value to validate
   * @returns `Ok` with the parsed value or `Err` with the issues
   * @throws {TypeError} When the schema exposes neither `safeParse` nor `safeParseAsync`
   */
  validateAsync<T>(schema: unknown, data: unknown): Promise<Result<T, readonly ValidationIssue[]>> {
    return validateSchemaAsync<T>(schema, data);
  }

  /**
   * Creates validation middleware for the given request target.
   *
   * Uses the formatter resolved at plugin construction time.
   *
   * @param schema - The schema (Zod schema by default)
   * @param target - Which request part to validate
   * @param options - Per-validator options; `forms: true` also validates form bodies
   * @returns The validation middleware
   */
  middleware(
    schema: unknown,
    target: ValidationTarget,
    options?: ValidationMiddlewareOptions,
  ): MiddlewareFunction {
    return this.buildMiddleware(schema, target, {}, options);
  }

  /** Applies policy once per middleware construction for the service and helper paths. */
  private buildMiddleware(
    schema: unknown,
    target: ValidationTarget,
    token: object = {},
    options?: ValidationMiddlewareOptions,
  ): MiddlewareFunction {
    return buildValidationMiddleware(
      applySchemaPolicy(schema, this.schemaPolicy),
      target,
      this,
      this.formatter,
      token,
      options,
      this.maxErrors,
    );
  }
}

/**
 * Unknown-property policy resolved from the plugin's `whitelist` /
 * `forbidNonWhitelisted` options.
 *
 * Both members are booleans, and left out means `false`.
 *
 * @since 0.1.0
 */
export interface SchemaPolicy {
  /** A boolean: strip properties the schema does not declare. */
  readonly whitelist?: boolean;
  /** A boolean: reject payloads carrying properties the schema does not declare. */
  readonly forbidNonWhitelisted?: boolean;
}

/**
 * Checks the unknown-property policy and returns it with only the members
 * that were given. The plugin and {@linkcode ValidationService} both read the
 * policy through here, so the two refuse the same values.
 *
 * @param policy - The policy as the caller gave it
 * @returns The checked policy
 * @throws {TypeError} When `whitelist` or `forbidNonWhitelisted` is not a boolean
 */
export function resolveSchemaPolicy(policy: SchemaPolicy): SchemaPolicy {
  const whitelist = checks.boolean('whitelist', policy.whitelist);
  const forbidNonWhitelisted = checks.boolean('forbidNonWhitelisted', policy.forbidNonWhitelisted);
  return {
    ...(whitelist === undefined ? {} : { whitelist }),
    ...(forbidNonWhitelisted === undefined ? {} : { forbidNonWhitelisted }),
  };
}

/**
 * Structural shape of the unknown-key configuration a Zod-style object schema
 * exposes. Both methods return a NEW schema; neither mutates the original.
 */
interface UnknownKeyConfigurable {
  strip?: () => unknown;
  strict?: () => unknown;
}

/**
 * Applies the unknown-property policy to a schema, once, at registration time.
 *
 * `forbidNonWhitelisted` wins over `whitelist` when both are set: rejecting is
 * strictly stronger than stripping. A schema that does not expose the matching
 * method (a non-object schema, or a validator other than Zod) is returned
 * unchanged — the policy is best-effort by construction, since schemas are
 * duck-typed through `safeParse`.
 *
 * @param schema - The schema to configure
 * @param policy - The resolved unknown-property policy
 * @returns The configured schema, or the original when it cannot be configured
 * @since 0.1.0
 */
export function applySchemaPolicy(schema: unknown, policy: SchemaPolicy): unknown {
  if (schema === null || typeof schema !== 'object') {
    return schema;
  }
  const configurable = schema as UnknownKeyConfigurable;
  if (policy.forbidNonWhitelisted === true && typeof configurable.strict === 'function') {
    return configurable.strict();
  }
  if (policy.whitelist === true && typeof configurable.strip === 'function') {
    return configurable.strip();
  }
  return schema;
}
