/**
 * One reader for a bearer credential, shared by the issuer strategy and the
 * plugin's audience recorder (M143l fix round 3, H2).
 *
 * Internal to `auth-plugin`; it is not exported from the package barrel.
 *
 * @module
 */

/**
 * Reads the token from an `Authorization`-style header value.
 *
 * Exactly two space-separated parts are accepted: the scheme (compared
 * case-insensitively) and a non-empty token. A header with two spaces, a
 * missing token, or a different scheme yields `undefined`.
 *
 * @param value - The header value, or `null` when the header is absent
 * @param scheme - The configured scheme, compared case-insensitively
 * @returns The token, or `undefined` when the value is not that scheme's
 */
export function bearerTokenOf(value: string | null, scheme: string): string | undefined {
  if (value === null) return undefined;
  const parts = value.split(' ');
  if (parts.length !== 2 || parts[0]!.toLowerCase() !== scheme.toLowerCase() || parts[1] === '') {
    return undefined;
  }
  return parts[1];
}
