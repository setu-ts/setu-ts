/**
 * Authentication strategy for access tokens from an outside issuer. Internal:
 * built by `AuthPlugin` from `AuthPluginOptions.issuers`.
 *
 * Flow: header → unverified decode for `iss` only → configuration lookup →
 * {@linkcode JwtVerifier}. Nothing from the unverified payload is used except
 * `iss` as a lookup key into configuration. Every failure returns `null` so the
 * chain continues, and is reported with a fixed reason code — never the token.
 *
 * The signature and claim checks live in `JwtVerifier`, shared with the sign-in
 * callback (M100c), so an ID token from a provider cannot be verified to a
 * different standard than an access token from that same provider.
 *
 * @module
 */

import type { IAuthStrategy, IPrincipal, IRequest, IRuntimeServices } from '@setu-ts/common';
import type { IssuerKeySet } from '../issuers/key-set-cache.ts';
import type { CompiledIssuer } from '../issuers/trusted-issuer.ts';
import { decodeJsonSegment, JwtVerifier } from '../issuers/jwt-verifier.ts';
import { parseActClaim, parseScopeClaim } from '../resource-server/claims.ts';
import { extraAudienceOf } from '../resource-server/extra-audience.ts';
import { AuthPluginConfigurationError, InvalidPrincipalError } from '../errors.ts';
import { checkedPrincipal } from '../utils/principal.ts';
import { bearerTokenOf } from './bearer-token.ts';

/** Reports why a token was refused. `reason` is a fixed code. */
export type TokenRefusalReporter = (issuer: string, reason: string) => void;

/** One configured issuer with its key-set cache. */
export interface IssuerBinding {
  readonly issuer: CompiledIssuer;
  readonly keySet: IssuerKeySet;
}

/** Options for {@link IssuerStrategy}. */
export interface IssuerStrategyOptions {
  readonly bindings: readonly IssuerBinding[];
  readonly runtime: IRuntimeServices;
  readonly report: TokenRefusalReporter;
  /** Token header; Cookie in any case is refused because it is ambient. */
  readonly header?: string;
  readonly scheme?: string;
  /**
   * Set when the resource server publishes per-host resources (M143l §3.7).
   * When present, the request's accepted extra audience — recorded by the auth
   * middleware from the proxy-aware origin — is an accepted `aud` in addition
   * to the configured `audience`, so a token for one tenant host is refused on
   * every other host (the RFC 8707 binding).
   */
  readonly perHostAudience?: boolean;
}

/**
 * Strategy verifying tokens against each configured issuer's published keys.
 */
export class IssuerStrategy implements IAuthStrategy {
  readonly name = 'issuers';
  readonly credential = 'header' as const;
  readonly #byIssuer: ReadonlyMap<string, IssuerBinding>;
  readonly #verifiers: ReadonlyMap<string, JwtVerifier>;
  readonly #report: TokenRefusalReporter;
  readonly #header: string;
  readonly #scheme: string;
  readonly #perHostAudience: boolean;

  /**
   * @param options - Bindings, runtime, reporter, and the header/scheme to read
   * @throws {AuthPluginConfigurationError} When the token header is Cookie
   */
  constructor(options: IssuerStrategyOptions) {
    this.#byIssuer = new Map(options.bindings.map((binding) => [binding.issuer.issuer, binding]));
    // One verifier per issuer: it owns the key-set reference, the algorithm
    // allowlist, the audience and the clock tolerance, so routing to the right
    // verifier is the same lookup that routes the token.
    this.#verifiers = new Map(
      options.bindings.map((binding) => [
        binding.issuer.issuer,
        new JwtVerifier({
          keySet: binding.keySet,
          runtime: options.runtime,
          algorithms: binding.issuer.algorithms,
          audience: binding.issuer.audiences,
          clockToleranceSec: binding.issuer.clockToleranceSec,
          requireAccessTokenType: binding.issuer.requireAccessTokenType,
        }),
      ]),
    );
    this.#report = options.report;
    this.#header = options.header ?? 'authorization';
    this.#perHostAudience = options.perHostAudience ?? false;
    if (this.#header.toLowerCase() === 'cookie') {
      throw new AuthPluginConfigurationError('Issuer header must not be Cookie');
    }
    this.#scheme = (options.scheme ?? 'bearer').toLowerCase();
  }

  /**
   * Verifies a bearer token from a configured issuer.
   *
   * @param request - The incoming request
   * @returns The principal, or `null` to continue the chain
   */
  async authenticate(request: IRequest): Promise<IPrincipal | null> {
    const compact = bearerTokenOf(request.headers.get(this.#header), this.#scheme);
    if (compact === undefined) {
      return null;
    }
    const segments = compact.split('.');
    if (segments.length !== 3) {
      return null;
    }
    // `iss` is read unverified for exactly one purpose: choosing which
    // configured issuer verifies the token. It is never trusted as a fact.
    const payload = decodeJsonSegment(segments[1]);
    const iss = payload?.iss;
    if (payload === null || typeof iss !== 'string') {
      return null;
    }
    const binding = this.#byIssuer.get(iss);
    if (binding === undefined) {
      return null;
    }
    const verifier = this.#verifiers.get(iss);
    // `#byIssuer` and `#verifiers` are built from the same list, so this cannot
    // be undefined; guarded so a future edit that desynchronises them fails
    // closed (anonymous) rather than throwing inside the strategy chain.
    if (verifier === undefined) {
      return null;
    }

    // One try/catch around verification AND the application's mapping, exactly as
    // before the extraction: a throw anywhere in here must not escape into the
    // strategy chain, which would turn a refused token into a 500.
    try {
      // The per-call extra audience (M143l §3.7, revised): the request's
      // accepted extra audience, recorded by the auth middleware from the
      // proxy-aware origin the challenge and metadata use. Absent when the
      // request's resource is the fixed value, so a token for one tenant host
      // is refused on every other host.
      const extraAudience = this.#perHostAudience ? extraAudienceOf(request) : undefined;
      const outcome = await verifier.verify(compact, extraAudience);
      if (outcome.ok === false) {
        this.#report(binding.issuer.name, outcome.reason);
        return null;
      }
      // Keycloak marks an ID token with `typ: "ID"` in its claims. Refused on the
      // bearer path: an ID token is an assertion for the client, not a grant to
      // call this API, and one handed out as `id_token_hint` would otherwise
      // authenticate here until it expires.
      if (outcome.claims.typ === 'ID') {
        this.#report(binding.issuer.name, 'id-token-as-bearer');
        return null;
      }
      // A malformed `act` is refused before the application maps claims: a
      // delegated token whose actor cannot be identified must not pass as a
      // direct user token (M132 §3.9).
      const act = parseActClaim(outcome.claims);
      if (!act.ok) {
        this.#report(binding.issuer.name, 'act-malformed');
        return null;
      }
      const tenantClaim = binding.issuer.tenantClaim;
      if (tenantClaim !== undefined) {
        const tenant = outcome.claims[tenantClaim];
        if (
          request.tenant === undefined
            ? Object.hasOwn(outcome.claims, tenantClaim)
            : typeof tenant !== 'string' || tenant !== request.tenant.id
        ) {
          this.#report(binding.issuer.name, 'tenant-mismatch');
          return null;
        }
      }
      const principal = checkedPrincipal(
        await binding.issuer.toPrincipal(outcome.claims),
        `issuers['${binding.issuer.name}'].toPrincipal`,
      );
      if (principal === null) {
        return null;
      }
      // The application's own mapping wins: only fill a member it left absent.
      // Read once and written back explicitly: a mapper may return an object whose
      // `scopes` is inherited or non-enumerable, which the spread below would drop,
      // turning a scoped token into an unconfined one.
      const mappedScopes = principal.scopes;
      const scopes = mappedScopes === undefined ? parseScopeClaim(outcome.claims) : mappedScopes;
      return {
        ...principal,
        ...(scopes === undefined ? {} : { scopes }),
        ...(principal.actor === undefined && act.actor !== undefined ? { actor: act.actor } : {}),
      };
    } catch (error) {
      // The mapper answered with an unusable user: the application's mistake,
      // which `authMiddleware` logs. It is not a refused token.
      if (error instanceof InvalidPrincipalError) throw error;
      this.#report(binding.issuer.name, 'verification-error');
      return null;
    }
  }
}
