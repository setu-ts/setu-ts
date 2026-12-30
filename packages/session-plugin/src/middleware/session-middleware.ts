/**
 * Session middleware — loads before the handler, commits after it.
 *
 * @module
 */
import { optionChecks, guardLogger } from '@setu-ts/common';
import type { ILogger, IRequestContext, MiddlewareFunction, NextFunction } from '@setu-ts/common';
import {
  CAPABILITIES,
  CSRF_EXEMPT_STATE_KEY,
  describeError,
  respondWithError,
  SESSION_STATE_KEY,
  SESSION_TENANT_BINDING_STATE_KEY,
  tenantBindingMismatch,
} from '@setu-ts/common';

import { NO_COMMIT_STATE_KEY } from '../csrf/exclude.ts';
import {
  markPerVisitor,
  PublicDirectiveWarnings,
  RequestCacheMarking,
} from '../services/cache-marking.ts';
import type { SessionService } from '../services/session-service.ts';
import { readTenantBinding, sealTenantBinding } from '../services/session-tenant-binding.ts';

/**
 * Builds the session middleware.
 *
 * Registered by the plugin at priority 260: after CORS (38) and request size
 * (180) so a request those refuse never loads a session, and before
 * authentication (300) so an auth strategy can read one.
 *
 * The commit runs after `next()` returns. That works even though the handler has
 * already called a terminal response method, because the kernel's response
 * builder appends headers without consulting whether it ended, and hands the
 * adapter its live `Headers` rather than a clone — cloning would collapse
 * repeated `Set-Cookie` values into one comma-joined header.
 *
 * A request that throws is deliberately **not** committed: the error handler is
 * about to replace the response, and persisting a half-applied mutation from a
 * failed request is worse than dropping it.
 *
 * Tenant binding (default on): when a tenant is resolved for the request and
 * the session holds application data, the session is sealed with that tenant
 * id before it commits, and a later request that presents a session bound to a
 * different tenant is refused with `403` before the handler runs. An empty
 * session, or one holding only a form token or the binding, is not tied to a
 * tenant; a value stored by any plugin (for example a pending sign-in) counts
 * as application data. When either the session or the request carries no
 * tenant, nothing is compared, so an application without tenancy is inert.
 *
 * The compare runs on whichever side sees the tenant second: this middleware
 * compares at load time, which covers every tenant resolved before it (the
 * shipped resolvers at the default priority 40); the multi-tenancy middleware
 * runs the same compare (`tenantBindingMismatch` in `common`) right after it
 * stamps a tenant, which covers a tenant resolved after this middleware.
 * Middleware priority therefore does not matter. The seal runs only for a
 * session that carries NO binding and holds application data: a bound session
 * is never rebound, so a refusal (or a tenant written by application code
 * inside a handler) cannot re-seal the session to the tenant it was just
 * refused under.
 *
 * @param service - The session service to load and commit through
 * @param tenantBinding - Whether to bind the session to its tenant (default `true`)
 * @returns The middleware function
 * @since 0.2.0
 */
export function sessionMiddleware(
  service: SessionService,
  tenantBinding?: boolean,
): MiddlewareFunction {
  // One bounded warning set per middleware instance (the public-directive warning).
  const warnings = new PublicDirectiveWarnings();

  const bindTenant = optionChecks('session-plugin').boolean('tenantBinding', tenantBinding) ?? true;
  return async (ctx: IRequestContext, next: NextFunction): Promise<void> => {
    const session = await service.load(ctx);

    // Compare on load: a session bound to tenant A presented under tenant B is
    // refused before the handler runs. The short-circuit answers through the
    // request-scoped error responder, so it carries the application's
    // configured error format. The shared helper is the one implementation the
    // tenant middleware's second compare site calls.
    if (bindTenant && tenantBindingMismatch(session, ctx.request.tenant?.id)) {
      respondWithError(ctx, {
        status: 403,
        title: 'Tenant Mismatch',
        detail: 'This session was created for a different tenant',
      });
      markPerVisitor(ctx.response);
      return;
    }

    // Mark the response before the handler runs, and at the first application
    // write, so a cache registered inside this middleware sees the marking when
    // it captures the response.
    const marking = new RequestCacheMarking(ctx, session, warnings);
    marking.begin();

    ctx.state.set(SESSION_STATE_KEY, session);
    // Tell the tenant-side compare whether binding is on, so `tenantBinding:
    // false` disables BOTH compare sites in every middleware order.
    if (bindTenant) {
      ctx.state.set(SESSION_TENANT_BINDING_STATE_KEY, true);
    }

    try {
      await next();
    } catch (error) {
      // A throw skips the commit, but not a revocation: the row a regeneration
      // superseded is still deleted (M131b, audit F1).
      // Best effort: a store that cannot delete must not replace the request's
      // own error with its fault, but the fault is reported, not dropped (audit R1).
      // A logger that throws while reporting must not replace that error either.
      await service.revokeSuperseded(session).catch((fault: unknown) => {
        if (!ctx.services.has(CAPABILITIES.LOGGER)) return;
        try {
          guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER)).warn(
            'Session revocation failed on an errored request',
            {
              error: describeError(fault),
            },
          );
        } catch {
          // The request's own error is rethrown below.
        }
      });
      throw error;
    }

    // Bearer and in-process CSRF exemptions never commit a session. Committing
    // whatever its handler wrote would send that session as `Set-Cookie` and, on
    // a credentialed CORS response, plant it in a browser whose cookie was dead
    // (M113e, L4). A header-authenticated request gets no browser session.
    // The in-process exemption marker is honoured here too, so an exempted request commits no
    // session even when form CSRF is not installed or ignores its method.
    if (
      ctx.state.get(NO_COMMIT_STATE_KEY) === true ||
      ctx.state.get(CSRF_EXEMPT_STATE_KEY) === true
    ) {
      marking.finish(undefined);
      return;
    }

    // Bind on commit: seal the resolved tenant so the next request can compare.
    // Only seal a session that holds application data and carries NO binding:
    // an empty session or one holding only a form token is not tied to a
    // tenant, and a bound session is never rebound, so a refusal or a tenant
    // written by application code inside a handler cannot re-seal the session
    // to the tenant it was just refused under. `set` marks the session dirty,
    // which is correct — a request that stored application data must persist
    // the binding with that data.
    if (bindTenant) {
      const current = ctx.request.tenant?.id;
      // The copy this request loaded may be older than the row: the commit compares the row too.
      session.checkTenant(current);
      if (
        current !== undefined &&
        session.holdsApplicationData &&
        readTenantBinding(session) === undefined
      ) {
        sealTenantBinding(session, current);
      }
    }

    marking.finish(await service.commit(ctx, session, marking.policy()));
  };
}
