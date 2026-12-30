/**
 * `createFlagGuard` — free-function route guard for feature flags.
 *
 * @module
 */

import type {
  FlagContext,
  IFeatureFlags,
  IRequestContext,
  MiddlewareFunction,
} from '@setu-ts/common';
import { CAPABILITIES, respondWithError } from '@setu-ts/common';
import type { FlagGuardOptions } from '../interfaces/index.ts';
import { checks } from '../option-values.ts';

/**
 * Titles for the refusal statuses this guard can serve. Any other status
 * (valid 400–599 range, but unmapped) falls back to `Error` — the same
 * fallback the {@linkcode statusTitle} helper uses — so the title always
 * describes the status actually served.
 */
const STATUS_TITLES: Readonly<Record<number, string>> = {
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  410: 'Gone',
  451: 'Unavailable For Legal Reasons',
  503: 'Service Unavailable',
};

/**
 * The title a refusal response carries for a status code.
 *
 * @param statusCode - The HTTP status code
 * @returns The mapped title, or `Error` for any other status
 */
function statusTitle(statusCode: number): string {
  return STATUS_TITLES[statusCode] ?? 'Error';
}

/**
 * Creates a middleware function that guards a route based on a feature flag.
 *
 * Resolves `IFeatureFlags` from the service registry per request, evaluates
 * the flag, and either calls `next()` (flag on) or short-circuits to a
 * redirect / error response (flag off).
 *
 * When the `CAPABILITIES.FEATURE_FLAGS` capability is unregistered, the
 * registry's error propagates — the guard does not fail silently.
 *
 * The flag is evaluated with `isEnabledAsync` when the resolved service
 * exposes it — the async path awaits the backing provider, so a flag whose
 * synchronous answer is a cold-context fallback does not refuse the request
 * the async evidence would let through — and with `isEnabled` otherwise.
 *
 * `statusCode`, when given, is checked when the guard is created: a value
 * that is not an integer from 400 to 599 throws `RangeError`, whether or not
 * `fallback` is set. The refusal title comes from a local table — `Error` for
 * any status without one — so the title always describes the status served.
 *
 * `context` may be a function, called once per request before the flag is
 * read; its `undefined` answer means no context, not the derived one. A
 * throwing or rejecting function propagates to the error handler and the
 * handler does not run. Any other `context` type than object or function is
 * refused when the guard is created.
 *
 * @example
 * ```typescript
 * app.router.get('/dashboard', {
 *   middleware: [createFlagGuard('new-dashboard', { fallback: '/old' })],
 *   handler: (ctx) => ctx.response.text('New dashboard'),
 * });
 * ```
 *
 * @param flag - Flag name to evaluate.
 * @param options - Guard options (fallback URL, status code, context override).
 * @returns A middleware function.
 * @throws {RangeError} When `options.statusCode` is not an integer from 400 to 599.
 * @throws {TypeError} When `options.fallback` is not clean text, or
 *   `options.context` is neither an object nor a function.
 * @throws {Error} If `CAPABILITIES.FEATURE_FLAGS` is not registered.
 * @since 0.1.0
 */
export function createFlagGuard(flag: string, options?: FlagGuardOptions): MiddlewareFunction {
  // Every option is read once, here: the guard's status, fallback and context
  // are fixed when it is created, so a later change to the caller's options
  // object cannot bypass the status check below (M143v review).
  checks.object('options', options);
  const statusCode = options?.statusCode;
  const fallback = checks.text('fallback', options?.fallback);
  const contextOverride = options?.context;
  if (
    contextOverride !== undefined &&
    typeof contextOverride !== 'function' &&
    (typeof contextOverride !== 'object' || contextOverride === null)
  ) {
    throw new TypeError('feature-flags: createFlagGuard context must be an object or a function');
  }
  if (statusCode !== undefined) {
    if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 599) {
      throw new RangeError(
        'feature-flags: createFlagGuard statusCode must be an integer from 400 to 599',
      );
    }
  }
  const refusalStatus = statusCode ?? 404;
  const refusalTitle = statusTitle(refusalStatus);

  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    // Resolve the flag service per-request (decouples factory from registry)
    const flags = ctx.services.get<IFeatureFlags>(CAPABILITIES.FEATURE_FLAGS);

    // Build evaluation context: explicit override > derive userId/tenantId >
    // omit. Each field is set only when present (never `undefined`, per
    // `exactOptionalPropertyTypes`), so a request with no tenant still
    // evaluates a tenant-scoped flag as `false` rather than passing one through.
    let context: FlagContext | undefined;
    if (typeof contextOverride === 'function') {
      // A throw or rejection propagates: the handler never runs.
      context = await contextOverride(ctx);
    } else if (contextOverride !== undefined) {
      context = contextOverride;
    } else {
      const userId = ctx.request.user?.id;
      const tenantId = ctx.request.tenant?.id;
      if (userId !== undefined || tenantId !== undefined) {
        context = {
          ...(userId !== undefined ? { userId } : {}),
          ...(tenantId !== undefined ? { tenantId } : {}),
        };
      }
    }

    const on =
      flags.isEnabledAsync !== undefined
        ? await flags.isEnabledAsync(flag, context)
        : flags.isEnabled(flag, context);

    // Only `true` is on; any other answer refuses the route.
    if (on === true) {
      await next();
      return;
    }

    // Flag is off — short-circuit
    if (fallback !== undefined) {
      ctx.response.redirect(fallback);
      return;
    }

    respondWithError(ctx, { status: refusalStatus, title: refusalTitle });
  };
}
