/**
 * The application services this example registers on its own registry, beside
 * the framework capabilities. `setu.config.ts` registers them before start;
 * the routes and the auth callbacks resolve them by these tokens.
 *
 * @module
 */
import { createCapabilityToken } from '@setu-ts/common';

/** The in-memory user records (`AccountsStore`). */
export const ACCOUNTS_DIRECTORY = createCapabilityToken('accounts.directory');

/** The password hasher shared by sign-up, sign-in and the account flows. */
export const ACCOUNTS_PASSWORD_HASHER = createCapabilityToken('accounts.password-hasher');

/** The refresh-token service (`RefreshTokenService`), built on first use. */
export const REFRESH_TOKENS = createCapabilityToken('accounts.refresh-tokens');

/**
 * The limiter the password routes run behind, registered by `setu.config.ts`
 * as a `MiddlewareFunction`.
 */
export const ACCOUNTS_RATE_LIMIT = createCapabilityToken('accounts.rate-limit');
