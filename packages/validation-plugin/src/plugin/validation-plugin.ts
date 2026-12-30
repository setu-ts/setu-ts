/**
 * ValidationPlugin — registers an {@linkcode IValidationService} under
 * `CAPABILITIES.VALIDATION`.
 *
 * Provides `CAPABILITIES.VALIDATION` and resolves the error formatter once at
 * registration time (hoisted, not per-request).
 *
 * @module
 */
import type {
  IPlugin,
  IPluginContext,
  IResponseSchemaService,
  IValidationService,
} from '@setu-ts/common';
import { CAPABILITIES, optionChecks, PLUGIN_PRIORITY } from '@setu-ts/common';

import { resolveSchemaPolicy, ValidationService } from '../services/validation-service.ts';
import { ResponseSchemaService } from '../services/response-schema-service.ts';
import type { ErrorFormat, ValidationErrorFormatter } from '../formatters/error-formatter.ts';
import { resolveFormatter } from '../formatters/error-formatter.ts';
import { resolveMaxErrors } from '../middleware/validation-middleware.ts';
import { VERSION } from '../version.ts';

/**
 * Options for {@linkcode ValidationPlugin}.
 *
 * @since 0.1.0
 */
export interface ValidationPluginOptions {
  /**
   * Error response format. Defaults to `'default'`.
   *
   * Pass `'default'`, `'rfc9457'`, or `'nestjs'` for built-in formatters,
   * or provide a custom `ValidationErrorFormatter` function.
   */
  readonly errorFormat?: ErrorFormat | ValidationErrorFormatter;

  /**
   * A boolean. When true, strip properties the schema does not declare.
   *
   * Applied once per middleware at registration time by calling the schema's
   * own `.strip()` (Zod-style). A schema that does not expose `.strip()` — a
   * non-object schema, or a validator other than Zod — is used unchanged, since
   * schemas are duck-typed through `safeParse`.
   */
  readonly whitelist?: boolean;

  /**
   * A boolean. When true, reject payloads carrying properties the schema does not declare.
   *
   * Applied once per middleware at registration time by calling the schema's
   * own `.strict()` (Zod-style), and takes precedence over
   * {@linkcode ValidationPluginOptions.whitelist} when both are set (rejecting
   * is stronger than stripping). A schema that does not expose `.strict()` is
   * used unchanged.
   */
  readonly forbidNonWhitelisted?: boolean;

  /**
   * How many issues one 400 answer lists. A whole number from 1; the default
   * is 100.
   *
   * The limit lives in the validation middleware, so every format — a custom
   * formatter included — receives at most this many issues, each answer's
   * summary count still names the TOTAL number of issues, and a body with
   * omitted issues carries an `omittedErrors` member with their number. The
   * results of `ValidationService.validate` and `validateAsync` stay complete.
   *
   * @since 0.15.0
   */
  readonly maxErrors?: number;
}

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'validation-plugin';

const checks = optionChecks(PLUGIN_NAME);

/**
 * Creates the ValidationPlugin.
 *
 * The plugin registers its {@linkcode IValidationService} under
 * `CAPABILITIES.VALIDATION` at `PLUGIN_PRIORITY.HIGH` (100) so validation is
 * available before most other plugins register — matching the band used by
 * `ConfigPlugin` and `LoggerPlugin`.
 *
 * The error formatter is resolved once during registration and reused for all
 * subsequent requests.
 *
 * @example
 * ```typescript
 * import { ValidationPlugin } from '@setu-ts/validation-plugin';
 *
 * app.register(ValidationPlugin({
 *   errorFormat: 'rfc9457',
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {TypeError} When `whitelist` or `forbidNonWhitelisted` is not a
 *   boolean, or `errorFormat` is neither a built-in format name nor a
 *   function; refused when `ValidationPlugin()` is called
 * @throws {RangeError} When `maxErrors` is not a whole number from 1; refused
 *   when `ValidationPlugin()` is called
 * @since 0.1.0
 */
export function ValidationPlugin(options?: ValidationPluginOptions): IPlugin {
  options = checks.object('options', options);
  // Hoist the formatter once at registration time.
  const formatter = resolveFormatter(options?.errorFormat);
  // The options are read here, once; the registration below uses only what
  // the checks returned.
  const policy = resolveSchemaPolicy({
    ...(options?.whitelist === undefined ? {} : { whitelist: options.whitelist }),
    ...(options?.forbidNonWhitelisted === undefined
      ? {}
      : { forbidNonWhitelisted: options.forbidNonWhitelisted }),
  });
  const maxErrors = resolveMaxErrors(options?.maxErrors);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    provides: [CAPABILITIES.VALIDATION, CAPABILITIES.RESPONSE_SCHEMA],
    priority: PLUGIN_PRIORITY.HIGH,

    register(ctx: IPluginContext): void {
      const service = new ValidationService(formatter, policy, maxErrors);
      ctx.services.register<IValidationService>(CAPABILITIES.VALIDATION, service);
      ctx.services.register<IResponseSchemaService>(
        CAPABILITIES.RESPONSE_SCHEMA,
        new ResponseSchemaService(service),
      );
    },
  };
}
