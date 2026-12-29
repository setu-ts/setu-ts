/**
 * Cache operations whose failures may be handled without failing the caller.
 *
 * @module
 */
import { CacheStoreUnavailableError } from '../errors.ts';

/** A cache read could not reach the store. */
export const UNAVAILABLE: unique symbol = Symbol('unavailable cache read');

/** A write that stopped before it wrote; it says nothing about the store. */
export const NOTHING_WRITTEN: unique symbol = Symbol('nothing written');

/** Reports one problem to the application's logger. */
export type Warn = (message: string, meta: Record<string, unknown>) => void;

/**
 * Handles cache failures and logs one warning per outage. Keep a separate instance for reads
 * and writes so only a successful operation of the same kind ends the outage.
 *
 * @internal
 */
export class WriteAttempts {
  #failing = false;

  /** Records an operation that succeeded, however it was made. */
  succeeded(): void {
    this.#failing = false;
  }

  /** Reads from the cache, optionally giving up when the store is unavailable. */
  async read<T>(
    work: () => Promise<T>,
    warn: Warn | undefined,
    whenUnavailable: 'load' | 'refuse' = 'load',
  ): Promise<T | typeof UNAVAILABLE> {
    try {
      const value = await work();
      this.succeeded();
      return value;
    } catch (error) {
      if (!(error instanceof CacheStoreUnavailableError)) throw error;
      this.#failed('get', error, warn, 'Cache read failed; the store is unavailable');
      if (whenUnavailable === 'refuse') throw error;
      return UNAVAILABLE;
    }
  }

  /**
   * Runs one write.
   *
   * @param operation - The store operation, for the log line
   * @param work - The write; `NOTHING_WRITTEN` when it stopped before writing
   * @param warn - Where the line goes
   * @returns Whether it succeeded; never rejects
   */
  async run(
    operation: 'set' | 'delete' | 'clear',
    work: () => Promise<unknown>,
    warn: Warn | undefined,
  ): Promise<boolean> {
    try {
      if ((await work()) === NOTHING_WRITTEN) return false;
      this.succeeded();
      return true;
    } catch (error) {
      this.#failed(
        operation,
        error,
        warn,
        'Cache write failed; the caller was answered without it',
      );
      return false;
    }
  }

  #failed(operation: string, error: unknown, warn: Warn | undefined, message: string): void {
    if (this.#failing) return;
    this.#failing = true;
    // Names only: a driver's message may quote the key or the value.
    warnSafely(warn, message, {
      operation,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * Logs one line. A logger that throws must not fail the work it reports on.
 *
 * @param warn - Where the line goes
 * @param message - The line
 * @param meta - Its fields
 * @internal
 */
export function warnSafely(
  warn: Warn | undefined,
  message: string,
  meta: Record<string, unknown>,
): void {
  try {
    warn?.(message, meta);
  } catch {
    // Nothing is left to report it to.
  }
}
