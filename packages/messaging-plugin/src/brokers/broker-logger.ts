/**
 * Makes the logger an application gives a broker safe to call: a lost log line
 * never changes a delivery, a subscription, a publish, a recovery or a shutdown.
 *
 * @module
 */

/** The logger an application gives a broker. */
export interface BrokerLogger {
  /** Records a failure. */
  error(message: string): void;
  /** Records a warning; `error` is used when absent. */
  warn?(message: string): void;
  /** Records a recovery; nothing is written when absent. */
  info?(message: string): void;
}

/** A {@linkcode BrokerLogger} with every method present, none of which throws. */
export type GuardedLogger = Required<BrokerLogger>;

/**
 * Runs one log call and ignores what it throws, or what a promise it returns
 * rejects with: an `async` method is assignable to one returning `void`.
 *
 * @param write - The call, including reading the logger it is made on
 */
export function writeLogLine(write: () => unknown): void {
  try {
    Promise.resolve(write()).catch(() => {});
  } catch {
    // The logger is where a failure would be reported; there is no other place.
  }
}

/**
 * Wraps a broker's logger so that calling it never throws or rejects. `LoggerPlugin`
 * already contains a throw from a logger the application gives it; one
 * registered or passed in by hand has no guard.
 *
 * Each method is read and called on the logger itself at every call, because a
 * logger may keep its state in private fields.
 *
 * @param logger - The application's logger, if any
 * @returns The guarded logger, or `undefined` without one
 */
export function guardLogger(logger: BrokerLogger | undefined): GuardedLogger | undefined {
  if (logger === undefined) return undefined;
  return {
    error: (message) => writeLogLine(() => logger.error(message)),
    warn: (message) =>
      writeLogLine(() =>
        logger.warn !== undefined ? logger.warn(message) : logger.error(message),
      ),
    info: (message) => writeLogLine(() => logger.info?.(message)),
  };
}
