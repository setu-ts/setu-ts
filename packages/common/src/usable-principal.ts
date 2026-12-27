/**
 * The one test for "does this request have a user".
 *
 * @module
 */
import type { IPrincipal } from './services/auth.ts';

/**
 * Answers the principal when it identifies somebody, and `undefined` otherwise.
 *
 * A principal identifies somebody when it is an object whose `id` is a non-empty
 * string. Guards, per-user keys and visibility checks ask this instead of testing
 * `ctx.request.user` for presence, so an object an application's own middleware
 * wrote without a usable `id` counts as "nobody".
 *
 * @param principal - `ctx.request.user`, or any value standing in for it
 * @returns The same object, or `undefined` when it identifies nobody
 * @example
 * ```typescript
 * const user = usablePrincipal(ctx.request.user);
 * if (user === undefined) {
 *   respondWithAuthorizationFailure(ctx, 'authentication-required');
 *   return;
 * }
 * ```
 * @since 0.15.0
 */
export function usablePrincipal(principal: IPrincipal | null | undefined): IPrincipal | undefined {
  if (typeof principal !== 'object' || principal === null) return undefined;
  const id: unknown = principal.id;
  return typeof id === 'string' && id !== '' ? principal : undefined;
}
