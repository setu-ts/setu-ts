/**
 * Validation decorators — attach validation schemas to routes. The schema is
 * stored on the route metadata and surfaced via `RouteDefinition.schema`.
 *
 * When a provider for `CAPABILITIES.VALIDATION` (the ValidationPlugin, or a
 * replacement) is registered AND `DecoratorPlugin`'s `enforceSchemas` option
 * is not `false`, each decorated target ALSO gets that capability's enforcing
 * middleware appended after guards, authorization checks, interceptors, middleware
 * and filters, and before idempotency and the handler, so
 * an invalid request is rejected with `400` before the handler runs while
 * guard `401`/`403` precedence is preserved. Without such a provider the
 * schemas stay description-only (OpenAPI), and `DecoratorPlugin` logs one
 * warning per affected route naming `ValidationPlugin`.
 *
 * @module
 */
import '../metadata/symbol-metadata.ts';

import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { ValidationMiddlewareOptions } from '@setu-ts/common';

import { methodDecorator } from '../metadata/context-bridge.ts';
import type { SetuMethodDecorator } from '../metadata/context-bridge.ts';

const checks = optionChecks('decorator-plugin');

/** Refuses a validation decorator that names no schema: the route would validate nothing. */
function requireSchema(decorator: string, schema: unknown): void {
  if (schema === undefined || schema === null) {
    throw new TypeError(
      `decorator-plugin: @${decorator}() requires a schema; received ` +
        `${describeValueKind(schema)}. Check that the schema is defined before the class that uses it.`,
    );
  }
}

/**
 * Attaches a request body schema to the decorated route handler.
 *
 * The schema is enforced (invalid bodies answered with `400`) when a
 * `CAPABILITIES.VALIDATION` provider is registered and `enforceSchemas` is not
 * `false`; otherwise it remains description-only. See the module documentation.
 *
 * The first-party validation service requires `application/json` or an
 * `application/*+json` media type; `options.forms: true` also accepts form types.
 * An unsupported or absent type answers 415 before any body read. A replacement
 * service owns its own media-type handling. Cookie-authenticated routes still
 * need `csrfMiddleware` or `csrfFormMiddleware`; pair opted-in forms with the latter.
 *
 * @param schema - Validation schema (Zod schema by convention)
 * @param options - `forms: true` also validates urlencoded and multipart bodies
 * @returns A method decorator
 * @since 0.1.0
 */
export function ValidateBody(
  schema: unknown,
  options?: ValidationMiddlewareOptions,
): SetuMethodDecorator {
  requireSchema('ValidateBody', schema);
  checks.object('options', options);
  const forms = checks.boolean('forms', options?.forms) === true;
  return methodDecorator((store, target, handler) => {
    store.mutateMethod(target, handler, (meta) => {
      if (meta.schema === undefined) {
        meta.schema = {};
      }
      meta.schema.body = schema;
      if (forms) {
        meta.schema.bodyForms = true;
      }
    });
  });
}

/**
 * Attaches a query parameter schema to the decorated route handler.
 *
 * The schema is enforced (invalid queries answered with `400`) when a
 * `CAPABILITIES.VALIDATION` provider is registered and `enforceSchemas` is not
 * `false`; otherwise it remains description-only. See the module documentation.
 *
 * @param schema - Validation schema (Zod schema by convention)
 * @returns A method decorator
 * @since 0.1.0
 */
export function ValidateQuery(schema: unknown): SetuMethodDecorator {
  requireSchema('ValidateQuery', schema);
  return methodDecorator((store, target, handler) => {
    store.mutateMethod(target, handler, (meta) => {
      if (meta.schema === undefined) {
        meta.schema = {};
      }
      meta.schema.query = schema;
    });
  });
}

/**
 * Attaches a path parameter schema to the decorated route handler.
 *
 * The schema is enforced (invalid path parameters answered with `400`) when a
 * `CAPABILITIES.VALIDATION` provider is registered and `enforceSchemas` is not
 * `false`; otherwise it remains description-only. See the module documentation.
 *
 * @param schema - Validation schema (Zod schema by convention)
 * @returns A method decorator
 * @since 0.1.0
 */
export function ValidateParams(schema: unknown): SetuMethodDecorator {
  requireSchema('ValidateParams', schema);
  return methodDecorator((store, target, handler) => {
    store.mutateMethod(target, handler, (meta) => {
      if (meta.schema === undefined) {
        meta.schema = {};
      }
      meta.schema.params = schema;
    });
  });
}
