/**
 * Password reset and email verification over purpose-bound signed values.
 *
 * @module
 */

/**
 * The outcome of {@linkcode IAccountFlows.resetPassword}.
 *
 * - `reset` — the password was changed and the user's sessions were ended.
 * - `invalid` — not a reset token for this account's current password: altered,
 *   for another purpose, already redeemed, or for an unknown account.
 * - `expired` — a genuine token past its lifetime.
 *
 * @since 0.14.0
 */
export type PasswordResetOutcome =
  | { readonly status: 'reset'; readonly userId: string }
  | { readonly status: 'invalid' | 'expired' };

/**
 * The outcome of {@linkcode IAccountFlows.verifyEmail}.
 *
 * - `verified` — the address is now marked verified.
 * - `already-verified` — the account's current address was already verified.
 * - `invalid` — altered, for another purpose, for an address the account no
 *   longer has, or for an unknown account.
 * - `expired` — a genuine token past its lifetime.
 *
 * @since 0.14.0
 */
export type EmailVerificationOutcome =
  | { readonly status: 'verified'; readonly userId: string }
  | { readonly status: 'already-verified' | 'invalid' | 'expired' };

/**
 * The outcome of {@linkcode IAccountFlows.sendEmailVerification}.
 *
 * @since 0.14.0
 */
export type EmailVerificationSendOutcome = 'sent' | 'already-verified' | 'unknown-account';

/**
 * Options every {@linkcode IAccountFlows} method accepts.
 *
 * @since 0.15.0
 */
export interface AccountFlowCallOptions {
  /**
   * The tenant the account belongs to, or `null` when accounts are shared by
   * all tenants. A token issued for one tenant redeems only for that tenant.
   *
   * Required while a multi-tenancy service is registered: a call that leaves it
   * out is refused. Do not write `tenantId: resolved?.id ?? null`, which turns a
   * tenant that could not be resolved into "shared".
   */
  readonly tenantId?: string | null;
}

/**
 * Issues, delivers and redeems password-reset and email-verification tokens.
 * Registered under `CAPABILITIES.ACCOUNT_FLOWS` by `auth-plugin`'s `accounts`
 * option; the application owns the routes and pages that call it.
 *
 * @example
 * ```typescript
 * app.router.post('/password/forgot', async (ctx) => {
 *   const body = (await ctx.request.json()) as { email?: unknown } | null;
 *   if (typeof body?.email !== 'string') return ctx.response.status(400).json({ error: 'email' });
 *   const email = body.email;
 *   try {
 *     await ctx.services.get(CAPABILITIES.ACCOUNT_FLOWS).requestPasswordReset(email);
 *   } catch (error) {
 *     if (error instanceof RangeError) return ctx.response.status(400).json({ error: 'email' });
 *     throw error;
 *   }
 *   return ctx.response.status(202).json({ ok: true });
 * });
 * ```
 * @since 0.14.0
 */
export interface IAccountFlows {
  /**
   * Mails a reset link when an account has this address. Resolves at once and
   * the same way whether or not one does; the lookup and the mail run after it.
   *
   * @param email - The address the user typed
   * @param options - The tenant the account belongs to (since 0.15.0)
   * @returns Nothing
   * @throws {RangeError} When the value is not a plausible address (empty, too long, no `@`),
   *   or the tenant is not a non-empty, well-formed string
   * @throws {Error} When multi-tenancy is registered and no tenant is stated (a configuration error)
   */
  requestPasswordReset(email: string, options?: AccountFlowCallOptions): Promise<void>;
  /**
   * Redeems a reset token: stores a hash of the new password and ends the
   * user's sessions through the session stamp.
   *
   * @param token - The token from the link
   * @param newPassword - The new password, 1–1024 characters
   * @param options - The tenant the token was issued for (since 0.15.0); a malformed one is `invalid`
   * @returns The outcome
   * @throws {RangeError} When the new password is empty or longer than 1024 characters
   * @throws {Error} When the session stamp did not change with the password, or multi-tenancy is
   *   registered and no tenant is stated (configuration errors)
   * @throws When the application's directory or stamp reader throws. auth-plugin turns a recognised
   *   outage into `BackendUnavailableError` (503) or `BackendOutcomeUnknownError` (504). The new
   *   password may already be saved; the token is then `invalid`
   */
  resetPassword(
    token: string,
    newPassword: string,
    options?: AccountFlowCallOptions,
  ): Promise<PasswordResetOutcome>;
  /**
   * Mails a verification link to the account's current address.
   *
   * @param userId - The account to verify
   * @param options - The tenant the account belongs to (since 0.15.0)
   * @returns Whether a mail was sent
   * @throws {RangeError} When the tenant is not a non-empty, well-formed string
   * @throws {Error} When the mailer rejects the message, or multi-tenancy is registered and no
   *   tenant is stated (a configuration error)
   * @throws When the application's directory throws; a recognised outage as `resetPassword` does
   */
  sendEmailVerification(
    userId: string,
    options?: AccountFlowCallOptions,
  ): Promise<EmailVerificationSendOutcome>;
  /**
   * Redeems a verification token.
   *
   * @param token - The token from the link
   * @param options - The tenant the token was issued for (since 0.15.0); a malformed one is `invalid`
   * @returns The outcome
   * @throws {Error} When multi-tenancy is registered and no tenant is stated (a configuration error)
   * @throws When the application's directory throws; a recognised outage as `resetPassword` does
   */
  verifyEmail(token: string, options?: AccountFlowCallOptions): Promise<EmailVerificationOutcome>;
}
