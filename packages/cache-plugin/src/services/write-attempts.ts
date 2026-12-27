/**
 * Writes whose failure must not reach a caller.
 *
 * @module
 */

/** Reports one problem to the application's logger. */
export type Warn = (message: string, meta: Record<string, unknown>) => void;

/**
 * Runs writes nobody waits for or that a finished answer does not need, and logs one line per
 * outage: after a failure the next line comes only once a write has succeeded in between.
 *
 * @internal
 */
export class WriteAttempts {
  #failing = false;

  /** Records a write that succeeded, however it was made. */
  succeeded(): void {
    this.#failing = false;
  }

  /**
   * Runs one write.
   *
   * @param operation - The store operation, for the log line
   * @param work - The write
   * @param warn - Where the line goes
   * @returns Whether it succeeded; never rejects
   */
  async run(
    operation: 'set' | 'delete' | 'clear',
    work: () => Promise<unknown>,
    warn: Warn | undefined,
  ): Promise<boolean> {
    try {
      await work();
      this.succeeded();
      return true;
    } catch (error) {
      if (!this.#failing) {
        // Names only: a driver's message may quote the key or the value.
        warnSafely(warn, 'Cache write failed; the caller was answered without it', {
          operation,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
      this.#failing = true;
      return false;
    }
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
