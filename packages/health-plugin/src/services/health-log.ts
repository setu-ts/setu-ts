/**
 * Says in the log why a health check fails. The report on `/health` holds only
 * a short code, because anyone may read it.
 *
 * A probe asks every few seconds, so a line is written when a state changes and
 * not at each answer. Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */
import { describeError } from '@setu-ts/common';
import type { HealthCheckResult, ILogger, LogMetadata } from '@setu-ts/common';

/** Remembers which checks fail and writes a line when that changes. */
export class HealthLog {
  readonly #logger: () => ILogger | undefined;
  readonly #failing = new Set<string>();
  #notReady = false;

  /** @param logger - Resolves the logger when a line is written */
  constructor(logger: () => ILogger | undefined) {
    this.#logger = logger;
  }

  /**
   * @param name - The check
   * @param result - What the report says about it
   * @param error - What the check threw, when it did
   */
  checked(name: string, result: HealthCheckResult, error?: unknown): void {
    if (result.status !== 'down') {
      if (this.#failing.delete(name))
        this.#write('info', 'health check recovered', { check: name });
      return;
    }
    if (this.#failing.has(name)) return;
    this.#failing.add(name);
    this.#write('warn', 'health check failed', {
      check: name,
      ...result.data,
      ...(error === undefined ? {} : { error: describeError(error) }),
    });
  }

  /**
   * @param failing - The checks that keep the service out of traffic
   */
  readiness(failing: readonly string[]): void {
    const notReady = failing.length > 0;
    if (notReady === this.#notReady) return;
    this.#notReady = notReady;
    if (notReady) this.#write('warn', 'service is not ready', { failing });
    else this.#write('info', 'service is ready again', {});
  }

  #write(level: 'info' | 'warn', message: string, metadata: LogMetadata): void {
    try {
      this.#logger()?.[level](message, metadata);
    } catch {
      // A report must not fail because its log line did.
    }
  }
}
