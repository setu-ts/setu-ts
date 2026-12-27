/**
 * Who asked: whether a request carries something its response may depend on.
 *
 * @module
 */
import { parseCookie } from '../../cookie.ts';

/**
 * What a request brings along. `'credentialed'`: a credential, a signed-in principal, or a decision
 * that this caller may see the response. `'cookies'`: only cookies that do not count as one.
 * @since 0.15.0
 */
export type RequestCredential = 'none' | 'cookies' | 'credentialed';

/** What {@linkcode requestCredential} reads. */
export interface RequestCredentialInput {
  /** The request headers. */
  readonly headers: Headers;
  /** The cookies that count as a credential; `undefined` counts every cookie. */
  readonly credentialCookies?: readonly string[] | undefined;
  /** Further request headers that carry a credential, besides `Authorization` and `X-API-Key`. */
  readonly credentialHeaders?: readonly string[] | undefined;
  /** Whether the request has a signed-in principal by now. */
  readonly principal: boolean;
  /** Whether access was decided for this request by now (`accessWasDecided`). */
  readonly accessDecided: boolean;
}

/** The request headers that carry a credential without being named in an option. */
const CREDENTIAL_HEADERS: readonly string[] = ['authorization', 'x-api-key'];

/**
 * Classifies a request. An empty header value counts as sent. Call it again after the handler ran:
 * a guard inside the cache may have set the principal by then.
 *
 * @param input - The request's headers, the options, and what is known about the caller
 * @returns The class of the request
 * @since 0.15.0
 */
export function requestCredential(input: RequestCredentialInput): RequestCredential {
  const { headers, credentialCookies, credentialHeaders = [] } = input;
  if (
    input.principal ||
    input.accessDecided ||
    [...CREDENTIAL_HEADERS, ...credentialHeaders].some((name) => headers.has(name))
  ) {
    return 'credentialed';
  }
  if (!headers.has('cookie')) return 'none';
  if (credentialCookies === undefined) return 'credentialed';
  const cookies = parseCookie(headers.get('cookie'));
  return credentialCookies.some((name) => Object.hasOwn(cookies, name))
    ? 'credentialed'
    : 'cookies';
}

/**
 * The lowercased names of the request fields that carry a credential, for reading a `Vary` value.
 *
 * @param credentialHeaders - The names the application added
 * @returns Every such name, `cookie` included
 */
export function credentialFields(
  credentialHeaders: readonly string[] | undefined,
): ReadonlySet<string> {
  return new Set([
    'cookie',
    ...CREDENTIAL_HEADERS,
    ...(credentialHeaders ?? []).map((name) => name.toLowerCase()),
  ]);
}
