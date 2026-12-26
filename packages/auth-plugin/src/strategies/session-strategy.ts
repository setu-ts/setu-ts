/**
 * Session authentication strategy.
 *
 * Reads the session cookie through `ISessionService.fromHeaders` and maps the
 * opened {@linkcode SessionView} to a principal through the caller-supplied
 * `toPrincipal` callback. Internal to the plugin: configured through
 * `AuthPluginOptions.session`, never barrel-exported.
 *
 * @module
 */

import type { IPrincipal, IRequest, ISessionService, SessionView } from '@setu-ts/common';

import { runAuthCheck } from '../utils/auth-check.ts';
import type { RunAuthCheck } from '../utils/auth-check.ts';
import { checkedPrincipal } from '../utils/principal.ts';

/**
 * Options accepted by {@linkcode SessionStrategy}.
 */
export interface SessionStrategyOptions {
  /** The session service that opens the cookie (resolved from `ctx.services`). */
  readonly sessionService: ISessionService;
  /**
   * Maps an opened session to the principal it carries. Return `null` when the
   * session holds no identity — the strategy then yields and the chain
   * continues.
   */
  readonly toPrincipal: (view: SessionView) => IPrincipal | null;
  /** Runs both reads; the ambient timers bound them when omitted. */
  readonly check?: RunAuthCheck;
}

/**
 * Internal session authentication strategy.
 *
 * Authenticates a request by reading the session cookie through
 * `ISessionService.fromHeaders` and mapping the opened {@linkcode SessionView}
 * to a principal through the caller-supplied `toPrincipal` callback.
 *
 * `authenticate` returns `null` when the request carries no usable session
 * (absent cookie, unopenable envelope, expired, or revoked) or when
 * `toPrincipal` says the session carries no identity — in both cases the
 * strategy chain continues with the next strategy.
 *
 * Internal to the plugin: configured through `AuthPluginOptions.session`,
 * never barrel-exported.
 */
export class SessionStrategy {
  /** Strategy name for identification. */
  readonly name = 'session';
  readonly credential = 'cookie' as const;
  private readonly sessionService: ISessionService;
  private readonly toPrincipal: (view: SessionView) => IPrincipal | null;
  private readonly check: RunAuthCheck;

  constructor(options: SessionStrategyOptions) {
    this.sessionService = options.sessionService;
    this.toPrincipal = options.toPrincipal;
    this.check = options.check ?? runAuthCheck;
  }

  /**
   * Open the session from the request's headers and map it to a principal.
   *
   * @param request - The incoming request
   * @returns The authenticated principal, or `null` when no session opened or
   *   `toPrincipal` returned `null`
   * @throws {AuthCheckError} When the session store or `toPrincipal` fails
   * @throws {InvalidPrincipalError} When `toPrincipal` answers with an unusable user
   */
  async authenticate(request: IRequest): Promise<IPrincipal | null> {
    const view = await this.check('the session store', () =>
      this.sessionService.fromHeaders(request.headers),
    );
    if (view === null) {
      return null;
    }
    return await this.check('session.toPrincipal', async () =>
      checkedPrincipal(await this.toPrincipal(view), 'session.toPrincipal'),
    );
  }
}
