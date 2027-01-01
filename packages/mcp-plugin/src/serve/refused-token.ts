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
import type {
  IAuthService,
  IPrincipal,
  IRequest,
  IRequestContext,
  MiddlewareFunction,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  authenticationFailureInit,
  httpStatusHintOf,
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

/** An `Authorization` header with a Bearer credential. */
const BEARER = /^bearer /i;

/** Asks the authentication service about the request's credentials. */
async function acceptsToken(ctx: IRequestContext): Promise<boolean> {
  const service = ctx.services.get(CAPABILITIES.AUTH);
  try {
    if (typeof (service as Partial<AuthServiceWithSource>).authenticateWithSource === 'function')
      return (
        (await (service as AuthServiceWithSource).authenticateWithSource(ctx.request, ctx)) !== null
      );
    return (await service.authenticate(ctx.request)) !== null;
  } catch (error) {
    // An own strategy may throw to refuse. An outage carries its own status.
    if ((httpStatusHintOf(error)?.status ?? 0) >= 500) throw error;
    return false;
  }
}

/**
 * Adds the Bearer challenge to a `401` for a presented token when nothing else
 * wrote one. The auth plugin writes it only when it knows a token issuer, and a
 * client needs it to get a new token.
 *
 * @param path - The path of the MCP endpoint
 * @returns The middleware
 * @internal
 */
export function refusedTokenChallenge(path: string): MiddlewareFunction {
  return async (ctx, next) => {
    await next();
    if (ctx.request.method !== 'POST' || ctx.request.path !== path) return;
    const { status, headers } = ctx.response.snapshot();
    if (status !== 401 || headers.has('www-authenticate')) return;
    if (BEARER.test(ctx.request.headers.get('authorization') ?? ''))
      ctx.response.header('WWW-Authenticate', 'Bearer error="invalid_token"');
  };
}

/**
 * Refuses a request carrying a Bearer token that does not authenticate.
 *
 * Returns `false` when the request already carries a principal, carries no
 * Bearer token, or no authentication service is registered. When the
 * authentication service accepts the token, returns `false` without setting
 * the principal. Otherwise writes the refusal and returns `true`: `401`
 * when the token is not accepted, or `503`/`500` when the token could not
 * be checked. A check that throws refuses the token, as it does for a guarded route.
 *
 * @param ctx - The request context
 * @returns Whether a refusal was written
 * @throws An error of the authentication service with an HTTP status of 500 or more
 * @internal
 * @since 0.15.0
 */
export async function refusesToken(ctx: IRequestContext): Promise<boolean> {
  if (ctx.request.user !== undefined && ctx.request.user !== null) return false;
  const header = ctx.request.headers.get('authorization');
  if (header === null || !BEARER.test(header)) return false;
  if (!ctx.services.has(CAPABILITIES.AUTH)) return false;
  const failure = authenticationFailureInit(ctx);
  if (failure !== undefined) {
    respondWithError(ctx, failure);
    return true;
  }
  if (await acceptsToken(ctx)) return false;
  respondWithAuthorizationFailure(ctx, 'authentication-required');
  return true;
}
