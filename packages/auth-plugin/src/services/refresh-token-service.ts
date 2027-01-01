/**
 * Refresh token service — issues, rotates, and revokes refresh tokens.
 *
 * @module
 */

import type { IJwtService, IPrincipal, IRuntimeServices } from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import type { RefreshPrincipal, SessionStamp } from '../interfaces/index.ts';
import { digestSessionStamp } from '../sign-in/session-stamp.ts';
import { constantTimeEquals } from '../mfa/totp-codes.ts';
import { decodeBase64Url, encodeBase64Url } from '../utils/base64url.ts';
import { parseDuration } from '../utils/duration.ts';
import { familyOfTokenId } from './refresh-family.ts';
import type { RefreshTokenRecord, RefreshTokenStore } from '../stores/refresh-token-store.ts';
import type { IAccessTokenRevocationStore } from '../stores/access-token-revocation-store.ts';
import { isScopeToken } from '../resource-server/claims.ts';
import { InvalidPrincipalError } from '../errors.ts';
import { checkedSnapshot, principalProblem } from '../utils/principal.ts';
import { optionalText, requireMethods } from '../utils/options.ts';
import { storeAnswer } from '../utils/store-answer.ts';
import { callStore } from '../utils/store-fault.ts';
import { DEFAULT_TOKEN_LIFETIME } from './jwt-service.ts';

/**
 * The `scope` claim a minted access token carries for a principal's OAuth
 * scopes. Only valid RFC 6749 scope tokens are written: a value with a space
 * would split into several scopes when parsed back, granting more than the
 * principal held, so it is dropped (failing closed). Only a principal without
 * `scopes` writes no claim: an empty list writes `scope: ''`, which reads back
 * as confined with nothing granted.
 */
function scopeClaimOf(principal: IPrincipal): { readonly scope?: string } {
  const { scopes } = principal;
  return scopes === undefined ? {} : { scope: scopes.filter(isScopeToken).join(' ') };
}

/**
 * The claim names this service or `JwtService` writes itself. A custom claim
 * with one of these names is dropped, so it can never become a role, a scope,
 * an actor or a lifetime.
 */
const OWNED_CLAIMS: ReadonlySet<string> = new Set([
  'sub',
  'roles',
  'permissions',
  'act',
  'scope',
  'scp',
  'type',
  'jti',
  'iat',
  'exp',
  'nbf',
  'aud',
  'iss',
]);

/** The principal's custom claims, without the names {@linkcode OWNED_CLAIMS} reserves. */
function customClaimsOf(principal: IPrincipal): Record<string, unknown> {
  const claims: unknown = principal.claims;
  if (typeof claims !== 'object' || claims === null || Array.isArray(claims)) return {};
  return Object.fromEntries(Object.entries(claims).filter(([name]) => !OWNED_CLAIMS.has(name)));
}

/**
 * Options for constructing a RefreshTokenService.
 */
export interface RefreshTokenOptions {
  /** The JWT service used to sign/verify tokens. */
  readonly jwt: IJwtService;
  /** The store backing refresh tokens. */
  readonly store: RefreshTokenStore;
  /** Runtime services for random bytes and clock. */
  readonly runtime: IRuntimeServices;
  /**
   * Optional access token options (passed through to jwt.sign).
   *
   * `audience` and `issuer` name the parties of the access token alone. The
   * refresh token comes back to this service, so it always carries the
   * `jwt.audience` and `jwt.issuer` this service verifies.
   */
  readonly accessToken?: {
    /**
     * Access token lifetime (default: '15m'), at least one second. Read at
     * construction, so a shorter, empty, non-text or unreadable value throws
     * there. A token already minted keeps the lifetime it was minted with.
     */
    readonly expiresIn?: string;
    readonly audience?: string;
    readonly issuer?: string;
  };
  /**
   * Refresh token lifetime (default: '7d'). Each rotation starts a new one,
   * capped by {@linkcode refreshTokenFamilyMaxAge}. At least one second.
   */
  readonly refreshTokenExpiresIn?: string;
  /**
   * Re-reads the user at every refresh, so a refreshed access token carries the
   * user's CURRENT roles and permissions rather than those of the first sign-in.
   * It receives the principal the presented token was minted for.
   *
   * - A returned principal's `roles`, `permissions` and `claims` are minted and
   *   are what the next refresh receives; its `id` must equal the stored one,
   *   and the stored `id` is the one minted. A resolver that rebuilds `claims`
   *   must copy `amr` when `requireMfa()` guards a route, or the refreshed token
   *   is refused there. The token's `scopes` and `actor`
   *   always stay the stored
   *   principal's: a resolver cannot widen a scope-confined token, narrow its
   *   scopes, or turn a delegated token into the user. Refusing the refresh
   *   (below) is the only way to end a granted scope.
   * - `null` (a disabled or deleted user, a changed session stamp), or a
   *   principal with a different `id`, refuses the refresh and revokes the whole
   *   token family, and its paired access tokens when
   *   {@linkcode accessTokenRevocationStore} is set; `refresh()` returns `null`.
   * - A throw rejects `refresh()` and revokes nothing, so a user-store outage does
   *   not sign every user out. A recognised outage becomes a 503 or 504 error with
   *   the original as `cause`; any other error is unchanged.
   *
   * Required. `(stored) => stored` keeps the issue-time snapshot and must be
   * written out to choose it.
   *
   * @since 0.14.0
   */
  readonly resolvePrincipal: RefreshPrincipal;
  /**
   * The absolute lifetime of one sign-in's refresh-token family (default:
   * '30d'), fixed at `issue()`. Rotation never extends it: each successor's
   * record and JWT expire at the earlier of `refreshTokenExpiresIn` from now
   * and the family's end, and a family past its end cannot refresh.
   *
   * @since 0.14.0
   */
  readonly refreshTokenFamilyMaxAge?: string;
  /**
   * Optional shared store for invalidating paired access tokens at logout or
   * refresh-token replay. Its entries last as long as an access token.
   */
  readonly accessTokenRevocationStore?: IAccessTokenRevocationStore;
  /**
   * The session stamp (the same function as `signIn.sessionStamp` or
   * `accounts.sessionStamp`). `issue()` records a digest of the principal's
   * stamp; `refresh()` reads it again for the principal `resolvePrincipal`
   * returned and, when it differs, refuses and revokes the whole family as a
   * `null` principal does — so a password reset that changes the stamp ends
   * every refresh-token family of that user. A reader that throws rejects
   * `refresh()` as a throwing `resolvePrincipal` does and revokes nothing. Omitted, nothing is recorded or
   * compared. Enabling it on a running service ends families issued before,
   * for users whose stamp is not `null`.
   *
   * @since 0.14.0
   */
  readonly sessionStamp?: SessionStamp;
}

/**
 * A pair of access + refresh tokens issued together.
 */
export interface TokenPair {
  /** Short-lived access token. */
  readonly accessToken: string;
  /** Refresh token (signed JWT with type:'refresh' and jti). */
  readonly refreshToken: string;
}

/**
 * Refresh token service implementing token rotation and revocation.
 *
 * This is NOT an IAuthStrategy and NOT an IAuthService method — it is an
 * app-instantiated service reached directly by the app's login/refresh/logout
 * route handlers.
 */
export class RefreshTokenService {
  private readonly jwt: IJwtService;
  private readonly store: RefreshTokenStore;
  private readonly runtime: IRuntimeServices;
  private readonly accessTokenOptions: {
    readonly expiresIn: string;
    readonly audience?: string;
    readonly issuer?: string;
  };
  private readonly refreshTokenExpiresIn: string;
  private readonly refreshTokenExpiresInMs: number;
  private readonly refreshTokenFamilyMaxAgeMs: number;
  private readonly resolvePrincipal: RefreshPrincipal;
  private readonly accessTokenRevocationStore: IAccessTokenRevocationStore | undefined;
  private readonly accessTokenExpiresInMs: number;
  private readonly sessionStamp: SessionStamp | undefined;

  /**
   * @param options - Service options; `resolvePrincipal` is required
   * @throws {TypeError} When `resolvePrincipal` or `sessionStamp` is not a function,
   *   when `jwt`, `store` or `accessTokenRevocationStore` does not carry the
   *   methods the service calls on it, or `accessToken.expiresIn`,
   *   `refreshTokenExpiresIn` or `refreshTokenFamilyMaxAge` is not a duration
   *   of at least one second, or `runtime` is not an object carrying `now`,
   *   `uuid` and `randomBytes`, or lacks `subtle.digest` while `sessionStamp`
   *   is given
   * @throws {AuthPluginConfigurationError} When `accessToken.audience` or
   *   `accessToken.issuer` is present but blank or not text
   */
  constructor(options: RefreshTokenOptions) {
    if (typeof options.resolvePrincipal !== 'function') {
      throw new TypeError(
        'RefreshTokenService requires resolvePrincipal: a function that re-reads the user at each ' +
          'refresh and returns the current principal, or null to refuse. Pass (stored) => stored to ' +
          'keep the issue-time snapshot',
      );
    }
    this.resolvePrincipal = options.resolvePrincipal;
    if (options.sessionStamp !== undefined && typeof options.sessionStamp !== 'function') {
      throw new TypeError('RefreshTokenService: sessionStamp must be a function');
    }
    this.sessionStamp = options.sessionStamp;
    this.jwt = requireMethods('RefreshTokenService', 'jwt', options.jwt, ['sign', 'verify']);
    this.store = requireMethods('RefreshTokenService', 'store', options.store, [
      'save',
      'get',
      'rotate',
      'revokeFamily',
    ]);
    this.runtime = requireMethods('RefreshTokenService', 'runtime', options.runtime, [
      'now',
      'uuid',
      'randomBytes',
    ]);
    // Only a session stamp is digested; without one, `subtle` is never called.
    if (this.sessionStamp !== undefined) {
      requireMethods('RefreshTokenService', 'runtime.subtle', options.runtime.subtle, ['digest']);
    }
    // Always set and always parsed: a token without `exp` would never end.
    const audience = optionalText(options.accessToken?.audience, 'accessToken.audience');
    const issuer = optionalText(options.accessToken?.issuer, 'accessToken.issuer');
    // Only a value that is left out gets the default; `null` is refused like any other.
    const { expiresIn = DEFAULT_TOKEN_LIFETIME } = options.accessToken ?? {};
    const { refreshTokenExpiresIn = '7d', refreshTokenFamilyMaxAge = '30d' } = options;
    this.accessTokenOptions = {
      expiresIn,
      ...(audience === undefined ? {} : { audience }),
      ...(issuer === undefined ? {} : { issuer }),
    };
    this.accessTokenExpiresInMs = lifetimeOf(
      this.accessTokenOptions.expiresIn,
      'accessToken.expiresIn',
    );
    this.refreshTokenExpiresIn = refreshTokenExpiresIn;
    this.refreshTokenExpiresInMs = lifetimeOf(this.refreshTokenExpiresIn, 'refreshTokenExpiresIn');
    this.refreshTokenFamilyMaxAgeMs = lifetimeOf(
      refreshTokenFamilyMaxAge,
      'refreshTokenFamilyMaxAge',
    );
    this.accessTokenRevocationStore =
      options.accessTokenRevocationStore === undefined
        ? undefined
        : requireMethods(
            'RefreshTokenService',
            'accessTokenRevocationStore',
            options.accessTokenRevocationStore,
            ['revoke'],
          );
  }

  /**
   * Issue a new access + refresh token pair for the given principal.
   *
   * @param given - The signed-in user; a plain copy of its `IPrincipal` members is stored
   * @returns The new pair
   * @throws {InvalidPrincipalError} For an unusable user; nothing is stored
   * @throws A recognised outage of the store or the stamp reader, as
   *   {@linkcode refresh} does; after a 504 the record may have been saved
   */
  async issue(given: IPrincipal): Promise<TokenPair> {
    const principal = checkedSnapshot(given, 'RefreshTokenService.issue()');
    if (principal === null) {
      throw new InvalidPrincipalError(
        'RefreshTokenService.issue()',
        'there is no user; issue tokens only for a known one',
      );
    }
    const familyId = this.runtime.uuid();
    // The stamp is read first, and the family starts at the clock after it: a
    // slow reader cannot eat into the family's lifetime before its first pair.
    const stamp = await this.readStamp(given);
    const issuedAt = this.runtime.now();
    const familyExpiresAt = issuedAt + this.refreshTokenFamilyMaxAgeMs;
    const issued = await this.createPair(principal, familyId, familyExpiresAt, issuedAt, stamp);
    await callStore('auth-plugin: refresh-token store', () => this.store.save(issued.record));
    return issued.pair;
  }

  /** The principal's stamp digest, or `undefined` when no stamp is configured. */
  private async readStamp(principal: IPrincipal): Promise<string | null | undefined> {
    const read = this.sessionStamp;
    if (read === undefined) return undefined;
    return await digestSessionStamp(
      {
        read: (p) => callStore('auth-plugin: session stamp', () => read(p)),
        subtle: this.runtime.subtle,
      },
      principal,
    );
  }

  /** Create a pair and its refresh-store record without persisting either. */
  private async createPair(
    principal: IPrincipal,
    familyId: string,
    familyExpiresAt: number,
    now: number = this.runtime.now(),
    stamp?: string | null,
  ): Promise<{ readonly pair: TokenPair; readonly record: RefreshTokenRecord }> {
    // The family is readable from the id, so a store can keep one entry per family and still
    // tell a consumed token from an unknown one.
    const refreshTokenJti = `${familyId}.${this.runtime.uuid()}`;
    const accessTokenJti = encodeBase64Url(this.runtime.randomBytes(16));
    const expiresAt = Math.min(now + this.refreshTokenExpiresInMs, familyExpiresAt);

    // Mint access token
    const accessToken = await this.jwt.sign(
      {
        // Top-level members, where the JWT strategy, `jwt.tenantClaim` and
        // `requireMfa()` read them. First, so nothing below can be replaced.
        ...customClaimsOf(principal),
        sub: principal.id,
        roles: principal.roles,
        permissions: principal.permissions,
        // A delegated principal stays delegated: the actor is written back as
        // the RFC 8693 `act` claim, which the JWT strategy reads into
        // `principal.actor`, so `requireAuth({ delegation })` still sees it on
        // the minted token and on every rotation (the record keeps the principal).
        ...(principal.actor === undefined
          ? {}
          : { act: { ...principal.actor.claims, sub: principal.actor.id } }),
        // OAuth scopes survive the same way, as the space-delimited `scope`
        // claim the JWT strategy parses back into `principal.scopes`.
        ...scopeClaimOf(principal),
        type: 'access',
        jti: accessTokenJti,
      },
      this.accessTokenOptions,
    );

    // Mint refresh token (type:'refresh' + jti) with the REFRESH lifetime. No
    // audience or issuer option: `jwt.sign` writes the service's own, which are
    // what `refresh()` verifies, whoever the access token is for.
    // The JWT never outlives the family: when the family ends first, the token
    // lifetime is the whole seconds left (JwtService floors `exp`), so its `exp`
    // is at or before `familyExpiresAt`.
    const refreshOptions = {
      expiresIn:
        expiresAt < now + this.refreshTokenExpiresInMs
          ? `${Math.floor((expiresAt - now) / 1000)}s`
          : this.refreshTokenExpiresIn,
    };
    const refreshToken = await this.jwt.sign(
      { sub: principal.id, type: 'refresh', jti: refreshTokenJti },
      refreshOptions,
    );

    const record: RefreshTokenRecord = {
      jti: refreshTokenJti,
      principalId: principal.id,
      principal,
      expiresAt,
      familyExpiresAt,
      revoked: false,
      familyId,
      accessTokenJti,
      ...(stamp === undefined ? {} : { stamp }),
      accessTokenExpiresAt: accessTokenRevocationExpiry(
        accessToken,
        this.runtime.now() + this.accessTokenExpiresInMs + 1_000,
      ),
    };

    return { pair: { accessToken, refreshToken }, record };
  }

  /**
   * Refresh a token pair: verify the refresh token, re-read the user through
   * `resolvePrincipal`, revoke the presented jti, and issue a new pair for the
   * principal the resolver returned, with the stored `scopes` and `actor`
   * (rotation).
   *
   * The paired access token is revoked first. When that store fails nothing has
   * been rotated, so the same refresh token works again.
   *
   * @param refreshToken - The presented refresh token
   * @returns The new pair, or null if the token is invalid, expired, tampered
   *   with, not a refresh token, already revoked (replay), past its family's
   *   absolute lifetime, or refused by `resolvePrincipal` (the last two also
   *   revoke the family)
   * @throws {InvalidPrincipalError} When `resolvePrincipal` answers with an unusable user,
   *   with nothing revoked
   * @throws {TypeError} With an access-token revocation store, when the refresh-token store
   *   answers with an unusable `accessTokenJti` or `accessTokenExpiresAt`; nothing is
   *   rotated. Also when `rotate()` answers with a `rotated` that is not a boolean: the
   *   old access token is then revoked, and the refresh token is spent if the store
   *   rotated it
   * @throws A recognised outage of a store call, of `resolvePrincipal` or of the stamp
   *   reader: `BackendUnavailableError` (503) when it is known that nothing was sent, such
   *   as a refused connection; `BackendOutcomeUnknownError` (504) for any other lost
   *   connection or timeout, because the call may have been applied — the original error
   *   is the `cause`. An error that carries its own HTTP status, and one that is not
   *   recognised, is rethrown unchanged. The presented token stays usable, except when
   *   `rotate()` was applied and its answer was lost, or when the family was being revoked
   */
  async refresh(refreshToken: string): Promise<TokenPair | null> {
    // Verify the refresh token JWT; verify() throws on an invalid, expired,
    // or tampered token — all of those mean "no new pair", never an error.
    let payload: { sub: string; type?: string; jti?: string };
    try {
      payload = await this.jwt.verify<{ sub: string; type?: string; jti?: string }>(refreshToken);
    } catch {
      return null;
    }

    if (payload.type !== 'refresh' || payload.jti === undefined) {
      return null;
    }
    const jti = payload.jti;

    const record = await callStore('auth-plugin: refresh-token store', () => this.store.get(jti));

    if (record === null) {
      return null;
    }
    if (record.revoked) {
      await this.revokeFamilyAccessTokens(payload.jti);
      return null;
    }

    // Fail closed on a record without a usable family end (a store that dropped
    // the field) as on one past it: neither may extend the sign-in.
    const now = this.runtime.now();
    const familyExpiresAt = record.familyExpiresAt;
    if (!Number.isFinite(familyExpiresAt) || familyExpiresAt - now < MIN_REMAINING_MS) {
      await this.revokeFamilyAccessTokens(payload.jti);
      return null;
    }

    // A stored principal that breaks the rules (written before them, or
    // corrupted) cannot be minted again; the sign-in it came from ends.
    const stored: unknown = record.principal;
    if (typeof stored !== 'object' || stored === null || principalProblem(stored) !== null) {
      await this.revokeFamilyAccessTokens(payload.jti);
      return null;
    }

    const answered = await callStore('auth-plugin: RefreshTokenService resolvePrincipal', () =>
      this.resolvePrincipal(record.principal),
    );
    // Thrown for an unusable user, before anything is revoked.
    const resolved = checkedSnapshot(answered, 'RefreshTokenService resolvePrincipal');
    // The resolver may be slow: the family end is checked again against the
    // clock it returned at, so a family that ran out meanwhile mints nothing.
    const resolvedAt = this.runtime.now();
    if (
      answered === null ||
      !isSamePrincipal(resolved, record) ||
      familyExpiresAt - resolvedAt < MIN_REMAINING_MS
    ) {
      await this.revokeFamilyAccessTokens(payload.jti);
      return null;
    }
    const minted = keepIssuance(resolved, record.principal);
    // The reader gets the resolver's own object, as the sign-in re-read does, so it may recognise
    // the principal `resolvePrincipal` loaded; `minted` still decides what the tokens carry. A
    // reader fault propagates before anything is revoked, as a resolver throw does.
    const stamp = await this.readStamp(answered);
    // The reader may be slow too: the family end is checked once more against
    // the clock after it, and the pair is issued at that clock.
    const stampedAt = this.runtime.now();
    if (
      (stamp !== undefined && !stampsMatch(stamp, record.stamp ?? null)) ||
      familyExpiresAt - stampedAt < MIN_REMAINING_MS
    ) {
      await this.revokeFamilyAccessTokens(payload.jti);
      return null;
    }

    const issued = await this.createPair(
      minted,
      record.familyId ?? familyOfTokenId(record.jti),
      familyExpiresAt,
      stampedAt,
      stamp,
    );
    // Before the rotation: were it after, a failure here would leave the client
    // without the new pair and the old refresh token already spent.
    await this.revokeAccessToken(record);
    const rotation = await callStore('auth-plugin: refresh-token store', () =>
      this.store.rotate(jti, issued.record),
    );
    if (!storeAnswer(rotation.rotated, 'RefreshTokenStore.rotate().rotated')) {
      if (rotation.record !== null) {
        await this.revokeFamilyAccessTokens(payload.jti);
      }
      return null;
    }

    return issued.pair;
  }

  /**
   * Revoke a refresh token (logout). Returns true if a live record was found
   * and revoked; false when the token does not verify or no live record
   * exists (missing, expired, or already revoked).
   *
   * The refresh tokens of the family are revoked first, so they stay revoked when
   * an access token of the family cannot be.
   *
   * @param refreshToken - The presented refresh token
   * @returns Whether a live record was revoked
   * @throws {TypeError} With an access-token revocation store, when the refresh-token store
   *   answers with an unusable `accessTokenExpiresAt`, or with an unusable
   *   `accessTokenJti` for an access token that has not expired
   * @throws A recognised outage of a store call or of the revocation store:
   *   `BackendUnavailableError` (503) when it is known that nothing was sent, such as a
   *   refused connection; `BackendOutcomeUnknownError` (504) for any other lost connection
   *   or timeout, because the call may have been applied — the original error is the
   *   `cause`. An error that carries its own HTTP status, and one that is not recognised,
   *   is rethrown unchanged
   */
  async revoke(refreshToken: string): Promise<boolean> {
    let payload: { type?: string; jti?: string };
    try {
      payload = await this.jwt.verify<{ type?: string; jti?: string }>(refreshToken);
    } catch {
      return false;
    }

    if (payload.type !== 'refresh' || payload.jti === undefined) {
      return false;
    }
    const jti = payload.jti;

    const record = await callStore('auth-plugin: refresh-token store', () => this.store.get(jti));
    if (record === null) {
      return false;
    }

    const wasLive = !record.revoked;
    await this.revokeFamilyAccessTokens(jti);
    return wasLive;
  }

  /**
   * Revoke one access credential, on rotation or with its family.
   * An id that is present must be non-empty text, and an expiry a finite
   * number; anything else rejects.
   */
  private revokeAccessToken(record: {
    readonly accessTokenJti?: string;
    readonly accessTokenExpiresAt?: number;
  }): Promise<void> {
    const { accessTokenJti, accessTokenExpiresAt } = record;
    const revocationStore = this.accessTokenRevocationStore;
    if (revocationStore === undefined) return Promise.resolve();
    if (
      accessTokenJti !== undefined &&
      (typeof accessTokenJti !== 'string' || accessTokenJti === '')
    ) {
      return Promise.reject(
        new TypeError(
          `RefreshTokenService: a stored accessTokenJti must be a non-empty string; received ${describeValueKind(accessTokenJti)}`,
        ),
      );
    }
    if (accessTokenExpiresAt !== undefined && !Number.isFinite(accessTokenExpiresAt)) {
      return Promise.reject(
        new TypeError(
          `RefreshTokenService: a stored accessTokenExpiresAt must be a finite number; received ${describeValueKind(accessTokenExpiresAt)}`,
        ),
      );
    }
    if (accessTokenJti === undefined || accessTokenExpiresAt === undefined) {
      return Promise.resolve();
    }
    return callStore('auth-plugin: access-token revocation store', () =>
      revocationStore.revoke(accessTokenJti, accessTokenExpiresAt),
    );
  }

  /**
   * Revoke every paired access credential after logout or refresh-token replay.
   * One failure does not spare the others: all are tried, then the first is thrown.
   * An access token past its end is refused anyway, so a long family costs a few writes.
   */
  private async revokeFamilyAccessTokens(jti: string): Promise<void> {
    const records = await callStore('auth-plugin: refresh-token store', () =>
      this.store.revokeFamily(jti),
    );
    const now = this.runtime.now();
    const outcomes = await Promise.allSettled(
      records
        .filter(
          ({ accessTokenExpiresAt }) =>
            // Skips only a finite number in the past; anything else must reach the check.
            !(Number.isFinite(accessTokenExpiresAt) && accessTokenExpiresAt! <= now),
        )
        .map(async (record) => await this.revokeAccessToken(record)),
    );
    const failed = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  }
}

/**
 * Reads one of the service's lifetimes.
 *
 * @param value - The duration as given; text only, since the JWT signer takes
 *   the same text and a number would only fail later, at the first issue
 * @param name - The option, for the error
 * @returns The lifetime in milliseconds
 * @throws {TypeError} Naming the option, when it is not text, or not a duration
 *   of at least one second
 */
function lifetimeOf(value: string, name: string): number {
  let ms: number;
  try {
    if (typeof value !== 'string') {
      throw new TypeError('A duration must be text such as "30s", "5m", "1h" or "7d".');
    }
    ms = parseDuration(value);
  } catch (error) {
    throw new TypeError(`RefreshTokenService: ${name} is not a duration like '15m' or '7d'`, {
      cause: error,
    });
  }
  if (ms < MIN_REMAINING_MS) {
    throw new TypeError(`RefreshTokenService: ${name} must be at least 1s`);
  }
  return ms;
}

/**
 * The least family lifetime left that still mints: a successor whose JWT would
 * floor to `exp == iat` is not worth issuing.
 */
const MIN_REMAINING_MS = 1_000;

/**
 * Whether the resolver kept the refresh with the same user: a principal whose
 * `id` is the stored one. `null` or another user's principal refuses.
 */
function isSamePrincipal(
  principal: IPrincipal | null,
  record: RefreshTokenRecord,
): principal is IPrincipal {
  return (
    principal !== null &&
    principal.id === record.principal.id &&
    principal.id === record.principalId
  );
}

/**
 * The principal a refresh mints: the resolver's answer for who the user is now
 * (roles, permissions, claims), with the token's OAuth `scopes` and delegation
 * `actor` always taken from the stored principal. Those describe how this
 * token was issued, not the user, so a resolver that rebuilds the principal
 * from the user record cannot widen a scope-confined token or turn a delegated
 * one into the user.
 */
function keepIssuance(resolved: IPrincipal, stored: IPrincipal): IPrincipal {
  // Field by field, so a principal whose fields are getters (a class instance,
  // an ORM document) mints the same as a plain object.
  const roles = resolved.roles;
  const permissions = resolved.permissions;
  const claims = resolved.claims;
  // `id` is the stored one: the resolver's was already checked equal, and a
  // second read of a getter must not mint another user.
  return {
    id: stored.id,
    ...(roles === undefined ? {} : { roles }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(claims === undefined ? {} : { claims }),
    ...(stored.scopes === undefined ? {} : { scopes: stored.scopes }),
    ...(stored.actor === undefined ? {} : { actor: stored.actor }),
  };
}

/**
 * Return the retention deadline for revocation of a token with this `exp`.
 *
 * JwtService rejects at `exp`. Retaining revocation for one additional second
 * provides a safety margin against clock differences. A custom signer that
 * omits `exp` falls back to the conservative lifetime calculated after signing.
 */
function accessTokenRevocationExpiry(token: string, fallback: number): number {
  const encodedPayload = token.split('.')[1];
  if (encodedPayload === undefined) {
    return fallback;
  }
  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedPayload)));
    if (
      typeof payload === 'object' &&
      payload !== null &&
      typeof (payload as { exp?: unknown }).exp === 'number' &&
      Number.isFinite((payload as { exp: number }).exp)
    ) {
      return ((payload as { exp: number }).exp + 1) * 1_000;
    }
  } catch {
    // The signer returned an opaque token; retain the conservative fallback.
  }
  return fallback;
}

/** Compares two stamp digests; two `null`s match, a `null` and a digest do not. */
function stampsMatch(current: string | null, recorded: string | null): boolean {
  if (current === null || recorded === null) return current === recorded;
  return constantTimeEquals(current, recorded);
}
