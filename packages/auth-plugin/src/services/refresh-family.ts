/**
 * How a refresh token id names its family. Internal to auth-plugin.
 *
 * @module
 */

/**
 * The family part of a refresh token id. `RefreshTokenService` mints ids as
 * `<familyId>.<random>`; an id without a dot was issued before that and is its
 * own family.
 *
 * @internal
 */
export function familyOfTokenId(jti: string): string {
  const dot = jti.indexOf('.');
  return dot === -1 ? jti : jti.slice(0, dot);
}
