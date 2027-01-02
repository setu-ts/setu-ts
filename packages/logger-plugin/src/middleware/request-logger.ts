/**
 * Request logging middleware — self-contained completion at info, arrival at
 * debug, with slow-request detection and thrown-error status prediction.
 *
 * @module
 */
import type {
  ILogger,
  IRequestContext,
  IRuntimeServices,
  MiddlewareFunction,
  PathPattern,
  ResponseEnd,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createPathMatcher,
  onResponseEnd,
  optionChecks,
  requestTraceFields,
  servedStatusOf,
  upgradeIntentOf,
  guardLogger,
} from '@setu-ts/common';

import { NoopLogger } from '../loggers/noop-logger.ts';

const checks = optionChecks('logger-plugin');

/**
 * Options for {@linkcode createRequestLoggerMiddleware}.
 *
 * @since 0.1.0
 */
export interface RequestLoggerOptions {
  /** Requests slower than this (ms) trigger a `warn` entry. Defaults to `5000`. */
  readonly slowRequestThreshold?: number;
  /**
   * Paths to skip logging (e.g. `['/health']`). A string is an EXACT match; a
   * `RegExp` is tested against the path.
   *
   * Default: `[]` — nothing is skipped, unchanged.
   */
  readonly excludePaths?: readonly PathPattern[];
}

/** Default slow-request threshold in milliseconds. */
const DEFAULT_SLOW_THRESHOLD = 5000;

/**
 * Creates middleware that logs completion at info and arrival at debug.
 *
 * The middleware resolves the {@linkcode ILogger} from the service registry
 * on every request, so it picks up any request-scoped child logger that a
 * preceding middleware may have registered with `override: true`.
 *
 * @example
 * ```typescript
 * app.middleware.add(createRequestLoggerMiddleware({ slowRequestThreshold: 1000 }));
 * ```
 * @param options - Configuration
 * @returns The middleware function
 * @throws {TypeError} When an option is not of its documented kind
 * @since 0.1.0
 */
export function createRequestLoggerMiddleware(options?: RequestLoggerOptions): MiddlewareFunction {
  const config = checks.object('options', options);
  const threshold =
    checks.number('slowRequestThreshold', config?.slowRequestThreshold, { min: 0 }) ??
    DEFAULT_SLOW_THRESHOLD;
  // Partitioned once at registration. All-string lists keep the `Set.has`
  // lookup this middleware performed inline before M90a.
  const isExcluded = createPathMatcher(
    checks.pathPatterns('excludePaths', config?.excludePaths) ?? [],
    'excludePaths',
  );

  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    const path = ctx.request.path;
    if (isExcluded(path)) {
      await next();
      return;
    }

    const logger = resolveLogger(ctx);
    const runtime = resolveRuntime(ctx);
    const requestLogger = logger.child({ requestId: ctx.id });

    if (shouldLogReceived(requestLogger)) {
      requestLogger.debug('request received', {
        method: ctx.request.method,
        path,
      });
    }

    const start = ctx.startTime;
    let thrown: { readonly error: unknown } | undefined;
    try {
      await next();
    } catch (error) {
      thrown = { error };
      throw error;
    } finally {
      const answeredAfter = runtime.hrtime() - start;
      // The status is the one shared rule (`servedStatusOf`): what the client
      // gets, whatever the handler produced. This line is written before the
      // adapter sends anything, so a signal already aborted here is a client
      // that left before the response. `ctx.request.signal`, not `ctx.signal`:
      // the getter allocates a controller for a request whose adapter supplied
      // none. On Deno the first read prints the runtime's legacy-abort notice
      // once per process (`--unstable-no-legacy-abort`).
      const upgraded = upgradeIntentOf(ctx.request) !== undefined;
      const status = servedStatusOf(ctx, thrown);
      const aborted = !upgraded && ctx.request.signal?.aborted === true;
      const complete = (duration: number, end?: ResponseEnd): void => {
        requestLogger.info('request completed', {
          method: ctx.request.method,
          path,
          status,
          duration,
          // A stream the server drops for a HEAD request also ends
          // 'cancelled', without the client leaving: only its signal marks it.
          ...(aborted || (end === 'cancelled' && ctx.request.method !== 'HEAD')
            ? { aborted: true }
            : {}),
          ...(end === 'failed' ? { failed: true } : {}),
          ...(end === undefined ? {} : requestTraceFields(ctx)),
        });
      };
      // A streamed answer is complete when its body ends. The status stays
      // the one that was sent, so a body that broke is marked instead.
      const streamed =
        !thrown &&
        !upgraded &&
        onResponseEnd(ctx.response, (end) => complete(runtime.hrtime() - start, end));
      if (!streamed) complete(answeredAfter);
      // Slow is the time until the answer started: a stream may stay open for
      // hours on purpose.
      if (!thrown && answeredAfter > threshold) {
        requestLogger.warn('slow request', {
          method: ctx.request.method,
          path,
          duration: answeredAfter,
          threshold,
        });
      }
    }
  };
}

/** Avoids building disabled arrival metadata; unknown levels defer to the logger. */
function shouldLogReceived(logger: ILogger): boolean {
  const level = logger.level;
  return level !== 'fatal' && level !== 'error' && level !== 'warn' && level !== 'info';
}

/**
 * Resolves the logger from the request context, falling back to a no-op
 * logger if none is registered (e.g. when the LoggerPlugin is absent).
 *
 * @param ctx - The request context
 * @returns A logger (real or no-op)
 */
function resolveLogger(ctx: IRequestContext): ILogger {
  if (ctx.services.has(CAPABILITIES.LOGGER)) {
    return guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER));
  }
  // Fall back to a no-op logger so the middleware never throws when logging
  // is disabled.
  return new NoopLogger();
}

/**
 * Resolves runtime services from the service registry. The kernel always
 * registers CAPABILITIES.RUNTIME before request-scoped middleware runs, so
 * this is safe to call unconditionally.
 *
 * @param ctx - The request context
 * @returns Runtime services
 */
function resolveRuntime(ctx: IRequestContext): IRuntimeServices {
  return ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
}
