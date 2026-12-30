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
  IRequest,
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
import type { FieldKind } from './list-fields.ts';
import { acceptsUndefinedBody, listFieldsOf, topLevelFields } from './list-fields.ts';
import { formRecord } from './form-record.ts';
import { parseJsonPart } from '../zod/form-part.ts';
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

/** How many issues one 400 answer lists when no limit is configured. */
export const DEFAULT_MAX_ERRORS = 100;

/**
 * Checks the one-answer issue limit and returns it, defaulting to
 * {@linkcode DEFAULT_MAX_ERRORS}. The plugin and a directly built
 * {@linkcode ValidationService} both read the option through here, so the two
 * refuse the same values.
 *
 * @param maxErrors - The limit as the caller gave it
 * @returns The checked limit
 * @throws {RangeError} When `maxErrors` is not a whole number from 1
 * @since 0.15.0
 */
export function resolveMaxErrors(maxErrors: number | undefined): number {
  return checks.number('maxErrors', maxErrors, { min: 1, integer: true }) ?? DEFAULT_MAX_ERRORS;
}

/** The longest field a formatted answer reports; longer paths are cut to this. */
const MAX_FIELD_LENGTH = 1000;

/**
 * The body depth the middleware measures before answering that the body is
 * nested too deeply. A schema that overflows on a SHALLOWER body rethrows,
 * because the overflow is then the application's own rule.
 */
const MAX_BODY_DEPTH = 500;

/** The single issue a body whose nesting overflows the schema answers with. */
const NESTED_TOO_DEEP = 'The request body is nested too deeply.';

/** Reads the `forms` option; both places a middleware is declared go through here. */
function readForms(options: ValidationMiddlewareOptions | undefined): boolean | undefined {
  return checks.boolean('forms', checks.object('options', options)?.forms);
}

// ---------------------------------------------------------------------------
// What the middleware reads from the schema once, when it is built
// ---------------------------------------------------------------------------

/**
 * The schema facts a middleware instance resolves once at build time and
 * never per request.
 */
interface SchemaReading {
  /**
   * The top-level fields that take a list, read once at build time. Empty
   * for targets where the answer is unused.
   */
  readonly listFields: ReadonlyMap<string, FieldKind>;
  /**
   * Each lowercase header name that the schema also spells with capitals,
   * mapped to every schema key that matches it, read once at build time. Empty for other targets.
   */
  readonly headerSpellings: ReadonlyMap<string, readonly string[]>;
  /** Whether a request with no body validates `undefined`, decided once. */
  readonly optionalBody: boolean;
}

/** Reads the schema once for the target the middleware validates. */
function readSchema(schema: unknown, target: ValidationTarget, forms: boolean): SchemaReading {
  return {
    listFields:
      target === 'query' || (target === 'body' && forms)
        ? listFieldsOf(schema)
        : new Map<string, FieldKind>(),
    headerSpellings: target === 'headers' ? headerSpellingsOf(topLevelFields(schema)) : new Map(),
    optionalBody: target === 'body' && acceptsUndefinedBody(schema),
  };
}

/**
 * Maps the schema's field names to the header spellings to restore: every key
 * that is not all lower case lands under the lowercase header name it
 * matches, and keys that differ only in case, the lowercase one included, all
 * receive the value.
 */
function headerSpellingsOf(
  fields: ReadonlyMap<string, unknown>,
): ReadonlyMap<string, readonly string[]> {
  const spellings = new Map<string, string[]>();
  for (const name of fields.keys()) {
    const lowercase = name.toLowerCase();
    if (lowercase === name) continue;
    const known = spellings.get(lowercase);
    if (known !== undefined) known.push(name);
    else spellings.set(lowercase, fields.has(lowercase) ? [lowercase, name] : [name]);
  }
  return spellings;
}

// ---------------------------------------------------------------------------
// Target extraction
// ---------------------------------------------------------------------------

/** Private sentinel for malformed or unsupported bodies — never leaks outside this module. */
class BodyParseError extends Error {}

/** A response already written by the body media-type check. */
const BODY_REFUSED = Symbol('body-refused');

/**
 * Whether the request carries a body.
 *
 * A `transfer-encoding` header or a non-zero `content-length` says it does;
 * otherwise the body bytes decide. Read only when the schema accepts an
 * `undefined` body and no content type is declared.
 */
async function requestHasBody(request: IRequest): Promise<boolean> {
  if (request.headers.get('transfer-encoding') !== null) return true;
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && contentLength !== '0') return true;
  const bytes = await request.bytes();
  return bytes.length > 0;
}

/**
 * Builds the record a query schema validates.
 *
 * Without list fields the target is `ctx.query` itself. With them, the target
 * is a null-prototype copy of the query's own properties where a list field
 * holds ALL its values — even one — and a maybe field holds the list only
 * when the key was repeated. `ctx.query` is never written.
 */
function queryTarget(
  ctx: IRequestContext,
  listFields: ReadonlyMap<string, FieldKind>,
): Readonly<Record<string, unknown>> {
  if (listFields.size === 0) return ctx.query;
  const target: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(ctx.query)) {
    const value: unknown = ctx.query[key];
    const kind = listFields.get(key);
    if (kind === undefined) {
      target[key] = value;
      continue;
    }
    const values: readonly unknown[] = ctx.queries?.(key) ?? [value];
    target[key] = kind === 'list' || values.length > 1 ? values : value;
  }
  return target;
}

/**
 * Wraps a list field that was present once into a one-item list, so a list
 * field validates the same whether it arrived once or repeated. A maybe field
 * keeps the single value it carries when it was not repeated, and everything
 * else `formRecord` produced stays.
 */
function listAwareFormRecord(
  form: Record<string, unknown>,
  listFields: ReadonlyMap<string, FieldKind>,
): Record<string, unknown> {
  for (const [name, kind] of listFields) {
    if (kind === 'list' && Object.hasOwn(form, name) && !Array.isArray(form[name])) {
      Object.defineProperty(form, name, {
        value: [form[name]],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return form;
}

/** The depth a value reaches, measured iteratively past `MAX_BODY_DEPTH`. */
function bodyNestedTooDeeply(value: unknown): boolean {
  // Iterative on purpose: the recursive schema parse has already overflowed,
  // so a recursive walk here would overflow on the very value it measures.
  // The walk stops at the first level beyond the limit, so it never descends
  // a deep body further than that.
  let depth = 0;
  const pending: unknown[][] = [[value]];
  // Each pass consumes one level, and a level is only ever replaced by the
  // children of the level below the limit, so the loop ends.
  while (pending.length > 0) {
    const level = pending.pop()!;
    depth += 1;
    if (depth > MAX_BODY_DEPTH) return true;
    const children: unknown[] = [];
    for (const item of level) {
      // The bytes of an uploaded file nest nothing.
      if (item === null || typeof item !== 'object' || ArrayBuffer.isView(item)) continue;
      if (Array.isArray(item)) {
        for (const child of item) children.push(child);
      } else {
        for (const key of Object.keys(item)) {
          children.push((item as Record<string, unknown>)[key]);
        }
      }
    }
    if (children.length > 0) pending.push(children);
  }
  return false;
}

/** Whether a form field holds JSON nested beyond the depth limit. */
function partNestedTooDeeply(form: unknown): boolean {
  if (form === null || typeof form !== 'object') return false;
  return Object.values(form)
    .flat()
    .some((part) => {
      try {
        return bodyNestedTooDeeply(parseJsonPart(part));
      } catch {
        return false;
      }
    });
}

/**
 * Extract raw data from the request based on the target.
 *
 * @param ctx - The request context
 * @param target - Which request part to extract
 * @param forms - Whether form media types are validated (body target only)
 * @param reading - The schema facts resolved once at build time
 * @returns The extracted data
 * @throws {BodyParseError} When the body cannot be read
 */
async function extractTarget(
  ctx: IRequestContext,
  target: ValidationTarget,
  forms: boolean,
  reading: SchemaReading,
): Promise<unknown> {
  switch (target) {
    case 'body': {
      const contentType = ctx.request.headers.get('content-type');
      // A schema that accepts `undefined` validates a request with neither a
      // content type nor a body as `undefined` instead of refusing its media
      // type. A request that declares a type or carries bytes is handled as
      // before.
      if (reading.optionalBody && contentType === null && !(await requestHasBody(ctx.request))) {
        return undefined;
      }
      const mediaType = contentType?.split(';', 1)[0]?.trim();
      if (
        forms &&
        /^\s*(?:multipart\/|application\/x-www-form-urlencoded)/i.test(contentType ?? '') &&
        formEncodingOf(contentType) !== undefined
      ) {
        try {
          const form = await ctx.request.formData?.();
          if (form === undefined) throw new BodyParseError('Unsupported form body');
          return listAwareFormRecord(formRecord(form), reading.listFields);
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
      return queryTarget(ctx, reading.listFields);

    case 'params':
      return ctx.params;

    case 'headers': {
      const record: Record<string, string> = {};
      for (const [key, value] of ctx.request.headers.entries()) {
        // `Headers` entries carry lowercase names. A schema key written with
        // capitals receives its header's value under the key as written,
        // instead of the lowercase name; keys that differ only in case all
        // receive it.
        const spelled = reading.headerSpellings.get(key);
        if (spelled === undefined) {
          record[key] = value;
          continue;
        }
        for (const name of spelled) record[name] = value;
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
 * Creates a validation middleware function.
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
 * The middleware limits how many issues one 400 answer lists to
 * {@linkcode DEFAULT_MAX_ERRORS}, cuts a longer field to
 * {@linkcode MAX_FIELD_LENGTH} characters, and passes every formatter the
 * request part and the omitted count.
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
  maxErrors: number = DEFAULT_MAX_ERRORS,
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
  // The schema shape is read ONCE, when the middleware is built, never per
  // request: which fields take a list, which names the header fields use, and
  // whether an absent body validates as `undefined`.
  const reading = readSchema(schema, target, forms);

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
          rawData = await extractTarget(ctx, target, forms, reading);
        } catch (e) {
          if (e instanceof BodyParseError) {
            respond(ctx, await parseFailure(ctx, formatter, e.message, target), isProblemJson);
            return;
          }
          throw e;
        }

        if (rawData === BODY_REFUSED) return;

        // A service without `validateAsync` keeps its synchronous `validate`, except
        // for a schema that exposes `safeParseAsync`: parsing that one
        // synchronously starts its asynchronous rules and leaves their promises
        // unobserved, so a rule that later rejects would end the process.
        let result;
        try {
          result =
            service.validateAsync !== undefined
              ? await service.validateAsync(schema, rawData)
              : exposesSafeParseAsync(schema)
                ? await validateSchemaAsync(schema, rawData)
                : service.validate(schema, rawData);
        } catch (error) {
          // A schema so deep it overflows the stack is the request's fault
          // when the raw body really is deeper than the depth limit, and the
          // application's own rule otherwise, so that error is rethrown.
          if (
            target === 'body' &&
            error instanceof RangeError &&
            (bodyNestedTooDeeply(rawData) || (forms && partNestedTooDeeply(rawData)))
          ) {
            respond(
              ctx,
              await parseFailure(ctx, formatter, NESTED_TOO_DEEP, target),
              isProblemJson,
            );
            return;
          }
          throw error;
        }

        if (result.success) {
          ctx.state.set(validatedStateKey(target), result.value);
          recordValidated(ctx, target, token, result.value);
          await next();
          return;
        }

        const omitted = result.error.length > maxErrors ? result.error.length - maxErrors : 0;
        respond(
          ctx,
          await formatter(listedIssues(result.error, maxErrors), ctx, {
            location: target,
            omitted,
          }),
          isProblemJson,
        );
        return;
      },
      { target, schema, ...(forms ? { forms: true as const } : {}) },
    ),
    target,
    token,
  );
}

/**
 * Formats the one-issue body of a 400 the middleware answered before any
 * schema result existed: an unreadable body, or one nested too deeply.
 */
function parseFailure(
  ctx: IRequestContext,
  formatter: ValidationErrorFormatter,
  message: string,
  target: ValidationTarget,
): FormatValidationErrors | Promise<FormatValidationErrors> {
  const issues: readonly ValidationIssue[] = [{ path: '', message }];
  return formatter(issues, ctx, { location: target, omitted: 0 });
}

/**
 * The issues one 400 answer lists: at most `maxErrors` of them, with a field
 * longer than {@linkcode MAX_FIELD_LENGTH} characters cut to that length with
 * the last character replaced by an ellipsis. Custom formatters receive the
 * listed, cut issues like the built-in ones do.
 */
function listedIssues(
  issues: readonly ValidationIssue[],
  maxErrors: number,
): readonly ValidationIssue[] {
  const listed = issues.length > maxErrors ? issues.slice(0, maxErrors) : issues;
  return listed.map((issue) =>
    issue.path.length <= MAX_FIELD_LENGTH
      ? issue
      : {
          path: `${issue.path.slice(0, MAX_FIELD_LENGTH - 1)}…`,
          message: issue.message,
          ...(issue.code !== undefined && { code: issue.code }),
        },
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
  // A later answer that replaces this one brings its own content type.
  (ctx.response as { claimContentType?: () => void }).claimContentType?.();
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
 * Any other type, or none, answers 415, unless the schema accepts `undefined`
 * and the request has neither a type nor a body. A replacement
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
