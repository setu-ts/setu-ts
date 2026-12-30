/**
 * The Bearer-token check the MCP endpoint runs before reading the body.
 *
 * A request that presents a Bearer token the authentication service cannot
 * accept is refused here, instead of reaching the SDK as an anonymous
 * request. A request with no Bearer token, or one the global authentication
 * middleware already accepted, is left alone.
 *
 * @module
 */
import type { IAuthService, IPrincipal, IRequest, IRequestContext } from '@setu-ts/common';
import {
  CAPABILITIES,
  authenticationFailureInit,
  respondWithAuthorizationFailure,
  respondWithError,
} from '@setu-ts/common';

/**
 * The auth plugin's own authentication service, which also reports the credential
 * source and the name of the matching strategy. Checked structurally: a
 * replaced service without it is asked through `authenticate` instead.
 *
 * @internal
 */
type AuthServiceWithSource = IAuthService & {
  authenticateWithSource: (
    request: IRequest,
    ctx?: IRequestContext,
  ) => Promise<{
    principal: IPrincipal;
    credential: 'header' | 'cookie' | undefined;
    name: string;
  } | null>;
};

/**
 * Refuses a request carrying a Bearer token that does not authenticate.
 *
 * Returns `false` when the request already carries a principal, carries no
 * Bearer token, or no authentication service is registered. When the
 * authentication service accepts the token, returns `false` without setting
 * the principal. Otherwise writes the refusal and returns `true`: `401`
 * when the token is not accepted, or `503`/`500` when the token could not
 * be checked.
 *
 * @param ctx - The request context
 * @returns Whether a refusal was written
 * @throws Whatever the authentication service throws, unchanged
 * @internal
 * @since 0.15.0
 */
export async function refusesToken(ctx: IRequestContext): Promise<boolean> {
  if (ctx.request.user !== undefined && ctx.request.user !== null) return false;
  const header = ctx.request.headers.get('authorization');
  if (header === null || !header.toLowerCase().startsWith('bearer ')) return false;
  if (!ctx.services.has(CAPABILITIES.AUTH)) return false;
  const failure = authenticationFailureInit(ctx);
  if (failure !== undefined) {
    respondWithError(ctx, failure);
    return true;
  }
  const service = ctx.services.get(CAPABILITIES.AUTH);
  const withSource =
    typeof (service as { authenticateWithSource?: unknown }).authenticateWithSource === 'function';
  if (withSource) {
    if (
      (await (service as AuthServiceWithSource).authenticateWithSource(ctx.request, ctx)) !== null
    )
      return false;
  } else if ((await service.authenticate(ctx.request)) !== null) {
    return false;
  }
  respondWithAuthorizationFailure(ctx, 'authentication-required');
  return true;
}
