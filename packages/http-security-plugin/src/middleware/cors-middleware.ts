/**
 * CORS middleware factory.
 *
 * Handles origin matching, preflight short-circuit (204), credentials
 * reflection, and Vary header management.
 *
 * @module
 */
import type {
  CallbackAnswers,
  HandlerResult,
  IRequestContext,
  MiddlewareFunction,
} from '@setu-ts/common';
import { appendVary, CAPABILITIES, callbackAnswers, guardLogger } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import type { CorsOrigin } from './option-values.ts';
import { readCorsOptions } from './option-values.ts';

/**
 * Origin matcher function for dynamic CORS decisions.
 *
 * `true` reflects the request origin and a non-empty text is the origin to
 * allow; `false`, an absent answer or another kind of value denies the
 * cross-origin request. The matcher is called on the options object it
 * belongs to, so a method may use `this`.
 */
export type CorsOriginMatcher = (
  origin: string,
  ctx: IRequestContext,
) => string | boolean | Promise<string | boolean>;

/** Options for CORS middleware. */
export interface CorsOptions {
  /** Enable/disable CORS. Defaults to `true` when present. */
  readonly enabled?: boolean;
  /**
   * Origin configuration:
   * - `true` — reflect the request Origin header
   * - `false` — deny all cross-origin
   * - `string` — single allowed origin, without `*` or `,`
   * - `readonly string[]` — allowlist of origins, each without `*` or `,`
   * - `CorsOriginMatcher` — dynamic matcher
   * Write each origin as a browser sends it: a web origin in lower case,
   * without a default port, path or final slash. An app or extension origin
   * keeps the letter case the browser sends.
   * Default: empty allowlist (deny all cross-origin).
   */
  readonly origin?: boolean | string | readonly string[] | CorsOriginMatcher;
  /** When `true`, emit `Access-Control-Allow-Credentials: true`. */
  readonly credentials?: boolean;
  /** Allowed methods for preflight `Allow-Methods` header. */
  readonly methods?: readonly string[];
  /**
   * Allowed request headers for the preflight `Access-Control-Allow-Headers`
   * response.
   *
   * OMITTED (the default): an allowed origin's preflight ECHOES the request's
   * `Access-Control-Request-Headers`, and the response carries
   * `Vary: Access-Control-Request-Headers`.
   *
   * The previous default was an empty list, which advertised no headers at
   * all while `methods` defaulted to every standard verb — so the preflight
   * offered `POST`/`PUT`/`PATCH`/`DELETE` and then refused `content-type`, the
   * one header a JSON body needs. Every browser blocked every JSON request.
   *
   * Echoing does not widen the security boundary: the ORIGIN allowlist is what
   * decides, and it is unchanged — a caller that reaches this branch has
   * already been admitted, and the header it is asking for is one it is
   * already sending. Configure a list to deny everything outside it.
   */
  readonly allowedHeaders?: readonly string[];
  /** Exposed response headers for `Access-Control-Expose-Headers`. */
  readonly exposedHeaders?: readonly string[];
  /** Max age (seconds) for preflight cache: a whole number of at least 0, or -1 to switch the cache off. */
  readonly maxAge?: number;
}

/**
 * CORS middleware factory.
 *
 * @param options - CORS configuration
 * @returns A middleware function implementing CORS
 * @throws {TypeError} When an option is not of its documented form, including
 *   an `origin` text or list entry that is not an origin as a browser sends it
 * @throws {RangeError} When `maxAge` is not a whole number of at least -1
 */
export function corsMiddleware(options: CorsOptions = {}): MiddlewareFunction {
  const settings = readCorsOptions(options);

  if (!settings.enabled) {
    return (_ctx, next) => next();
  }

  const { origin, credentials, methods, allowedHeaders, exposedHeaders, maxAge } = settings;

  // The logger is read from the first request's registry and kept, so the
  // matcher's warning line is written once per middleware.
  let logger: ILogger | undefined;
  let loggerRead = false;
  const answers: CallbackAnswers = callbackAnswers(
    'http-security-plugin',
    'cors.origin',
    () => logger,
  );

  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void | HandlerResult> => {
    const requestOrigin = ctx.request.headers.get('Origin');

    // The response depends on the Origin header in every case: a request without one gets no CORS
    // headers, and neither does a DENIED origin. Without `Vary` a shared cache can serve either of
    // those answers to an allowed origin, or an allowed origin's to a denied one.
    appendVary(ctx.response, 'Origin');

    const proceed = async (): Promise<void> => {
      try {
        await next();
      } finally {
        appendVary(ctx.response, 'Origin');
      }
    };

    // No Origin header — not a CORS request, pass through
    if (!requestOrigin) {
      await proceed();
      return;
    }

    // Determine if the origin is allowed
    if (typeof origin === 'function' && !loggerRead) {
      loggerRead = true;
      logger = ctx.services.has(CAPABILITIES.LOGGER)
        ? guardLogger(ctx.services.get(CAPABILITIES.LOGGER))
        : undefined;
    }
    const allowedOrigin = await resolveOrigin(origin, options, requestOrigin, ctx, answers);
    if (!allowedOrigin) {
      // Disallowed origin
      // Check if this is a preflight request
      if (
        ctx.request.method === 'OPTIONS' &&
        ctx.request.headers.get('Access-Control-Request-Method')
      ) {
        // Preflight with disallowed origin — 204 with no CORS headers, short-circuit
        return ctx.response.status(204).send();
      }
      // Non-preflight with disallowed origin — call next() with no CORS headers
      // (the browser enforces the block)
      await proceed();
      return;
    }

    // This is a preflight request — short-circuit with 204
    if (
      ctx.request.method === 'OPTIONS' &&
      ctx.request.headers.get('Access-Control-Request-Method')
    ) {
      ctx.response.status(204);
      ctx.response.header('Access-Control-Allow-Origin', allowedOrigin);

      if (credentials) {
        ctx.response.header('Access-Control-Allow-Credentials', 'true');
      }
      ctx.response.header('Access-Control-Allow-Methods', methods.join(', '));

      // `undefined` and `[]` are DIFFERENT here: omitting the option opts into
      // echoing, while an explicit empty list keeps the strict deny-everything
      // behaviour a caller asked for.
      if (allowedHeaders !== undefined) {
        if (allowedHeaders.length > 0) {
          ctx.response.header('Access-Control-Allow-Headers', allowedHeaders.join(', '));
        }
      } else {
        const requested = ctx.request.headers.get('Access-Control-Request-Headers');
        if (requested) {
          ctx.response.header('Access-Control-Allow-Headers', requested);
        }
        // Mandatory, not decorative: the answer now depends on this request
        // header, so without it a shared cache can serve one caller's
        // preflight response to a caller asking for different headers.
        ctx.response.appendHeader('Vary', 'Access-Control-Request-Headers');
      }
      if (maxAge !== undefined) {
        ctx.response.header('Access-Control-Max-Age', String(maxAge));
      }

      return ctx.response.send();
    }

    // Non-preflight CORS request — set headers and proceed
    ctx.response.header('Access-Control-Allow-Origin', allowedOrigin);

    if (credentials) {
      ctx.response.header('Access-Control-Allow-Credentials', 'true');
    }
    if (exposedHeaders.length > 0) {
      ctx.response.header('Access-Control-Expose-Headers', exposedHeaders.join(', '));
    }

    await proceed();
  };
}

/**
 * Resolves the origin configuration against a request origin.
 *
 * @param config - The origin configuration
 * @param owner - The options object the configuration belongs to; a matcher is called on it
 * @param requestOrigin - The Origin header value from the request
 * @param ctx - The request context (for matcher functions)
 * @param answers - Reads a matcher's answer
 * @returns The allowed origin string, or `null` if not allowed
 */
async function resolveOrigin(
  config: CorsOrigin,
  owner: CorsOptions,
  requestOrigin: string,
  ctx: IRequestContext,
  answers: CallbackAnswers,
): Promise<string | null> {
  if (config === true) {
    // Reflect the request origin
    return requestOrigin;
  }
  if (config === false) {
    // Deny all
    return null;
  }
  if (typeof config === 'string') {
    // Single origin
    return config === requestOrigin ? config : null;
  }
  if (typeof config === 'function') {
    // Dynamic matcher function, awaited and called on its options object
    const result: unknown = await config.call(owner, requestOrigin, ctx);
    if (typeof result === 'string') {
      return result === '' ? null : result;
    }
    // An answer that is not a boolean is denied and logged once per middleware.
    return answers.yesNo(result, false, false) ? requestOrigin : null;
  }
  // Allowlist
  return config.includes(requestOrigin) ? requestOrigin : null;
}
