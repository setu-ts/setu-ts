/**
 * Duck-typed schema parsing shared by the validation service and the
 * validation middleware (internal; not exported from the package barrel).
 *
 * @module
 */
import type { Result, ValidationIssue } from '@setu-ts/common';

/**
 * Minimal structural interface matching a subset of Zod's schema API.
 *
 * Consumers supply a Zod schema (or any object that exposes this shape)
 * without the validation plugin importing Zod directly.
 */
export interface SafeParseSchema {
  /**
   * Safely parse and validate `data`.
   *
   * @param data - The value to validate
   * @returns An object with a `success` discriminant
   */
  safeParse(data: unknown):
    | { success: true; data: unknown }
    | {
        success: false;
        error: {
          /**
           * Validator-specific issue array. Each element is expected to carry
           * at least a `message` and optionally a `path` and `code`.
           */
          issues: readonly SafeParseIssue[];
        };
      };
  /**
   * Asynchronously parse and validate `data`, honouring async rules. Optional,
   * so a schema written before it existed still satisfies the interface.
   *
   * @param data - The value to validate
   * @returns A promise of the same result union as `safeParse`
   */
  safeParseAsync?(data: unknown): Promise<
    | { success: true; data: unknown }
    | {
        success: false;
        error: {
          /**
           * Validator-specific issue array. Each element is expected to carry
           * at least a `message` and optionally a `path` and `code`.
           */
          issues: readonly SafeParseIssue[];
        };
      }
  >;
}

/**
 * Structural shape expected from each validator issue element.
 */
export interface SafeParseIssue {
  /** Dot-separated field path (e.g. `["address","zip"]`). */
  path?: readonly (string | number)[];
  /** Human-readable failure message. */
  message: string;
  /** Optional machine-readable error code. */
  code?: string;
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

/**
 * Call `safeParse` on a duck-typed schema.
 *
 * @param schema - The schema object (expected to have `safeParse`)
 * @param data - The value to validate
 * @returns The safeParse result
 * @throws {TypeError} When the schema does not expose `safeParse`
 */
export function safeParseSchema(
  schema: unknown,
  data: unknown,
):
  | { success: true; data: unknown }
  | { success: false; error: { issues: readonly SafeParseIssue[] } } {
  if (
    schema !== null &&
    typeof schema === 'object' &&
    typeof (schema as { safeParse?: unknown }).safeParse === 'function'
  ) {
    const result = (schema as SafeParseSchema).safeParse(data);

    if (result.success) {
      return { success: true, data: result.data };
    }

    return { success: false, error: { issues: result.error.issues } };
  }

  throw new TypeError('Schema must expose a `safeParse` method (Zod-compatible).');
}

/**
 * Detects Zod's synchronous-parse refusal for an asynchronous rule. The
 * constructor name identifies the usual error class, while its stable message
 * also recognizes minified bundles that rename that class.
 */
export function isAsyncRuleError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error.constructor.name === '$ZodAsyncError' || error.message.includes('Use .parseAsync()'))
  );
}

/**
 * Call `safeParse`, converting a Zod async-rule refusal into a `TypeError`
 * that names the async escape hatch. Any other throw propagates unchanged.
 *
 * @param schema - The schema object (expected to have `safeParse`)
 * @param data - The value to validate
 * @returns The safeParse result
 * @throws {TypeError} When the schema does not expose `safeParse`, or when the
 *   schema has an asynchronous rule
 */
export function parseSync(
  schema: unknown,
  data: unknown,
):
  | { success: true; data: unknown }
  | { success: false; error: { issues: readonly SafeParseIssue[] } } {
  try {
    return safeParseSchema(schema, data);
  } catch (error) {
    if (isAsyncRuleError(error)) {
      throw new TypeError(
        'This schema has an asynchronous rule; validate() is synchronous. Use validateAsync(), which the validation middleware uses.',
        { cause: error },
      );
    }
    throw error;
  }
}

const MAX_MESSAGE_LENGTH = 500;

/**
 * A message longer than {@linkcode MAX_MESSAGE_LENGTH} characters, cut to its
 * first {@linkcode MAX_MESSAGE_LENGTH} characters and marked with `…`. A cut
 * never splits a surrogate pair: a high surrogate at the cut backs off by one.
 *
 * @param message - The validator's message
 * @returns The message, cut when it is longer than the bound
 */
function boundMessage(message: string): string {
  if (message.length <= MAX_MESSAGE_LENGTH) return message;
  let end = MAX_MESSAGE_LENGTH;
  const last = message.charCodeAt(MAX_MESSAGE_LENGTH - 1);
  if (last >= 0xd800 && last <= 0xdbff) end = MAX_MESSAGE_LENGTH - 1;
  return `${message.slice(0, end)}…`;
}

/**
 * Map one validator issue onto the framework-standard {@link ValidationIssue}
 * shape. Shared by `validate` and `validateAsync`.
 *
 * @param issue - The validator-specific issue
 * @returns The mapped issue
 * @since 0.14.1
 */
export function toValidationIssue(issue: SafeParseIssue): ValidationIssue {
  return {
    path: issue.path?.join('.') ?? '',
    message: boundMessage(issue.message),
    ...(issue.code !== undefined && { code: issue.code }),
  };
}

/**
 * Map a parsed (or failed) result onto a {@link Result}. Shared by `validate`
 * and `validateAsync`.
 *
 * @typeParam T - The validated output type
 * @param parsed - The safeParse result
 * @returns `Ok` with the parsed value or `Err` with the issues
 * @since 0.14.1
 */
export function toValidationResult<T>(
  parsed:
    | { success: true; data: unknown }
    | { success: false; error: { issues: readonly SafeParseIssue[] } },
): Result<T, readonly ValidationIssue[]> {
  if (parsed.success) {
    return { success: true, value: parsed.data as T };
  }

  const issues: readonly ValidationIssue[] = parsed.error.issues.map(toValidationIssue);

  return { success: false, error: issues };
}

/**
 * Whether a schema exposes `safeParseAsync`, so it can be parsed without the
 * synchronous path that leaves an asynchronous rule's promise unobserved.
 *
 * @param schema - The schema object
 * @returns `true` when `safeParseAsync` is a function on the schema
 */
export function exposesSafeParseAsync(schema: unknown): boolean {
  return (
    schema !== null &&
    typeof schema === 'object' &&
    typeof (schema as SafeParseSchema).safeParseAsync === 'function'
  );
}

/**
 * Validates `data`, honouring asynchronous rules: `safeParseAsync` when the
 * schema exposes it (called as a method, so a duck-typed schema class may read
 * `this`), else the synchronous path. Shared by
 * `ValidationService.validateAsync` and the validation middleware's fallback
 * for a service without `validateAsync`.
 *
 * @typeParam T - The validated output type
 * @param schema - The schema object (must have `safeParse` or `safeParseAsync`)
 * @param data - The value to validate
 * @returns `Ok` with the parsed value or `Err` with the issues
 * @throws {TypeError} When the schema exposes neither `safeParse` nor `safeParseAsync`
 */
export async function validateSchemaAsync<T>(
  schema: unknown,
  data: unknown,
): Promise<Result<T, readonly ValidationIssue[]>> {
  if (exposesSafeParseAsync(schema)) {
    const result = await (
      schema as Required<Pick<SafeParseSchema, 'safeParseAsync'>>
    ).safeParseAsync(data);
    return toValidationResult<T>(result);
  }
  return toValidationResult<T>(parseSync(schema, data));
}
