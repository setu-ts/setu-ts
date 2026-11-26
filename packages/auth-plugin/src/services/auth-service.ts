/**
 * Authentication service that coordinates strategies.
 *
 * @module
 */

import type { IAuthService, IAuthStrategy, IPrincipal, IRequest } from '@setu-ts/common';

/**
 * Authentication service implementing IAuthService.
 * Coordinates passive strategies for authenticate and delegates
 * credential verification to the local strategy.
 */
export class AuthService implements IAuthService {
  private readonly strategies: readonly IAuthStrategy[];
  private readonly localStrategy: LocalStrategy;

  constructor(strategies: readonly IAuthStrategy[], localStrategy: LocalStrategy) {
    this.strategies = strategies;
    this.localStrategy = localStrategy;
  }

  /**
   * Run configured passive strategies in order.
   * First non-null principal wins, null if none match.
   * @throws {AuthenticationUnavailableError} When an API-key validator throws
   */
  async authenticate(request: IRequest): Promise<IPrincipal | null> {
    return (await this.authenticateWithSource(request))?.principal ?? null;
  }

  /**
   * The one strategy loop, returning the first match with only the credential source
   * declared by that strategy. An undeclared `credential` stays `undefined`: a strategy
   * must declare it to satisfy a `requireAuth` credential restriction. Internal to the
   * plugin: `authMiddleware` records a declared source under
   * `CREDENTIAL_SOURCE_STATE_KEY` so form CSRF can exempt only header-credential
   * authentication, and the matching strategy's `name` under
   * `AUTHENTICATED_STRATEGY_STATE_KEY` so `requireAuth({ strategies })` can refuse a
   * principal from a strategy the route does not accept. A replaced `IAuthService`
   * without this method simply records no source and every request stays verified.
   * @throws {AuthenticationUnavailableError} When an API-key validator throws
   */
  async authenticateWithSource(request: IRequest): Promise<{
    principal: IPrincipal;
    credential: 'header' | 'cookie' | undefined;
    name: string;
  } | null> {
    for (const strategy of this.strategies) {
      const principal = await strategy.authenticate(request);
      if (principal !== null) {
        return { principal, credential: strategy.credential, name: strategy.name };
      }
    }
    return null;
  }

  /**
   * Verify credentials for login flow (delegates to LocalStrategy).
   * @param request - Optional request for application tenant-scoped lookup
   */
  verifyCredentials(
    credentials: {
      readonly identifier: string;
      readonly secret: string;
    },
    /** Request for application tenant-scoped lookup. @since 0.13.0 */ request?: IRequest,
  ): Promise<IPrincipal | null> {
    return this.localStrategy.verify(credentials.identifier, credentials.secret, request);
  }
}

/**
 * Local strategy for credential-based authentication.
 * Holds the app-supplied verify callback.
 */
export class LocalStrategy {
  private readonly verifyCallback: (
    identifier: string,
    secret: string,
    /** Request for application tenant-scoped lookup. @since 0.13.0 */ request?: IRequest,
  ) => Promise<IPrincipal | null>;

  constructor(
    verifyCallback: (
      identifier: string,
      secret: string,
      /** Request for application tenant-scoped lookup. @since 0.13.0 */ request?: IRequest,
    ) => Promise<IPrincipal | null>,
  ) {
    this.verifyCallback = verifyCallback;
  }

  /**
   * Verify credentials by delegating to the app-supplied callback.
   * @param request - Optional request for application tenant-scoped lookup
   */
  verify(
    identifier: string,
    secret: string,
    /** Request for application tenant-scoped lookup. @since 0.13.0 */ request?: IRequest,
  ): Promise<IPrincipal | null> {
    return this.verifyCallback(identifier, secret, request);
  }
}
