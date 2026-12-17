/**
 * Purpose-bound signed values: short-lived tokens an application hands out
 * (a link in a mail, a download URL) and verifies when they come back.
 *
 * @module
 */

/**
 * Options for {@linkcode ISignedValues.sign}.
 *
 * @since 0.14.0
 */
export interface SignValueOptions {
  /**
   * How long the value is valid: a duration string (`'15m'`, `'1h'`, `'7d'`)
   * or a number of seconds. Positive, finite, and at most 400 days.
   */
  readonly expiresIn: string | number;
  /**
   * Text the value is bound to without carrying it: `verify` succeeds only when
   * given the same text. Bind state that must still hold when the value is
   * redeemed (a password hash, an email address): `verify` refuses the value
   * while the text differs. Restoring the old text makes it verify again until
   * it expires, so to end a value for good, bind a version the application never
   * reuses. Must be well-formed text; `''` is the same as no binding.
   */
  readonly bind?: string;
}

/**
 * Options for {@linkcode ISignedValues.verify}.
 *
 * @since 0.14.0
 */
export interface VerifyValueOptions {
  /**
   * The text the value was signed with; omitted (or `''`, which is the same)
   * matches a value signed without one.
   */
  readonly bind?: string;
}

/**
 * Options for {@linkcode ISignedValues.signUrl}.
 *
 * @since 0.14.0
 */
export interface SignUrlOptions {
  /** How long the URL is valid; the same rules as {@linkcode SignValueOptions.expiresIn}. */
  readonly expiresIn: string | number;
  /**
   * Binds the URL to this origin (`https://app.example`) and returns an
   * absolute URL. Omitted, the URL is relative and valid on any host.
   */
  readonly origin?: string;
  /**
   * The tenant the URL is for. A URL signed with a tenant verifies only for that
   * tenant, and one signed without verifies only without; `requireSignedUrl()`
   * passes the request's resolved tenant. Non-empty, well-formed text.
   */
  readonly tenant?: string;
  /**
   * The HTTP method the URL may be used with. Default `GET`. Verification
   * treats a `HEAD` request as `GET`; otherwise the request's method must be the
   * signed one, and `requireSignedUrl()` passes the request's method. Signing
   * for `HEAD` itself is refused (that link would also accept `GET`). One to
   * 16 ASCII letters, compared upper-cased: a method with digits or other token
   * characters is refused.
   */
  readonly method?: string;
}

/**
 * Options for {@linkcode ISignedValues.signRoute}: the URL binding plus an
 * optional query string for the named route.
 *
 * @since 0.14.0
 */
export interface SignRouteOptions extends SignUrlOptions {
  /** Query-string entries appended to the built path, encoded by `urlFor`. */
  readonly query?: Readonly<Record<string, string>>;
}

/**
 * Options for {@linkcode ISignedValues.verifyUrl}.
 *
 * @since 0.14.0
 */
export interface VerifyUrlOptions {
  /** The origin the URL was signed for; required for a URL signed with one. */
  readonly origin?: string;
  /** The tenant the URL was signed for; required for a URL signed with one. */
  readonly tenant?: string;
  /**
   * The request's method. Default `GET`; `HEAD` reads as `GET`. One to 16 ASCII
   * letters; any other value answers `invalid`.
   */
  readonly method?: string;
}

/**
 * The outcome of verifying a signed value.
 *
 * - `malformed` — not a signed value at all (wrong shape, too long, undecodable).
 * - `invalid` — the signature does not match: another purpose, another
 *   binding, another key, or an altered value.
 * - `expired` — the signature matched and the value's lifetime has passed.
 *
 * @since 0.14.0
 */
export type SignedValueResult<T> =
  | { readonly ok: true; readonly value: T; readonly expiresAt: number }
  | { readonly ok: false; readonly reason: 'malformed' | 'invalid' | 'expired' };

/**
 * Signs and verifies values for a named purpose. A value signed for one
 * purpose never verifies for another, and its format is not a JWT, so no
 * signed value is ever accepted as an access token.
 *
 * Values are signed, not encrypted: whoever holds one can read it. Registered
 * under `CAPABILITIES.SIGNED_VALUES` by `auth-plugin`'s `signedValues` option.
 *
 * @example
 * ```typescript
 * const signed = ctx.services.get(CAPABILITIES.SIGNED_VALUES);
 * const token = await signed.sign('invite', { team: 't1' }, { expiresIn: '2d' });
 * const result = await signed.verify<{ team: string }>('invite', token);
 * if (result.ok) console.log(result.value.team);
 * ```
 * @since 0.14.0
 */
export interface ISignedValues {
  /**
   * Signs a JSON-serializable value for a purpose.
   *
   * @param purpose - Lowercase name, `^[a-z0-9][a-z0-9.-]{0,63}$`; the `setu.` prefix is reserved
   * @param value - A JSON-serializable value; at most 4 KiB once serialized
   * @param options - Lifetime and optional binding
   * @returns The token
   * @throws {RangeError} For an invalid or reserved purpose, lifetime, size or binding
   */
  sign<T>(purpose: string, value: T, options: SignValueOptions): Promise<string>;
  /**
   * Verifies a token for a purpose.
   *
   * @param purpose - The purpose it was signed for
   * @param token - The token, as received
   * @param options - The binding it was signed with
   * @returns The value, or why it was refused
   * @throws {RangeError} For an invalid or reserved purpose, or a malformed binding
   */
  verify<T>(
    purpose: string,
    token: string,
    options?: VerifyValueOptions,
  ): Promise<SignedValueResult<T>>;
  /**
   * Signs an application route: appends a `signature` query parameter covering
   * the path and every other query parameter.
   *
   * @param target - An origin-relative path with an optional query (`/files/7?download=1`)
   * @param options - Lifetime and optional origin, tenant and method binding
   * @returns The signed target, absolute when `origin` is given
   * @throws {RangeError} For a target that is not origin-relative, an invalid lifetime, origin,
   *   tenant or method, `method: 'HEAD'` (sign a `GET` link; a `HEAD` request verifies against it),
   *   a target that already carries a `signature` parameter (percent-encoded names included), or
   *   one holding a raw space, control character or `#` (encode them; `verifyUrl` answers
   *   `malformed` for such a URL)
   */
  signUrl(target: string, options: SignUrlOptions): Promise<string>;
  /**
   * Signs a named route's URL: builds the path with the application's
   * `IRouteUrls.urlFor`, then signs it with {@linkcode ISignedValues.signUrl} —
   * one signer for both forms.
   *
   * `options.method` defaults to the named route's own HTTP method, so a POST
   * route's link is bound to POST. Name and sign the GET route for a link that
   * also verifies on HEAD. Signing a named HEAD route or overriding the method
   * with a different one throws a `TypeError`.
   * An unknown route name throws the `urlFor` error, and a
   * parameter that is missing, empty or a dot segment is refused there too.
   * Before the application has started, the `ROUTE_URLS` lookup fails with the
   * service registry's not-found error.
   *
   * The signature binds the path and query, the method, the tenant and the
   * origin. Under a `'header'` or `'media-type'` versioning strategy the
   * version is not part of the path, so it is not bound: a link built for the
   * `v1` route verifies on `v2` of the same method and path.
   *
   * @param name - The route's registered name
   * @param params - Route parameter values, including `'*'` for a wildcard
   * @param options - Lifetime, origin/tenant binding, optional method, and query entries
   * @returns The signed target, absolute when `origin` is given
   * @throws {TypeError} When the name is unknown, a parameter is invalid, the route is HEAD, or `method` differs from the registered method
   * @throws {RangeError} For an invalid lifetime, origin or tenant
   * @since 0.14.0
   */
  signRoute(
    name: string,
    params: Readonly<Record<string, string>>,
    options: SignRouteOptions,
  ): Promise<string>;
  /**
   * Verifies a URL produced by {@linkcode ISignedValues.signUrl}. A change to the
   * normalized path (`/a/../b` and `/b` are one path), or to any query parameter
   * or their order, other than the `signature` parameter itself, refuses it.
   * With `origin`, an absolute URL must be on that origin; without it, the URL's
   * host is not checked (a relative link is valid on any host). A `tenant` that
   * is empty or not well-formed text, or a `method` that is not a method token,
   * answers `invalid` rather than throwing.
   *
   * @param url - The URL, absolute or origin-relative
   * @param options - The origin, tenant and method it was signed for
   * @returns `ok` with a `null` value, or why it was refused
   */
  verifyUrl(url: string, options?: VerifyUrlOptions): Promise<SignedValueResult<null>>;
}
