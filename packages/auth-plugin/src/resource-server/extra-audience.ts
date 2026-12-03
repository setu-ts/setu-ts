/**
 * The per-request accepted extra audience (M143l §3.7, revised).
 *
 * The accepted `aud` must follow the proxy-aware origin the challenge and the
 * metadata document use (`requestOriginOf`), never the request URL. But
 * `IAuthStrategy.authenticate` receives only the request, not the context, so
 * it cannot resolve that origin itself. The auth middleware — which has the
 * context — therefore records the accepted extra audience for the request here,
 * and the issuer strategy reads it back.
 *
 * Internal to `auth-plugin`; not part of any `common` contract, and not
 * exported from the package barrel.
 *
 * @module
 */
import type { IRequest } from '@setu-ts/common';

/** The accepted extra audience per request, or absent when none was recorded. */
const extraAudienceByRequest = new WeakMap<IRequest, string>();

/**
 * Records the accepted extra audience for a request, or clears a stale entry.
 *
 * @param request - The incoming request
 * @param audience - The substituted resource, or `undefined` when the request's
 *   resource is the fixed value (no extra audience)
 */
export function recordExtraAudience(request: IRequest, audience: string | undefined): void {
  if (audience === undefined) {
    extraAudienceByRequest.delete(request);
  } else {
    extraAudienceByRequest.set(request, audience);
  }
}

/**
 * The accepted extra audience recorded for a request, or `undefined` when none
 * was recorded (no `resourceHosts`, the fixed origin, or a host the predicate
 * does not accept).
 *
 * @param request - The incoming request
 * @returns The substituted resource, or `undefined`
 */
export function extraAudienceOf(request: IRequest): string | undefined {
  return extraAudienceByRequest.get(request);
}
