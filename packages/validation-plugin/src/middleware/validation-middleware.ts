/**
 * Validation middleware — extracts data from the HTTP request, validates it
 * against a schema, and either continues the pipeline or short-circuits with
 * a 400 validation response or a 415 media-type refusal.
 *
 * Exports both the core factory {@linkcode createValidationMiddleware} and
 * convenience helpers {@linkcode validateBody}, {@linkcode validateQuery},
 * {@linkcode validateParams}, {@linkcode validateHeaders},
 * {@linkcode validateCookies}.
 *
 * @module
 */
import type {
  IRequestContext,
  IValidationService,
  MiddlewareFunction,
  ValidationIssue,
  ValidationMiddlewareOptions,
  ValidationTarget,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  formEncodingOf,
  httpStatusHintOf,
  optionChecks,
  respondWithError,
  validatedStateKey,
  withValidationMetadata,
  writeUnshapedJson,
} from '@setu-ts/common';

import type {
  FormatValidationErrors,
  ValidationErrorFormatter,
} from '../formatters/error-formatter.ts';
import { rfc9457Formatter } from '../formatters/rfc9457-formatter.ts';
import { exposesSafeParseAsync, validateSchemaAsync } from '../services/schema-parse.ts';
import { formRecord } from './form-record.ts';
import type { ValidatedOutput, ValidatorMiddleware } from './validator-reader.ts';
import { bindValidatorReader, recordValidated, serviceMiddleware } from './validator-reader.ts';

/**
 * The formatters whose bodies are Problem Details and therefore require the
 * `application/problem+json` media type (RFC 9457 §3).
 *
 * The deprecated `rfc7807Formatter` is an alias bound to the same object, so it
 * needs no separate entry — a fact pinned by a reference-equality test.
 */
const PROBLEM_DETAILS_FORMATTERS: ReadonlySet<ValidationErrorFormatter> = new Set([
  rfc9457Formatter,
]);

/** The `application/problem+json` media type RFC 9457 §3 requires. */
const PROBLEM_JSON = 'application/problem+json';

const checks = optionChecks('validation-plugin');

/** Reads the `forms` option; both places a middleware is declared go through here. */
function readForms(options: ValidationMiddlewareOptions | undefined): boolean | undefined {
  return checks.boolean('forms', checks.object('options', options)?.forms);
}

// ---------------------------------------------------------------------------
// Target extraction
// ---------------------------------------------------------------------------

/** Private sentinel for malformed or unsupported bodies — never leaks outside this module. */
class BodyParseError extends Error {}

/** A response already written by the body media-type check. */
const BODY_REFUSED = Symbol('body-refused');

/**
 * Extract raw data from the request based on the target.
 *
 * @param ctx - The request context
 * @param target - Which request part to extract
 * @returns The extracted data
 * @throws {BodyParseError} When the body cannot be read
 */
async function extractTarget(
  ctx: IRequestContext,
  target: ValidationTarget,
  forms: boolean,
): Promise<unknown> {
  switch (target) {
    case 'body': {
      const contentType = ctx.request.headers.get('content-type');
      const mediaType = contentType?.split(';', 1)[0]?.trim();
      if (
        forms &&
        /^\s*(?:multipart\/|application\/x-www-form-urlencoded)/i.test(contentType ?? '') &&
        formEncodingOf(contentType) !== undefined
      ) {
        try {
          const form = await ctx.request.formData?.();
          if (form === undefined) throw new BodyParseError('Unsupported form body');
          return formRecord(form);
        } catch (error) {
          const hint = httpStatusHintOf(error);
          if (hint !== undefined && hint.status !== 400) throw error;
          throw new BodyParseError('Unsupported form body');
        }
      }
      if (!/^application\/(?:json|[^\s/;]+\+json)$/i.test(mediaType ?? '')) {
        respondWithError(ctx, {
          status: 415,
          title: 'Unsupported Media Type',
          detail: forms
            ? 'Expected a JSON or form request body.'
            : 'Expected a JSON request body (application/json).',
        });
        return BODY_REFUSED;
      }
      try {
        return await ctx.request.json();
      } catch (error) {
        const hint = httpStatusHintOf(error);
        if (hint !== undefined && hint.status !== 400) throw error;
        throw new BodyParseError('Invalid JSON in request body');
      }
    }

    case 'query':
      return ctx.query;

    case 'params':
      return ctx.params;

    case 'headers': {
      const record: Record<string, string> = {};
      for (const [key, value] of ctx.request.headers.entries()) {
        record[key] = value;
      }
      return record;
    }

    case 'cookies': {
      const cookieHeader = ctx.request.headers.get('cookie');
      if (!cookieHeader) {
        return {};
      }
      const record: Record<string, string> = {};
      for (const pair of cookieHeader.split(';')) {
        const trimmed = pair.trim();
        if (!trimmed) {
          continue;
        }
        const eqIndex = trimmed.indexOf('=');
        const rawValue = eqIndex === -1 ? '' : trimmed.slice(eqIndex + 1);
        let value = rawValue;
        try {
          value = decodeURIComponent(rawValue);
        } catch {
          /* keep raw when malformed */
        }
        record[eqIndex === -1 ? trimmed : trimmed.slice(0, eqIndex)] = value;
      }
      return record;
    }

    default:
      throw new TypeError(`Unknown validation target: "${target}"`);
  }
}

// ---------------------------------------------------------------------------
// Core factory
// ---------------------------------------------------------------------------

/**
 * Create a validation middleware function.
 *
 * The middleware extracts data from the specified request target, validates it
 * via the provided validation service, and either stores the validated value
 * in `ctx.state` and continues the pipeline, or short-circuits with a 400
 * response containing the formatted validation errors.
 *
 * The service is used through `validateAsync` when it has one. A service
 * without `validateAsync` is called through `validate` only for a schema that
 * does not expose `safeParseAsync`; a schema that does (every Zod schema) is
 * parsed asynchronously by the middleware itself, because a synchronous parse
 * starts asynchronous rules and leaves their promises unobserved. Such a
 * service's own `validate` logic (a strictness policy, sanitizing, messages)
 * therefore does not run for Zod schemas; give it `validateAsync` to keep it.
 *
 * @param schema - The schema (must expose `safeParse` or `safeParseAsync`)
 * @param target - Which request part to validate (`'body'`, `'query'`, etc.)
 * @param service - The validation service to use
 * @param formatter - Error formatter (resolved once at registration time)
 * @param options - Per-validator options; `forms: true` also validates
 *   urlencoded and multipart bodies (body target only, off by default)
 * @returns A middleware function
 */
export function createValidationMiddleware<S>(
  schema: S,
  target: ValidationTarget,
  service: IValidationService,
  formatter: ValidationErrorFormatter,
  options?: ValidationMiddlewareOptions,
): ValidatorMiddleware<ValidatedOutput<S>> {
  return buildValidationMiddleware(schema, target, service, formatter, {}, options);
}

/** Internal builder shared by the service, direct factory and helper. */
export function buildValidationMiddleware<S>(
  schema: S,
  target: ValidationTarget,
  service: IValidationService,
  formatter: ValidationErrorFormatter,
  token: object = {},
  options?: ValidationMiddlewareOptions,
): ValidatorMiddleware<ValidatedOutput<S>> {
  // A `forms` that is not a boolean is refused here, where the middleware is
  // built, before any request reaches it.
  const forms = target === 'body' && readForms(options) === true;
  // Resolved once at registration time: a Problem Details body must be served
  // as `application/problem+json` (RFC 9457 §3), not the `application/json`
  // that `response.json()` sets. Keyed off the RESOLVED formatter rather than
  // the format string, so passing a reference (`errorFormat: rfc9457Formatter`)
  // agrees with passing the alias (`errorFormat: 'rfc9457'`). The deprecated
  // `rfc7807Formatter` is the same object, so it is covered by this membership
  // test without a second entry.
  const isProblemJson = PROBLEM_DETAILS_FORMATTERS.has(formatter);

  // Branded so `@setu-ts/openapi-plugin` can DESCRIBE what this route
  // validates without importing this package (AI_GUIDELINES §2.2). The brand
  // is a description only — removing it changes no runtime behaviour here.
  //
  // Both entry points brand: this one covers `IValidationService.middleware()`,
  // and `bindHelper` below covers the five `validateXxx` helpers. Branding only
  // one would leave the same capability reachable two ways with two behaviours,
  // because a helper resolves the service at REQUEST time inside its own
  // closure — so the closure a route actually carries is the helper's, not this
  // one.
  return bindValidatorReader(
    withValidationMetadata(
      async (ctx, next) => {
        let rawData: unknown;
        try {
          rawData = await extractTarget(ctx, target, forms);
        } catch (e) {
          if (e instanceof BodyParseError) {
            const issues: readonly ValidationIssue[] = [{ path: '', message: e.message }];
            respond(ctx, await formatter(issues, ctx), isProblemJson);
            return;
          }
          throw e;
        }

        if (rawData === BODY_REFUSED) return;

        // A service without `validateAsync` keeps its synchronous `validate`, except
        // for a schema that exposes `safeParseAsync`: parsing that one
        // synchronously starts its asynchronous rules and leaves their promises
        // unobserved, so a rule that later rejects would end the process.
        const result =
          service.validateAsync !== undefined
            ? await service.validateAsync(schema, rawData)
            : exposesSafeParseAsync(schema)
              ? await validateSchemaAsync(schema, rawData)
              : service.validate(schema, rawData);

        if (result.success) {
          ctx.state.set(validatedStateKey(target), result.value);
          recordValidated(ctx, target, token, result.value);
          await next();
          return;
        }

        respond(ctx, await formatter(result.error, ctx), isProblemJson);
        return;
      },
      { target, schema, ...(forms ? { forms: true as const } : {}) },
    ),
    target,
    token,
  );
}

/**
 * Sends a `400` carrying the formatted body, with the media type the format
 * requires.
 *
 * Problem Details bodies go out as `application/problem+json` via
 * `send(bytes)` with their own content type. Every format writes through common's shared
 * `writeUnshapedJson`/unshaped path: a declared `400` response schema never
 * strips — or turns into a 500 — the validation body itself.
 *
 * Headers set for a body this answer replaces, such as `etag`, are removed
 * first.
 *
 * Returns nothing: the response is terminal, and the executor stops downstream
 * stages once the response has ended.
 *
 * @param ctx - The request context
 * @param body - The formatted error body
 * @param isProblemJson - Whether the body is RFC 9457 Problem Details
 */
function respond(ctx: IRequestContext, body: FormatValidationErrors, isProblemJson: boolean): void {
  // The headers of a body this answer replaces go with it, as in `respondWithError`.
  (ctx.response as { dropBodyHeaders?: () => void }).dropBodyHeaders?.();
  if (!isProblemJson) {
    writeUnshapedJson(ctx.response, 400, body);
    return;
  }
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  ctx.response.status(400).header('content-type', PROBLEM_JSON).send(bytes);
}

// ---------------------------------------------------------------------------
// Convenience helpers
// ---------------------------------------------------------------------------

/**
 * Validate the request body against a schema.
 *
 * Delegates to the configured {@linkcode IValidationService} so the error
 * format matches the plugin registration (e.g. `'rfc9457'`).
 *
 * The first-party service requires a JSON media type (`application/json` or
 * `application/*+json`), or a form media type when `options.forms` is `true`.
 * Unsupported or absent types answer 415 before the body is read. A replacement
 * service owns its own media-type handling. Cookie-authenticated routes still
 * need `csrfMiddleware` or `csrfFormMiddleware`, including opted-in form routes.
 *
 * @param schema - The schema (must expose `safeParse` or `safeParseAsync`)
 * @param options - `forms: true` also validates urlencoded and multipart bodies
 * @returns A middleware function
 * @throws {TypeError} When `options.forms` is not a boolean
 */
export function validateBody<S>(
  schema: S,
  options?: ValidationMiddlewareOptions,
): ValidatorMiddleware<ValidatedOutput<S>> {
  return bindHelper('body', schema, options);
}

/**
 * Validate query parameters against a schema.
 *
 * Delegates to the configured {@linkcode IValidationService} so the error
 * format matches the plugin registration.
 *
 * @param schema - The schema (must expose `safeParse` or `safeParseAsync`)
 * @returns A middleware function
 */
export function validateQuery<S>(schema: S): ValidatorMiddleware<ValidatedOutput<S>> {
  return bindHelper('query', schema);
}

/**
 * Validate path parameters against a schema.
 *
 * Delegates to the configured {@linkcode IValidationService} so the error
 * format matches the plugin registration.
 *
 * @param schema - The schema (must expose `safeParse` or `safeParseAsync`)
 * @returns A middleware function
 */
export function validateParams<S>(schema: S): ValidatorMiddleware<ValidatedOutput<S>> {
  return bindHelper('params', schema);
}

/**
 * Validate request headers against a schema.
 *
 * Delegates to the configured {@linkcode IValidationService} so the error
 * format matches the plugin registration.
 *
 * @param schema - The schema (must expose `safeParse` or `safeParseAsync`)
 * @returns A middleware function
 */
export function validateHeaders<S>(schema: S): ValidatorMiddleware<ValidatedOutput<S>> {
  return bindHelper('headers', schema);
}

/**
 * Validate cookies against a schema.
 *
 * Delegates to the configured {@linkcode IValidationService} so the error
 * format matches the plugin registration.
 *
 * @param schema - The schema (must expose `safeParse` or `safeParseAsync`)
 * @returns A middleware function
 */
export function validateCookies<S>(schema: S): ValidatorMiddleware<ValidatedOutput<S>> {
  return bindHelper('cookies', schema);
}

// ---------------------------------------------------------------------------
// Internal: helper binder
// ---------------------------------------------------------------------------

/**
 * Shared implementation for the convenience helpers. Each helper delegates to
 * the service's own {@linkcode IValidationService.middleware} so the error
 * formatter is the one the plugin registered with (not a fallback).
 *
 * @param target - The validation target
 * @param schema - The schema to validate against
 * @param options - Per-validator options, forwarded to the service
 * @returns A middleware function
 */
function bindHelper<S>(
  target: ValidationTarget,
  schema: S,
  options?: ValidationMiddlewareOptions,
): ValidatorMiddleware<ValidatedOutput<S>> {
  // Refused where the helper is declared. The middleware itself is built on
  // the first request, from the same service, and checks the option again.
  readForms(options);
  const token = {};
  const cache = new WeakMap<
    IValidationService,
    { method: IValidationService['middleware']; built: MiddlewareFunction }
  >();
  // Branded here as well as in `createValidationMiddleware`: this closure is
  // the one a route's `middleware` array holds, and the inner middleware it
  // delegates to is cached per resolved service and middleware method.
  return bindValidatorReader(
    withValidationMetadata(
      async (ctx, next) => {
        const service = ctx.services.get<IValidationService>(CAPABILITIES.VALIDATION);
        let entry = cache.get(service);
        if (entry === undefined || entry.method !== service.middleware) {
          entry = {
            method: service.middleware,
            built: serviceMiddleware(service, schema, target, token, options),
          };
          cache.set(service, entry);
        }
        await entry.built(ctx, next);
      },
      {
        target,
        schema,
        ...(target === 'body' && options?.forms === true ? { forms: true as const } : {}),
      },
    ),
    target,
    token,
  );
}
