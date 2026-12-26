/**
 * Calls to the application's callbacks and stores while a request is being
 * authenticated: bounded, and with a failure that cannot be read as "no".
 *
 * Internal: never exported from the package barrel.
 *
 * @module
 */

import { withDeadline } from '@setu-ts/common';
import type { ProbeTiming } from '@setu-ts/common';
import { InvalidPrincipalError } from '../errors.ts';

/** How long one callback or store read may take before it counts as failed. */
export const AUTH_CHECK_TIMEOUT_MS = 5000;

/** Its class name is what the log shows for a callback that never answered. */
class AuthCheckTimeoutError extends Error {}

/**
 * A credential that could not be checked. It says nothing about the credential,
 * so it must not become a `401`: `AuthService` records it and the guards answer `503`.
 */
export class AuthCheckError extends Error {
  /**
   * @param source - The callback or store that failed, as the application writes it
   * @param cause - What it threw; `undefined` when the source already logged it
   */
  constructor(
    readonly source: string,
    cause?: unknown,
  ) {
    super(`auth-plugin: ${source} could not be checked`, { cause });
  }
}

/**
 * Runs one callback or store read.
 *
 * @throws {AuthCheckError} When it throws, or does not answer in time
 * @throws {InvalidPrincipalError} Unchanged: an unusable user is not an outage
 */
export type RunAuthCheck = <T>(source: string, call: () => T | Promise<T>) => Promise<T>;

/**
 * Builds the runner.
 *
 * @param timing - The runtime's timers; the ambient ones when omitted
 * @returns The runner
 */
export function createAuthCheck(
  timing?: Pick<ProbeTiming, 'setTimer' | 'clearTimer'>,
): RunAuthCheck {
  return async (source, call) => {
    try {
      return await withDeadline(async () => await call(), {
        timeoutMs: AUTH_CHECK_TIMEOUT_MS,
        onTimeout: () => new AuthCheckTimeoutError(),
        ...(timing === undefined ? {} : { timing }),
      });
    } catch (error) {
      throw error instanceof InvalidPrincipalError ? error : new AuthCheckError(source, error);
    }
  };
}

/** The runner on the ambient timers, for a caller that was given none. */
export const runAuthCheck: RunAuthCheck = createAuthCheck();
