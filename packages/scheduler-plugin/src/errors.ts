/**
 * Scheduler error types.
 *
 * @module
 */

/**
 * Thrown when `SchedulerPlugin` is registered on a runtime whose platform
 * cannot run its timers.
 *
 * Cloudflare Workers evicts the isolate between invocations, so the
 * `setTimeout`/`setInterval` arming the whole scheduler surface rests on never
 * fires: an `every` or `delay` job registered there is silent forever. The
 * replacement is the platform's own Cron Triggers, driven by
 * `WorkersCron` from `@setu-ts/cloudflare-plugin`.
 *
 * @example
 * ```typescript
 * try {
 *   app.register(SchedulerPlugin());
 * } catch (error) {
 *   if (error instanceof SchedulerUnavailableError) {
 *     // fall back to WorkersCron + `[triggers] crons`
 *   }
 * }
 * ```
 * @since 0.2.0
 */
export class SchedulerUnavailableError extends Error {
  /** The platform the plugin refused to register on. */
  readonly platform: string;

  /**
   * Constructs the error, carrying the platform identifier for branching.
   *
   * @param platform - The offending runtime platform identifier
   */
  constructor(platform: string) {
    super(
      `SchedulerPlugin cannot run on ${platform}: every/delay jobs arm in-process ` +
        `timers that do not survive isolate eviction. Use WorkersCron with ` +
        `\`[triggers] crons\` in wrangler.toml instead — Cron Triggers are ` +
        `platform-driven and fire reliably.`,
    );
    this.name = 'SchedulerUnavailableError';
    this.platform = platform;
  }
}

/**
 * Thrown by `SchedulerPlugin(...)` when its options still carry the `timezone`
 * key, renamed to `timeZone` in 0.14.0. Refusing it — whatever its value —
 * keeps a JavaScript or config-built caller from silently falling back to UTC.
 * Internal: not exported from the package barrel.
 */
export class SchedulerOptionRenamedError extends Error {
  /**
   * @param from - The old option name
   * @param to - The name that replaced it
   * @param version - The release that renamed it
   */
  constructor(from: string, to: string, version: string) {
    super(
      `SchedulerPlugin: the '${from}' option was renamed to '${to}' in ${version}; ` +
        `pass ${to} instead`,
    );
    this.name = 'SchedulerOptionRenamedError';
  }
}

/** A delayed job could not claim its slot. @since 0.15.0 */
export class SchedulerLockUnavailableError extends Error {
  /** Stable error name. @since 0.15.0 */
  override readonly name = 'SchedulerLockUnavailableError';

  /** Name of the delayed job whose claim failed. @since 0.15.0 */
  readonly jobName: string;

  /** Creates the error for the job whose claim failed. @since 0.15.0 */
  constructor(jobName: string, cause: unknown) {
    super(`Job '${jobName}': could not claim fire slot`, { cause });
    this.jobName = jobName;
  }
}

/** The scheduler drain is about to end. @since 0.15.0 */
export class SchedulerShutdownError extends Error {
  /** Stable error name. @since 0.15.0 */
  override readonly name = 'SchedulerShutdownError';

  /** Creates the abort reason for a running handler. @since 0.15.0 */
  constructor() {
    super('The scheduler is shutting down');
  }
}
