/**
 * Error masking — expose internal errors safely.
 *
 * @module
 */

import type { GraphqlFormattedError } from '@setu-ts/common';
import { observeCallback } from '@setu-ts/common/checks';
import type { GraphqlLogger } from '../interfaces/options.ts';
import type { CallbackAnswers } from '@setu-ts/common/checks';
import { httpStatusHintOf, maskUrlUserinfo } from '@setu-ts/common';
import type { HttpStatusHint } from '@setu-ts/common';

/**
 * The GraphQL `extensions.code` for each caller-error status a resolver can
 * throw. The names follow Apollo's conventions for `400`, `401`, `403` and
 * `422`; `404`, `409` and `429` get their own names rather than the generic
 * `INTERNAL_SERVER_ERROR`. Any other `4xx` maps to {@linkcode DEFAULT_CALLER_ERROR_CODE}.
 *
 * Internal: not exported from `src/index.ts`. The tests iterate it as data.
 */
export const CALLER_ERROR_CODES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'BAD_USER_INPUT',
  429: 'TOO_MANY_REQUESTS',
};

/** The code for a `4xx` status with no row in {@linkcode CALLER_ERROR_CODES}. */
export const DEFAULT_CALLER_ERROR_CODE = 'BAD_REQUEST';

/**
 * The `extensions.code` given to a value the schema refused — a request error
 * graphql reports with no `path` and no code of its own. Coded once here, so
 * HTTP, SSE and the WebSocket transport answer with the same code.
 */
export const SCHEMA_REFUSAL_ERROR_CODE = 'BAD_USER_INPUT';

/** The client message when a scalar's own text cannot be shown verbatim. */
export const INVALID_VALUE_MESSAGE = 'Invalid value';

/** How deep an `originalError` chain the scalar-text walk follows. */
const MAX_ORIGINAL_ERROR_DEPTH = 8;

const SPACE_CHAR = 32;
const SEMICOLON_CHAR = 59;

/**
 * Whether a value is a graphql error — by its `[object GraphQLError]` tag, so
 * a second copy of graphql still counts.
 */
function isGraphqlError(value: unknown): boolean {
  return Object.prototype.toString.call(value) === '[object GraphQLError]';
}

/**
 * The value at the bottom of an `originalError` chain that a custom scalar's
 * `parseValue`/`parseLiteral` threw, an `Error` or anything else. Every link
 * above it is a graphql error; a chain that ends on another graphql error (a
 * schema type's own refusal, for instance) has no such value.
 *
 * @param error - A reported error
 * @returns The innermost value that is not a graphql error, or `undefined`
 */
function innermostThrownOf(error: unknown): object | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < MAX_ORIGINAL_ERROR_DEPTH; depth++) {
    const next = (current as { originalError?: unknown } | null | undefined)?.originalError;
    if (next === null || next === undefined) return undefined;
    // A cycle is not a scalar refusal; stop rather than walk it.
    if (seen.has(next)) return undefined;
    seen.add(next);
    if (!isGraphqlError(next)) {
      return Object(next) as object;
    }
    current = next;
  }
  return undefined;
}

/** The texts graphql gives its own argument refusals; an application's text does not pass. */
const ARGUMENT_REFUSAL =
  /^Argument "[^"]+" (?:of required type "[^"]+" was (?:not provided|provided the variable "\$[^"]+" which was not provided a runtime value)|of non-null type "[^"]+" must not be null|has invalid value [\s\S]+)\.$/;

/**
 * Whether an error is graphql's own refusal of an argument while the query
 * runs. graphql wraps it in an error that has the field's `path`. The wrapped
 * error must be graphql's too and point into the query, so an application
 * error with the same message does not count.
 *
 * @param error - The reported error
 * @returns True only for graphql's own argument refusal
 */
function isArgumentRefusal(error: unknown): boolean {
  if (!isGraphqlError(error)) return false;
  const { message, extensions, originalError } = error as {
    message?: unknown;
    extensions?: { code?: unknown };
    originalError?: { nodes?: unknown; extensions?: { code?: unknown } };
  };
  return (
    typeof message === 'string' &&
    ARGUMENT_REFUSAL.test(message) &&
    isGraphqlError(originalError) &&
    Array.isArray(originalError?.nodes) &&
    originalError.nodes.length > 0 &&
    extensions?.code === undefined &&
    originalError.extensions?.code === undefined
  );
}

/**
 * Removes the blank — and the `;` graphql puts before it — that joins a
 * scalar's own text to the end of graphql's message.
 */
function withoutTrailingSeparator(head: string): string {
  let end = head.length;
  while (end > 0 && head.charCodeAt(end - 1) === SPACE_CHAR) end--;
  if (end > 0 && head.charCodeAt(end - 1) === SEMICOLON_CHAR) end--;
  return head.slice(0, end);
}

/**
 * The message a schema-refused value shows the client.
 *
 * graphql appends the text a custom scalar threw (`app text`) to the end of
 * its own message. That text is application detail the schema refused, so
 * under masking it is removed — by an exact `endsWith`; when the message does
 * not end with it, the fixed `Invalid value` is answered instead. An error
 * with a `path` is a field error and keeps its message, unless it is graphql's
 * own refusal of an argument. A chain with no application value at its bottom (the schema
 * refused on its own, or the scalar threw a `GraphQLError`) keeps its message
 * too. With masking off everything stays whole.
 *
 * @param error - The reported error
 * @param maskInternalErrors - Whether masking is on
 * @returns The client-facing message
 */
export function schemaRefusalMessageOf(error: unknown, maskInternalErrors: boolean): string {
  const err = error as {
    message?: unknown;
    path?: ReadonlyArray<string | number> | undefined;
  };
  const message = typeof err.message === 'string' ? err.message : '';
  if (!maskInternalErrors) return message;
  if (err.path !== undefined && !isArgumentRefusal(error)) return message;
  const thrown = innermostThrownOf(error);
  if (thrown === undefined) return message;
  const text = (thrown as { message?: unknown }).message;
  if (typeof text !== 'string' || !message.endsWith(text)) return INVALID_VALUE_MESSAGE;
  const head = withoutTrailingSeparator(message.slice(0, message.length - text.length));
  return head.length > 0 ? head : INVALID_VALUE_MESSAGE;
}

/**
 * The status hint on an error itself, or else on what it wraps: graphql-js
 * reuses a thrown GraphQLError that already has a `path` as the located error,
 * so its brand sits on the error, not on `originalError`.
 *
 * @param error - Any thrown or reported value
 * @returns The hint, or `undefined`
 */
export function statusHintOf(error: unknown): HttpStatusHint | undefined {
  const own = httpStatusHintOf(error);
  if (own !== undefined) return own;
  // `originalError` is read off whatever was thrown — a getter or a revoked
  // Proxy can throw. A value that cannot be read carries no hint, as
  // `httpStatusHintOf` treats an unreadable brand.
  try {
    const err = (error ?? {}) as { originalError?: unknown };
    return httpStatusHintOf(err.originalError);
  } catch {
    return undefined;
  }
}

/**
 * The client-facing form of a caller error, or `undefined` for anything else.
 *
 * A caller error carries a `4xx` status hint (a 4xx `HttpError` from
 * `@setu-ts/exceptions` does), read once from the error itself or else from
 * what it wraps. Only the hint's caller-safe `detail` is shown, with the
 * error's own string `extensions.code` when it has one, else the code for the
 * status. One rule for {@linkcode maskErrors} and for a throw the WebSocket
 * transport catches outside a result.
 *
 * The hint is read ONCE, by the caller, and passed in (`undefined` included):
 * the formatter never reads it again, so a stateful brand cannot answer twice.
 *
 * Internal: not exported from `src/index.ts`.
 *
 * @param error - Any thrown or reported value
 * @param statusHint - The hint already read from `error` with {@linkcode statusHintOf}
 * @returns The message and code to show, or `undefined` when it is not a caller error
 */
export function callerErrorOf(
  error: unknown,
  statusHint: HttpStatusHint | undefined,
): { message: string; extensions: { code: string } } | undefined {
  if (statusHint === undefined || statusHint.status > 499) return undefined;
  // `extensions` is read off whatever was thrown, which may be a Proxy or carry
  // a throwing getter: an unreadable code counts as absent.
  let explicitCode: unknown;
  try {
    explicitCode = (error as { extensions?: Record<string, unknown> } | null)?.extensions?.code;
  } catch {
    explicitCode = undefined;
  }
  return {
    message: maskUrlUserinfo(statusHint.detail),
    extensions: {
      code:
        typeof explicitCode === 'string'
          ? explicitCode
          : (CALLER_ERROR_CODES[statusHint.status] ?? DEFAULT_CALLER_ERROR_CODE),
    },
  };
}

/**
 * The value an operator log receives for a masked error: the error itself when
 * it is an `Error` (graphql's located errors are), else the `Error` it wraps.
 *
 * A wrapper that is not an `Error` — the one `toInternalError` builds for a
 * subscription source that failed — carries a `toJSON` that re-emits its raw
 * message, which would undo a logger's redaction, and serializes to
 * `[object Object]` where a logger expects an `Error`.
 *
 * @param err - The error being masked
 * @returns The value to log
 */
function loggableError(err: unknown): unknown {
  try {
    if (err instanceof Error) return err;
    const original = (err as { originalError?: unknown } | null)?.originalError;
    if (original instanceof Error) return original;
    // A logger serializes and redacts an `Error` or a plain object; anything
    // else (a class instance, an object from another prototype chain) would be
    // written raw, URL credentials included. Log its message as an `Error`.
    const prototype: unknown = Object.getPrototypeOf(err);
    if (
      err !== null &&
      typeof err === 'object' &&
      prototype !== Object.prototype &&
      prototype !== null
    ) {
      const message = (err as { message?: unknown }).message;
      return new Error(typeof message === 'string' ? message : 'Unreadable thrown value');
    }
    return err;
  } catch {
    // Even `instanceof` throws on a revoked Proxy: log a fixed marker rather
    // than a value the logger cannot read either.
    return new Error('Unreadable thrown value');
  }
}

/**
 * Check if an error is exposable to clients.
 *
 * An error is exposable if:
 * - It has no originalError and is either a `GraphQLError` (tagged
 *   `[object GraphQLError]`: graphql's own, or an application's that already
 *   carries a `path` array, which graphql reports as is) or one of the plugin's
 *   refusal objects (a plain object literal) — unless its message is the engine's stack overflow
 *   (`Maximum call stack size exceeded`), which describes the server. Any other
 *   value without an originalError (an application `Error` carrying a `path`,
 *   an engine `TypeError`, a class instance) is masked.
 * - It is graphql's own argument refusal, wrapped with a `path`: see
 *   {@linkcode isArgumentRefusal} for the conditions that expose it.
 * - It has a code in extensions (explicitly coded error)
 *
 * A value any of whose reads throws (a getter, a revoked Proxy) is masked.
 *
 * @param error - The error to check
 * @returns True if the error can be exposed
 */
export function isExposable(error: unknown): boolean {
  // Every read below is off a value graphql or an application produced, which
  // may carry throwing getters: anything that cannot be read is masked.
  try {
    return readExposable(error);
  } catch {
    return false;
  }
}

/** The exposure rule itself; {@linkcode isExposable} masks it if it throws. */
function readExposable(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const err = error as {
    originalError?: Error;
    extensions?: Record<string, unknown>;
    message?: string;
    path?: ReadonlyArray<string | number>;
  };

  // GraphQL validation/execution errors have a message but no originalError
  // These are request errors that should be exposed to the client. Only
  // graphql's own errors (by tag, so a second copy of graphql still counts) and
  // the plugin's own refusal objects (plain object literals) qualify: any other
  // value — an application `Error` graphql passed through because it carries an
  // array `path`, a revoked Proxy's raw `TypeError`, a class instance, an `Error`
  // from another realm — may carry a secret, so it falls through to the
  // explicit-code rule below and is otherwise masked.
  const prototype: unknown = Object.getPrototypeOf(error);
  const graphqlTagged = isGraphqlError(error);
  const requestError = graphqlTagged || prototype === Object.prototype || prototype === null;
  if (typeof err.message === 'string' && requestError) {
    // graphql catches some engine failures itself and returns them as plain
    // errors — a stack overflow while coercing deeply nested variables, for
    // one. That message describes the server, not the request: mask it.
    if (!err.originalError) {
      return !err.message.startsWith('Maximum call stack size exceeded');
    }
    // A graphql error with no `path` is a REQUEST error even when it wraps
    // another error: that is how graphql reports a value the schema refused
    // (its `originalError` carries the schema's own refusal). A resolver
    // error always carries a `path`, so an application error keeps the
    // existing handling — masked, unless it carries a code.
    if (graphqlTagged && err.path === undefined) {
      return !err.message.startsWith('Maximum call stack size exceeded');
    }
    if (isArgumentRefusal(error)) return true;
  }

  // Has a code in extensions = explicitly coded error
  if (err.extensions && typeof err.extensions.code === 'string') {
    return true;
  }

  return false;
}

/**
 * Mask internal errors in a GraphQL result.
 *
 * @param result - The execution result
 * @param options - Masking options
 * @returns The masked result
 */
export function maskErrors(
  result: { data?: unknown | null; errors?: readonly unknown[] },
  options: {
    maskInternalErrors: boolean;
    logger?: { error(message: string, error?: unknown): void };
  },
): { data?: unknown | null; errors?: GraphqlFormattedError[] } {
  const { maskInternalErrors, logger } = options;

  if (!result.errors || result.errors.length === 0) {
    return { data: result.data };
  }

  const maskedErrors: GraphqlFormattedError[] = [];

  for (const error of result.errors) {
    const err = error as Error & {
      message: string;
      locations?: Array<{ line: number; column: number }>;
      path?: Array<string | number>;
      extensions?: Record<string, unknown>;
      originalError?: Error;
    };

    let formatted: GraphqlFormattedError;
    // Set once this error is logged, so a read that throws afterwards does not
    // log it a second time.
    let reported = false;
    // Every field is read off a value graphql or an application produced: one
    // that cannot be read (a throwing getter) is answered as an internal error
    // rather than failing the whole response.
    try {
      // A caller error a resolver threw — a 4xx status hint, which a 4xx
      // `HttpError` from `@setu-ts/exceptions` carries — is shown with a code
      // whatever `maskInternalErrors` says, as `errorHandler` shows it on REST.
      // Only the hint's caller-safe `detail` is shown — for an `HttpError` that
      // is the message it was built with, for any other branded error never its
      // own message. A 5xx hint is not a caller error and stays masked below.
      //
      // The hint is read BEFORE the exposable test: an error carrying both a
      // hint and its own `extensions.code` keeps that code, but its message is
      // still the operator diagnostic the hint exists to keep off the wire.
      //
      // The hint is read ONCE, from the error itself or else from what it wraps:
      // graphql-js reuses a thrown GraphQLError that already has a `path` as the
      // located error, so its brand sits on `err`, not on `originalError`. One
      // snapshot decides both arms, so a stateful brand cannot answer twice.
      // The hint is read first: exposure checks call into application getters,
      // and a 4xx hint decides the answer before any of them runs.
      const statusHint = statusHintOf(error);
      // `fallbackErrorHint`'s rule on that one snapshot: 4xx is a caller error.
      const callerError = callerErrorOf(error, statusHint);

      if (callerError !== undefined) {
        formatted = callerError;
        if (err.locations) {
          formatted.locations = err.locations;
        }
        if (err.path) {
          formatted.path = err.path;
        }
      } else if (maskInternalErrors && (statusHint !== undefined || !isExposable(error))) {
        // A 5xx hint is a server fault even when the error carries its own
        // `extensions.code`: its message is the diagnostic the hint marks unsafe.
        // Mask internal error
        reported = true;
        logger?.error('Internal GraphQL error', loggableError(err));
        formatted = {
          message: 'Internal server error',
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        };
        if (err.path) {
          formatted.path = err.path;
        }
      } else {
        // Expose the error. A schema-refused value (a graphql error with no
        // `path`, or graphql's own argument refusal, which carries one)
        // shows its message with the code the refusal carries — and with the
        // text a custom scalar appended to it removed, while masking is on.
        const schemaRefusal =
          isGraphqlError(error) && (err.path === undefined || isArgumentRefusal(error));
        // What a scalar threw is hidden from the client under masking, so it is
        // logged as any other masked error is.
        const hidden = maskInternalErrors && schemaRefusal && innermostThrownOf(err) !== undefined;
        if (hidden) {
          reported = true;
          logger?.error('Internal GraphQL error', loggableError(err));
        }
        const message = schemaRefusal
          ? schemaRefusalMessageOf(err, maskInternalErrors)
          : err.message;
        formatted = {
          message,
        };
        if (err.locations) {
          formatted.locations = err.locations;
        }
        if (err.path) {
          formatted.path = err.path;
        }
        if (err.extensions) {
          // graphql copies the `extensions` of a value a scalar threw. Under
          // masking only their code is shown.
          const { code } = err.extensions;
          if (!hidden) formatted.extensions = err.extensions;
          else if (typeof code === 'string') formatted.extensions = { code };
        }
        // Every refused value carries a code the client can branch on; an
        // error that already has one keeps it.
        if (schemaRefusal && formatted.extensions?.code === undefined) {
          formatted.extensions = {
            ...formatted.extensions,
            code: SCHEMA_REFUSAL_ERROR_CODE,
          };
        }
      }
    } catch {
      try {
        if (!reported) logger?.error('Internal GraphQL error', loggableError(err));
      } catch {
        // A logger that throws must not fail the response either.
      }
      formatted = {
        message: 'Internal server error',
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      };
    }

    maskedErrors.push(formatted);
  }

  const output: { data?: unknown | null; errors?: GraphqlFormattedError[] } = {
    data: result.data,
    errors: maskedErrors,
  };
  return output;
}

/**
 * Applies a formatter to masked errors in order. An error whose formatter fails
 * is answered as an internal error with its `path`, and the failure is logged.
 *
 * @since 0.15.0
 */
export async function formatMaskedErrors(
  result: ReturnType<typeof maskErrors>,
  format: (error: GraphqlFormattedError) => unknown | Promise<unknown>,
  answers: CallbackAnswers,
  logger?: GraphqlLogger,
): Promise<ReturnType<typeof maskErrors>> {
  if (result.errors === undefined) return result;
  const errors: GraphqlFormattedError[] = [];
  for (const masked of result.errors) {
    try {
      const answer = answers.sync(
        await format({
          ...masked,
          ...(masked.extensions === undefined ? {} : { extensions: { ...masked.extensions } }),
          ...(masked.path === undefined ? {} : { path: [...masked.path] }),
          ...(masked.locations === undefined
            ? {}
            : { locations: masked.locations.map((location) => ({ ...location })) }),
        }),
      );
      if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
        throw new TypeError('formatError must return an object.');
      }
      errors.push(answer as GraphqlFormattedError);
    } catch (error) {
      observeCallback(
        () => logger?.error('GraphQL error could not be formatted', error),
        () => {},
      );
      // The formatter may be what keeps a detail private, so its input is not sent.
      errors.push({
        message: 'Internal server error',
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
        ...(masked.path === undefined ? {} : { path: masked.path }),
      });
    }
  }
  return { ...result, errors };
}
