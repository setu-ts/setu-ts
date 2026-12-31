/**
 * Global error-handler middleware factory.
 *
 * Returns a {@linkcode MiddlewareFunction} that wraps `next()` in a try/catch,
 * so any error thrown by downstream middleware or the route handler is caught,
 * logged (when a logger is registered), formatted, and sent as a JSON error
 * response. Register it as the **outermost** middleware (lowest priority number)
 * so it wraps the entire pipeline.
 *
 * @example
 * ```typescript
 * import { errorHandler } from '@setu-ts/exceptions';
 *
 * app.middleware.add(errorHandler({
 *   format: 'rfc9457',
 *   includeStackTrace: config.get('NODE_ENV') === 'development',
 *   logErrors: true,
 * }), { priority: 0, name: 'error-handler' });
 * ```
 *
 * @module
 */
import type {
  HandlerResult,
  IErrorResponder,
  ILogger,
  IRequestContext,
  IRuntimeServices,
  MiddlewareFunction,
} from '@setu-ts/common';
import {
  brandErrorResponder,
  CAPABILITIES,
  ERROR_RESPONDER_STATE_KEY,
  httpStatusHintOf,
  maskUrlUserinfo,
  optionChecks,
  resolveResponseStatus,
  ResponseSchemaError,
  serializeError,
  guardLogger,
} from '@setu-ts/common';

import { HttpError } from '../errors/http-error.ts';
import { internalServerError, statusTitle } from '../errors/exceptions.ts';
import {
  buildErrorFromInit,
  createErrorResponder,
  thrownErrorStatus,
} from './error-responder-impl.ts';
import {
  type ErrorFormat,
  type ErrorHandlerFormatter,
  selectFormatter,
} from '../formatters/error-formatter.ts';
import { rfc9457Formatter } from '../formatters/rfc9457-formatter.ts';
import { rfc7807Formatter } from '../formatters/rfc7807-formatter.ts';
import { maskUrlUserinfoDeep, stringifyMasked } from './mask-url-userinfo-deep.ts';
import { withoutStacks } from './without-stacks.ts';

const checks = optionChecks('exceptions');

/**
 * Options for the {@linkcode errorHandler} middleware factory.
 *
 * Every member is optional, and left out means its default. A member that is
 * present must be of its documented type: `null`, and a text spelling of a
 * boolean (`'true'`), are refused when {@linkcode errorHandler} is called, by
 * a `TypeError` that names the member.
 *
 * @since 0.1.0
 */
export interface ErrorHandlerOptions {
  /**
   * The error body format: `'default'`, `'rfc9457'`, the deprecated
   * `'rfc7807'`, or a custom formatter function. Defaults to `'default'`.
   * Custom formatter output has URL userinfo masked in string values too.
   */
  readonly format?: ErrorFormat | ErrorHandlerFormatter;
  /**
   * When `true`, the error `stack` trace is included in the response body.
   * A boolean; defaults to `false`.
   * **Never** enable this in production — pass a config-derived boolean (e.g.
   * `config.get('NODE_ENV') === 'development'`), never read `process.env`
   * directly (AI_GUIDELINES §4.1). Defaults to `false`.
   *
   * Note the stack is the _secondary_ disclosure: the primary one is the
   * error **message**, which for a failed query carries the SQL and its bound
   * parameter values. Masking that is `maskInternalErrors`' job.
   *
   * The two compose safely, and masking wins: an error masked by
   * {@linkcode ErrorHandlerOptions.maskInternalErrors} carries **no** stack in
   * the body even when this option is `true`, because a stack begins with the
   * very message that was masked. Set `maskInternalErrors: false` to see the
   * stack of an internal error. Served text is otherwise kept as written,
   * except URL userinfo (`scheme://user:password@host`) is masked in every
   * served string, including the stack; the host stays visible.
   */
  readonly includeStackTrace?: boolean;
  /**
   * A boolean. When `true` (the default), a caught value that was **not** an
   * {@linkcode HttpError} and resolves to a status `>= 500` is masked in the
   * response: its `detail`/`message` becomes the status title
   * (`'Internal Server Error'`) and the raw message — which for a failed
   * query carries the SQL and its bound parameter values — is dropped from the
   * body. The log keeps it: `logErrors` still records the error's own message
   * and its cause chain (with only URL userinfo masked), so an operator loses
   * nothing unless `logErrors` is _also_ `false`, the configuration that
   * already logs nothing.
   *
   * A deliberately thrown `HttpError` keeps its text as written —
   * `instanceof HttpError` is the line between "the developer wrote this for
   * a caller" and "this escaped from a driver". `false` also keeps
   * internal-error text as written.
   * In either case, URL userinfo (`scheme://user:password@host`) is masked in
   * every served string, stack included; the host stays visible.
   */
  readonly maskInternalErrors?: boolean;
  /**
   * A boolean. When `true` (the default), logs once at `warn` below 500 and
   * `error` otherwise. Without a logger, only 5xx reaches runtime.reportError. A
   * `warn` line's serialized `cause` carries no `stack` at any depth; an
   * `error` line's keeps them.
   */
  readonly logErrors?: boolean;
  /**
   * A function. It lets the application write its own response for a caught
   * error. The hook receives the normalized error after status hints,
   * internal-error masking, and status resolution, so `error.statusCode` is
   * safe to serve. Return a {@linkcode HandlerResult} produced by
   * `ctx.response` to use that response; it may resolve that result
   * asynchronously, and the answer is awaited. Return or resolve to
   * `undefined` to fall through to the configured formatter unchanged.
   *
   * The hook owns its returned response's status, headers, and body; that
   * application-owned result is not masked. It is
   * called for errors caught by this middleware, and for an address without a
   * route when {@linkcode ErrorHandlerOptions.respondToUnmatched} is `true`;
   * not for another refusal a middleware writes itself.
   */
  readonly respond?: (
    error: HttpError,
    ctx: IRequestContext,
  ) => HandlerResult | undefined | Promise<HandlerResult | undefined>;
  /**
   * A boolean. When `true`, `respond` also answers an address no route
   * matches, with a `404` error, so an application can show its own page
   * there. A plain `404` that global middleware answers through the configured
   * format counts as such, as routes are matched after it. A page that a
   * middleware writes after `next()` stays. Nothing is logged for it. Defaults
   * to `false`: the configured format answers. Needs `respond`.
   *
   * @since 0.15.0
   */
  readonly respondToUnmatched?: boolean;
}

/** The `application/problem+json` content type for Problem Details responses. */
const PROBLEM_JSON = 'application/problem+json';
/** The default JSON content type. */
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/**
 * The formatters whose bodies are Problem Details and therefore require the
 * `application/problem+json` media type (RFC 9457 §3).
 *
 * Membership is keyed on the RESOLVED formatter rather than on the format
 * string, because both formatters are exported: `format: rfc9457Formatter`
 * passes a reference and must carry the same media type as `format: 'rfc9457'`.
 * A body served as `application/json` is ignored by generic problem-details
 * clients, so a formatter missing from this set is a silent interoperability
 * defect rather than a visible failure.
 */
const PROBLEM_DETAILS_FORMATTERS: ReadonlySet<ErrorHandlerFormatter> = new Set([
  rfc9457Formatter,
  rfc7807Formatter,
]);

/** The body a response holds now, to see whether something replaced it. */
function bodyOf(target: object): unknown {
  return (target as IRequestContext).response.snapshot().body;
}

/**
 * Creates a global error-handler middleware.
 *
 * Behavior:
 * 1. Calls `next()` inside a try/catch.
 * 2. If `next()` throws an `HttpError`, its `statusCode` is used as-is.
 * 3. If `next()` throws any other `Error`, it is wrapped in a `500`
 *    `internalServerError` carrying the original as `cause`.
 * 4. When configured, lets the application write its own response. A returned
 *    or resolved `HandlerResult` short-circuits formatting; `undefined` falls
 *    through.
 * 5. When `logErrors` is on and a logger is registered, the error's own message
 *    and cause (URL userinfo masked) are logged with the status the selected
 *    response serves. Below 500 the cause is logged without any stack, at
 *    every depth; at 500 or more the stacks stay.
 * 6. Otherwise, formats the error via {@linkcode selectFormatter}, optionally
 *    enriches it with a `stack` trace, and sends it with the right status and
 *    content type. The middleware **returns a `HandlerResult`** (short-circuit)
 *    and never re-invokes `next()`.
 *
 * @param options - Error handler configuration
 * @returns A middleware function
 * @throws {TypeError} When `options` is not an object, `includeStackTrace`, `maskInternalErrors` or
 *   `logErrors` is not a boolean, `respond` is not a function, `format` is
 *   neither a built-in format name nor a function, or `respondToUnmatched` is
 *   not a boolean or is `true` without `respond`
 * @since 0.1.0
 */
export function errorHandler(options?: ErrorHandlerOptions): MiddlewareFunction {
  options = checks.object('options', options);
  // `selectFormatter` refuses a format that is neither a built-in name nor a
  // function, `null` included.
  const formatter = selectFormatter(options?.format);
  const includeStackTrace =
    checks.boolean('includeStackTrace', options?.includeStackTrace) ?? false;
  const maskInternalErrors =
    checks.boolean('maskInternalErrors', options?.maskInternalErrors) ?? true;
  const logErrors = checks.boolean('logErrors', options?.logErrors) ?? true;
  const respond = checks.func('respond', options?.respond);
  const respondToUnmatched =
    checks.boolean('respondToUnmatched', options?.respondToUnmatched) ?? false;
  if (respondToUnmatched && respond === undefined) {
    throw new TypeError(
      "exceptions: 'respondToUnmatched' needs 'respond', the function that writes the answer.",
    );
  }
  const contentType = PROBLEM_DETAILS_FORMATTERS.has(formatter) ? PROBLEM_JSON : JSON_CONTENT_TYPE;
  // The responder is built ONCE at factory time from the formatter and content
  // type already resolved above, and published per request below: one
  // `Map.set` of a pre-built object, not a re-resolution (AI_GUIDELINES §14).
  const formatted = createErrorResponder(formatter, contentType);
  // The kernel answers an address without a route through the responder, with a
  // bare 404. A 404 that says more (an unknown tenant) is another refusal.
  const unmatched = new WeakMap<object, unknown>();
  const responder: IErrorResponder = respondToUnmatched
    ? {
        ...formatted,
        respond(target, init) {
          formatted.respond(target, init);
          if (init.status === 404 && init.detail === undefined && init.problem === undefined) {
            unmatched.set(target, bodyOf(target));
          }
        },
      }
    : formatted;

  const handleError = async (
    ctx: IRequestContext,
    next: () => Promise<void>,
  ): Promise<void | HandlerResult> => {
    // Publish the responder BEFORE `next()` so every site inside the pipeline
    // — the kernel's own terminals and every short-circuiting middleware —
    // answers in this application's configured format (M70f).
    ctx.state.set(ERROR_RESPONDER_STATE_KEY, responder);
    try {
      await next();
    } catch (rawError) {
      // Normalize: HttpError passes through, anything else becomes a 500.
      const isHttpError = rawError instanceof HttpError;
      const error: HttpError = isHttpError
        ? rawError
        : internalServerError(
            rawError instanceof Error ? rawError.message : 'Internal Server Error',
            rawError instanceof Error ? rawError : undefined,
          );

      // A thrower that cannot import this package states the status its own
      // error means by branding it with an `HttpStatusHint` (M89b) — the seam
      // `@setu-ts/database-plugin` uses for its query-shape refusals, which
      // are caller errors and were answered as masked 500s. The hint carries
      // its own caller-safe `detail`, so the response is built from THAT and
      // never from the error's message, and `buildErrorFromInit` is the same
      // constructor `respondWithError` reaches: one mapping, one body shape.
      //
      // Read only for a non-`HttpError`. A deliberately thrown `HttpError`
      // already states its own status, and letting a brand override it would
      // give one error two answers.
      const hint = isHttpError ? undefined : httpStatusHintOf(rawError);

      // Mask a driver-shaped 500 for the response: the raw message becomes the
      // status title so the body carries neither the statement nor the values.
      // Only a non-HttpError with status >= 500 is replaced by its title.
      // HttpError and 4xx text stays as written, except URL userinfo is masked
      // in every served string when the finished body is serialized below.
      //
      // A hinted error is exempt, and the exemption is narrow by construction
      // rather than by trust: what it serves is the hint's own `detail`, a
      // fixed sentence the brand site wrote, never the `Error`'s message. So
      // there is no driver diagnostic in the body for masking to remove. It is
      // checked FIRST because a hinted 501 satisfies all three masking clauses
      // and would otherwise be rewritten into the exact symptom this closes.
      let responseError = error;
      if (hint !== undefined) {
        responseError = buildErrorFromInit(hint);
      } else if (maskInternalErrors && !isHttpError && error.statusCode >= 500) {
        // Preserve the log's cause chain without leaking the message. `cause`
        // is `unknown` on `Error`; only an `Error` value is a valid
        // `HttpError` cause, so narrow rather than cast.
        const cause = error.cause instanceof Error ? error.cause : undefined;
        responseError = new HttpError(
          error.statusCode,
          statusTitle(error.statusCode),
          undefined,
          cause,
        );
      }

      // An `HttpError`'s status is a whole number from 400 to 599 by
      // construction (the constructor refuses anything else), and so is the
      // status of every conforming hint — the remaining source of
      // `requested`. `resolveResponseStatus` passes every such number through
      // unchanged, so the status is clamped BEFORE the log and the body are
      // built only when a value outside those ranges somehow arrives. The
      // clamp keeps the logged status, the body's own status member and the
      // written status one number. Rebuilding rather than clamping at the
      // write also makes `responseError === error` false, which suppresses
      // the stack — correct by that check's own stated invariant, since the
      // error being SERVED is no longer the error that was LOGGED.
      const servedStatus = resolveResponseStatus(thrownErrorStatus(rawError).requested, ctx);
      if (servedStatus !== responseError.statusCode) {
        responseError = new HttpError(
          servedStatus,
          responseError.message,
          responseError.details,
          responseError.cause instanceof Error ? responseError.cause : undefined,
        );
      }

      // Headers of the replaced body go before `respond` runs, so that the hook
      // can set caching headers for the error answer itself.
      (ctx.response as { dropBodyHeaders?: () => void }).dropBodyHeaders?.();

      // The hook sees the same safe error and served status that the formatter
      // would receive. It can perform asynchronous view rendering; only
      // `undefined` means "use the framework formatter". A hook failure stays
      // an application failure, but records the original caught diagnostic
      // before it propagates to the surrounding pipeline.
      let result: HandlerResult | undefined;
      try {
        result = await respond?.(responseError, ctx);
      } catch (hookError) {
        if (logErrors) {
          logError(ctx, error, responseError.statusCode);
        }
        throw hookError;
      }
      if (result !== undefined) {
        // The application-owned result can choose a status different from the
        // normalized error (for example a 418 HTML page for a caught 500), so
        // inspect the completed writer rather than reporting the fallback.
        if (logErrors) {
          logError(ctx, error, ctx.response.snapshot().status);
        }
        return result;
      }

      // Log the error's own message and cause chain (URL userinfo masked, the
      // 500 title replacement not applied), with the status the
      // formatter below will actually serve. A hint may change a normalized
      // `500` to `501`, so logging the pre-hint status would mislead operators.
      if (logErrors) {
        logError(ctx, error, responseError.statusCode);
      }

      const body = formatter(responseError, ctx);
      // Masking wins over `includeStackTrace`. A stack's first line is
      // `<name>: <message>`, so attaching the unmasked error's stack would put
      // the SQL and its bound parameter values straight back into the body that
      // was just masked — defeating the mask through the one option documented
      // as unsafe in production. A masked error therefore carries no stack at
      // all; the error's own text is in the log, where `logErrors` already sent it.
      //
      // The condition is `responseError === error` rather than `!masked`
      // because a hinted response is the second case with the same property:
      // its body deliberately carries the brand site's sentence and not the
      // error's own text, and a stack's first line is `<name>: <message>`. So
      // the stack is attached exactly when the error being SERVED is the error
      // that was LOGGED, which is the invariant both exclusions want.
      if (includeStackTrace && responseError === error && error.stack !== undefined) {
        body.stack = error.stack;
      }

      // The body is already serialized (masked), so it is sent as bytes with
      // its own content type — RFC 9457 requires `application/problem+json`.
      const bytes = new TextEncoder().encode(stringifyMasked(body));
      const output = ctx.response.header('content-type', contentType).send(bytes);
      // A later answer that replaces this one brings its own content type.
      (ctx.response as { claimContentType?: () => void }).claimContentType?.();
      ctx.response.status(responseError.statusCode);
      return output;
    }
    if (
      respond === undefined ||
      !unmatched.has(ctx) ||
      ctx.route !== undefined ||
      ctx.response.snapshot().status !== 404 ||
      // A middleware that ran after `next()` has written its own page.
      bodyOf(ctx) !== unmatched.get(ctx)
    ) {
      return;
    }
    (ctx.response as { dropBodyHeaders?: () => void }).dropBodyHeaders?.();
    const page = await respond(new HttpError(404, statusTitle(404)), ctx);
    if (page === undefined) {
      formatted.respond(ctx, { status: 404, title: statusTitle(404) });
    }
    return page;
  };

  // Brand the middleware with the SAME responder it publishes into `ctx.state`
  // below, so the kernel can seed it into the state of the pre-pipeline sites
  // — the drain `503`, the malformed-request `400`, and the request-lifecycle
  // hooks — which run before this middleware and would otherwise always take
  // the fallback shape (M70f re-review, findings 1 & 2).
  brandErrorResponder(handleError, responder);
  return handleError;
}

/**
 * Logs once through the registered logger, or the runtime sink for 5xx when
 * no logger is registered. Handled 4xx without a logger stays silent.
 *
 * A served status below 500 logs the error's cause WITHOUT any stack — at
 * every depth of the cause chain and inside an aggregate's members — keeping
 * its name, message and classifiers: a client error repeats with every bad
 * request, and the frames cost kilobytes per line while saying nothing about
 * the caller's mistake. A served status of 500 or more keeps the stacks.
 *
 * @param ctx - The request context
 * @param error - The error to log; its message is logged with URL userinfo masked
 * @param statusCode - The status actually served, which a hint may have changed
 */
function logError(ctx: IRequestContext, error: HttpError, statusCode: number): void {
  // A driver error's message can carry a connection URL with its password
  // (`postgres://u:pw@db`). The logger's redaction masks metadata, not the
  // message, and the runtime sink has no redaction at all, so the message, the
  // stack and the cause are masked here before they reach either sink.
  const message = maskUrlUserinfo(error.message);
  // A failed response shape is a routing fact, not a body dump: the log adds
  // the route, the status and the ISSUE PATHS only — never a field value or a
  // validator message. The raw error reaches here as the built error's cause,
  // because the handler normalizes every foreign throw into an HttpError.
  const schemaFailure = responseSchemaFailureOf(error);
  if (!ctx.services.has(CAPABILITIES.LOGGER)) {
    if (statusCode >= 500 && ctx.services.has(CAPABILITIES.RUNTIME)) {
      ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME).reportError?.({
        level: 'error',
        ...maskUrlUserinfoDeep(serializeError(error)),
        ...schemaFailure,
        statusCode,
        requestId: ctx.id,
        method: ctx.request.method,
        path: ctx.request.path,
      });
    }
    return;
  }
  const logger = guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER));
  // Serialize the cause (X2-5): a raw `Error` in log metadata renders as `{}`
  // under `JSON.stringify` because `message`/`stack` are non-enumerable.
  logger[statusCode < 500 ? 'warn' : 'error'](message, {
    statusCode,
    requestId: ctx.id,
    ...(error.cause !== undefined && {
      cause: maskUrlUserinfoDeep(
        statusCode < 500 ? withoutStacks(serializeError(error.cause)) : serializeError(error.cause),
      ),
    }),
    ...schemaFailure,
  });
}

/**
 * The log-only facts of a response-schema failure: the route, the response's
 * status and the issue field paths — never the body, a value, or a validator
 * message. The field is `responseStatus`, not `status`, so it never reads as
 * a second meaning beside the log line's `statusCode`.
 *
 * @param error - The normalized error the handler built
 * @returns The fields to add, or an empty object for every other error
 */
function responseSchemaFailureOf(error: HttpError): {
  readonly route?: string;
  readonly responseStatus?: number;
  readonly issues?: readonly string[];
} {
  const source = error.cause instanceof ResponseSchemaError ? error.cause : undefined;
  if (source === undefined) return {};
  return {
    route: source.route,
    responseStatus: source.status,
    issues: source.issues.map((issue) => issue.path),
  };
}
