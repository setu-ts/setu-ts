/**
 * Authentication middleware.
 *
 * @module
 */

import type {
  AuthenticationFailure,
  IAuthService,
  IPrincipal,
  IRequest,
  IRequestContext,
  ISessionService,
  MiddlewareFunction,
} from '@setu-ts/common';
import { AUTH_SESSION_KEY } from '../sign-in/auth-session-service.ts';
import { sessionStampRevocations } from '../sign-in/session-stamp.ts';
import { AUTHENTICATED_STRATEGY_STATE_KEY } from '../guards/index.ts';
import { InvalidPrincipalError, isUnavailable } from '../errors.ts';
import { reportAuthFailure } from '../utils/failure-log.ts';
import { checkedPrincipal } from '../utils/principal.ts';
import {
  AUTHENTICATION_FAILURE_STATE_KEY,
  CAPABILITIES,
  CREDENTIAL_SOURCE_STATE_KEY,
  replacePrincipal,
  SESSION_STATE_KEY,
} from '@setu-ts/common';

/**
 * The plugin's own `AuthService` exposes `authenticateWithSource`, the `IAuthService`
 * contract plus the credential source and the name of the matching strategy.
 * Checked structurally: a replaced `IAuthService` without it keeps working through
 * `authenticate` and simply records no source, so its requests stay verified
 * (fail closed).
 */
type AuthServiceWithSource = IAuthService & {
  authenticateWithSource: (
    request: IRequest,
    ctx?: IRequestContext,
  ) => Promise<{
    principal: IPrincipal;
    credential: 'header' | 'cookie' | undefined;
    name: string;
  } | null>;
};

/**
 * Authentication middleware that runs passive strategies and populates ctx.request.user.
 * Revokes definite session-stamp mismatches before continuing; reader faults
 * leave the session unchanged. Calls next() unless a strategy throws
 * `AuthenticationUnavailableError`.
 *
 * When a store or callback a built-in strategy needs fails, the request goes on
 * without a user and is marked under `AUTHENTICATION_FAILURE_STATE_KEY`: a public
 * route still answers, and a route that needs a user answers `503` instead of `401`.
 *
 * The authenticating strategy's name is recorded together with the principal it
 * authenticated — under `AUTHENTICATED_STRATEGY_STATE_KEY` — so `requireAuth({
 * strategies })` can refuse a principal whose strategy is not listed. The
 * recorded strategy applies only while `ctx.request.user` is that same
 * principal object. The key is internal, so a principal application
 * middleware replaces after this middleware is refused with `401` on a
 * `requireAuth({ strategies })` route (the strategy is unknown for it); on
 * any other route the strategy check does not refuse it, and a route's
 * `credentials` and `delegation` options, where set, still apply to it.
 *
 * @throws {AuthenticationUnavailableError} When the API-key validator fails
 *
 * @returns Middleware function
 *
 * @example
 * ```typescript
 * // AuthPlugin registers this globally by default. Disable that registration
 * // only when attaching authentication to selected routes yourself.
 * app.register(AuthPlugin({ apiKey: { validate }, middleware: false }));
 * app.router.get('/private', { middleware: [authMiddleware()], handler });
 * ```
 */
export function authMiddleware(): MiddlewareFunction {
  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    const authService = ctx.services.get<IAuthService>(CAPABILITIES.AUTH);

    // Structural check (no `any`): the plugin's own `AuthService` also records
    // the credential source of the matching strategy, which form CSRF reads to
    // exempt only header-credential authentication. A replaced `IAuthService`
    // without the method keeps working through `authenticate` and records no
    // source, so its requests stay verified (fail closed).
    const withSource =
      typeof (authService as { authenticateWithSource?: unknown }).authenticateWithSource ===
      'function';

    // Typed explicitly: hoisting this out of the original `const` would
    // otherwise make it an evolving `any`, which drops the contract's
    // `IPrincipal | null` at the one place this middleware decides whether to
    // write an identity (AI_GUIDELINES §5.4).
    let principal: IPrincipal | null;
    let source: 'header' | 'cookie' | undefined;
    let strategyName: string | undefined;
    // This check's answer replaces the one of an earlier `authMiddleware`.
    ctx.state.delete(AUTHENTICATION_FAILURE_STATE_KEY);
    try {
      if (withSource) {
        const service = authService as AuthServiceWithSource;
        // The context is passed so the plugin's own service can record the
        // accepted extra audience (M143l §3.7) before the strategies run.
        const result = await service.authenticateWithSource(ctx.request, ctx);
        if (result !== null) {
          principal = result.principal;
          source = result.credential;
          strategyName = result.name;
        } else {
          principal = null;
        }
      } else {
        principal = checkedPrincipal(
          await authService.authenticate(ctx.request),
          'the registered authentication service',
        );
      }
    } catch (error) {
      if (isUnavailable(error)) throw error;
      // Public routes go on without a user; the guards answer the rest. An
      // unusable user is the application's mistake, so they answer 500, not a
      // 401 that would tell the client its credential is wrong.
      if (error instanceof InvalidPrincipalError) {
        ctx.state.set(
          AUTHENTICATION_FAILURE_STATE_KEY,
          'misconfigured' satisfies AuthenticationFailure,
        );
      }
      // The plugin's own service has logged it already, naming the strategy.
      if (!withSource) {
        reportAuthFailure(ctx.services, 'the registered authentication service', error);
      }
      principal = null;
    }

    // Revocation needs the writable session the session middleware loads. At a
    // custom priority that runs before it, the mismatch stays suspension-only
    // (anonymous for this request), like a read-only `fromHeaders` caller.
    if (
      sessionStampRevocations.delete(ctx.request) &&
      ctx.state.get(SESSION_STATE_KEY) !== undefined
    ) {
      const session = ctx.services.get<ISessionService>(CAPABILITIES.SESSION).from(ctx);
      session.delete(AUTH_SESSION_KEY);
      session.regenerate();
    }
    if (principal !== null) {
      replacePrincipal(ctx.request, principal);
      if (source !== undefined) {
        ctx.state.set(CREDENTIAL_SOURCE_STATE_KEY, source);
      }
      if (strategyName !== undefined) {
        ctx.state.set(AUTHENTICATED_STRATEGY_STATE_KEY, { principal, name: strategyName });
      }
    }

    await next();
  };
}
