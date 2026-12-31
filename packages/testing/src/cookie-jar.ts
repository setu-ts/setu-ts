import { parseCookie } from '@setu-ts/common';

/**
 * The cookies a test client holds between two requests.
 *
 * @since 0.15.0
 */
export interface CookieJar {
  /**
   * Takes the cookies a response sets, and drops the ones it deletes.
   *
   * @param response - An `inject()` answer or a web `Response`
   */
  store(response: { readonly headers: Headers }): void;
  /**
   * The `cookie` header for the next request; empty text when the jar is empty.
   *
   * @returns The header value
   */
  header(): string;
  /**
   * Reads one cookie, for example a CSRF token to send back in a header.
   *
   * @param name - The cookie name
   * @returns The decoded value, or `undefined` when the jar has no such cookie
   */
  get(name: string): string | undefined;
}

/** Whether a `Set-Cookie` value deletes its cookie. */
function deletes(value: string, attributes: readonly string[]): boolean {
  const read = (name: string, valid: RegExp): string | undefined =>
    attributes
      .map((attribute) => attribute.split('=').map((part) => part.trim()))
      .findLast(([key, text = '']) => key.toLowerCase() === name && valid.test(text))?.[1];
  // A `Max-Age` that is not a whole number is ignored (RFC 6265 §5.2.2).
  const maxAge = read('max-age', /^-?\d+$/);
  // `Max-Age` wins over `Expires` (RFC 6265 §5.3).
  if (maxAge !== undefined) return Number(maxAge) <= 0;
  const expires = read('expires', /./) ?? '';
  // Under a test clock a past date may be a live cookie, so its empty value decides.
  return /\b1970\b/.test(expires) || (value === '' && Date.parse(expires) <= Date.now());
}

/**
 * Creates a jar that carries cookies from one injected answer to the next
 * request, as a browser does for a signed-in user.
 *
 * It matches names only: `Path`, `Domain`, `Secure` and a later expiry are not
 * simulated. `Max-Age=0`, an `Expires` in 1970, or an empty value with a past
 * `Expires` deletes a cookie.
 *
 * @example
 * ```typescript
 * const jar = createCookieJar();
 * jar.store(await app.inject({ method: 'POST', url: '/login', body: { name: 'ada' } }));
 * const me = await app.inject({ method: 'GET', url: '/me', headers: { cookie: jar.header() } });
 * ```
 * @returns An empty jar
 * @since 0.15.0
 */
export function createCookieJar(): CookieJar {
  const pairs = new Map<string, string>();
  const header = (): string => [...pairs.values()].join('; ');
  return {
    store(response) {
      for (const line of response.headers.getSetCookie()) {
        const [pair, ...attributes] = line.split(';');
        const name = pair.split('=', 1)[0].trim();
        if (deletes(pair.slice(name.length).replace(/^\s*=/, '').trim(), attributes))
          pairs.delete(name);
        else pairs.set(name, pair.trim());
      }
    },
    header,
    get(name) {
      const pair = pairs.get(name);
      return pair === undefined ? undefined : parseCookie(pair)[name];
    },
  };
}
