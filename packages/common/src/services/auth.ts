/**
 * Authentication contracts, fulfilled by the AuthPlugin under
 * `CAPABILITIES.AUTH` and `CAPABILITIES.JWT`.
 *
 * @module
 */

import type { IRequest } from '../http.ts';

/**
 * The actor a delegated token was issued for (RFC 8693 `act`).
 *
 * This is the CURRENT actor from the outermost `act` claim, never a prior
 * actor nested inside it: RFC 8693 §4.1 makes only the outermost value the
 * party acting now.
 *
 * @since 0.12.0
 */
export interface IPrincipalActor {
  /** The actor's subject: the `act` claim's `sub`, or its `client_id`. */
  readonly id: string;
  /** The `act` claim's own members, excluding `act` itself. */
  readonly claims: Readonly<Record<string, unknown>>;
}

/**
 * The authenticated identity attached to a request by authentication
 * middleware.
 *
 * @since 0.1.0
 */
export interface IPrincipal {
  /** Stable subject identifier. */
  readonly id: string;
  /** Role names held by the principal. */
  readonly roles?: readonly string[];
  /** Permission names held by the principal. */
  readonly permissions?: readonly string[];
  /**
   * OAuth 2.0 scopes granted to the token (RFC 8693 §4.2, RFC 9068 §2.2.3).
   *
   * These are NOT the tenant or organisation grants `@setu-ts/auth-plugin`'s
   * scoped RBAC calls "scopes" (M110b): a scope here is a permission string a
   * resource server enforces with `requireScopes`.
   */
  readonly scopes?: readonly string[];
  /**
   * The actor this token was issued for when it is a delegated token
   * (RFC 8693 `act`). Absent for a direct user token.
   */
  readonly actor?: IPrincipalActor;
  /** Additional claims from the credential. */
  readonly claims?: Readonly<Record<string, unknown>>;
}

/**
 * Options accepted when signing a JWT.
 *
 * @since 0.1.0
 */
export interface JwtSignOptions {
  /**
   * Token lifetime (e.g. `"1h"`, `"7d"`), at least one second. Left out, a token
   * whose payload has no `exp` ends after 15 minutes. `"never"` (0.15.0) signs a
   * token that does not end: only changing the key ends it.
   */
  readonly expiresIn?: string;
  /** Token audience; left out, the service's own. */
  readonly audience?: string;
  /** Token issuer; left out, the service's own. */
  readonly issuer?: string;
}

/**
 * JWT sign/verify service.
 *
 * @example
 * ```typescript
 * const jwt = ctx.services.get<IJwtService>(CAPABILITIES.JWT);
 * const token = await jwt.sign({ sub: user.id, roles: user.roles });
 * const payload = await jwt.verify<TokenPayload>(token);
 * ```
 * @since 0.1.0
 */
export interface IJwtService {
  /**
   * Signs a payload into a JWT.
   *
   * @param payload - Claims to embed; `exp`, `nbf` and `iat` must be finite numbers,
   *   and `sub`, `iss`, `jti` and `aud` non-empty text (`aud` may be a list of it)
   * @param options - Expiry, audience, issuer
   * @returns The signed token
   * @throws {TypeError} If one of these claims or an option is present but unusable, or
   *   `expiresIn` is given beside a payload `exp`
   */
  sign(payload: Readonly<Record<string, unknown>>, options?: JwtSignOptions): Promise<string>;
  /**
   * Verifies a token's signature and validity window.
   *
   * @typeParam T - The expected payload shape
   * @param token - The token to verify
   * @returns The verified payload; a token without `exp` is accepted, so check for one if you need it
   * @throws {Error} If the token is invalid, expired, or tampered with
   */
  verify<T = Readonly<Record<string, unknown>>>(token: string): Promise<T>;
  /**
   * Decodes a token without verifying it. Never trust the result for
   * authorization decisions.
   *
   * @typeParam T - The expected payload shape
   * @param token - The token to decode
   * @returns The decoded payload, or `null` when malformed
   */
  decode<T = Readonly<Record<string, unknown>>>(token: string): T | null;
}

/**
 * Role definition for RBAC configuration.
 *
 * @since 0.1.0
 */
export interface RoleDefinition {
  /** Permissions granted by this role. */
  readonly permissions?: readonly string[];
  /** Role names this role inherits from (transitive). */
  readonly inherits?: readonly string[];
}

/**
 * RBAC configuration for role hierarchy and permissions.
 *
 * @since 0.1.0
 */
export interface RbacConfig {
  /** Role definitions keyed by role name. */
  readonly roles: Readonly<Record<string, RoleDefinition>>;
}

/**
 * Authentication strategy interface. Implementations extract credentials
 * from a request and return a principal, or `null` if the strategy
 * does not apply.
 *
 * @since 0.1.0
 */
export interface IAuthStrategy {
  /** Strategy name for identification. */
  readonly name: string;
  /**
   * Where this strategy reads its credential. `'header'` — a credential the client sends explicitly (a bearer or
   * API-key header); `'cookie'` — one the browser attaches by itself (a session cookie). Read by form CSRF: only a
   * request authenticated by a `'header'` strategy may skip the synchronizer-token check. When absent, no credential
   * source is recorded: form CSRF still verifies the request (fail closed), and the request satisfies only
   * `requireAuth({ credentials: 'any' })` — declare it to satisfy a `'cookie'` or `'header'` restriction.
   *
   * @since 0.10.0
   */
  readonly credential?: 'header' | 'cookie';
  /**
   * Attempt to authenticate the request.
   *
   * @param request - The incoming request
   * @returns The authenticated principal, or `null` if no credentials found
   */
  authenticate(request: IRequest): Promise<IPrincipal | null>;
}

/**
 * Authentication service that coordinates strategies and provides
 * credential verification for login flows.
 *
 * @since 0.1.0
 */
export interface IAuthService {
  /**
   * Run configured passive strategies to authenticate a request.
   *
   * @param request - The incoming request
   * @returns The authenticated principal, or `null` if unauthenticated
   * @throws An authentication-unavailable error when an API-key validator throws;
   * the auth plugin retains its cause and supplies a fixed HTTP 503 hint.
   */
  authenticate(request: IRequest): Promise<IPrincipal | null>;
  /**
   * Verify credentials for a login flow (e.g., username/password). When
   * auth-plugin's `signIn` option and its `local.verify` callback are both
   * configured, a refusal (`null`) is also
   * reported as a `sign-in-failed` / `password` / `invalid-credentials`
   * authentication event — so re-checking a password before a
   * sensitive action records a failed sign-in. The submitted identifier and
   * secret are never carried. The event's delivery is detached: this method
   * answers `null` whether or not listeners are done.
   *
   * @param request - Optional request for application tenant-scoped lookups
   *
   * @param credentials - The credentials to verify
   * @returns The authenticated principal, or `null` if invalid
   * @throws When the application's callback throws. auth-plugin turns a recognised outage into
   *   `BackendUnavailableError` (503) or `BackendOutcomeUnknownError` (504)
   */
  verifyCredentials(
    credentials: {
      readonly identifier: string;
      readonly secret: string;
    },
    /** Request for application tenant-scoped lookup. @since 0.13.0 */ request?: IRequest,
  ): Promise<IPrincipal | null>;
}

/**
 * Authorization service for RBAC with role hierarchy.
 *
 * @since 0.1.0
 */
export interface IAuthorizationService {
  /**
   * Check if a principal has a specific role (including inherited roles).
   *
   * @param principal - The principal to check
   * @param role - The role name to check
   * @returns `true` if the principal has the role
   */
  hasRole(principal: IPrincipal, role: string): boolean;
  /**
   * Check if a principal has a specific permission (direct or via role hierarchy).
   *
   * @param principal - The principal to check
   * @param permission - The permission to check
   * @returns `true` if the principal has the permission
   */
  hasPermission(principal: IPrincipal, permission: string): boolean;
  /**
   * Check if a principal has any of the specified roles.
   *
   * @param principal - The principal to check
   * @param roles - The role names to check
   * @returns `true` if the principal has any of the roles
   */
  hasAnyRole(principal: IPrincipal, roles: readonly string[]): boolean;
  /**
   * Check if a principal has all of the specified permissions.
   *
   * @param principal - The principal to check
   * @param permissions - The permission names to check
   * @returns `true` if the principal has all permissions
   */
  hasAllPermissions(principal: IPrincipal, permissions: readonly string[]): boolean;
}
