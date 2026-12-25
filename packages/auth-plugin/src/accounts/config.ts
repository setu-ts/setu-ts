/**
 * Validation of the `accounts` option, run when `AuthPlugin()` is constructed
 * so a broken flow fails before an application exists rather than at its
 * first request.
 *
 * @module
 */
import type { AuthPluginOptions, AccountFlowOptions, SessionStamp } from '../interfaces/index.ts';
import { AccountFlowConfigurationError } from '../errors.ts';
import { lifetimeMs } from '../signing/signed-values.ts';

/** One flow with its defaults applied. */
export interface ResolvedAccountFlow {
  readonly link: AccountFlowOptions['link'];
  readonly expiresIn: string | number;
  readonly mail: AccountFlowOptions['mail'];
}

/** The validated `accounts` option. */
export interface ResolvedAccountFlows {
  readonly passwordReset: ResolvedAccountFlow | undefined;
  readonly emailVerification: ResolvedAccountFlow | undefined;
  readonly sessionStamp: SessionStamp | undefined;
}

const DIRECTORY_METHODS = [
  'findByEmail',
  'findById',
  'setPasswordHash',
  'markEmailVerified',
] as const;

/** Applies a flow's defaults after checking its fields. */
function resolveFlow(
  flow: AccountFlowOptions | undefined,
  name: string,
  defaultExpiresIn: string,
): ResolvedAccountFlow | undefined {
  if (flow === undefined) return undefined;
  if (typeof flow !== 'object' || flow === null || typeof flow.link !== 'function') {
    throw new AccountFlowConfigurationError(
      `auth-plugin: accounts.${name}.link must be a function that builds the mailed link from a token.`,
    );
  }
  const mail = flow.mail;
  if (mail !== undefined && (typeof mail !== 'object' || mail === null)) {
    throw new AccountFlowConfigurationError(
      `auth-plugin: accounts.${name}.mail must be an object with template and subject.`,
    );
  }
  if (
    mail !== undefined &&
    ((mail.template !== undefined && (typeof mail.template !== 'string' || mail.template === '')) ||
      (mail.subject !== undefined && (typeof mail.subject !== 'string' || mail.subject === '')))
  ) {
    throw new AccountFlowConfigurationError(
      `auth-plugin: accounts.${name}.mail.template and .subject must be non-empty strings.`,
    );
  }
  // Only an omitted lifetime takes the default: an explicit null is refused below.
  const expiresIn = flow.expiresIn === undefined ? defaultExpiresIn : flow.expiresIn;
  try {
    lifetimeMs(expiresIn);
  } catch (error) {
    throw new AccountFlowConfigurationError(
      `auth-plugin: accounts.${name}.expiresIn is invalid: ${(error as RangeError).message}`,
    );
  }
  return { link: flow.link, expiresIn, mail };
}

/**
 * Validates `accounts` against the rest of the options.
 *
 * @param options - The whole plugin options
 * @returns The resolved flows, or `undefined` when `accounts` is absent
 * @throws {AccountFlowConfigurationError} For a missing `signedValues`, an
 *   incomplete directory, a flow without `link`, reset without a session stamp, or
 *   `accounts.sessionStamp` and `signIn.sessionStamp` set to different functions
 */
export function resolveAccountFlows(options: AuthPluginOptions): ResolvedAccountFlows | undefined {
  const accounts = options.accounts;
  if (accounts === undefined) return undefined;
  if (typeof accounts !== 'object' || accounts === null) {
    throw new AccountFlowConfigurationError('auth-plugin: accounts must be an object.');
  }
  if (options.signedValues === undefined) {
    throw new AccountFlowConfigurationError(
      'auth-plugin: accounts needs signedValues, which signs its tokens.',
    );
  }
  const directory = accounts.directory as unknown as Record<string, unknown> | undefined;
  const missing = DIRECTORY_METHODS.filter((method) => typeof directory?.[method] !== 'function');
  if (missing.length > 0) {
    throw new AccountFlowConfigurationError(
      `auth-plugin: accounts.directory is missing ${missing.join(', ')}.`,
    );
  }
  const passwordReset = resolveFlow(accounts.passwordReset, 'passwordReset', '1h');
  const emailVerification = resolveFlow(accounts.emailVerification, 'emailVerification', '24h');
  if (accounts.sessionStamp !== undefined && typeof accounts.sessionStamp !== 'function') {
    throw new AccountFlowConfigurationError(
      'auth-plugin: accounts.sessionStamp must be a function.',
    );
  }
  const signInStamp = options.signIn?.sessionStamp;
  if (
    accounts.sessionStamp !== undefined &&
    signInStamp !== undefined &&
    accounts.sessionStamp !== signInStamp
  ) {
    // One stamp ends every session: two readers could check unrelated state,
    // so a reset could change one while sign-in sessions compare the other.
    throw new AccountFlowConfigurationError(
      'auth-plugin: accounts.sessionStamp and signIn.sessionStamp are different functions; ' +
        'pass the same function to both, or set only one.',
    );
  }
  const sessionStamp = accounts.sessionStamp ?? signInStamp;
  if (passwordReset !== undefined && sessionStamp === undefined) {
    throw new AccountFlowConfigurationError(
      "auth-plugin: accounts.passwordReset ends the user's sessions through the session stamp; " +
        'set signIn.sessionStamp or accounts.sessionStamp.',
    );
  }
  return { passwordReset, emailVerification, sessionStamp };
}
