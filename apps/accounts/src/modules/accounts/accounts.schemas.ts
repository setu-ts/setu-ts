/**
 * Request bodies, path parameters and link queries of the account routes,
 * validated before a handler runs.
 *
 * @module
 */
import { z } from 'zod';

/** An address the account flows accept: 3 to 320 characters with an `@`. */
const Email = z.string().min(3).max(320).regex(/@/, 'must be an email address');

/**
 * A password. The flows cap it at 1024; 8 is this example's own floor, shared
 * by sign-up and reset so a reset can never set a weaker password than
 * sign-up accepts.
 */
const Password = z.string().min(8).max(1024);

/** A token from a reset or verification link. */
const Token = z.string().min(1).max(8192);

/** A token in a mailed GET link: base64url parts and dots, safe in an attribute. */
const LinkToken = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[A-Za-z0-9_.-]+$/, 'not a token');

/** Creates an account. */
export const SignUpBody = z.object({ email: Email, password: Password });

/** Signs in; `remember` keeps the cookie across browser restarts. */
export const SignInBody = z.object({
  email: Email,
  password: z.string().min(1).max(1024),
  remember: z.boolean().optional(),
});

/** Asks for a reset link. Answers the same for a known and an unknown address. */
export const ForgotPasswordBody = z.object({ email: Email });

/** Redeems a reset link, as JSON or as the mailed form post. */
export const ResetPasswordBody = z.object({ token: Token, password: Password });

/** Redeems a verification link. */
export const VerifyEmailBody = z.object({ token: Token });

/** Exchanges a password for a token pair. */
export const TokenBody = z.object({ email: Email, password: z.string().min(1).max(1024) });

/** Rotates a refresh token. */
export const RefreshBody = z.object({ refreshToken: z.string().min(1).max(8192) });

/** The token carried by a mailed GET link. */
export const LinkQuery = z.object({ token: LinkToken });
