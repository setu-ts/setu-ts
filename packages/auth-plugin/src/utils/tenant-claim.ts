/**
 * Compares a verified token's tenant claim with the tenant of the request.
 *
 * @module
 */

import type { ITenant } from '@setu-ts/common';

/**
 * Reads a tenant id from a claim: non-empty text as it is, and a whole number from zero up as its
 * decimal text. A number too large to be exact is no id, because two tenants could share it.
 */
function tenantIdOf(claim: unknown): string | undefined {
  if (typeof claim === 'string') return claim === '' ? undefined : claim;
  if (typeof claim !== 'number' || !Number.isSafeInteger(claim)) return undefined;
  return claim < 0 || Object.is(claim, -0) ? undefined : String(claim);
}

/**
 * Tells whether a token may act on this request. With a tenant, the claim must name it; without
 * one, the token must not carry the claim.
 *
 * @param claims - The verified claims
 * @param name - The configured `tenantClaim`
 * @param tenant - The tenant of the request
 * @returns `false` when the token must be refused, also when the claim is not usable as an id
 */
export function tenantClaimMatches(
  claims: Readonly<Record<string, unknown>>,
  name: string,
  tenant: ITenant | undefined,
): boolean {
  if (tenant === undefined) return !Object.hasOwn(claims, name);
  const id = tenantIdOf(claims[name]);
  return id !== undefined && id === tenant.id;
}
