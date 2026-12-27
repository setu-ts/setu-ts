/**
 * Logs why a request could not be authenticated, without flooding the log.
 *
 * The request itself goes on without a user, so this line is the only place the
 * cause shows. Internal: never exported from the package barrel.
 *
 * @module
 */

import { CAPABILITIES, isPromiseLike } from '@setu-ts/common';
import type { ILogger, IRuntimeServices, IServiceRegistry } from '@setu-ts/common';
import { causeClass, InvalidPrincipalError } from '../errors.ts';

/** How long a cause stays at `debug` after it was logged at `warn`. */
export const FAILURE_LOG_INTERVAL_MS = 60_000;

/** When each cause was last logged at `warn`, for each application's logger. */
const lastWarned = new WeakMap<ILogger, Map<string, number>>();

/**
 * Logs one failure: at `warn` once a minute for each source and error class, at
 * `debug` in between.
 *
 * Only the class of the error is written, because its message can quote what the
 * client sent. An {@linkcode InvalidPrincipalError} is written whole: its text is
 * the plugin's own and names no value.
 *
 * @param services - Where the logger and the clock are registered
 * @param source - The callback or store that failed, as the application writes it
 * @param error - What it threw
 */
export function reportAuthFailure(
  services: Pick<IServiceRegistry, 'has' | 'get'>,
  source: string,
  error: unknown,
): void {
  // Best-effort: a missing or failing logger must not change the answer.
  try {
    if (!services.has(CAPABILITIES.LOGGER)) return;
    const logger = services.get<ILogger>(CAPABILITIES.LOGGER);
    const message =
      error instanceof InvalidPrincipalError
        ? error.message
        : `auth-plugin: ${source} failed (${causeClass(error)}); the user could not be checked`;
    const now = services.has(CAPABILITIES.RUNTIME)
      ? services.get<IRuntimeServices>(CAPABILITIES.RUNTIME).hrtime()
      : 0;
    let causes = lastWarned.get(logger);
    if (causes === undefined) {
      causes = new Map();
      lastWarned.set(logger, causes);
    }
    const last = causes.get(message);
    const repeat = last !== undefined && now - last < FAILURE_LOG_INTERVAL_MS;
    if (!repeat) causes.set(message, now);
    const written = (repeat ? logger.debug(message) : logger.warn(message)) as unknown;
    if (isPromiseLike(written)) Promise.resolve(written).catch(() => {});
  } catch {
    // Nothing to do: the failure is already decided and answered.
  }
}
