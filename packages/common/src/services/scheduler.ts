/**
 * Scheduler service contract.
 *
 * Defines the port that the scheduler plugin implements under
 * `CAPABILITIES.SCHEDULER` (`'scheduler'`). Covers cron, recurring
 * (fixed-interval), and one-shot delayed jobs with retry and
 * distributed locking.
 *
 * @module
 */

/**
 * A scheduled job instance handed to the handler.
 *
 * @typeParam T - The shape of the job payload
 * @since 0.1.0
 */
export interface ScheduledJob<T = unknown> {
  /** Unique job identifier. */
  readonly id: string;
  /** Human-readable job name. */
  readonly name: string;
  /** Payload data supplied by the caller. */
  readonly data: T;
  /** Current attempt number (1-based). */
  readonly attempts: number;
  /** Aborted when this attempt reaches its time limit or the scheduler is stopping. @since 0.15.0 */
  readonly signal: AbortSignal;
}

/**
 * Handler invoked when a scheduled job fires.
 *
 * @typeParam T - The shape of the job payload
 * @param job - The scheduled job instance
 * @since 0.1.0
 */
export type SchedulerJobHandler<T = unknown> = (job: ScheduledJob<T>) => void | Promise<void>;

/**
 * Backoff strategy for retry delays.
 *
 * @since 0.1.0
 */
export type SchedulerBackoff = 'fixed' | 'exponential';

/**
 * Retry configuration for a scheduled job.
 *
 * @since 0.1.0
 */
export interface RetryOptions {
  /** Maximum number of attempts before giving up (1-based minimum). */
  readonly limit: number;
  /** Base delay in milliseconds for the first retry. */
  readonly delayMs: number;
  /** Backoff strategy. Defaults to `'fixed'`. */
  readonly backoff: SchedulerBackoff;
}

/**
 * Options passed when scheduling a job.
 *
 * @typeParam T - The shape of the job payload
 * @since 0.1.0
 */
export interface ScheduleOptions<T = unknown> {
  /** Payload data handed to the handler. */
  readonly data?: T;
  /** Retry configuration. When absent the job runs once. */
  readonly retry?: RetryOptions;
  /** Maximum duration of one attempt, in milliseconds. @since 0.15.0 */
  readonly timeoutMs?: number;
}

/**
 * Options passed when scheduling a cron job: {@linkcode ScheduleOptions}
 * plus the time zone the expression is read in.
 *
 * Only cron jobs take a zone. A fixed interval (`every`) and a one-shot
 * delay (`delayMs`) measure elapsed time, which no zone changes, so their
 * options type has no `timeZone` field.
 *
 * @typeParam T - The shape of the job payload
 * @example
 * ```typescript
 * import type { CronScheduleOptions } from '@setu-ts/common';
 *
 * const options: CronScheduleOptions = { timeZone: 'Europe/Berlin' };
 * ```
 * @since 0.14.0
 */
export interface CronScheduleOptions<T = unknown> extends ScheduleOptions<T> {
  /**
   * IANA time zone the expression is read in, such as `'Europe/Berlin'`.
   * Defaults to the scheduler's own default zone (`'UTC'` unless configured).
   * A name the runtime's `Intl` does not recognise, or an offset such as
   * `'+01:00'`, is refused when the job is registered.
   */
  readonly timeZone?: string;
}

/**
 * In-process job scheduler.
 *
 * Supports 5-field cron expressions read in an IANA time zone, fixed-interval
 * recurring jobs, and one-shot delayed jobs. Execution is process-local and
 * time-driven (no durable persistence).
 *
 * @since 0.1.0
 */
export interface IScheduler {
  /**
   * Schedule a recurring job using a 5-field cron expression, read on the
   * wall clock of `options.timeZone` (or the scheduler's default zone).
   *
   * On a daylight-saving change, a fixed-time job — one whose minute and
   * hour fields do not start with `*` — still fires for the times the
   * clock skips, at the instant of the jump, and fires once there however
   * many of its times that one jump skips (`0,30 2 * * *` in Berlin runs
   * once at 03:00 on the spring day); a time that occurs twice fires on its
   * first pass. A job whose minute or
   * hour field starts with `*` fires at every instant whose local reading
   * matches: nothing inside a skipped interval, and in both passes of a
   * repeated one.
   *
   * @param name - Unique job name
   * @param expression - 5-field cron expression
   * @param handler - Callback to invoke on each fire
   * @param options - Optional payload, retry config and time zone
   * @throws {Error} If a job with `name` is already scheduled
   * @throws {RangeError} If `options.timeZone` is not an IANA time zone name
   */
  cron<T = unknown>(
    name: string,
    expression: string,
    handler: SchedulerJobHandler<T>,
    options?: CronScheduleOptions<T>,
  ): Promise<void>;

  /**
   * Schedule a recurring job that fires every `intervalMs` milliseconds.
   *
   * @param name - Unique job name
   * @param intervalMs - Interval in milliseconds, at least 1
   * @param handler - Callback to invoke on each fire
   * @param options - Optional payload and retry config
   * @throws {Error} If a job with `name` is already scheduled
   */
  every<T = unknown>(
    name: string,
    intervalMs: number,
    handler: SchedulerJobHandler<T>,
    options?: ScheduleOptions<T>,
  ): Promise<void>;

  /**
   * Schedule a one-shot delayed job.
   *
   * The job fires once after `delayMs` and is then auto-removed.
   *
   * @param name - Unique job name
   * @param delayMs - Delay in milliseconds
   * @param handler - Callback to invoke when the delay expires
   * @param options - Optional payload and retry config
   * @throws {Error} If a job with `name` is already scheduled
   */
  delay<T = unknown>(
    name: string,
    delayMs: number,
    handler: SchedulerJobHandler<T>,
    options?: ScheduleOptions<T>,
  ): Promise<void>;

  /**
   * Pause a scheduled job without dropping its configuration.
   *
   * Idempotent — calling pause on an already-paused job is a no-op.
   *
   * @param name - The job name
   * @throws {Error} If no job with `name` exists
   */
  pause(name: string): Promise<void>;

  /**
   * Resume a paused job.
   *
   * For cron jobs the next fire is computed from `now()`. For `every`
   * jobs the next fire is the next epoch grid boundary of the interval —
   * `(floor(now / intervalMs) + 1) * intervalMs` — NOT a full interval
   * after `now()`: grid alignment is what makes replicas started at
   * different instants agree on fire times and distributed-lock slot
   * keys (M70l X10-2). **Breaking vs 0.1.0-alpha.8**: the released
   * contract stated the interval "restarts from now"; the fire may now
   * come sooner than one full interval after resume (never later). For
   * `delayMs` jobs the full original `delayMs` is re-armed from `now()`.
   *
   * Idempotent — calling resume on a running job is a no-op.
   *
   * @param name - The job name
   * @throws {Error} If no job with `name` exists
   */
  resume(name: string): Promise<void>;

  /**
   * Remove a scheduled job entirely.
   *
   * @param name - The job name
   * @throws {Error} If no job with `name` exists
   */
  remove(name: string): Promise<void>;

  /**
   * Return the next scheduled fire time as epoch milliseconds.
   *
   * @param name - The job name
   * @returns Next fire time in epoch ms
   * @throws {Error} If the job is missing or paused, or a one-shot job is already running
   */
  getNextRun(name: string): Promise<number>;
}
