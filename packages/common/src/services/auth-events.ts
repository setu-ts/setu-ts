/**
 * Authentication events — the subscription seam `@setu-ts/auth-plugin`
 * serves under `CAPABILITIES.AUTH_EVENTS`: sign-in completions,
 * refusals and sign-outs, so a consumer — the audit
 * plugin's `record.authentication` is the intended one — sees the sign-in
 * trail without the application wiring anything. Nothing is reported for a
 * sign-out with no usable session record or no nameable method, for a
 * `verifyCredentials` refusal unless auth-plugin's `local.verify` is
 * configured, or for a sign-in held for a second factor until that factor
 * completes; and delivery is best-effort — auth-plugin's source gives each
 * listener its own bounded queue, and drops an event for a listener only when
 * that queue is full, when the request it belongs to has ended (on Workers), or
 * at shutdown.
 *
 * Privacy is part of the contract. A failed attempt NEVER carries the
 * identifier or secret it submitted — an email, a username, a password, a
 * one-time code, an authorization code, a SAML assertion. {@linkcode
 * AuthenticationEvent.userId} and {@linkcode AuthenticationEvent.tenantId}
 * appear only when the server already knows them independently of the
 * submission — a pending second-factor record, a stored credential's owner,
 * the request's resolved tenant — never read back from the submitted
 * credential itself.
 *
 * Listeners run AFTER the sign-in outcome is decided, and a listener failure
 * is logged at `warn` by the source and never changes the outcome — the
 * opposite of the data-change seam, where a listener rejection rolls the
 * write back: a sign-in is not a transaction, and an audit sink that is down
 * must not turn a good password into a failed login.
 *
 * Emission costs nothing when nobody is subscribed: the source checks its
 * subscription list before doing anything else.
 *
 * @module
 * @since 0.14.0
 */

/**
 * The sign-in method an event reports, in the framework's vocabulary.
 *
 * - `'password'` — a shared secret verified by the application and recorded
 *   through `IAuthSessionService.signIn` with the `'pwd'` method.
 * - `'oauth'` — the OAuth 2.0 / OpenID Connect callback flow.
 * - `'saml'` — the SAML assertion consumer flow.
 * - `'passkey'` — a WebAuthn assertion, as a first factor or a promoted
 *   second factor.
 * - `'mfa'` — a TOTP code or recovery code completing a pending sign-in.
 *
 * @since 0.14.0
 */
export type AuthenticationEventMethod = 'password' | 'oauth' | 'saml' | 'passkey' | 'mfa';

/**
 * Why a sign-in was refused — a CLOSED set, one value per real refusal path
 * the framework's sign-in flows answer with. A value outside this set never
 * appears, so a consumer can branch on every failure without a fallback.
 *
 * Federation (OAuth 2.0 / OpenID Connect and SAML) shares the codes its own
 * routes already answer with:
 *
 * - `'provider-denied'` — the provider reported its own failure (the user
 *   denied, or the request was rejected).
 * - `'state-invalid'` — the callback does not belong to an attempt this
 *   server started: unknown, wrong-provider or expired state, an issuer
 *   mismatch, or a SAML response with no pending request or a mismatched
 *   binding.
 * - `'exchange-failed'` — the authorization code could not be exchanged, or
 *   the ID token that came back could not be verified.
 * - `'profile-unavailable'` — the provider's userinfo endpoint refused, or
 *   answered with something that is not a profile (plain OAuth 2.0).
 * - `'provider-unavailable'` — the sign-in could not be decided: the provider
 *   or the SAML request store did not answer, or the application's `toPrincipal`,
 *   `passkeys.resolvePrincipal`, `sessionStamp` or `mfa.required` failed. It says nothing about the person signing in.
 *   @since 0.15.0
 * - `'assertion-invalid'` — the SAML response did not verify: signature,
 *   issuer, audience, recipient, time window, or a replayed assertion.
 *
 * Shared and single-method refusals:
 *
 * - `'principal-refused'` — the application's `toPrincipal` or
 *   `resolvePrincipal` refused the identity the credential proved.
 * - `'invalid-credentials'` — the application's `local.verify` callback
 *   refused the submitted identifier/secret pair: the most common failed
 *   sign-in an audit trail records, answered by the framework's own
 *   `verifyCredentials`.
 * - `'malformed'` — the assertion body was not the shape the ceremony
 *   requires.
 * - `'ceremony-type'` — the WebAuthn client data named the wrong ceremony.
 * - `'challenge-missing'` — no challenge was stored for this session, or the
 *   stored one did not match.
 * - `'challenge-used'` — the challenge was already consumed (replay).
 * - `'origin-refused'` — the client data's origin is not configured.
 * - `'cross-origin'` — the client data's origin differs from the request's.
 * - `'rp-id-mismatch'` — the assertion's relying-party hash is not the
 *   configured one.
 * - `'flags-refused'` — the authenticator flags (user presence / user
 *   verification) do not satisfy the policy.
 * - `'credential-unknown'` — the submitted credential is not in the store,
 *   or its algorithm is unusable.
 * - `'user-handle-mismatch'` — the assertion's user handle is not the one
 *   the stored credential carries.
 * - `'wrong-principal'` — the credential belongs to another principal than
 *   the pending sign-in's.
 * - `'signature-invalid'` — the assertion's signature does not verify.
 * - `'counter-refused'` — the signature counter went backwards (a possible
 *   cloned authenticator) or a concurrent assertion advanced it first.
 * - `'pending-missing'` — the pending second-factor record expired between
 *   the options request and the verification, or the session service will
 *   not promote its own pending record.
 * - `'invalid-code'` — the submitted one-time code or recovery code does not
 *   verify.
 * - `'locked'` — the account is locked out of second-factor attempts.
 * - `'not-enrolled'` — the principal has no confirmed factor to verify.
 * - `'no-pending'` — there is no pending sign-in to complete.
 *
 * @since 0.14.0
 */
export type AuthenticationEventReason =
  | 'provider-denied'
  | 'state-invalid'
  | 'exchange-failed'
  | 'profile-unavailable'
  | 'provider-unavailable'
  | 'assertion-invalid'
  | 'principal-refused'
  | 'invalid-credentials'
  | 'malformed'
  | 'ceremony-type'
  | 'challenge-missing'
  | 'challenge-used'
  | 'origin-refused'
  | 'cross-origin'
  | 'rp-id-mismatch'
  | 'flags-refused'
  | 'credential-unknown'
  | 'user-handle-mismatch'
  | 'wrong-principal'
  | 'signature-invalid'
  | 'counter-refused'
  | 'pending-missing'
  | 'invalid-code'
  | 'locked'
  | 'not-enrolled'
  | 'no-pending';

/**
 * One sign-in outcome, delivered after the outcome is decided.
 *
 * A `sign-in-failed` event carries NO submitted identifier or secret: only
 * `AuthenticationEvent.method`, `AuthenticationEvent.reason`, and
 * {@linkcode
 * AuthenticationEvent.userId} / {@linkcode AuthenticationEvent.tenantId}
 * when the server already knew them independently of the submission.
 *
 * @since 0.14.0
 */
export interface AuthenticationEvent {
  /** What happened: a completed sign-in, a refusal, or a sign-out. */
  readonly type: 'signed-in' | 'sign-in-failed' | 'signed-out';
  /** The sign-in method the event reports. */
  readonly method: AuthenticationEventMethod;
  /**
   * When it happened, in epoch milliseconds. A listener can run later, so store
   * this rather than the time of the call. It is a number, unlike the ISO string
   * `occurredAt` of an integration event.
   *
   * @since 0.15.0
   */
  readonly occurredAt: number;
  /**
   * The principal the event is about, when the server knows it independently
   * of the submission: the signed-in principal on a completion, a stored
   * credential's owner or a pending record's principal on a refusal. Absent
   * on a failure whose identifier arrived only with the submission.
   */
  readonly userId?: string;
  /** The tenant the request resolved to, when multi-tenancy resolved one. */
  readonly tenantId?: string;
  /** Why the sign-in was refused; present on `sign-in-failed` only. */
  readonly reason?: AuthenticationEventReason;
}

/**
 * The authentication event source `@setu-ts/auth-plugin` registers under
 * `CAPABILITIES.AUTH_EVENTS` when its `signIn` option is configured.
 *
 * @since 0.14.0
 */
export interface IAuthEventSource {
  /**
   * Subscribes `listener` to every event the source emits, after the sign-in
   * outcome is decided. In auth-plugin's source each listener function has its
   * own queue and gets one event at a time, so a slow listener delays only its
   * own events. Sign-ins and sign-outs are delivered before waiting failures,
   * except that after ten in a row one waiting failure goes next; a consumer
   * that needs the order across the two sorts by `occurredAt`, which counts
   * milliseconds, so two events of the same millisecond stay unordered. A listener that
   * throws or rejects is logged at `warn` by the source, never changes the
   * outcome, and gets the next event as usual.
   *
   * @param listener - Called once per emitted event, except for one that is
   *   dropped because this listener's queue is full, the event's request ended
   *   (on Workers), or the application stopped (auth-plugin's source)
   * @returns A function that unsubscribes; calling it twice is a no-op
   * @throws {TypeError} When `listener` is not a function — thrown before
   *   anything is registered
   * @since 0.14.0
   */
  subscribe(listener: (event: AuthenticationEvent) => Promise<void>): () => void;
}
