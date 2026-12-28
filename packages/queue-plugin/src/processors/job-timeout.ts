/**
 * The per-attempt execution timeout (plan M149 D1, F1).
 *
 * JavaScript cannot kill a promise, so a timed-out attempt is settled as
 * failed at the deadline while the processor's promise keeps running. What
 * this class owns:
 *
 * - the `AbortSignal` the processor receives on `IJob.signal`, aborted at the
 *   deadline with a `JobTimeoutError` reason (or shortly before the shutdown
 *   drain's bound, with a `QueueShutdownError` reason — plan M149 R4);
 * - the race that rejects the attempt at the deadline even though the
 *   processor never settles;
 * - the inertness of the attempt after the deadline: a late resolve or reject
 *   runs no handler, writes no record and settles nothing;
 * - one warning per ATTEMPT, naming a processor that is STILL running a
 *   full `timeoutMs` after the abort;
 * - the shutdown abort the drain uses shortly before its bound elapses.
 *
 * Internal — never barrel-exported.
 *
 * @module
 */

import { JobTimeoutError, QueueShutdownError } from '@setu-ts/common';
import type { IRuntimeServices, TimerHandle } from '@setu-ts/common';

/** Everything {@linkcode AttemptTimeout} needs from its owner. */
export interface AttemptTimeoutOptions {
  /** Runtime services for the deadline and late-warning timers. */
  readonly runtime: IRuntimeServices;
  /**
   * The time limit in milliseconds; `undefined` arms no deadline, and the
   * signal then exists only for the shutdown abort.
   */
  readonly timeoutMs: number | undefined;
  /** The job id — the unique key the one late warning is tracked by. */
  readonly jobId: string;
  /** The job name, quoted in the warning. */
  readonly jobName: string;
  /**
   * Called once an armed late-warning timer has RESOLVED — it fired, or the
   * attempt settled, or it was cancelled — so the owner drops its tracking
   * entry at exactly this point.
   */
  readonly onLateWarningDone?: () => void;
  /** The `warn` sink for the one late warning; falls back with its owner. */
  readonly warn: (message: string, meta?: Record<string, unknown>) => void;
}

/**
 * One attempt's deadline, abort signal, late-settle warning and shutdown
 * abort. Created per dispatch; {@linkcode AttemptTimeout.dispose} is called in
 * the dispatch finally, so the deadline timer never outlives the attempt.
 *
 * @since 0.14.1
 */
export class AttemptTimeout {
  readonly #runtime: IRuntimeServices;
  readonly #jobId: string;
  readonly #jobName: string;
  readonly #onLateWarningDone: (() => void) | undefined;
  readonly #warn: (message: string, meta?: Record<string, unknown>) => void;
  readonly #controller = new AbortController();
  /** Rejects with the deadline's `JobTimeoutError` when the deadline fires. */
  readonly #deadline: Promise<never> & { reject: (reason?: unknown) => void };
  #deadlineTimer: TimerHandle | undefined;
  #lateTimer: TimerHandle | undefined;
  #elapsed = false;
  #processorSettled = false;
  /** Set by `cancelLateWarning`; a deadline firing later arms no timer. */
  #cancelled = false;

  /** The signal the processor receives as `IJob.signal`. */
  readonly signal: AbortSignal;

  /**
   * @param options - The attempt identity and the owner's warn sink
   */
  constructor(options: AttemptTimeoutOptions) {
    this.#runtime = options.runtime;
    this.#jobId = options.jobId;
    this.#jobName = options.jobName;
    this.#onLateWarningDone = options.onLateWarningDone;
    this.#warn = options.warn;
    this.signal = this.#controller.signal;
    const deadline = Promise.withResolvers<never>();
    this.#deadline = deadline.promise as Promise<never> & { reject: (reason?: unknown) => void };
    this.#deadline.reject = (reason?: unknown) => deadline.reject(reason);
    // Observed so a deadline that fires without a race pending (an attempt
    // abandoned outright) is never an unhandled rejection; every race attaches
    // its own handler.
    this.#deadline.catch(() => {});
    const timeoutMs = options.timeoutMs;
    if (timeoutMs !== undefined) {
      // The deadline callback closes over the narrowed limit: #fire can only
      // be reached through this timer, so the limit is never absent there.
      this.#deadlineTimer = this.#runtime.setTimeout(() => this.#fire(timeoutMs), timeoutMs);
    }
  }

  /**
   * Whether the deadline has elapsed. True, the attempt is inert: its
   * `updateProgress` resolves without writing or calling `onProgress`, and a
   * late processor settle settles nothing.
   */
  get inert(): boolean {
    return this.#elapsed;
  }

  /**
   * Races the processor's promise against the deadline.
   *
   * Resolves with the processor's value when it settles first. Rejects with a
   * `JobTimeoutError` at the deadline even though the processor's promise is
   * still pending — the caller then runs the normal failure path at once,
   * while the promise keeps running detached.
   *
   * @typeParam T - The processor's resolved value type
   * @param running - The processor's promise, already started
   * @returns The processor's value
   */
  race<T>(running: Promise<T>): Promise<T> {
    return Promise.race([running, this.#deadline]);
  }

  /**
   * Marks the processor's promise as settled, and disarms BOTH timers: the
   * deadline must not abort a signal that no longer belongs to a running
   * attempt, and the late warning is disarmed here — a settled processor
   * needs no warning, and the timer must not keep the process alive (fix
   * M4).
   */
  processorSettled(): void {
    this.#processorSettled = true;
    this.#clearDeadlineTimer();
    this.#clearLateTimer();
  }

  /**
   * Whether the deadline fired with the processor still running, leaving the
   * late-warning timer armed. The dispatch tracks these attempts so
   * `QueueService.disconnect` can cancel what is left.
   */
  get pendingLateWarning(): boolean {
    return this.#lateTimer !== undefined;
  }

  /**
   * Cancels the pending late-warning timer and marks the attempt cancelled,
   * so a deadline firing AFTER this call (the queue already disconnected)
   * arms no timer and never holds the process past stop.
   */
  cancelLateWarning(): void {
    this.#cancelled = true;
    this.#clearLateTimer();
  }

  /**
   * Aborts the signal with the drain's `QueueShutdownError` reason (plan M149
   * R4). A no-op once the deadline fired: the signal aborted first, with the
   * reason that actually stopped the attempt.
   */
  abortForShutdown(): void {
    if (this.#elapsed) return;
    this.#controller.abort(new QueueShutdownError());
  }

  /**
   * Whether this attempt's signal was aborted by the shutdown drain and not
   * by its time limit: the signal carries the drain's reason. A signal that
   * never aborted, or one whose deadline fired first, answers false.
   */
  get abortedByDrain(): boolean {
    try {
      return this.signal.reason instanceof QueueShutdownError;
    } catch {
      // A reason whose identity cannot be read stopped nothing recognisable.
      return false;
    }
  }

  /**
   * Disarms the deadline timer as the dispatch's backstop. The settle and the
   * fire normally own it, so nothing is armed here; the dispatch finally
   * clears it anyway, so no deadline timer can outlive the attempt.
   *
   * The late-warning timer is deliberately NOT touched here: the warning
   * names a processor that is STILL running one `timeoutMs` after the abort,
   * so it must survive the dispatch's own settlement. Its lifecycle is
   * `processorSettled` (cleared the moment the attempt settles) and
   * `cancelLateWarning` (cleared on stop), and the dispatch tracks
   * armed ones in `QueueService.#pendingLateWarnings` so nothing keeps the
   * process alive past stop.
   */
  dispose(): void {
    this.#clearDeadlineTimer();
  }

  /** Disarms the deadline timer. */
  #clearDeadlineTimer(): void {
    if (this.#deadlineTimer !== undefined) {
      this.#runtime.clearTimeout(this.#deadlineTimer);
      this.#deadlineTimer = undefined;
    }
  }

  /**
   * Disarms the late-warning timer and, when one was armed, reports it
   * resolved so the owner drops its tracking entry.
   */
  #clearLateTimer(): void {
    if (this.#lateTimer !== undefined) {
      this.#runtime.clearTimeout(this.#lateTimer);
      this.#lateTimer = undefined;
      this.#onLateWarningDone?.();
    }
  }

  /**
   * Fires the deadline: abort, reject the race, arm the ONE late warning
   * (one per ATTEMPT — a job that times out on several attempts
   * warns once per attempt, and `processorSettled` disarms the timer the
   * moment the attempt actually settles, so it never keeps the process
   * alive).
   *
   * @param timeoutMs - The limit this deadline was armed with
   */
  #fire(timeoutMs: number): void {
    // #fire can only be reached through the deadline timer, and
    // `processorSettled` disarms that timer the moment the attempt settles —
    // so the processor is still running here, by construction.
    this.#deadlineTimer = undefined;
    this.#elapsed = true;
    this.#controller.abort(new JobTimeoutError(this.#jobName, timeoutMs));
    this.#deadline.reject(new JobTimeoutError(this.#jobName, timeoutMs));
    // The ONE late warning (per attempt). A deadline firing after the queue
    // disconnected arms NO timer: the attempt was already cancelled on stop,
    // and nothing may keep the process alive past it.
    if (this.#cancelled) return;
    this.#lateTimer = this.#runtime.setTimeout(() => {
      this.#lateTimer = undefined;
      if (this.#processorSettled) {
        this.#onLateWarningDone?.();
        return;
      }
      this.#warn('queue processor still running after its timeout elapsed', {
        job: this.#jobId,
        name: this.#jobName,
        timeoutMs,
      });
      // The timer has resolved: the owner drops its tracking entry.
      this.#onLateWarningDone?.();
    }, timeoutMs);
  }
}
