/**
 * The one owner of "who is signed in" for a session, fulfilling
 * `IAuthSessionService` under `CAPABILITIES.AUTH_SESSION`. Internal: built by
 * `AuthPlugin` when its `signIn` option is configured.
 *
 * The record lives in the session, so the session middleware commits it and this
 * service never issues a `Set-Cookie` itself. Storing it anywhere else — a
 * plugin-private key, an application's own key — is exactly the duplication this
 * contract exists to prevent: M100c–M100f each create, hold back, or promote the
 * same record.
 *
 * @module
 */

import type {
  AuthenticationEvent,
  AuthenticationEventMethod,
  AuthMethod,
  IAuthSessionService,
  IPrincipal,
  IRequestContext,
  ISessionService,
  PendingSignIn,
  ScopedGrant,
  SignInOptions,
  SignInOutcome,
} from '@setu-ts/common';
import { readGrant } from '../scoped/model.ts';
import type { RefreshPrincipal } from '../interfaces/index.ts';
import { AuthPluginConfigurationError, InvalidPrincipalError } from '../errors.ts';
import type { AuthEventSource, ReportedAuthenticationEvent } from '../events/auth-events.ts';
import { eventMethodOf } from '../events/auth-events.ts';
import { digestSessionStamp, sessionStampMatches } from './session-stamp.ts';
import { runAuthCheck } from '../utils/auth-check.ts';
import type { RunAuthCheck } from '../utils/auth-check.ts';
import { checkedSnapshot, principalProblem } from '../utils/principal.ts';
import type { SessionStampCheck } from './session-stamp.ts';

/** The reserved session key holding the signed-in record. */
export const AUTH_SESSION_KEY = '__setu_auth_principal';

/**
 * The reserved key naming the provider a federated sign-in came through, written
 * only for the provider configured for RP-initiated logout.
 */
export const RP_PROVIDER_SESSION_KEY = '__setu_auth_rp';

/** The reserved key holding the ID token, when `idTokenHint` is opted in. */
export const ID_TOKEN_SESSION_KEY = '__setu_auth_id_token';

/**
 * The reserved session key holding a pending second-factor record. Written by
 * `signIn` when the `mfa.required` option answers `true` and the methods hold
 * no second factor; consumed by the package's own verifiers through
 * {@linkcode AuthSessionService.promotePending}.
 */
export const PENDING_MFA_SESSION_KEY = '__setu_auth_pending_mfa';

/**
 * The reserved session key holding the scoped RBAC grants resolved at sign-in
 * (`scopedRbac.timing: 'sign-in'`, M110b). A PRIVATE session key rather than a
 * claim, so a federated token carrying a claim of any name cannot forge them.
 */
export const SCOPED_GRANTS_SESSION_KEY = '__setu_auth_scoped_grants';

/** The field of a pending record carrying grants resolved at the first factor. */
const PENDING_GRANTS_FIELD = 'scopedGrants';

/** The field of a pending record carrying the stamp digest read at the first factor. */
const PENDING_STAMP_FIELD = 'stamp';

/** What the session holds under {@linkcode SCOPED_GRANTS_SESSION_KEY}. */
interface StoredGrants {
  /** The principal the grants were resolved for. */
  readonly principalId: string;
  /** The grants. */
  readonly grants: readonly ScopedGrant[];
}

/**
 * Reads a grant list that survived a JSON round-trip, or `undefined` when the
 * value is not one. Every grant is re-validated; an invalid one is dropped.
 */
function readGrantList(value: unknown): ScopedGrant[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const grants: ScopedGrant[] = [];
  for (const raw of value as readonly unknown[]) {
    const grant = readGrant(raw);
    if (grant !== undefined) {
      grants.push(grant);
    }
  }
  return grants;
}

/**
 * How long a pending second-factor record may sit before it is refused, when
 * `signIn.mfa.pendingTtlMs` is not configured: 300 000 ms (5 minutes).
 */
export const DEFAULT_PENDING_TTL_MS = 300_000;

/** The authentication methods the framework recognises (RFC 8176 `amr` values). */
const AUTH_METHODS: readonly AuthMethod[] = ['pwd', 'otp', 'pop', 'fed'];

/** The event methods an event can report (the `common` contract's closed set). */
const EVENT_METHODS: readonly AuthenticationEventMethod[] = [
  'password',
  'oauth',
  'saml',
  'passkey',
  'mfa',
];

/**
 * The `methods` a caller of `signIn` passed.
 *
 * @throws {TypeError} For anything but a list of known methods: a misspelt one,
 *   dropped, would record a sign-in without the factor it used
 */
function checkedMethods(methods: unknown): readonly AuthMethod[] {
  if (methods === undefined) return [];
  const known = (method: unknown): method is AuthMethod =>
    AUTH_METHODS.includes(method as AuthMethod);
  if (!Array.isArray(methods) || !methods.every(known)) {
    throw new TypeError(
      `auth-plugin: signIn options.methods must be a list of ${AUTH_METHODS.map((m) => `'${m}'`).join(', ')}.`,
    );
  }
  return [...methods];
}

/** What the session holds under {@linkcode AUTH_SESSION_KEY}. */
export interface AuthSessionRecord {
  /** The signed-in identity. */
  readonly principal: IPrincipal;
  /** The methods that produced it; the only source of the request's `amr`. */
  readonly methods: readonly AuthMethod[];
  /** When the sign-in happened, from `runtime.now()`, in milliseconds. */
  readonly at: number;
  /**
   * The SHA-256 digest of the session stamp read at sign-in, or `null` when
   * the user had none. Written only when a session stamp is configured
   * (`signIn.sessionStamp`, else `accounts.sessionStamp`);
   * a record without it parses as `null`.
   */
  readonly stamp?: string | null;
  /**
   * The event method the completing route reported — the OAuth callback or
   * the SAML ACS stores `'oauth'` / `'saml'` here through `signIn`, because
   * the record's `amr` list says only `'fed'`. A later sign-out reports this
   * method; a record without it (a password sign-in, or a held-back record
   * the route never completed) reports through its `amr` or not at all.
   */
  readonly eventMethod?: AuthenticationEventMethod;
}

/**
 * The options the plugin's own federation routes pass to `signIn`: the public
 * {@linkcode SignInOptions} plus the event method a later sign-out reports
 * (`'oauth'` from the OAuth callback, `'saml'` from the ACS), since the record's
 * `amr` list says only `'fed'`. Internal: not exported from the package barrel,
 * so the public sign-in contract stays as committed.
 */
export interface FederatedSignInOptions extends SignInOptions {
  readonly eventMethod?: 'oauth' | 'saml';
}

/**
 * The sign-in owner as the federation routes see it: `signIn` also takes
 * {@linkcode FederatedSignInOptions}. Internal, like that type.
 */
export interface IFederatedSignInOwner extends IAuthSessionService {
  signIn(
    ctx: IRequestContext,
    principal: IPrincipal,
    options: FederatedSignInOptions,
  ): Promise<SignInOutcome>;
}

/**
 * Reads a stored stamp digest: absent or `null` is `null`, a string is itself,
 * anything else is `undefined` (malformed).
 */
function readStamp(value: unknown): string | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  return typeof value === 'string' ? value : undefined;
}

/**
 * Validates a stored record read from under {@linkcode AUTH_SESSION_KEY}.
 *
 * The payload survived a JSON round-trip and an application can clear or corrupt
 * the session key, so nothing is trusted: a malformed record reads as "not
 * signed in" rather than producing a principal with an `id` of the wrong type.
 *
 * Takes the raw payload rather than a session, so the same validator serves the
 * write-side service (which holds an `ISession`) and the authentication strategy
 * (which holds only a read-only `SessionView`).
 *
 * @param raw - Whatever is stored under the key, or `undefined`
 * @returns The record, or `null` when absent or malformed
 */
export function parseAuthSessionRecord(raw: unknown): AuthSessionRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Partial<AuthSessionRecord>;
  const principal = candidate.principal;
  // The same rules as for a principal the application hands over: a stored one
  // that breaks them (written before those rules, or corrupted) is nobody.
  if (typeof principal !== 'object' || principal === null || principalProblem(principal) !== null) {
    return null;
  }
  if (!Array.isArray(candidate.methods)) {
    return null;
  }
  // Unknown method values are dropped rather than trusted: a bogus `amr` would
  // otherwise reach an authorization decision that checks for, say, `'pwd'`.
  const methods = (candidate.methods as readonly unknown[]).filter(
    (method): method is AuthMethod =>
      typeof method === 'string' && AUTH_METHODS.includes(method as AuthMethod),
  );
  if (typeof candidate.at !== 'number' || !Number.isFinite(candidate.at)) {
    return null;
  }
  // A stamp of the wrong type is a corrupted record, read as "not signed in"
  // rather than as "no stamp", which could match a user who has none.
  const stamp = readStamp(candidate.stamp);
  if (stamp === undefined) {
    return null;
  }
  // The stored event method is kept only when it names a real method: an
  // unknown value is a corrupted record, dropped rather than reported.
  const eventMethod = EVENT_METHODS.includes(candidate.eventMethod as AuthenticationEventMethod)
    ? (candidate.eventMethod as AuthenticationEventMethod)
    : undefined;
  return {
    principal: principal as IPrincipal,
    methods,
    at: candidate.at,
    stamp,
    ...(eventMethod === undefined ? {} : { eventMethod }),
  };
}

/** The per-read re-checks `signIn` configures (`refreshPrincipal`, `sessionStamp`). */
export interface AuthSessionChecks {
  /**
   * Re-reads the stored principal; `null`, or a principal whose `id` is not the
   * session's, makes the read anonymous.
   */
  readonly refreshPrincipal?: RefreshPrincipal;
  /** Compares the user's current stamp with the recorded digest. */
  readonly sessionStamp?: SessionStampCheck;
  /** Runs both; the ambient timers bound them when omitted. */
  readonly check?: RunAuthCheck;
}

/**
 * A principal carrying `amr` from the session record.
 *
 * The record's `methods` is the ONLY source: any `amr` the stored principal
 * itself carried is overwritten, so a provider that put `amr` in an ID token
 * cannot claim a stronger authentication than the plugin recorded.
 */
function withAmr(principal: IPrincipal, record: AuthSessionRecord): IPrincipal {
  // `amr` is placed AFTER the spread so it replaces any value the stored
  // principal carried, and the result is frozen so nothing downstream can
  // quietly upgrade the authentication method of an authenticated request.
  // `principal` is always a plain object here: the stored snapshot (JSON), or
  // a re-read already passed through `snapshotPrincipal`.
  return Object.freeze({
    ...principal,
    claims: Object.freeze({
      ...(principal.claims ?? {}),
      amr: Object.freeze([...record.methods]),
    }),
  });
}

/**
 * Turns a signed-in record into the principal it still authenticates, or `null`.
 *
 * The ONE implementation of the re-checks: the `auth-session` strategy runs it
 * for every request and {@linkcode AuthSessionService.verifiedCurrent} for the
 * package's own identity reads (passkey registration), so a session the stamp
 * or `refreshPrincipal` has ended cannot act anywhere. A re-read that returns
 * another user's principal, or a stamp that does not match, answers `null`. One
 * that throws or never answers is thrown: nobody knows whether the session has
 * ended, so it is neither the stale snapshot nor "signed out".
 *
 * @param record - A parsed signed-in record
 * @param checks - The configured re-checks
 * @param onMismatch - Revokes a definite stamp mismatch; never called for a reader fault
 * @returns The frozen principal with `claims.amr` from the record, or `null`
 * @throws {AuthCheckError} When `refreshPrincipal` or the stamp reader fails
 * @throws {InvalidPrincipalError} When `refreshPrincipal` answers with an unusable user
 */
export async function verifyAuthSessionRecord(
  record: AuthSessionRecord,
  checks: AuthSessionChecks,
  onMismatch?: () => void,
): Promise<IPrincipal | null> {
  const check = checks.check ?? runAuthCheck;
  let principal: IPrincipal = record.principal;
  // What `sessionStamp` receives: the re-read's own object, so a reader may
  // recognise the principal its `refreshPrincipal` loaded (the WeakSet recipe
  // in `docs/auth-sign-in.md`); the request gets the snapshot.
  let stampSubject: IPrincipal = record.principal;
  const refresh = checks.refreshPrincipal;
  if (refresh !== undefined) {
    // Its fields are read inside the check too: a getter that throws (a
    // relation the ORM did not load) is a failed re-read, not a 500.
    const reread = await check('signIn.refreshPrincipal', async () => {
      const resolved = await refresh(record.principal);
      const snapshot = checkedSnapshot(resolved, 'signIn.refreshPrincipal');
      return resolved === null || snapshot === null ? null : { resolved, snapshot };
    });
    if (reread === null) {
      return null;
    }
    principal = reread.snapshot;
    stampSubject = reread.resolved;
    // The re-read may change what the user holds, never who the session is
    // for: a principal for another user ends this request as anonymous, like
    // `null` (V13-323). The id was read once, into the snapshot.
    if (principal.id !== record.principal.id) {
      return null;
    }
  }
  // The stamp is compared against the principal this read resolved, so a
  // `refreshPrincipal` that loaded the user can carry the stamp in a claim.
  const stamp = checks.sessionStamp;
  if (stamp !== undefined) {
    const matches = await check('the session stamp', () =>
      sessionStampMatches(stamp, stampSubject, record.stamp ?? null),
    );
    if (!matches) {
      onMismatch?.();
      return null;
    }
  }
  return withAmr(principal, record);
}

/**
 * Validates a pending MFA record read from under {@linkcode PENDING_MFA_SESSION_KEY}.
 *
 * The same trust rules as {@linkcode parseAuthSessionRecord}: the payload
 * survived a JSON round-trip and an application can clear or corrupt the key.
 *
 * @param raw - Whatever is stored under the key, or `undefined`
 * @returns The record, or `null` when absent or malformed
 */
export function parsePendingMfaRecord(raw: unknown): PendingSignIn | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Partial<PendingSignIn>;
  const principal = candidate.principal;
  // The same rules as for a principal the application hands over: a stored one
  // that breaks them (written before those rules, or corrupted) is nobody.
  if (typeof principal !== 'object' || principal === null || principalProblem(principal) !== null) {
    return null;
  }
  if (!Array.isArray(candidate.methods)) {
    return null;
  }
  const methods = (candidate.methods as readonly unknown[]).filter(
    (method): method is AuthMethod =>
      typeof method === 'string' && AUTH_METHODS.includes(method as AuthMethod),
  );
  if (typeof candidate.at !== 'number' || !Number.isFinite(candidate.at)) {
    return null;
  }
  return { principal: principal as IPrincipal, methods, at: candidate.at };
}

/** Deps for {@linkcode AuthSessionService}. */
export interface AuthSessionServiceDeps {
  /** Runs the re-checks of `verifiedCurrent`; the ambient timers bound them when omitted. */
  readonly check?: RunAuthCheck;
  /** Opens the session for a request; throws when the middleware did not run. */
  readonly sessionService: ISessionService;
  /** The wall-clock time in milliseconds. */
  readonly now: () => number;
  /**
   * The MFA policy: decides whether a second factor is required for a given
   * principal and set of methods. Absent means no second factor is ever
   * required.
   */
  readonly mfa?: {
    readonly required: (
      principal: IPrincipal,
      methods: readonly AuthMethod[],
    ) => boolean | Promise<boolean>;
    /**
     * How long a pending second-factor record may sit before
     * {@linkcode AuthSessionService.promotePending} refuses it, in milliseconds.
     * Defaults to {@linkcode DEFAULT_PENDING_TTL_MS}. This is the ONLY owner of
     * that TTL: the verifiers ask this service to promote and never supply a
     * TTL of their own.
     */
    readonly pendingTtlMs?: number;
  };
  /**
   * Scoped RBAC sign-in resolution (`scopedRbac.timing: 'sign-in'`). When
   * present, `signIn` resolves the principal's grants BEFORE writing anything
   * and stores them; a rejection rejects `signIn` and records nothing.
   */
  readonly scopedGrants?: {
    readonly resolveAll: (principal: IPrincipal) => Promise<readonly ScopedGrant[]>;
  };
  /**
   * The session stamp (`signIn.sessionStamp`, else `accounts.sessionStamp`). When present, `signIn` reads and
   * digests the principal's stamp BEFORE writing anything and records the
   * digest; a rejection rejects `signIn` and records nothing.
   */
  readonly sessionStamp?: SessionStampCheck;
  /**
   * The per-request re-read (`signIn.refreshPrincipal`), applied by
   * {@linkcode AuthSessionService.verifiedCurrent}.
   */
  readonly refreshPrincipal?: RefreshPrincipal;
  /**
   * The event source the service reports sign-in events through:
   * every completed sign-in, promotion and sign-out is delivered to its
   * subscribers after the outcome is decided. Absent — the plugin always
   * passes one when `signIn` is configured — the service records sessions
   * without reporting any event.
   */
  readonly events?: AuthEventSource;
}

/**
 * The plugin's `IAuthSessionService`.
 *
 * `signIn` writes the record and rotates the session id (a session id a caller
 * planted before authentication must not survive into the authenticated
 * session); `current` reads it back without running the strategy chain;
 * `pending` reads the pending second-factor record; `signOut` destroys the
 * session.
 */
export class AuthSessionService implements IFederatedSignInOwner {
  readonly #sessionService: ISessionService;
  readonly #now: () => number;
  readonly #mfa: AuthSessionServiceDeps['mfa'];
  readonly #pendingTtlMs: number;
  readonly #scopedGrants: AuthSessionServiceDeps['scopedGrants'];
  readonly #sessionStamp: SessionStampCheck | undefined;
  readonly #checks: AuthSessionChecks;
  readonly #events: AuthEventSource | undefined;

  /**
   * Builds the plugin's sign-in owner.
   *
   * @param deps - The session service, clock, and optional MFA policy (whose
   *   `pendingTtlMs` is the only source of the pending-record TTL)
   */
  constructor(deps: AuthSessionServiceDeps) {
    this.#sessionService = deps.sessionService;
    this.#now = deps.now;
    this.#mfa = deps.mfa;
    this.#pendingTtlMs = deps.mfa?.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
    this.#scopedGrants = deps.scopedGrants;
    this.#sessionStamp = deps.sessionStamp;
    this.#events = deps.events;
    this.#checks = {
      ...(deps.refreshPrincipal === undefined ? {} : { refreshPrincipal: deps.refreshPrincipal }),
      ...(deps.sessionStamp === undefined ? {} : { sessionStamp: deps.sessionStamp }),
      ...(deps.check === undefined ? {} : { check: deps.check }),
    };
  }

  /**
   * Records `principal` as the session's identity and rotates the session id.
   *
   * When the `mfa.required` option answers `true` and the methods hold no
   * second factor, the principal is stored in a pending record under
   * {@linkcode PENDING_MFA_SESSION_KEY} (NOT the signed-in key) and the
   * outcome is `{ status: 'second-factor-required' }`.
   *
   * @param ctx - The request context whose session signs in
   * @param given - The identity to record; a plain copy of its `IPrincipal` members is stored
   * @param options - The methods that authenticated it, the completing route's
   *   event method (federation), and the optional remember-me choice
   * @returns `{ status: 'signed-in' }` or `{ status: 'second-factor-required' }`
   * @throws {Error} If the session middleware did not run for this request
   * @throws {AuthPluginConfigurationError} For `remember` when the session cannot set persistence
   * @throws {TypeError} For a non-boolean `remember`, or `remember: true` without `rememberMaxAge`
   * @throws {TypeError} For `methods` that is not a list of known methods
   * @throws {InvalidPrincipalError} For an unusable user; nothing is recorded
   * @throws {AuthCheckError} When `sessionStamp` or `mfa.required` fails or does not
   *   answer in time, or `mfa.required` answers neither `true` nor `false`; it carries
   *   a `503` hint, and nothing is recorded
   */
  async signIn(
    ctx: IRequestContext,
    given: IPrincipal,
    options: FederatedSignInOptions,
  ): Promise<SignInOutcome> {
    const session = this.#sessionService.from(ctx);
    // `options` is required by the type, but a JavaScript caller may omit it.
    const methods = checkedMethods(options?.methods);
    // Checked before anything runs, and stored as the checked copy: a session
    // serializes what it holds, so a class instance would lose its getters there.
    const principal = checkedSnapshot(given, 'signIn()');
    if (principal === null) {
      throw new InvalidPrincipalError('signIn()', 'there is no user; sign in only a known one');
    }
    // Scoped grants are resolved before ANY write, for both outcomes below, so
    // a resolution failure records nothing and a second factor completed later
    // (through the synchronous `promotePending`) still arrives with them.
    const grants =
      this.#scopedGrants === undefined ? undefined : await this.#scopedGrants.resolveAll(given);
    // The session stamp follows the same rule, and for the same reason: the
    // promotion that completes a second factor is synchronous and cannot read it.
    const check = this.#checks.check ?? runAuthCheck;
    const reader = this.#sessionStamp;
    // Only the read is bounded: an answer of the wrong type is the application's
    // mistake and keeps its own message.
    const stamp =
      reader === undefined
        ? undefined
        : await digestSessionStamp(
            {
              subtle: reader.subtle,
              read: (user) => check('the session stamp', () => reader.read(user)),
            },
            given,
          );
    // Remember-me is validated before any write, so a refusal records nothing; the
    // mode lives in the session and survives the regeneration below and a
    // pending second factor's promotion.
    if (options?.remember !== undefined) {
      if (typeof options.remember !== 'boolean') {
        throw new TypeError('auth-plugin: signIn options.remember must be a boolean.');
      }
      if (typeof session.setPersistence !== 'function') {
        throw new AuthPluginConfigurationError(
          'auth-plugin: signIn({ remember }) needs a session with setPersistence ' +
            '(SessionPlugin from 0.14.0); the registered session service has none.',
        );
      }
    }
    // Applied just before the writes below, after the MFA policy ran, so a throwing policy leaves
    // the cookie as it was.
    const persist = (): void => {
      if (options?.remember !== undefined) {
        session.setPersistence?.(options.remember ? 'remember' : 'browser');
      }
    };

    // Check the MFA policy: when it answers `true` and the methods hold no
    // second factor, hold the principal back in a pending record.
    if (this.#mfa !== undefined) {
      const hasSecondFactor = methods.some((m) => m === 'otp' || m === 'pop');
      if (!hasSecondFactor) {
        const policy = this.#mfa;
        const required = await check('signIn.mfa.required', async () => {
          // Only `true` or `false` is an answer.
          const answer: unknown = await policy.required(given, methods);
          if (typeof answer !== 'boolean') throw new TypeError('required must answer a boolean');
          return answer;
        });
        if (required) {
          persist();
          const pending: PendingSignIn = { principal, methods, at: this.#now() };
          session.set(PENDING_MFA_SESSION_KEY, {
            ...pending,
            ...(grants === undefined ? {} : { [PENDING_GRANTS_FIELD]: grants }),
            ...(stamp === undefined ? {} : { [PENDING_STAMP_FIELD]: stamp }),
          });
          if (grants !== undefined) {
            session.delete(SCOPED_GRANTS_SESSION_KEY);
          }
          // Clear any prior signed-in record: the principal is NOT signed in.
          session.delete(AUTH_SESSION_KEY);
          session.delete(RP_PROVIDER_SESSION_KEY);
          session.delete(ID_TOKEN_SESSION_KEY);
          session.regenerate();
          return { status: 'second-factor-required' };
        }
      }
    }

    persist();
    const record: AuthSessionRecord = {
      principal,
      methods,
      at: this.#now(),
      ...(stamp === undefined ? {} : { stamp }),
      // The completing route's event method rides the record
      // `signIn` owns (cleared with it), so a later sign-out reports the
      // federation the sign-in actually used instead of guessing.
      ...(options?.eventMethod === undefined ? {} : { eventMethod: options.eventMethod }),
    };
    session.set(AUTH_SESSION_KEY, record);
    if (grants !== undefined) {
      this.#storeGrants(session, principal.id, grants);
    }
    // Provider-session facts belong to the sign-in that wrote them. A later
    // sign-in in the same session (a password login after a federated one)
    // must not inherit them, or logout would end a provider session this
    // identity never had, carrying another sign-in's ID token.
    session.delete(RP_PROVIDER_SESSION_KEY);
    session.delete(ID_TOKEN_SESSION_KEY);
    // Clear any prior pending MFA record: a new sign-in supersedes it.
    session.delete(PENDING_MFA_SESSION_KEY);
    // Rotation keeps the data (ISession.regenerate), so it runs after the write.
    session.regenerate();
    // The completed sign-in is reported after the record is written
    // and before the caller answers. `'fed'` answers `null` from
    // `eventMethodOf` — the record cannot say which federation carried it,
    // and the owning route (the OAuth callback, the SAML ACS) is the only
    // place that knows, so it reports those sign-ins itself.
    const method = eventMethodOf(methods);
    if (method !== null) {
      this.#reportEvent(ctx, 'signed-in', method, principal.id);
    }
    return { status: 'signed-in' };
  }

  /**
   * Reads the session's signed-in principal without running the strategy chain.
   *
   * The stored snapshot, NOT re-checked: `refreshPrincipal` and `sessionStamp`
   * do not run, so a session they have ended still reads as signed in here.
   * Decide who may act from `ctx.request.user`, which the `auth-session`
   * strategy re-checked; the package's own identity reads use
   * {@linkcode AuthSessionService.verifiedCurrent}.
   *
   * @param ctx - The request context whose session is read
   * @returns The principal, or `null` when the session holds no usable identity
   * @throws {Error} If the session middleware did not run for this request
   */
  current(ctx: IRequestContext): IPrincipal | null {
    const record = parseAuthSessionRecord(this.#sessionService.from(ctx).get(AUTH_SESSION_KEY));
    return record?.principal ?? null;
  }

  /**
   * Reads the session's signed-in principal through the same re-checks the
   * `auth-session` strategy applies ({@linkcode verifyAuthSessionRecord}).
   *
   * Internal seam (see {@linkcode VerifiedSessionRead}); not part of
   * `IAuthSessionService`, whose `current` is synchronous.
   *
   * @param ctx - The request context whose session is read
   * A definite stamp mismatch removes the auth record and regenerates the session;
   * a reader fault changes nothing.
   * @returns The re-checked principal with `claims.amr`, or `null`
   * @throws {AuthCheckError} When `refreshPrincipal` or the stamp reader fails
   * @throws {Error} If the session middleware did not run for this request
   */
  async verifiedCurrent(ctx: IRequestContext): Promise<IPrincipal | null> {
    const session = this.#sessionService.from(ctx);
    const record = parseAuthSessionRecord(session.get(AUTH_SESSION_KEY));
    return record === null
      ? null
      : await verifyAuthSessionRecord(record, this.#checks, () => {
          session.delete(AUTH_SESSION_KEY);
          session.regenerate();
        });
  }

  /**
   * Reads the methods recorded for the session's signed-in principal.
   *
   * Internal promotion seam (see {@linkcode PendingPromotion}); not part of
   * `IAuthSessionService`.
   *
   * @param ctx - The request context whose session is read
   * @returns The recorded methods, or `null` when the session holds no identity
   * @throws {Error} If the session middleware did not run for this request
   */
  currentMethods(ctx: IRequestContext): readonly AuthMethod[] | null {
    const record = parseAuthSessionRecord(this.#sessionService.from(ctx).get(AUTH_SESSION_KEY));
    return record === null ? null : record.methods;
  }

  /**
   * Reads the pending second-factor record, if one exists and has not expired.
   *
   * @param ctx - The request context whose session is read
   * @returns The pending record, or `null` when none is stored or it is older
   *   than the configured `signIn.mfa.pendingTtlMs`
   * @throws {Error} If the session middleware did not run for this request
   */
  pending(ctx: IRequestContext): PendingSignIn | null {
    const pending = parsePendingMfaRecord(
      this.#sessionService.from(ctx).get(PENDING_MFA_SESSION_KEY),
    );
    return pending === null || this.#isExpired(pending) ? null : pending;
  }

  /**
   * Whether a pending record is older than the configured TTL. The one expiry
   * rule: `pending` and `promotePending` both read it, so a verifier that reads
   * `pending` first never checks a code for a record promotion would refuse.
   */
  #isExpired(pending: PendingSignIn): boolean {
    return this.#now() - pending.at > this.#pendingTtlMs;
  }

  /**
   * Promotes a pending second-factor record to the signed-in key.
   *
   * Internal: NOT part of `IAuthSessionService` and NOT exported from
   * `src/index.ts`. A public promotion call would let a caller decide what was
   * verified, and a caller-supplied `{ method, principalId }` is not evidence;
   * only the package's own verifiers (TOTP's `completeSignIn`, 100e's ceremony)
   * reach this, and only after checking the factor against the pending
   * principal.
   *
   * Reads the pending record from the session, refuses it when it is absent or
   * older than the configured `signIn.mfa.pendingTtlMs`, then writes the
   * signed-in record with the appended method, regenerates the session id, and
   * deletes the pending record.
   *
   * @param ctx - The request context whose session is promoted
   * @param method - The second-factor method to append (`'otp'` or `'pop'`)
   * @returns `'signed-in'` on success, `'no-pending'` when nothing is pending
   *   or the record has expired
   * @throws {Error} If the session middleware did not run for this request
   */
  promotePending(ctx: IRequestContext, method: AuthMethod): 'signed-in' | 'no-pending' {
    const session = this.#sessionService.from(ctx);
    const raw = session.get(PENDING_MFA_SESSION_KEY);
    const pending = parsePendingMfaRecord(raw);
    if (pending === null) {
      return 'no-pending';
    }
    if (this.#isExpired(pending)) {
      // Expired: delete the stale record and refuse.
      session.delete(PENDING_MFA_SESSION_KEY);
      return 'no-pending';
    }
    const methods = [...pending.methods, method];
    // The stamp read at the first factor rides the pending record, like the
    // grants. A malformed one records `null`, which matches only a user with no
    // stamp; the strategy's compare is what decides.
    const record: AuthSessionRecord = {
      principal: pending.principal,
      methods,
      at: this.#now(),
      ...(this.#sessionStamp === undefined
        ? {}
        : {
            stamp: readStamp((raw as Record<string, unknown>)[PENDING_STAMP_FIELD]) ?? null,
          }),
    };
    session.set(AUTH_SESSION_KEY, record);
    // The grants resolved at the first factor ride the pending record; they are
    // moved in the same synchronous write that records the principal.
    if (this.#scopedGrants !== undefined) {
      this.#storeGrants(
        session,
        pending.principal.id,
        readGrantList((raw as Record<string, unknown>)[PENDING_GRANTS_FIELD]),
      );
    }
    session.delete(PENDING_MFA_SESSION_KEY);
    // The provider-session keys are KEPT: the pending `signIn` already cleared any
    // earlier sign-in's, so whatever is present now was written by the sign-in
    // being completed (a federated callback records them after `signIn`).
    session.regenerate();
    // The completed promotion is reported by the CALLER, not here:
    // this seam is synchronous by contract, and the callers (the TOTP
    // verifier, the passkey ceremony) are the async paths that know whether
    // they completed. The report itself is DETACHED — the seam returns void
    // and the source owns the delivery — so a caller answers without waiting
    // for listeners. A `'no-pending'` answer reports nothing either: the
    // caller knows why and reports the refusal itself.
    return 'signed-in';
  }

  /**
   * Reads the scoped grants stored at sign-in for `principal`.
   *
   * Internal: the scoped RBAC evaluator's `'sign-in'` timing reads it; not part
   * of `IAuthSessionService`. Grants stored for a different principal id are
   * never returned. A request whose session middleware did not run has none.
   *
   * @param ctx - The request context whose session is read
   * @param principal - The principal the check is about
   * @returns The grants, or `null` when none are stored for this principal
   */
  storedGrants(ctx: IRequestContext, principal: IPrincipal): readonly ScopedGrant[] | null {
    let raw: unknown;
    try {
      raw = this.#sessionService.from(ctx).get(SCOPED_GRANTS_SESSION_KEY);
    } catch {
      return null;
    }
    if (typeof raw !== 'object' || raw === null) {
      return null;
    }
    const stored = raw as Partial<StoredGrants>;
    if (stored.principalId !== principal.id) {
      return null;
    }
    return readGrantList(stored.grants) ?? null;
  }

  /**
   * Writes the stored grants, or clears them when the pending record carried
   * none. Called only when sign-in timing is configured: without it this key
   * is never touched, so the session operations are exactly as before M110b.
   */
  #storeGrants(
    session: ReturnType<ISessionService['from']>,
    principalId: string,
    grants: readonly ScopedGrant[] | undefined,
  ): void {
    if (grants === undefined) {
      session.delete(SCOPED_GRANTS_SESSION_KEY);
      return;
    }
    const stored: StoredGrants = { principalId, grants };
    session.set(SCOPED_GRANTS_SESSION_KEY, stored);
  }

  /**
   * Ends the session.
   *
   * What that revokes depends on the session strategy: on the store strategy the
   * stored entry is deleted, so a cookie copied before this call stops
   * authenticating immediately; on the default encrypted-cookie strategy nothing
   * server-side exists to delete, so a copied cookie keeps authenticating until
   * its `maxAge`. The contract documents the same distinction.
   *
   * @param ctx - The request context whose session ends
   * @throws {Error} If the session middleware did not run for this request
   */
  signOut(ctx: IRequestContext): void {
    // The event names the sign-in being ended, so the record is read
    // BEFORE the session is destroyed. A session with no usable record signs
    // out without an event: no sign-in can be named. That includes a cookie
    // whose session was replaced, although the commit may then end the renewed
    // session, which this synchronous method cannot read. A record whose
    // factors cannot name a method reports nothing unless the completing
    // federation route STORED the event method at sign-in (`eventMethod` in
    // the record `signIn` owns, cleared with it): the record then says which
    // federation carried it, and the sign-out reports that.
    const session = this.#sessionService.from(ctx);
    const record = parseAuthSessionRecord(session.get(AUTH_SESSION_KEY));
    session.destroy();
    if (record === null || this.#events === undefined) return;
    const method = eventMethodOf(record.methods) ?? record.eventMethod ?? null;
    if (method === null) return;
    // `signOut` is synchronous by contract, and the emission is detached:
    // the source owns the delivery (tracked, handed to `waitUntil`, drained
    // on stop), so nothing surfaces inside a synchronous contract.
    this.#events.emit({
      type: 'signed-out',
      method,
      userId: record.principal.id,
      ...tenantIdOf(ctx),
    });
  }

  /**
   * Delivers one sign-in event through the source, after the outcome is
   * decided. The delivery is DETACHED — the source owns it, and the caller's
   * response never waits for listeners. Internal seam (see
   * {@linkcode SignInEventReporter}); a no-op without a source.
   *
   * @param ctx - The request context the event is about
   * @param type - What happened
   * @param method - The sign-in method the event reports
   * @param userId - The principal the event is about
   */
  #reportEvent(
    ctx: IRequestContext,
    type: AuthenticationEvent['type'],
    method: AuthenticationEventMethod,
    userId: string,
  ): void {
    if (this.#events === undefined) return;
    this.#events.emit({
      type,
      method,
      userId,
      ...tenantIdOf(ctx),
    });
  }

  /**
   * Starts the delivery of one sign-in event through the source and returns
   * at once — the delivery is DETACHED, owned by the source. The
   * implementation of the internal seam {@linkcode asSignInEventReporter}
   * narrows to. Deliberately NOT part of `IAuthSessionService`: the report is
   * the plugin's own reporting of an outcome decided elsewhere, and a no-op
   * without a source.
   *
   * @param event - The sign-in outcome to deliver
   * @since 0.14.0
   */
  reportSignInEvent(event: ReportedAuthenticationEvent): void {
    this.#events?.emit(event);
  }
}

/**
 * The internal sign-in event reporting seam {@linkcode asSignInEventReporter}
 * narrows to: the plugin's own `AuthSessionService` implements it, a service
 * an application registered itself does not, and gets `null` rather than a
 * report it never agreed to provide.
 *
 * @since 0.14.0
 */
export interface SignInEventReporter {
  /**
   * Starts the delivery of one sign-in event through the service's source
   * and returns at once — the delivery is detached (owned by the source).
   * Never throws or rejects: a listener failure is logged by the source.
   *
   * @param event - The sign-in outcome to deliver
   */
  reportSignInEvent(event: ReportedAuthenticationEvent): void;
}

/**
 * Narrows an {@linkcode IAuthSessionService} to the sign-in event reporting
 * seam, or `null` when the service does not offer one.
 *
 * @param service - The auth-session service resolved from the registry
 * @returns The seam, or `null` when the service has none
 * @since 0.14.0
 */
export function asSignInEventReporter(service: IAuthSessionService): SignInEventReporter | null {
  // The interface shares no members, so the narrowing goes through `unknown`
  // with the check done at runtime rather than trusting the type.
  const candidate: unknown = service;
  return typeof (candidate as SignInEventReporter).reportSignInEvent === 'function'
    ? (candidate as SignInEventReporter)
    : null;
}

/**
 * Reports one sign-in event through `service`, when `service` offers the
 * reporting seam. The ONE place the narrowing runs, so every emission point
 * (the sign-in routes, the SAML ACS, the passkey ceremonies, the TOTP
 * verifier) carries no branch of its own for a service without a source. The
 * delivery is DETACHED — owned by the source — and this returns at once.
 *
 * @param service - The auth-session service resolved from the registry
 * @param event - The sign-in outcome to deliver
 * @since 0.14.0
 */
export function reportSignInEvent(
  service: IAuthSessionService,
  event: ReportedAuthenticationEvent,
): void {
  const reporter = asSignInEventReporter(service);
  if (reporter === null) return;
  reporter.reportSignInEvent(event);
}

/**
 * The tenant the request resolved to, as the event's `tenantId`, or nothing
 * when no tenant was resolved (or the context carries no request at all — a
 * unit-test context may). Read defensively: the multi-tenancy middleware
 * populates it independently of any credential, so it is server-side knowledge
 * an event may always carry.
 *
 * @param ctx - The request context the event is about
 * @returns `{ tenantId }`, or `{}` to omit the field
 * @since 0.14.0
 */
export function tenantIdOf(ctx: IRequestContext): { readonly tenantId?: string } {
  // `request` is non-optional by contract; the optional read keeps a partial
  // test context from turning a report into a throw.
  const tenant = ctx.request?.tenant;
  return tenant === undefined ? {} : { tenantId: tenant.id };
}

/**
 * The internal promotion seam {@linkcode asPendingPromotion} narrows to.
 *
 * Deliberately NOT part of `IAuthSessionService`: a public promotion call would
 * let a caller decide what was verified, and a caller-supplied
 * `{ method, principalId }` is not evidence. Only the package's own verifiers
 * (TOTP's `completeSignIn`, 100e's ceremony) reach it, and only after checking
 * the factor against the pending principal.
 */
export interface PendingPromotion {
  /**
   * Moves the session's pending second-factor record to the signed-in key,
   * honouring the pending-record TTL the auth-session service owns.
   */
  promotePending(ctx: IRequestContext, method: AuthMethod): 'signed-in' | 'no-pending';
  /**
   * The methods recorded for the session's signed-in principal, or `null` when
   * none is signed in. Read by the passkey registration gate, which must know
   * whether the session proved a second factor — a principal alone does not
   * say.
   */
  currentMethods(ctx: IRequestContext): readonly AuthMethod[] | null;
}

/**
 * The internal re-checked identity read {@linkcode asVerifiedSessionRead}
 * narrows to. Deliberately NOT part of `IAuthSessionService`: `current` there
 * is synchronous and committed.
 */
export interface VerifiedSessionRead {
  /** The signed-in principal after `refreshPrincipal` and the session stamp. */
  verifiedCurrent(ctx: IRequestContext): Promise<IPrincipal | null>;
}

/**
 * Narrows an `IAuthSessionService` to the re-checked read, or `null` for an
 * implementation that is not the plugin's own.
 *
 * @param service - The auth-session service
 * @returns The seam, or `null`
 */
export function asVerifiedSessionRead(service: IAuthSessionService): VerifiedSessionRead | null {
  const candidate: unknown = service;
  return typeof (candidate as VerifiedSessionRead).verifiedCurrent === 'function'
    ? (candidate as VerifiedSessionRead)
    : null;
}

/**
 * Narrows an {@linkcode IAuthSessionService} to its promotion seam, or `null`
 * when the service does not offer one.
 *
 * The plugin's own `AuthSessionService` implements the seam; a service an
 * application registered itself does not, and gets `null` rather than a
 * promotion it never agreed to provide.
 *
 * @param service - The service resolved from `CAPABILITIES.AUTH_SESSION`
 * @returns The promotion seam, or `null` when the service has none
 */
export function asPendingPromotion(service: IAuthSessionService): PendingPromotion | null {
  // The two interfaces share no members, so the narrowing goes through
  // `unknown` with the check done at runtime rather than trusting the type.
  const candidate: unknown = service;
  if (
    candidate === null ||
    typeof (candidate as PendingPromotion).promotePending !== 'function' ||
    typeof (candidate as PendingPromotion).currentMethods !== 'function'
  ) {
    return null;
  }
  return candidate as PendingPromotion;
}
