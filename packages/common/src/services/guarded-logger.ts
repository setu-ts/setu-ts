/**
 * The shared guard around a registered logger.
 *
 * A logger can be registered by hand as well as by a plugin, and a log line
 * must never decide whether the application starts or a request succeeds. The
 * kernel's own lines and every plugin's `ctx.logger` go through this one
 * wrapper, so neither a method that throws nor an `async` one that rejects
 * reaches the code that logged.
 *
 * @module
 */
import { isPromiseLike } from '../http.ts';
import type { ILogger, LogMetadata } from './logger.ts';
import type { LogLevel } from '../types.ts';

/** The arguments of any of the six log methods. */
type LogArguments = Parameters<ILogger['info']>;

/**
 * One wrapper per logger, and per wrapper itself so none is wrapped again.
 *
 * Module-level because a wrapper holds nothing but its logger: applications
 * that share a logger can share the wrapper, and `deferred.ts` has only the
 * registry to read from. An entry lives as long as its logger.
 */
const wrappers = new WeakMap<object, ILogger>();

/** Whether a value can hold log methods, and so can be a `WeakMap` key. */
function isWrappable(value: unknown): value is ILogger {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** Handles the rejection of a promise a log method returned, if it returned one. */
function ignoreRejection(result: unknown): void {
  if (isPromiseLike(result)) {
    Promise.resolve(result).catch(() => {});
  }
}

/** The wrapper itself; see {@linkcode guardLogger}. */
class GuardedLogger implements ILogger {
  readonly #logger: ILogger;
  // Own functions rather than prototype methods, so a method taken off the
  // wrapper still works, as it does on a logger written as an object literal.
  readonly fatal = (...args: LogArguments): void => this.#write('fatal', args);
  readonly error = (...args: LogArguments): void => this.#write('error', args);
  readonly warn = (...args: LogArguments): void => this.#write('warn', args);
  readonly info = (...args: LogArguments): void => this.#write('info', args);
  readonly debug = (...args: LogArguments): void => this.#write('debug', args);
  readonly trace = (...args: LogArguments): void => this.#write('trace', args);
  readonly child = (bindings: LogMetadata): ILogger => {
    try {
      const child: unknown = this.#logger.child(bindings);
      if (isPromiseLike(child)) ignoreRejection(child);
      else if (isWrappable(child)) return guardLogger(child);
    } catch {
      // As in `#write`; this logger still takes the lines.
    }
    return this;
  };

  constructor(logger: ILogger) {
    this.#logger = logger;
  }

  get level(): LogLevel {
    try {
      return this.#logger.level;
    } catch {
      return 'info';
    }
  }

  #write(level: LogLevel, args: LogArguments): void {
    try {
      ignoreRejection(this.#logger[level](...args) as unknown);
    } catch {
      // The logger is what failed, so there is nowhere left to report it.
    }
  }
}

/**
 * Wraps a logger so that using it never throws and never leaves a rejection
 * unhandled.
 *
 * Each call reaches the logger's own method at once, with the arguments exactly
 * as given; the method is looked up when it is called. `level` is read from the
 * logger each time, and is `'info'` when that read throws. A `child()` that
 * throws, returns a promise or returns no object answers this same wrapper, so
 * the lines are kept without the new bindings.
 *
 * @param logger - The registered logger. A value that is neither an object nor
 * a function is returned as it is
 * @returns The wrapper, the same one for the same logger
 * @since 0.15.0
 * @example
 * ```typescript
 * const logger = guardLogger(services.get(CAPABILITIES.LOGGER));
 * logger.info('Application ready');
 * ```
 */
export function guardLogger(logger: ILogger): ILogger {
  if (!isWrappable(logger)) return logger;
  const existing = wrappers.get(logger);
  if (existing !== undefined) return existing;

  const wrapper = new GuardedLogger(logger);
  wrappers.set(logger, wrapper);
  wrappers.set(wrapper, wrapper);
  return wrapper;
}
