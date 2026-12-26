/**
 * JWT authentication strategy.
 *
 * @module
 */

import type { IAuthStrategy, IJwtService, IPrincipal, IRequest } from '@setu-ts/common';
import type { IAccessTokenRevocationStore } from '../stores/access-token-revocation-store.ts';
import { parseActClaim, parseScopeClaim } from '../resource-server/claims.ts';
import { AuthPluginConfigurationError } from '../errors.ts';
import { runAuthCheck } from '../utils/auth-check.ts';
import type { RunAuthCheck } from '../utils/auth-check.ts';

/**
 * JWT strategy options.
 */
export interface JwtStrategyOptions {
  readonly jwtService: IJwtService;
  /** Token header; Cookie in any case is refused because it is ambient. */
  readonly header?: string;
  readonly scheme?: string;
  /** Verified tenant claim; absent disables binding. @since 0.13.0 */
  readonly tenantClaim?: string;
  readonly accessTokenRevocationStore?: IAccessTokenRevocationStore;
  /** Runs the revocation read; the ambient timers bound it when omitted. */
  readonly check?: RunAuthCheck;
}

/**
 * JWT authentication strategy that extracts Bearer tokens from headers.
 */
export class JwtStrategy implements IAuthStrategy {
  readonly name = 'jwt';
  readonly credential = 'header' as const;
  private readonly jwtService: IJwtService;
  private readonly header: string;
  private readonly scheme: string;
  private readonly tenantClaim: string | undefined;
  private readonly accessTokenRevocationStore: IAccessTokenRevocationStore | undefined;
  private readonly check: RunAuthCheck;

  /**
   * @param options - Token verifier and header configuration
   * @throws {AuthPluginConfigurationError} When the token header is Cookie
   */
  constructor(options: JwtStrategyOptions) {
    this.jwtService = options.jwtService;
    this.tenantClaim = options.tenantClaim;
    this.header = options.header ?? 'authorization';
    if (this.header.toLowerCase() === 'cookie') {
      throw new AuthPluginConfigurationError('JWT header must not be Cookie');
    }
    // Lowercased once: the request's scheme is compared lowercased, so a
    // configured `'Token'` would otherwise refuse every token sent with it.
    this.scheme = (options.scheme ?? 'bearer').toLowerCase();
    this.accessTokenRevocationStore = options.accessTokenRevocationStore;
    this.check = options.check ?? runAuthCheck;
  }

  /**
   * Extract and verify JWT, refusing unusable subjects and tenant mismatches.
   * @throws {AuthCheckError} When the revocation store does not say whether a
   *   valid token was revoked
   */
  async authenticate(request: IRequest): Promise<IPrincipal | null> {
    const authHeader = request.headers.get(this.header);
    if (!authHeader) {
      return null;
    }

    // Check for correct scheme
    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0].toLowerCase() !== this.scheme) {
      return null;
    }

    const token = parts[1];
    if (!token) {
      return null;
    }

    let payload: Record<string, unknown>;
    try {
      payload = await this.jwtService.verify<Record<string, unknown>>(token);
    } catch {
      return null; // An invalid token
    }
    if (payload.type === 'refresh') {
      return null;
    }
    const store = this.accessTokenRevocationStore;
    const jti = payload.jti;
    if (payload.type === 'access' && typeof jti === 'string' && store !== undefined) {
      // Outside the catch above: a store that is down has not refused the token.
      const revoked = await this.check('jwt.accessTokenRevocationStore', async () => {
        const answer: unknown = await store.isRevoked(jti);
        if (typeof answer !== 'boolean') throw new TypeError('isRevoked must answer a boolean');
        return answer;
      });
      if (revoked) return null;
    }

    // Map JWT claims to IPrincipal (conditionally include optional fields
    // via spread to satisfy exactOptionalPropertyTypes)
    const id = payload.sub;
    if (typeof id !== 'string' || id.length === 0) {
      return null;
    }
    if (this.tenantClaim !== undefined) {
      const tenant = payload[this.tenantClaim];
      if (
        request.tenant === undefined
          ? Object.hasOwn(payload, this.tenantClaim)
          : typeof tenant !== 'string' || tenant !== request.tenant.id
      ) {
        return null;
      }
    }
    const roles = this.getArrayClaim(payload, 'roles');
    const permissions = this.getArrayClaim(payload, 'permissions');
    const scopes = parseScopeClaim(payload);
    const act = parseActClaim(payload);
    if (!act.ok) {
      // A present but malformed `act` refuses the token: delegation that
      // cannot be identified must not pass as a direct user token (M132 §3.9).
      return null;
    }
    const claims = this.buildClaims(payload);

    const principal: IPrincipal = {
      id,
      ...(roles ? { roles } : {}),
      ...(permissions ? { permissions } : {}),
      ...(scopes === undefined ? {} : { scopes }),
      ...(act.actor === undefined ? {} : { actor: act.actor }),
      ...(claims ? { claims } : {}),
    };

    return principal;
  }

  /**
   * Extract a string array claim from payload.
   */
  private getArrayClaim(
    payload: Record<string, unknown>,
    key: string,
  ): readonly string[] | undefined {
    const value = payload[key];
    if (Array.isArray(value) && value.every((v): v is string => typeof v === 'string')) {
      return value;
    }
    return undefined;
  }

  /**
   * Build claims object from payload (excluding standard claims).
   */
  private buildClaims(payload: Record<string, unknown>): Record<string, unknown> | undefined {
    const standardClaims = [
      'sub',
      'roles',
      'permissions',
      'iat',
      'exp',
      'nbf',
      'aud',
      'iss',
      'type',
      'jti',
    ];
    const claims: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(payload)) {
      if (!standardClaims.includes(key)) {
        claims[key] = value;
      }
    }

    return Object.keys(claims).length > 0 ? claims : undefined;
  }
}
