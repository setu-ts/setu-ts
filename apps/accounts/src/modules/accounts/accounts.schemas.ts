/**
 * Request bodies and path parameters of the account routes, validated before a
 * handler runs.
 *
 * @module
 */
import { z } from 'zod';

/** An address the account flows accept: 3 to 320 characters with an `@`. */
const Email = z.string().min(3).max(320).regex(/@/, 'must be an email address');

/** A new password. The flows cap it at 1024; 8 is this example's own floor. */
const Password = z.string().min(8).max(1024);

/** A token from a reset or verification link. */
const Token = z.string().min(1).max(8192);

/** Creates an account. */
export const SignUpBody = z.object({ email: Email, password: Password });
export type SignUpBody = z.infer<typeof SignUpBody>;

/** Signs in; `remember` keeps the cookie across browser restarts. */
export const SignInBody = z.object({
  email: Email,
  password: z.string().min(1).max(1024),
  remember: z.boolean().optional(),
});
export type SignInBody = z.infer<typeof SignInBody>;

/** Asks for a reset link. Answers the same for a known and an unknown address. */
export const ForgotPasswordBody = z.object({ email: Email });
export type ForgotPasswordBody = z.infer<typeof ForgotPasswordBody>;

/** Redeems a reset link. */
export const ResetPasswordBody = z.object({ token: Token, password: z.string().min(1).max(1024) });
export type ResetPasswordBody = z.infer<typeof ResetPasswordBody>;

/** Redeems a verification link. */
export const VerifyEmailBody = z.object({ token: Token });
export type VerifyEmailBody = z.infer<typeof VerifyEmailBody>;

/** Exchanges a password for a token pair. */
export const TokenBody = z.object({ email: Email, password: z.string().min(1).max(1024) });
export type TokenBody = z.infer<typeof TokenBody>;

/** Rotates a refresh token. */
export const RefreshBody = z.object({ refreshToken: z.string().min(1).max(8192) });
export type RefreshBody = z.infer<typeof RefreshBody>;
