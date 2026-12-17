/**
 * Response-schema compiler — the ValidationPlugin's
 * `CAPABILITIES.RESPONSE_SCHEMA` provider.
 *
 * Compiles a declared response schema once: the strip policy is applied at the
 * top level here, and every shape runs through the validation service's
 * synchronous `validate` path.
 *
 * @module
 */
import type {
  CompiledResponseSchema,
  IResponseSchemaService,
  IValidationService,
} from '@setu-ts/common';

import { applySchemaPolicy } from './validation-service.ts';

/**
 * Whether a declared value exposes the Zod-compatible synchronous parser.
 *
 * @param value - The declared response value
 * @returns `true` when the value can be compiled
 */
function hasSafeParse(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { safeParse?: unknown }).safeParse === 'function'
  );
}

/**
 * Compiles response schemas with the application's validation service.
 *
 * @since 0.14.0
 */
export class ResponseSchemaService implements IResponseSchemaService {
  /**
   * @param validation - The synchronous validator the plugin registered
   */
  constructor(private readonly validation: IValidationService) {}

  /**
   * Compiles one declared response schema.
   *
   * The strip policy is forced at the TOP LEVEL only: a nested `z.object`
   * keeps its own unknown-key behaviour, so a `looseObject` nested inside still
   * passes extra fields. A value without `safeParse` — a JSON Schema or a
   * documentation-only declaration — is not compiled.
   *
   * @param schema - The declared response value
   * @returns The compiled schema, or `undefined` when the value is not a validator schema
   * @since 0.14.0
   */
  compile(schema: unknown): CompiledResponseSchema | undefined {
    if (!hasSafeParse(schema)) return undefined;
    const stripped = applySchemaPolicy(schema, { whitelist: true });
    return {
      shape: (body) => this.validation.validate(stripped, body),
    };
  }
}
