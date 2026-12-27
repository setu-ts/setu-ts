/**
 * `requireSignedUrl`: lets a request through only when its URL carries a valid
 * signature from `ISignedValues.signUrl`.
 *
 * @module
 */
import {
  CAPABILITIES,
  markAccessDecided,
  requestOriginOf,
  respondWithError,
} from '@setu-ts/common';
import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';

/**
 * Options for {@linkcode requireSignedUrl}.
 *
 * @since 0.14.0
 */
export interface RequireSignedUrlOptions {
  /**
   * Verify against the request's public origin (`requestOriginOf(ctx)`), for
   * URLs signed with an `origin`. Default `false`: relative URLs, valid on any host.
   */
  readonly absolute?: boolean;
}

/**
 * A route guard that answers `403 Invalid Signature` unless the request URL
 * was signed by `ISignedValues.signUrl` and has not expired. Any change to the
 * path or the query refuses it. When a tenant is resolved for the request, the
 * link must have been signed with that `tenant`; a link signed for another
 * tenant, or for none, is refused. The request's method is bound too (`HEAD`
 * reads as `GET`): a link signed for `GET`, the default, cannot reach a `DELETE`
 * route. Requires `AuthPlugin({ signedValues })`.
 *
 * It carries no OpenAPI security brand: a brand that documents a 403 also
 * documents a 401, which this guard never answers.
 *
 * @param options - Origin binding
 * @returns The guard
 * @throws {TypeError} When `absolute` is not a boolean
 * @example
 * ```typescript
 * app.router.get('/downloads/:id', {
 *   middleware: [requireSignedUrl()],
 *   handler: (ctx) => ctx.response.json({ id: ctx.params['id'] }),
 * });
 * // elsewhere: await signed.signUrl('/downloads/7', { expiresIn: '10m' })
 * ```
 * @since 0.14.0
 */
export function requireSignedUrl(options: RequireSignedUrlOptions = {}): MiddlewareFunction {
  const absolute = options.absolute === undefined ? false : options.absolute;
  if (typeof absolute !== 'boolean') {
    throw new TypeError('requireSignedUrl: absolute must be a boolean.');
  }
  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    const signed = ctx.services.get(CAPABILITIES.SIGNED_VALUES);
    // Only the path and query: behind a proxy the request URL's own host is the internal one,
    // and the public origin comes from requestOriginOf.
    const target = new URL(ctx.request.url);
    // The resolved tenant is always bound (M147 D14): a link signed for another tenant, or for
    // none, fails here, whatever the host or header that selected the tenant.
    const tenant = ctx.request.tenant?.id;
    // The method is always bound (M147 D18): a link signed for GET cannot run a DELETE handler.
    const result = await signed.verifyUrl(`${target.pathname}${target.search}`, {
      method: ctx.request.method,
      ...(absolute ? { origin: requestOriginOf(ctx).origin } : {}),
      ...(tenant === undefined ? {} : { tenant }),
    });
    if (!result.ok) {
      respondWithError(ctx, {
        status: 403,
        title: 'Invalid Signature',
        detail: result.reason === 'expired' ? 'This link has expired.' : 'This link is not valid.',
      });
      return;
    }
    markAccessDecided(ctx);
    await next();
  };
}
