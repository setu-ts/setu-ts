/**
 * Authentication service that coordinates strategies.
 *
 * @module
 */

import type {
  IAuthService,
  IAuthStrategy,
  IPrincipal,
  IRequest,
  IRequestContext,
} from '@setu-ts/common';
import { AUTHENTICATION_FAILURE_STATE_KEY } from '@setu-ts/common';
import type { AuthenticationFailure } from '@setu-ts/common';
import type { AuthEventSource } from '../events/auth-events.ts';
import { AuthCheckError } from '../utils/auth-check.ts';
import { isUnavailable } from '../errors.ts';
import { checkedPrincipal } from '../utils/principal.ts';
import { callStore } from '../utils/store-fault.ts';

/** The application callback behind a built-in strategy, as an error names it. */
const CALLBACKS: ReadonlyMap<string, string> = new Map([
  ['api-key', 'apiKey.validate'],
  ['session', 'session.toPrincipal'],
]);

/**
 * Authentication service implementing IAuthService.
 * Coordinates passive strategies for authenticate and delegates
 * credential verification to the local strategy.
 */
export class AuthService implements IAuthService {
  private readonly strategies: readonly IAuthStrategy[];
  private readonly localStrategy: LocalStrategy;
  private readonly recordExtraAudience: ((ctx: IRequestContext) => void) | undefined;
  /**
   * The authentication event source, when `signIn` is configured:
   * `verifyCredentials` reports a refused password through it. Absent
   * otherwise — there is then no source to report to.
   * @since 0.14.0
   */
  private readonly events: AuthEventSource | undefined;
  private readonly reportFailure: (source: string, error: unknown) => void;

  constructor(
    strategies: readonly IAuthStrategy[],
    localStrategy: LocalStrategy,
    recordExtraAudience?: (ctx: IRequestContext) => void,
    /**
     * The event source a refused password is reported through, when `signIn`
     * configured one. The plugin passes the source it registers
     * under `CAPABILITIES.AUTH_EVENTS`; never resolve one from the registry.
     * @since 0.14.0
     */
    events?: AuthEventSource,
    /** Logs why a strategy failed, best-effort. @since 0.15.0 */
    reportFailure: (source: string, error: unknown) => void = () => {},
  ) {
    this.strategies = strategies;
    this.localStrategy = localStrategy;
    this.recordExtraAudience = recordExtraAudience;
    this.events = events;
    this.reportFailure = reportFailure;
  }

  /**
   * Run configured passive strategies in order.
   * First non-null principal wins, null if none match.
   * A credential a store could not check counts as no match here, and is logged.
   * @throws {AuthenticationUnavailableError} When an API-key validator fails or does not answer in time
   * @throws {InvalidPrincipalError} When a strategy answers with an unusable user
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
   * authentication, and the matching strategy's `name` together with the principal it
   * authenticated under `AUTHENTICATED_STRATEGY_STATE_KEY` so `requireAuth({ strategies })`
   * can refuse a principal from a strategy the route does not accept. A replaced
   * `IAuthService` without this method simply records no source and every request stays
   * verified.
   * When the plugin installs a per-host resource surface, the accepted extra
   * audience is recorded before the strategies run (the issuer strategy reads
   * it from the request), so every entry point that reaches this method — the
   * global middleware, a route-level `authMiddleware()`, and an excluded path —
   * records it. The recorder is skipped when no context is passed, which is the
   * case for a replaced `IAuthService` and for direct `authenticate` callers.
   *
   * A credential that could not be checked does not end the chain: another valid
   * credential on the request still counts. It is recorded under
   * `AUTHENTICATION_FAILURE_STATE_KEY`, so a guard that then finds no user, or
   * not the one it needs, answers `503`. Any other throw ends the chain, so a
   * strategy that throws to refuse cannot be overtaken by a later one.
   * @throws {AuthenticationUnavailableError} When an API-key validator fails or does not answer in time
   * @throws {InvalidPrincipalError} When a strategy answers with an unusable user
   */
  async authenticateWithSource(
    request: IRequest,
    ctx?: IRequestContext,
  ): Promise<{
    principal: IPrincipal;
    credential: 'header' | 'cookie' | undefined;
    name: string;
  } | null> {
    // Record the accepted extra audience before the strategies run: the issuer
    // strategy reads it from the request during verification. The recorder is
    // only installed when a per-host resource surface exists and an issuer
    // strategy consumes it, so a non-issuer service never runs the predicate.
    if (ctx !== undefined && this.recordExtraAudience !== undefined) {
      this.recordExtraAudience(ctx);
    }
    for (const strategy of this.strategies) {
      const source = CALLBACKS.get(strategy.name) ?? `the '${strategy.name}' strategy`;
      let principal: IPrincipal | null;
      try {
        principal = checkedPrincipal(await strategy.authenticate(request), source);
      } catch (error) {
        if (!(error instanceof AuthCheckError)) {
          if (!isUnavailable(error)) this.reportFailure(source, error);
          throw error;
        }
        ctx?.state.set(
          AUTHENTICATION_FAILURE_STATE_KEY,
          'unavailable' satisfies AuthenticationFailure,
        );
        if (!error.reported) this.reportFailure(error.source, error.cause);
        continue;
      }
      if (principal !== null) {
        return { principal, credential: strategy.credential, name: strategy.name };
      }
    }
    return null;
  }

  /**
   * Verify credentials for login flow (delegates to LocalStrategy).
   *
   * A refused password is reported through the authentication event source
   * once the refusal is decided — the most common failed sign-in an
   * audit trail records — and the event never carries the submitted identifier
   * or secret. A COMPLETED sign-in is not reported here: the login handler
   * calls `signIn` next, and that reports `signed-in/password`; reporting it
   * here as well would double every password sign-in.
   * @param request - Optional request for application tenant-scoped lookup
   * @throws {InvalidPrincipalError} When `local.verify` answers with an unusable user
   * @throws A recognised outage of `local.verify`: `BackendUnavailableError` (503) when it
   *   is known that nothing was sent, such as a refused connection;
   *   `BackendOutcomeUnknownError` (504) for any other lost connection or timeout, because
   *   the call may have been applied — the original error is the `cause`. An error
   *   that carries its own HTTP status, and one that is not recognised, is rethrown
   *   unchanged. No `sign-in-failed` event is emitted for a thrown error
   */
  async verifyCredentials(
    credentials: {
      readonly identifier: string;
      readonly secret: string;
    },
    /** Request for application tenant-scoped lookup. @since 0.13.0 */ request?: IRequest,
  ): Promise<IPrincipal | null> {
    const principal = checkedPrincipal(
      await callStore('auth-plugin: local.verify', () =>
        this.localStrategy.verify(credentials.identifier, credentials.secret, request),
      ),
      'local.verify',
    );
    // Success reports nothing here (see above): `signIn` reports it.
    if (principal !== null) return principal;
    // The refusal reports through the source — never the submission.
    // The tenant is carried only when the request already resolved one, the
    // same resolution the sign-in owner uses (`ctx.request?.tenant`); the
    // `request` here IS the IRequest the middleware resolved it onto. No
    // `userId`: the server knows no identity independently of the submission.
    // An unconfigured `local` always refuses, and a configuration is not a
    // failed attempt, so that case reports nothing. A callback that threw
    // never reaches here: its error, classified by `callStore`, leaves the
    // method at the `await`.
    // The emission is detached (the source owns the delivery), so the route
    // answers at once however slow the listeners are.
    if (this.localStrategy.configured && this.events !== undefined) {
      this.events.emit({
        type: 'sign-in-failed',
        method: 'password',
        reason: 'invalid-credentials',
        ...(request?.tenant === undefined ? {} : { tenantId: request.tenant.id }),
      });
    }
    return principal;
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
  /**
   * Whether the application supplied `verifyCallback`. The default
   * strategy always refuses, and a refusal of an unconfigured password
   * sign-in is a configuration, not a failed attempt, so `verifyCredentials`
   * reports nothing for it.
   * @since 0.14.0
   */
  readonly configured: boolean;

  constructor(
    verifyCallback: (
      identifier: string,
      secret: string,
      /** Request for application tenant-scoped lookup. @since 0.13.0 */ request?: IRequest,
    ) => Promise<IPrincipal | null>,
    /**
     * Whether the callback is the application's: `false` marks the always-
     * refusing default, whose refusal reports no failed sign-in.
     * @since 0.14.0
     */
    configured = false,
  ) {
    this.verifyCallback = verifyCallback;
    this.configured = configured;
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
