/**
 * Queue service implementation.
 *
 * Implements IQueue with worker poll loop, retry with backoff,
 * per-name concurrency, and cron-driven recurring scheduling.
 *
 * @module
 */

import {
  type AddJobOptions,
  createCachedProbe,
  BackendUnavailableError,
  describeError,
  DuplicateProcessorError,
  toBackendFault,
  type HealthCheckResult,
  type HealthIndicatorFn,
  type IJob,
  type IQueue,
  type JobProcessor,
  type JobProgress,
  type JobStateRecord,
  JobStateUnavailableError,
  type ProcessOptions,
  type QueueRateLimit,
  QueueRateLimitUnsupportedError,
  type RecurringOptions,
  type RecurringSchedule,
} from '@setu-ts/common';
import type { IRuntimeServices, QueueDepthScope, TimerHandle } from '@setu-ts/common';
import type { QueueAdapter, QueueDepths, ReserveOptions } from '../adapters/queue-adapter.ts';
import { isScheduleTime, nextRecurringTime, readRecurring } from '../adapters/queue-adapter.ts';
import type { QueuePluginOptions, StoredJob } from '../interfaces/index.ts';
import { notifyFailed, runJob, toJob } from '../processors/job-processor.ts';
import { AttemptTimeout } from '../processors/job-timeout.ts';
import {
  DEFAULT_RESULT_MAX_BYTES,
  JOB_RESULT_NOT_SERIALIZABLE,
  encodeJobProgress,
  encodeJobResult,
  type QueueResultsOptions,
} from '../state/job-record.ts';
import {
  checkAddOptions,
  checkJobData,
  checkJobName,
  checkProcessor,
  refusing,
  checks,
  roundWaitMs,
} from '../options.ts';
import { RecurringNotSupportedError, SqsDeadLetterTargetMissingError } from '../errors.ts';
import { toReportableError } from './reportable-error.ts';
import type { JobOutcome } from '../processors/job-processor.ts';
import type { QueueCollector } from '../metrics/queue-collector.ts';
import type {
  QueueAttemptHandle,
  QueueAttemptObserver,
  QueueDepthReader,
} from '../diagnostics/queue-observation-collector.ts';

/** Reachability outcome cache lifetime for the health probe (M90b), in ms. */
const PROBE_TTL_MS = 5000;

/** How long a recurring tick may run before it is reported. */
const RECURRING_SLOW_MS = 60_000;

/** The cap on the pending-late-warning set. */
const MAX_PENDING_LATE_WARNINGS = 1_000;

/** How long before the drain's bound its running jobs are aborted, so they can still settle. */
const SHUTDOWN_ABORT_LEAD_MS = 1000;

/** Per-probe timeout (M90b), in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Validates shared queue health and retry options at either construction entry.
 * @param options - Queue configuration subset
 * @returns Resolved health cache and timeout
 * @throws {TypeError} When `health` is no options object
 * @throws {RangeError} For invalid cache, timeout or retry delay
 * @since 0.14.1
 * @internal
 */
export function resolveQueueServiceOptions(options?: {
  health?: QueuePluginOptions['health'];
  retryDelayMs?: QueuePluginOptions['retryDelayMs'];
}): { probeCacheMs: number; probeTimeoutMs: number } {
  const { probeCacheMs = PROBE_TTL_MS, probeTimeoutMs = PROBE_TIMEOUT_MS } =
    checks.object('health', options?.health) ?? {};
  for (const [name, value, min] of [
    ['probeCacheMs', probeCacheMs, 0],
    ['probeTimeoutMs', probeTimeoutMs, 1],
  ] as const) {
    if (!Number.isInteger(value) || value < min || value > 2147483647)
      throw new RangeError(`queue health.${name} must be an integer from ${min} to 2147483647`);
  }
  const delay = options?.retryDelayMs;
  if (
    delay !== undefined &&
    typeof delay !== 'function' &&
    (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0)
  )
    throw new RangeError('retryDelayMs must be a function or a finite non-negative number');
  return { probeCacheMs, probeTimeoutMs };
}

/**
 * Validates the optional `drainTimeoutMs` option at the plugin's construction entry.
 * Internal to the package; the plugin always passes the resolved value, so only
 * unit tests that build the service directly see the service's own default (`0`).
 * @param value - The declared value
 * @returns The resolved bound
 * @throws {RangeError} For any value outside the range
 * @since 0.14.1
 */
export function resolveDrainTimeoutMs(value: number | undefined): number {
  if (value === undefined) {
    return 10_000;
  }
  if (!Number.isInteger(value) || value < 0 || value > 2147483647)
    throw new RangeError(
      'queue-plugin: options.drainTimeoutMs must be a whole number of milliseconds from 0 to 2147483647',
    );
  return value;
}

/**
 * Validates a `timeoutMs` option (whole number from 1 to 2147483647) at
 * `add` and `process`.
 *
 * @param value - The configured limit
 * @param option - The option's name, for the refusal text
 * @returns The validated limit
 * @throws {RangeError} For any value outside the range
 * @since 0.14.1
 */
export function resolveTimeoutMs(value: number, option: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new RangeError(
      `queue-plugin: ${option} must be a whole number of milliseconds from 1 to 2147483647`,
    );
  }
  return value;
}

/**
 * Validates an `AddJobOptions.priority` (whole number from 0 to 9) at `add`.
 *
 * @param value - The configured priority
 * @returns The validated priority
 * @throws {RangeError} For any value outside the range
 * @since 0.14.1
 */
export function resolvePriority(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 9) {
    throw new RangeError('queue-plugin: options.priority must be a whole number from 0 to 9');
  }
  return value;
}

/**
 * Validates an `AddJobOptions.delayMs` at `add`. A time that is not a number is
 * never due and has no place in an order, so it would hold back other jobs.
 *
 * @param value - The configured delay
 * @returns The validated delay
 * @throws {RangeError} When the value is not a finite number
 */
function resolveDelayMs(value: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError('queue-plugin: options.delayMs must be a finite number of milliseconds');
  }
  return value;
}

/**
 * Validates a `ProcessOptions.limiter` (whole numbers of at least 1) at
 * `process`.
 *
 * @param value - The configured limit
 * @param option - The option's name, for the refusal text
 * @returns The validated limit
 * @throws {RangeError} For any value outside the range
 * @since 0.14.1
 */
export function resolveLimiter(value: QueueRateLimit, option = 'options.limiter'): QueueRateLimit {
  // `null` (a JavaScript caller) is the caller's fault, refused with the
  // documented RangeError rather than a TypeError from reading `value.max`.
  if (value === null || typeof value !== 'object') {
    throw new RangeError(
      `queue-plugin: ${option} must be an object with whole-number \`max\` and \`durationMs\``,
    );
  }
  // The values are SNAPSHOTTED once — the registration stores this copy,
  // so a later mutation (or a getter) on the caller's object cannot send
  // unvalidated values into the window arithmetic or the Lua script.
  const snapshot = {
    max: value.max,
    durationMs: value.durationMs,
  };
  for (const [name, bound] of [
    ['max', snapshot.max],
    ['durationMs', snapshot.durationMs],
  ] as const) {
    if (!Number.isInteger(bound) || bound < 1 || bound > 2147483647) {
      throw new RangeError(`queue-plugin: ${option}.${name} must be a whole number of at least 1`);
    }
  }
  return Object.freeze(snapshot);
}

/**
 * Minimal logger surface the service reports through — structurally compatible
 * with `ILogger` so the plugin can pass the resolved logger capability without
 * this package depending on the logger plugin.
 *
 * @since 0.1.0
 */
export interface QueueLogger {
  /** Logs at `error` severity. */
  error(message: string, metadata?: Record<string, unknown>): void;
  /** Logs at `warn` severity (M131a X88-9: a loop failure starts). */
  warn?(message: string, metadata?: Record<string, unknown>): void;
  /** Logs at `info` severity (M131a X88-9: a loop failure recovers). */
  info?(message: string, metadata?: Record<string, unknown>): void;
}

/**
 * Internal processor registration.
 */
interface ProcessorRegistration<T> {
  processor: JobProcessor<T>;
  concurrency: number;
  inFlight: number;
  reserveInProgress: boolean;
  /** Whether the last reserve returned a job, so another may be waiting. */
  foundWork: boolean;
  /**
   * The application's `ProcessOptions.onFailed`, kept per name because it is
   * registered per processor.
   */
  onFailed?: (job: IJob<T>, error: unknown) => void | Promise<void>;
  /**
   * The application's `ProcessOptions.onCompleted`, per name (plan M149 D3).
   *
   * @since 0.14.0
   */
  onCompleted?: (job: IJob<T>, result: unknown) => void | Promise<void>;
  /**
   * The application's `ProcessOptions.onProgress`, per name (plan M149 D3).
   *
   * @since 0.14.0
   */
  onProgress?: (job: IJob<T>, progress: JobProgress) => void | Promise<void>;
  /**
   * This name's default attempt timeout, from `ProcessOptions.timeoutMs`
   * (plan M149 D1). A job's own `AddJobOptions.timeoutMs` wins.
   *
   * @since 0.14.0
   */
  timeoutMs?: number;
  /**
   * This name's start-rate limit, from `ProcessOptions.limiter` (plan M149
   * D5).
   *
   * @since 0.14.0
   */
  limiter?: QueueRateLimit;
}

/**
 * Queue service implementing IQueue.
 *
 * Owns the backend-agnostic machinery:
 * - Worker poll loop for processing jobs
 * - Retry with exponential backoff
 * - Per-name concurrency control
 * - Cron-driven recurring scheduling
 *
 * Delegates storage to a QueueAdapter.
 *
 * @since 0.1.0
 */
export class QueueService implements IQueue {
  #adapter: QueueAdapter;
  #runtime: IRuntimeServices;
  #defaultMaxAttempts: number;
  #pollIntervalMs: number;
  #processors: Map<string, ProcessorRegistration<unknown>>;
  // Opaque per the IRuntimeServices contract: store exactly what setInterval
  // returned and hand that same value back to clearInterval.
  #workerHandle: TimerHandle | null = null;
  #recurringHandle: TimerHandle | null = null;
  /** Per-delivery timers are also owned by the service's disconnect boundary. */
  #renewalHandles = new Set<TimerHandle>();
  #connected = false;
  #preparations = new Map<string, Promise<void>>();
  #preparationRefused = new Set<string>();
  #preparationReported = new Set<string>();
  #preparationRetry = new Map<string, { failures: number; nextAttemptAt: number }>();
  #generation = 0;
  #logger: QueueLogger | undefined;
  /**
   * The promise returned by `processor().catch(...)` for every dispatched job,
   * removed in its own `.finally`. The drain waits for these to settle.
   * Replaced at `disconnect`, so work still running past one stop's drain
   * bound never holds the next connection's drain.
   */
  #running = new Set<Promise<void>>();
  /**
   * One promise per in-flight `#processRecurring()` call from the recurring
   * interval, maintained like `#reserveTasks`. The drain waits for these too.
   * Replaced at `disconnect`, like `#running`: a tick still hung past one
   * stop's drain bound never holds the next connection's drain.
   */
  #recurringTicks = new Set<Promise<void>>();
  #recurringSlowTimer: TimerHandle | undefined;
  readonly #implicitSchedules = new Map<string, string>();
  readonly #scheduleWrites = new Map<string, Promise<unknown>>();
  /** Set once the store has closed, so `getJob` refuses instead of reading nothing. */
  #stopped = false;
  /** Set once the intake stops (the drain or the disconnect); nothing enqueues after. */
  #intakeStopped = false;
  /** Set once a drain aborted the running jobs; a job that starts later starts aborted. */
  #jobsAborted = false;
  /** The in-flight drain, memoised so concurrent and later calls share one. */
  #draining: Promise<void> | null = null;
  /** The longest a drain waits for in-flight work; the service's own default is 0. */
  readonly #drainTimeoutMs: number;
  /**
   * Per-loop failure state (M131a X88-9): the set of loop names currently in a
   * failure run, so a loop reports once per state change rather than per poll.
   */
  #loopFailing = new Map<string, number>();
  #reserveTasks = new Set<Promise<void>>();
  /**
   * The give-backs of reserves that answered after intake stopped: each job
   * goes back through `requeue` before the store closes. The disconnect
   * waits for them only up to its bound, so a store that never answers
   * cannot hold the stop.
   */
  #giveBacks = new Set<Promise<void>>();
  /** Per name, the timer of a reserve that continues at once instead of at the next poll. */
  readonly #continuations = new Map<string, TimerHandle>();
  readonly #health: { probeCacheMs: number; probeTimeoutMs: number };
  readonly #retryDelayMs: QueuePluginOptions['retryDelayMs'];
  #retryWarned = false;
  /**
   * Present only when the application registered `CAPABILITIES.METRICS`. Every
   * call site is optional-chained, so an application without the metrics plugin
   * runs exactly the code that shipped before X8-4.
   */
  #collector: QueueCollector | undefined;
  /**
   * Present only when the plugin's `diagnostics` option is configured (M98f).
   * Absent, dispatch threads no diagnostics hook and calls nothing extra.
   */
  #observer: QueueAttemptObserver | undefined;
  /**
   * The job-record bounds, or `false` when the application disabled records
   * (plan M149 D2, R3). `undefined` keeps the defaults.
   */
  readonly #results: QueueResultsOptions | false | undefined;
  /**
   * The live attempts' timeouts, so the drain can abort every running job's
   * signal when its bound elapses (plan M149 R4). Removed when the attempt
   * settles.
   */
  readonly #liveTimeouts = new Set<AttemptTimeout>();
  /**
   * Attempts whose deadline fired with the processor still running: their
   * late-warning timer is pending. Cleared on `disconnect` (a pending
   * late timer never keeps the process alive past stop) and bounded.
   */
  readonly #pendingLateWarnings = new Set<AttemptTimeout>();
  /** Per-name sliding-window start timestamps, for the in-process limiter. */
  readonly #rateWindows = new Map<string, number[]>();

  /**
   * Invokes the registration's `onProgress` handler, guarded: a callback that
   * throws is reported and swallowed, and never changes the attempt's
   * progress write or outcome (plan M149 D3).
   */
  async #notifyProgress<T>(
    reg: ProcessorRegistration<T>,
    job: IJob<T>,
    progress: JobProgress,
  ): Promise<void> {
    if (reg.onProgress === undefined) return;
    try {
      await reg.onProgress(job, progress);
    } catch (callbackError) {
      this.#report('queue onProgress callback threw', callbackError, {
        job: job.id,
        name: job.name,
      });
    }
  }

  constructor(
    adapter: QueueAdapter,
    runtime: IRuntimeServices,
    options?: {
      defaultMaxAttempts?: number;
      pollIntervalMs?: number;
      /** The longest a drain waits for in-flight work; the plugin always passes the resolved bound. */
      drainTimeoutMs?: number;
      health?: QueuePluginOptions['health'];
      retryDelayMs?: QueuePluginOptions['retryDelayMs'];
      /** The job-record bounds; `false` disables records and `getJob`. */
      results?: QueueResultsOptions | false;
      /** Optional logger; when absent, failures are reported nowhere (see #report). */
      logger?: QueueLogger | undefined;
      /** Optional metrics collector; absent when the metrics capability is not registered. */
      collector?: QueueCollector | undefined;
      /** Optional diagnostics observer (M98f); absent when observation is not configured. */
      observer?: QueueAttemptObserver | undefined;
    },
  ) {
    this.#adapter = adapter;
    this.#health = resolveQueueServiceOptions(options);
    this.#retryDelayMs = options?.retryDelayMs;
    this.#runtime = runtime;
    this.#defaultMaxAttempts = options?.defaultMaxAttempts ?? 3;
    this.#pollIntervalMs = options?.pollIntervalMs ?? 1000;
    this.#drainTimeoutMs = options?.drainTimeoutMs ?? 0;
    this.#results = options?.results;
    this.#processors = new Map();
    this.#logger = options?.logger;
    this.#collector = options?.collector;
    this.#observer = options?.observer;
  }

  /**
   * Reports a background failure through the logger when one is available.
   *
   * The poll loop, the recurring loop, and the job runner all used to discard
   * their errors into an empty `catch` — an adapter outage or a failing job
   * produced NO signal anywhere, and the code comments said "in production,
   * consider injecting a logger". This is that logger. Reporting itself —
   * including describing the thrown value — is guarded, so neither a broken
   * logger nor an undescribable thrown value can take the loop down or leave
   * a job unsettled.
   *
   * @param message - What failed
   * @param error - The thrown value
   * @param meta - Extra context (job id, name, attempt)
   */
  #report(message: string, error: unknown, meta?: Record<string, unknown>): void {
    if (this.#logger === undefined) {
      return;
    }
    // Everything — describing the thrown value included — sits inside the
    // guard: a caller-controlled value that cannot be stringified used to throw
    // HERE, before the logger was reached, which escaped the job runner and
    // stranded the job unsettled.
    try {
      const err = toReportableError(error);
      this.#logger.error(message, {
        error: err.message,
        ...(err.stack !== undefined && { stack: err.stack }),
        ...meta,
      });
    } catch {
      // A broken logger, or an Error whose `message`/`stack` getter throws,
      // must not escalate into a dead worker loop or a stranded job.
    }
  }

  /**
   * Reports a looping failure once per state change (M131a X88-9): one `warn`
   * when the failure starts, nothing per poll in between.
   */
  #loopFailed(
    name: string,
    error: unknown,
    meta?: Record<string, unknown>,
    message = `queue ${name} failed`,
  ): void {
    const logger = this.#logger;
    if (logger === undefined) {
      return;
    }
    const starting = !this.#loopFailing.has(name);
    this.#loopFailing.set(name, (this.#loopFailing.get(name) ?? 0) + 1);
    if (!starting) {
      return;
    }
    try {
      // `warn` is optional on a queue logger; one with only `error` still hears
      // about the failure, as it did before X88-9.
      const report = logger.warn ?? logger.error;
      report.call(logger, message, { error: describeError(error), ...meta });
    } catch {
      // A broken logger must not take the loop down.
    }
  }

  /**
   * Reports a looping recovery once (M131a X88-9): one `info` on recovery, so
   * the next failure warns again. A no-op when the loop was not failing.
   */
  #loopRecovered(
    name: string,
    message = `queue ${name} recovered`,
    meta?: Record<string, unknown>,
    reportWithoutInfo = false,
  ): void {
    const logger = this.#logger;
    const failures = this.#loopFailing.get(name);
    // The state clears first, whether or not the logger can say so: otherwise
    // a logger without `info` would never hear the loop's next failure.
    if (logger === undefined || !this.#loopFailing.delete(name)) return;
    const report = logger.info ?? (reportWithoutInfo ? (logger.warn ?? logger.error) : undefined);
    try {
      report?.call(logger, message, { failures, ...meta });
    } catch {
      // A broken logger must not take the loop down.
    }
  }

  async connect(): Promise<void> {
    if (this.#connected) {
      return;
    }
    const generation = this.#generation;
    await this.#adapter.connect();
    if (generation !== this.#generation) return;
    this.#connected = true;
    // The queue serves again, so its job records are readable again.
    this.#stopped = false;
    // Intake restarts: the stopping flag and the memoised drain reset so the
    // next stop drains again, and the loops restart below.
    this.#intakeStopped = false;
    this.#jobsAborted = false;
    this.#draining = null;
    for (const name of this.#processors.keys()) this.#startPreparation(name);
    this.#startWorkerLoop();
    this.#startRecurringLoop();
  }

  async disconnect(): Promise<void> {
    // Wait for in-flight work first, so a reserve task that has already
    // claimed its jobs can still dispatch and its ack still lands. The
    // generation is not bumped until the drain has settled.
    await this.drain();
    // A reserve still open answers into the stop, and its jobs go back
    // before the store closes. The wait is bounded, so a store that never
    // answers cannot hold the stop past it.
    await this.#awaitOpenReserves();
    this.#generation++;
    this.#scheduleWrites.clear();
    this.#connected = false;
    // The store closes below, so its job records are gone; reads refuse.
    this.#stopped = true;
    // Failure episodes end with the connection, so the first failure after the
    // next `connect()` warns again whether or not the backend came back.
    this.#loopFailing.clear();
    // Stop worker loop
    if (this.#workerHandle !== null) {
      this.#runtime.clearInterval(this.#workerHandle);
      this.#workerHandle = null;
    }

    // Stop recurring loop
    if (this.#recurringHandle !== null) {
      this.#runtime.clearInterval(this.#recurringHandle);
      this.#recurringHandle = null;
    }

    for (const handle of this.#renewalHandles) this.#runtime.clearInterval(handle);
    this.#renewalHandles.clear();
    // M4: pending late-warning timers are cancelled on stop — the process
    // must be able to exit once the queue is disconnected, and the warning
    // names a processor that is no longer this attempt's problem.
    for (const timeout of this.#pendingLateWarnings) timeout.cancelLateWarning();
    this.#pendingLateWarnings.clear();
    // An attempt still running past the drain bound is cancelled too: its
    // deadline timer is disarmed and no late timer can arm, so nothing this
    // queue started keeps the process alive past stop.
    for (const timeout of this.#liveTimeouts) {
      timeout.cancelLateWarning();
      timeout.dispose();
    }
    this.#liveTimeouts.clear();
    // That work belongs to this connection: the next connection's drain waits
    // only on what it dispatched itself, recurring ticks included.
    this.#running = new Set();
    this.#recurringTicks = new Set();
    if (this.#recurringSlowTimer !== undefined) {
      this.#runtime.clearTimeout(this.#recurringSlowTimer);
      this.#recurringSlowTimer = undefined;
    }
    // A reserve that never answered must not keep its name from being polled
    // on the next connection.
    this.#reserveTasks = new Set();
    this.#giveBacks = new Set();
    for (const reg of this.#processors.values()) reg.reserveInProgress = false;
    // Cleared now, not when a late preparation settles: by then the next
    // connection can have started its own.
    this.#preparations.clear();
    this.#preparationRefused.clear();
    this.#preparationReported.clear();
    this.#preparationRetry.clear();

    await this.#adapter.disconnect();
  }

  /**
   * Waits for the open reserves and the give-backs they started, so their
   * jobs are back in the store before it closes. A reserve that answers during
   * the wait starts give-backs, which are waited for too. At most
   * `SHUTDOWN_ABORT_LEAD_MS` past the drain, also with a `drainTimeoutMs` of
   * zero; when nothing is open, no timer is armed at all.
   */
  async #awaitOpenReserves(): Promise<void> {
    if (this.#reserveTasks.size === 0 && this.#giveBacks.size === 0) return;
    const { promise: bound, resolve: resolveBound } = Promise.withResolvers<void>();
    let expired = false;
    const timer = this.#runtime.setTimeout(() => {
      expired = true;
      resolveBound();
    }, SHUTDOWN_ABORT_LEAD_MS);
    try {
      while (!expired && this.#reserveTasks.size + this.#giveBacks.size > 0) {
        await Promise.race([
          Promise.allSettled([...this.#reserveTasks, ...this.#giveBacks]),
          bound,
        ]);
      }
    } finally {
      this.#runtime.clearTimeout(timer);
    }
  }

  /**
   * Gives a reserve's jobs back before they started: each through `requeue`
   * with wait 0 and its own attempt number, so no attempt is spent. The
   * requeues run beside the reserve task; each failure is reported once, and
   * a store that never answers cannot hold the stop past the disconnect's
   * bound.
   *
   * @param name - The job name the reserve answered for
   * @param jobs - The jobs the reserve took
   */
  #giveBack(name: string, jobs: readonly StoredJob<unknown>[]): void {
    const giveBacks = this.#giveBacks;
    for (const job of jobs) {
      const given: Promise<void> = Promise.resolve()
        .then(() =>
          this.#adapter.requeue(
            name,
            job.id,
            this.#runtime.now(),
            job.attempts,
            job.claimToken ?? job.id,
            0,
            true,
          ),
        )
        .catch((error: unknown) => {
          this.#report('queue reserve job give-back failed', error, { job: job.id, name });
        });
      giveBacks.add(given);
      void given.finally(() => giveBacks.delete(given));
    }
  }

  /**
   * Stops intake and waits for in-flight work to settle, up to the bound.
   *
   * Stops the worker and recurring loops (in-flight recurring ticks are waited
   * for below, and enqueue nothing once the intake is stopped), then waits for
   * the in-flight reserve tasks, the in-flight recurring ticks and every
   * dispatched processor — together, up to `drainTimeoutMs`. Jobs still
   * running one second before that bound (halfway when it is under two seconds)
   * have their signal aborted, so one that honours it still settles in time.
   * Claim-renewal timers keep running throughout.
   *
   * Memoised: concurrent and later calls share one drain, including one that
   * timed out. Never rejects — the kernel's `runStopping` has no per-hook catch.
   *
   * @returns Resolves when the in-flight work settled or the bound expired
   */
  drain(): Promise<void> {
    if (this.#draining !== null) {
      return this.#draining;
    }
    this.#intakeStopped = true;
    // A blocking reserve (SQS's long poll) is cancelled, not waited out: an idle
    // poll would hold the drain to its bound (M143v review, D17). A throwing
    // adapter costs only the abort.
    try {
      this.#adapter.abortReserves?.();
    } catch (error) {
      this.#report('queue reserve abort failed', error);
    }
    if (this.#workerHandle !== null) {
      this.#runtime.clearInterval(this.#workerHandle);
      this.#workerHandle = null;
    }
    if (this.#recurringHandle !== null) {
      this.#runtime.clearInterval(this.#recurringHandle);
      this.#recurringHandle = null;
    }
    this.#clearContinuations();
    this.#draining = this.#drainInternal();
    return this.#draining;
  }

  async #drainInternal(): Promise<void> {
    // `0` does not wait — it stops intake but arms no timer, and it
    // still aborts every running job's signal at once: a drain bound of 0
    // elapses immediately, and the R4 shutdown abort is what spares the
    // processors an attempt spent on a settle that races the disconnect.
    if (this.#drainTimeoutMs === 0) {
      this.#abortRunningJobs();
      return;
    }
    const { promise: expiredPromise, resolve: resolveExpired } = Promise.withResolvers<void>();
    const deadline = this.#runtime.setTimeout(resolveExpired, this.#drainTimeoutMs);
    // Plan M149 R4: a job that stops on its signal requeues without spending an
    // attempt. The abort comes before the bound, not at it, because the queue
    // disconnects at the bound and a job still stopping then could not settle.
    const abort = this.#runtime.setTimeout(
      () => this.#abortRunningJobs(),
      this.#drainTimeoutMs - Math.min(SHUTDOWN_ABORT_LEAD_MS, Math.ceil(this.#drainTimeoutMs / 2)),
    );
    try {
      while (this.#reserveTasks.size + this.#recurringTicks.size + this.#running.size > 0) {
        const outcome = await Promise.race<'settled' | 'expired'>([
          Promise.allSettled([
            ...this.#reserveTasks,
            ...this.#recurringTicks,
            ...this.#running,
          ]).then(() => 'settled' as const),
          expiredPromise.then(() => 'expired' as const),
        ]);
        if (outcome === 'expired') {
          this.#reportDrainTimeout();
          return;
        }
      }
    } finally {
      this.#runtime.clearTimeout(deadline);
      this.#runtime.clearTimeout(abort);
    }
  }

  /** Aborts every running job's signal, and that of any job which starts later. */
  #abortRunningJobs(): void {
    this.#jobsAborted = true;
    for (const timeout of this.#liveTimeouts) timeout.abortForShutdown();
  }

  /**
   * Reports the bound expiring through the logger's `warn` (falling back to
   * `error`), guarded: a broken logger must not take the drain down.
   */
  #reportDrainTimeout(): void {
    const logger = this.#logger;
    if (logger === undefined) {
      return;
    }
    try {
      const report = logger.warn ?? logger.error;
      report.call(logger, 'queue drain timed out', {
        running: this.#running.size,
        drainTimeoutMs: this.#drainTimeoutMs,
      });
    } catch {
      // A broken logger must not take the drain down.
    }
  }

  isReady(): boolean {
    return this.#connected && this.#adapter.isReady();
  }

  async add<T>(name: string, data: T, options?: AddJobOptions): Promise<string> {
    refusing(options, () => {
      checkJobName(name);
      checkJobData(data);
    });
    const { headers, maxAttempts = this.#defaultMaxAttempts } = checkAddOptions(options);
    const id = this.#runtime.uuid();
    const now = this.#runtime.now();
    // The delay is rounded up to whole milliseconds in one helper, and the
    // job waits exactly that long from now. A negative delay leaves the job
    // due at once, so its wait is 0.
    const waitMs =
      options?.delayMs === undefined
        ? 0
        : Math.max(0, roundWaitMs(refusing(options, () => resolveDelayMs(options.delayMs!))));
    const availableAtMs = options?.delayMs === undefined ? now : now + waitMs;
    // Whole 1–2147483647; refused before anything is enqueued (plan M149 D1).
    const timeoutMs =
      options?.timeoutMs === undefined
        ? undefined
        : refusing(options, () => resolveTimeoutMs(options.timeoutMs!, 'options.timeoutMs'));
    // Whole 0–9; refused before anything is enqueued (plan M149 D4).
    const priority =
      options?.priority === undefined
        ? undefined
        : refusing(options, () => resolvePriority(options.priority!));

    const job: StoredJob<T> = {
      id,
      name,
      data,
      attempts: 0, // Will be 1 on first delivery (set in reserve)
      maxAttempts,
      availableAtMs,
      // Omitted rather than assigned `undefined` (`exactOptionalPropertyTypes`),
      // and because absent is a MEANINGFUL state on `IJob.headers`: it says the
      // job carried no channel, which a present-but-undefined own property
      // would contradict for anything testing presence.
      ...(headers === undefined ? {} : { headers }),
      ...(priority === undefined || priority === 0 ? {} : { priority }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };

    try {
      await this.#adapter.enqueue(job, waitMs);
    } catch (error) {
      // M131a X88-5: a backend fault says whether the job was applied. A
      // refusal before any send (503) means the job was NOT applied; a lost
      // connection or an expired bound (504) means it MAY HAVE BEEN. An
      // unrecognised shape passes through unchanged (the masked 500).
      const fault = toBackendFault(error, 'queue-plugin: enqueue');
      if (fault !== undefined) throw fault;
      throw error;
    }
    return id;
  }

  /**
   * Reads one job's stored record (plan M149 D2, R2). Refused by name on an
   * adapter that keeps no records, when records are disabled, and — for
   * Redis — when the client has no `eval`, since records are script-only
   * (plan M149 F2).
   *
   * @param name - The job name the job was added under
   * @param id - The id {@linkcode QueueService.add} returned
   * @returns The record, or `null` when none exists
   * @throws {JobStateUnavailableError} When this queue keeps no records
   * @since 0.14.0
   */
  // eslint-disable-next-line require-await -- IQueue.getJob is async by contract
  async getJob(name: string, id: string): Promise<JobStateRecord | null> {
    if (this.#results === false) throw new JobStateUnavailableError(this.#adapterLabel());
    if (this.#stopped) {
      throw new Error(
        'queue-plugin: the queue has stopped, so getJob cannot read its job records; ' +
          'read records while the queue is running',
      );
    }
    const read = this.#adapter.getJobRecord;
    if (read === undefined) throw new JobStateUnavailableError(this.#adapterLabel());
    return read.call(this.#adapter, name, id);
  }

  /** Names the adapter in a `JobStateUnavailableError`. */
  #adapterLabel(): string {
    return this.#adapter.constructor.name;
  }

  /**
   * Prepares a declared processor before registration; producer names never call it.
   * @param name - Consumed name
   * @returns Resolves after the adapter proves consumption safe
   * @throws {Error} If preparation refuses
   * @since 0.14.0
   */
  prepare(name: string): Promise<void> {
    let pending = this.#preparations.get(name);
    if (pending === undefined) {
      const generation = this.#generation;
      pending = Promise.resolve()
        .then(() => this.#adapter.prepareConsumer?.(name))
        .catch((error: unknown) => {
          if (
            generation === this.#generation &&
            this.#transientPreparation(error) &&
            this.#preparations.get(name) === pending
          )
            this.#preparations.delete(name);
          throw error;
        });
      this.#preparations.set(name, pending);
    }
    return pending;
  }

  process<T>(name: string, processor: JobProcessor<T>, options?: ProcessOptions): void {
    refusing([processor, options], () => this.#refuseUnusableName(name));
    checkProcessor(processor, options);
    const concurrency = options?.concurrency ?? 1;
    // Whole 1–2147483647, refused at registration (plan M149 D1).
    const timeoutMs =
      options?.timeoutMs === undefined
        ? undefined
        : refusing(options, () => resolveTimeoutMs(options.timeoutMs!, 'options.timeoutMs'));
    // Whole numbers of at least 1, refused at registration (plan M149 D5).
    const limiter =
      options?.limiter === undefined
        ? undefined
        : refusing(options, () => resolveLimiter(options.limiter!));
    if (limiter !== undefined && this.#adapter.supportsRateLimit === false) {
      throw new QueueRateLimitUnsupportedError(this.#adapterLabel());
    }

    // One job name holds one processor: the second registration refuses, and
    // the first stands. Checked LAST, so a registration refused above does
    // not consume the name.
    if (this.#processors.has(name)) throw new DuplicateProcessorError(name);

    this.#processors.set(name, {
      processor: processor as JobProcessor<unknown>,
      concurrency,
      inFlight: 0,
      foundWork: false,
      reserveInProgress: false,
      // Omitted rather than assigned `undefined` (`exactOptionalPropertyTypes`).
      ...(options?.onFailed === undefined ? {} : { onFailed: options.onFailed }),
      ...(options?.onCompleted === undefined ? {} : { onCompleted: options.onCompleted }),
      ...(options?.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(limiter === undefined ? {} : { limiter }),
    } as ProcessorRegistration<unknown>);
    this.#startPreparation(name);
  }

  /** Starts independent consumer reads together, including pre-connect registrations. */
  #startPreparation(name: string): void {
    if (!this.#connected || this.#adapter.prepareConsumer === undefined) return;
    const generation = this.#generation;
    void this.prepare(name).catch((error: unknown) => {
      if (generation === this.#generation) this.#preparationFailed(name, error);
    });
  }

  #transientPreparation(error: unknown): boolean {
    return (
      error instanceof BackendUnavailableError ||
      (error instanceof SqsDeadLetterTargetMissingError &&
        (error.reason === 'attributes-unavailable' || error.reason === 'target-unresolvable'))
    );
  }

  /** Refuses definite failures; transient failures back off without polling. */
  #preparationFailed(name: string, error: unknown): void {
    if (this.#transientPreparation(error)) {
      const now = this.#runtime.hrtime();
      const previous = this.#preparationRetry.get(name);
      if (previous === undefined || previous.nextAttemptAt <= now) {
        const failures = (previous?.failures ?? 0) + 1;
        const delay = [1000, 2000, 5000, 10000, 30000][Math.min(failures - 1, 4)]!;
        this.#preparationRetry.set(name, { failures, nextAttemptAt: now + delay });
      }
    } else this.#preparationRefused.add(name);
    // Once per name AND reason: a changed transient reason, or a transient
    // failure followed by a definite refusal, is reported again.
    const reason =
      error instanceof SqsDeadLetterTargetMissingError
        ? error.reason
        : error instanceof BackendUnavailableError
          ? 'unavailable'
          : 'other';
    const key = reason + ':' + name;
    if (!this.#preparationReported.has(key)) {
      this.#preparationReported.add(key);
      this.#report('queue consumer preparation failed', error, { name });
    }
  }

  async addRecurring<T>(name: string, data: T, options: RecurringOptions): Promise<void> {
    const store = this.#adapter.storeRecurring;
    if (this.#adapter.supportsRecurring === false || store === undefined) {
      throw new RecurringNotSupportedError(this.#adapterLabel());
    }
    refusing(options, () => {
      this.#refuseUnusableName(name);
      checks.required.object('options', options);
      if (options.id !== undefined) checkJobName(options.id, 'options.id');
      if (typeof options.cron !== 'string') {
        throw new TypeError("queue-plugin: 'options.cron' must be text");
      }
      checkJobData(data);
    });
    const id = options.id ?? name;
    const cron = options.cron;
    const raw = JSON.stringify({ id, name, cron, data });
    const implicit = options.id === undefined;
    await this.#changeSchedule(id, async (active) => {
      const previous = this.#implicitSchedules.get(id);
      if (implicit && previous !== undefined && previous !== raw) {
        throw new Error(
          `queue-plugin: addRecurring was already called for job ${JSON.stringify(name)} with another cron ` +
            'or other data. Give each schedule its own id, or call removeRecurring first.',
        );
      }
      await store.call(this.#adapter, id, cron, raw, this.#runtime.now(), this.#runtime.uuid());
      if (implicit && active()) this.#implicitSchedules.set(id, raw);
    });
  }

  /** Removes a schedule by id. @since 0.15.0 */
  async removeRecurring(id: string): Promise<boolean> {
    const remove = this.#adapter.removeRecurring;
    if (this.#adapter.supportsRecurring === false || remove === undefined) {
      throw new RecurringNotSupportedError(this.#adapterLabel());
    }
    checkJobName(id, 'id');
    return await this.#changeSchedule(id, async (active) => {
      const removed = await remove.call(this.#adapter, id);
      if (active()) this.#implicitSchedules.delete(id);
      return removed;
    });
  }

  #changeSchedule<T>(id: string, change: (active: () => boolean) => Promise<T>): Promise<T> {
    const generation = this.#generation;
    const active = () => generation === this.#generation;
    const run = () => {
      if (!active()) throw new Error('queue-plugin: recurring connection changed');
      return change(active);
    };
    const previous = this.#scheduleWrites.get(id);
    // Preserve registration and removal order within this queue. A separate
    // schedule can still use the store while this one waits.
    const pending = previous === undefined ? Promise.resolve().then(run) : previous.then(run, run);
    this.#scheduleWrites.set(id, pending);
    return pending.finally(() => {
      if (this.#scheduleWrites.get(id) === pending) this.#scheduleWrites.delete(id);
    });
  }

  /** Lists active schedules by id. @since 0.15.0 */
  async listRecurring(): Promise<readonly RecurringSchedule[]> {
    const list = this.#adapter.listRecurring;
    if (this.#adapter.supportsRecurring === false || list === undefined) {
      throw new RecurringNotSupportedError(this.#adapterLabel());
    }
    return await list.call(this.#adapter);
  }

  /**
   * Creates a health indicator for this service.
   *
   * M70c: reports BOTH signals. `isReady()` is lifecycle (never started /
   * shut down → `down`); `isHealthy()` is reachability (the backend answers
   * right now). A ready-but-unreachable adapter is `down` with
   * `data.reachable: false`; an adapter that cannot probe is `up` with
   * `data.reachable: 'unknown'`. `data.adapter` is preserved.
   *
   * M90b: reachability is answered through ONE cached, bounded probe built
   * here, at indicator-creation (registration) time — 5-second TTL on the
   * runtime's monotonic clock, 2-second bound on the runtime's own timers —
   * so polling `/health` costs at most one backend round trip per TTL, a
   * hung backend cannot hold the response past the bound, and concurrent
   * callers share one in-flight probe. The probe is called through its
   * OWNER, since an adapter's `isHealthy` reads instance state. The report
   * also carries `backlog`, the sum of each successfully-read name's
   * `ready + processing` — unfinished work; `dead` is terminal and stays
   * visible per name.
   * A probe that does not answer reports `up` with unknown reachability and
   * skips depth reads: a timeout is not positive evidence of an outage.
   *
   * @returns The cached, bounded health indicator
   */
  createHealthIndicator(): HealthIndicatorFn {
    const probe = this.#buildProbe();
    return async (): Promise<HealthCheckResult> => {
      // Captured before the probe is awaited: a check that spans a
      // `disconnect()` belongs to the connection it started on.
      const generation = this.#generation;
      const adapterName = this.#adapter.constructor.name;
      if (!this.isReady()) {
        return { status: 'down', data: { adapter: adapterName, reachable: false } };
      }
      if (probe === undefined) {
        return {
          status: 'up',
          data: {
            adapter: adapterName,
            reachable: 'unknown',
            ...(await this.#collectDepths(generation)),
          },
        };
      }
      // Reachability FIRST, and depths only if the backend answered. Counting
      // against a backend already known to be down buys nothing and costs a
      // failing round trip per name on every probe interval, each one reported
      // — so an outage would fill the log with depth failures that say nothing
      // the `reachable: false` beside them does not.
      const reachable = await probe();
      if (reachable === undefined) {
        return { status: 'up', data: { adapter: adapterName, reachable: 'unknown' } };
      }
      if (reachable === false) {
        return { status: 'down', data: { adapter: adapterName, reachable: false } };
      }
      return {
        status: 'up',
        data: { adapter: adapterName, reachable: true, ...(await this.#collectDepths(generation)) },
      };
    };
  }

  /**
   * The depth-count seam for the diagnostics scheduler (M98f). Counts go
   * through the adapter's optional `depths`, looked up at CALL time because an
   * adapter can install or remove it as its client changes, and are called
   * through their OWNER. The names are this instance's registered processors.
   * Internal: the service is not barrel-exported.
   *
   * @param scope - What this adapter's counts cover
   * @returns The reader the observation collector's scheduler consumes
   */
  createDepthReader(scope: QueueDepthScope): QueueDepthReader {
    const adapter = this.#adapter;
    return {
      scope,
      supported: () => typeof adapter.depths === 'function',
      names: () => [...this.#processors.keys()],
      read: (name: string) => {
        const depths = adapter.depths;
        if (typeof depths !== 'function') {
          return Promise.reject(new Error('Queue depths are unavailable for this adapter.'));
        }
        return depths.call(adapter, name);
      },
    };
  }

  /**
   * Builds the cached, bounded reachability probe over the adapter's
   * optional `isHealthy` (M90b). `undefined` when the adapter cannot probe —
   * the indicator then reports `reachable: 'unknown'`.
   */
  #buildProbe(): (() => Promise<boolean | undefined>) | undefined {
    const isHealthy = this.#adapter.isHealthy;
    if (typeof isHealthy !== 'function') {
      return undefined;
    }
    const adapter = this.#adapter;
    return createCachedProbe<boolean | undefined>({
      probe: () => isHealthy.call(adapter, this.#health.probeTimeoutMs),
      fallback: undefined,
      ttlMs: this.#health.probeCacheMs,
      timeoutMs: this.#health.probeTimeoutMs,
      hrtime: this.#runtime.hrtime.bind(this.#runtime),
      setTimer: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimer: (handle) => this.#runtime.clearTimeout(handle),
    });
  }

  /**
   * Reads the ready/processing/dead depth of every name this instance
   * processes, when the adapter can report one.
   *
   * X8-4: a dead-lettered job was invisible through every surface — the
   * indicator's entire payload was `{"adapter":"RedisQueue"}`. This is the
   * DURABLE half of the fix; `queue_jobs_total` is per-process and resets on
   * restart, so a restarted replica would report zero dead letters while the
   * backend still held them.
   *
   * The key is OMITTED, never reported as an empty object or as zeros, when the
   * adapter cannot count: "cannot report" and "nothing there" are different
   * answers and an operator acting on a dead-letter alert needs to tell them
   * apart. A failing count is reported and skipped rather than taking the whole
   * probe down — a health check that throws is worse than one missing a field.
   *
   * @returns `{ queues }` keyed by job name, or `{}` when unavailable
   */
  async #collectDepths(generation: number): Promise<Record<string, unknown>> {
    const readDepths = this.#adapter.depths;
    if (typeof readDepths !== 'function' || this.#processors.size === 0) {
      return {};
    }
    // Work that outlives a `disconnect()` must not write failure state into
    // the next connection's episode: every report checks the generation the
    // health check started on.
    const queues: Record<string, QueueDepths> = {};
    // M90b: the aggregate unfinished-work count across every name whose
    // depth read SUCCEEDED — `ready + processing` each. `dead` is excluded:
    // a dead-lettered job is terminal, already visible per name, and would
    // otherwise make an attended dead-letter queue read as "backlog". A
    // partial read sums what it could read — facts, not a threshold.
    let backlog = 0;
    let failed = false;
    for (const name of this.#processors.keys()) {
      try {
        const depth = await readDepths.call(this.#adapter, name);
        queues[name] = depth;
        backlog += depth.ready + depth.processing;
      } catch (error) {
        // M131a X88-9: one warn when the failure starts, nothing per poll.
        failed = true;
        if (generation === this.#generation) this.#loopFailed('depth-probe', error, { name });
      }
    }
    if (!failed && generation === this.#generation) {
      this.#loopRecovered('depth-probe');
    }
    if (Object.keys(queues).length === 0) {
      return {};
    }
    return { queues, backlog };
  }

  /**
   * Throws when the adapter can never use `name`, so the mistake surfaces at
   * registration, not as a poll that fails every tick (M106 audit R4-1).
   */
  #refuseUnusableName(name: string): void {
    checkJobName(name);
    const problem = this.#adapter.jobNameProblem?.(name) ?? null;
    if (problem !== null) throw new RangeError(problem);
  }

  #startWorkerLoop(): void {
    this.#workerHandle = this.#runtime.setInterval(() => {
      // The loop must survive a transient adapter failure, but the failure is
      // reported rather than discarded.
      this.#poll().catch((error: unknown) => {
        this.#loopFailed('poll', error);
      });
    }, this.#pollIntervalMs);
  }

  #startRecurringLoop(): void {
    if (this.#adapter.supportsRecurring === false || this.#adapter.fetchRecurringDue === undefined)
      return;
    const generation = this.#generation;
    const ticks = this.#recurringTicks;
    this.#recurringHandle = this.#runtime.setInterval(() => {
      if (generation !== this.#generation || this.#intakeStopped || ticks.size !== 0) return;
      const slow = this.#runtime.setTimeout(() => {
        if (generation === this.#generation) {
          this.#loopFailed(
            'recurring-slow',
            new Error('Recurring tick exceeded 60 seconds'),
            undefined,
            'queue recurring tick is slow',
          );
        }
      }, RECURRING_SLOW_MS);
      this.#recurringSlowTimer = slow;
      const tick = this.#processRecurring(generation)
        .then(() => {
          if (generation === this.#generation) this.#loopRecovered('recurring');
        })
        .catch((error: unknown) => {
          if (generation === this.#generation) this.#loopFailed('recurring', error);
        })
        .finally(() => {
          ticks.delete(tick);
          if (generation !== this.#generation) return;
          this.#runtime.clearTimeout(slow);
          this.#recurringSlowTimer = undefined;
          this.#loopRecovered('recurring-slow', 'queue recurring slow tick ended', undefined, true);
        });
      ticks.add(tick);
    }, this.#pollIntervalMs);
  }

  // eslint-disable-next-line require-await -- A malformed iterator must reject through the poll backstop.
  async #poll(): Promise<void> {
    for (const [name, reg] of this.#processors.entries()) this.#reserveFor(name, reg);
    this.#loopRecovered('poll');
  }

  /** Reserves and dispatches jobs for one name, when it has a free slot. */
  #reserveFor(name: string, reg: ProcessorRegistration<unknown>): void {
    const generation = this.#generation;
    // Definite refusals stay stopped; transient preparation waits for its backoff.
    if (this.#preparationRefused.has(name)) return;
    const retry = this.#preparationRetry.get(name);
    if (retry !== undefined && retry.nextAttemptAt > this.#runtime.hrtime()) return;
    // Skip if reserve is already in progress for this name
    if (reg.reserveInProgress) {
      return;
    }

    // Skip if at concurrency limit
    if (reg.inFlight >= reg.concurrency) {
      return;
    }

    // Compute how many jobs we can reserve
    let limit = reg.concurrency - reg.inFlight;

    // A registered limiter bounds how many jobs may START in its window.
    // The service enforces the window it can see — its own starts — and
    // hands the limiter to the reserve, where the Redis script enforces the
    // window every replica shares (plan M149 D5).
    const reserveOptions: ReserveOptions | undefined =
      reg.limiter === undefined ? undefined : { limiter: reg.limiter };
    if (reg.limiter !== undefined) {
      const room = this.#rateRoom(name, reg.limiter);
      if (room < limit) limit = room;
    }
    if (limit <= 0) {
      return;
    }

    // Mark reserve as in progress
    reg.reserveInProgress = true;

    const task = (async () => {
      try {
        if (this.#adapter.prepareConsumer !== undefined) {
          try {
            await this.prepare(name);
          } catch (error) {
            if (this.#connected && generation === this.#generation)
              this.#preparationFailed(name, error);
            return;
          }
          if (!this.#connected || generation !== this.#generation) return;
          this.#preparationRetry.delete(name);
          // Nothing is taken once intake has stopped; it would only go back.
          if (this.#intakeStopped) return;
        }
        let jobs: readonly StoredJob<unknown>[];
        try {
          jobs = await this.#adapter.reserve<unknown>(
            name,
            limit,
            this.#runtime.now(),
            reserveOptions,
          );
        } catch (error) {
          // One name's failure must not stop the names after it this tick
          // (M106 audit R4-1); it is reported once per failure episode, also
          // while the stop is running, and the stop goes on. A long poll the
          // drain cancelled is not a failure.
          if (!this.#connected || generation !== this.#generation) return;
          reg.foundWork = false;
          if (!this.#intakeStopped || this.#adapter.abortReserves === undefined)
            this.#loopFailed(`reserve:${name}`, error, { name }, 'queue reserve failed');
          return;
        }

        if (!this.#connected || generation !== this.#generation) return;
        // A reserve that answered after intake stopped gives its jobs back
        // before they started: each through `requeue` with wait 0 and its own
        // attempt number, so no attempt is spent, and before the store
        // closes. Once the store is closed, the jobs stay for their lease to
        // end.
        if (this.#intakeStopped) {
          reg.foundWork = false;
          this.#giveBack(name, jobs);
          return;
        }
        this.#loopRecovered(`reserve:${name}`, 'queue reserve recovered', { name });

        reg.foundWork = jobs.length > 0;
        for (const storedJob of jobs) {
          // Increment in-flight counter
          reg.inFlight++;

          // Update job attempts to 1 (first delivery)
          const jobWithAttempts: StoredJob<unknown> = {
            ...storedJob,
            attempts: storedJob.attempts === 0 ? 1 : storedJob.attempts,
          };

          // Dispatch job
          this.#dispatchJob(jobWithAttempts, reg as ProcessorRegistration<unknown>);
        }
      } finally {
        if (generation === this.#generation) {
          reg.reserveInProgress = false;
          // An adapter may return fewer jobs than were free to run (SQS gives at
          // most ten), so a reserve that found some and left slots free goes on.
          if (reg.inFlight < reg.concurrency) this.#continueSoon(name, reg);
        }
      }
    })().catch((error: unknown) => {
      if (this.#connected && generation === this.#generation)
        this.#loopFailed(`reserve:${name}`, error, { name }, 'queue reserve failed');
    });
    const tasks = this.#reserveTasks;
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  }

  /**
   * Reserves for `name` again in a new task instead of at the next poll, while
   * its last reserve found work: the poll interval is for an empty queue, not a
   * gap between jobs. One timer per name; the drain clears it.
   */
  #continueSoon(name: string, reg: ProcessorRegistration<unknown>): void {
    if (!reg.foundWork || this.#intakeStopped || !this.#connected) return;
    if (this.#continuations.has(name)) return;
    const generation = this.#generation;
    this.#continuations.set(
      name,
      this.#runtime.setTimeout(() => {
        this.#continuations.delete(name);
        if (this.#intakeStopped || !this.#connected || generation !== this.#generation) return;
        const current = this.#processors.get(name);
        if (current !== undefined) this.#reserveFor(name, current);
      }, 0),
    );
  }

  /** Cancels every reserve waiting to continue. */
  #clearContinuations(): void {
    for (const handle of this.#continuations.values()) this.#runtime.clearTimeout(handle);
    this.#continuations.clear();
  }

  /**
   * How many starts the name's rate window still allows: `max` minus the
   * starts recorded in the window that have not aged out. The timestamps are
   * the service's own `now`, and only this instance's starts are visible —
   * which is exactly the in-process window the Memory adapter's single
   * process needs; the Redis reserve script holds the cross-replica one.
   */
  #rateRoom(name: string, limiter: QueueRateLimit): number {
    const window = this.#rateWindows.get(name);
    const now = this.#runtime.now();
    const starts = window?.filter((at) => now - at < limiter.durationMs) ?? [];
    this.#rateWindows.set(name, starts);
    return Math.max(0, limiter.max - starts.length);
  }

  /** Records one job start in its name's window. */
  #recordRateStart(name: string): void {
    const reg = this.#processors.get(name);
    if (reg?.limiter === undefined) return;
    const starts = this.#rateWindows.get(name) ?? [];
    starts.push(this.#runtime.now());
    this.#rateWindows.set(name, starts);
  }

  #dispatchJob<T>(storedJob: StoredJob<T>, reg: ProcessorRegistration<T>): void {
    // M98f: the attempt is observed from dispatch. The observer receives the
    // name (allowlist lookup), the raw id (alias lookup) and the attempt —
    // nothing else — and a throwing observer only costs the observation.
    const observed = this.#beginObservation(storedJob);
    this.#recordRateStart(storedJob.name);
    const processor = async () => {
      let renewalTimer: TimerHandle | undefined;
      // Plan M149 D1: the attempt's timeout — the job's own `timeoutMs` wins
      // over the registration's default. The signal exists on EVERY attempt
      // so the drain can abort it (plan M149 R4), with the deadline armed
      // only when a limit applies. Created AFTER the over-budget check (fix
      // M4): the abandoned-job path never runs a processor, so arming a
      // deadline there could only fire a false "still running" warning.
      let timeout: AttemptTimeout | undefined;
      try {
        // Renewal starts before either path: an over-budget job's onFailed runs
        // under the claim too, or a callback slower than the lease is reclaimed
        // and handed to onFailed again on every period (M113c audit M1). The
        // renewal STOPS at the timeout deadline — the attempt has already
        // settled, and extending a claim whose delivery is over is what a
        // timed-out lease exists to end (plan M149 D1).
        const renewal = this.#adapter.claimRenewal;
        const token = storedJob.claimToken;
        if (this.#connected && renewal !== undefined && token !== undefined) {
          let pending = false;
          let reported = false;
          const reportFailure = (error: unknown): void => {
            if (reported) return;
            reported = true;
            this.#report('queue job claim renewal failed', error, {
              job: storedJob.id,
              name: storedJob.name,
            });
          };
          renewalTimer = this.#runtime.setInterval(() => {
            if (pending || timeout?.inert) return;
            pending = true;
            // The promise wrapper also catches a synchronously throwing facade.
            void Promise.resolve()
              .then(() => renewal.extend(storedJob.name, storedJob.id, token))
              .then((extended) => {
                if (!extended) reportFailure(new Error('queue job claim is stale'));
              }, reportFailure)
              .finally(() => {
                pending = false;
              });
          }, renewal.intervalMs);
          this.#renewalHandles.add(renewalTimer);
        }
        if (storedJob.attempts > storedJob.maxAttempts) {
          const abandoned = new Error('attempt budget exhausted');
          this.#report('queue job abandoned by a dead worker — dead-lettered', abandoned, {
            job: storedJob.id,
            name: storedJob.name,
          });
          // The same "this job is being abandoned" signal a final failed
          // attempt sends, BEFORE the dead-letter (the runJob order). The job
          // is the INERT one — already-aborted signal, no-op progress (plan
          // M149 F1). No deadline is armed on this path.
          await notifyFailed(
            reg.onFailed === undefined ? undefined : { onFailed: reg.onFailed },
            toJob(storedJob),
            abandoned,
            (message, error, meta) => this.#report(message, error, meta),
          );
          let disposition: void | 'discarded';
          try {
            disposition = await this.#adapter.deadLetter(
              storedJob.name,
              storedJob.id,
              this.#runtime.now(),
              storedJob.claimToken ?? storedJob.id,
              'abandoned',
              'Error',
            );
          } catch (error) {
            observed?.settled('terminal-error', 'failed');
            throw error;
          }
          observed?.settled(
            'terminal-error',
            disposition === 'discarded' ? 'discarded' : 'dead-lettered',
          );
          this.#collector?.jobSettled(
            storedJob.name,
            disposition === 'discarded' ? 'discarded' : 'dead_lettered',
          );
          return;
        }
        const effectiveTimeoutMs =
          storedJob.timeoutMs !== undefined ? storedJob.timeoutMs : reg.timeoutMs;
        timeout = new AttemptTimeout({
          runtime: this.#runtime,
          timeoutMs: effectiveTimeoutMs,
          jobId: storedJob.id,
          jobName: storedJob.name,
          // The late-warning timer resolved (fired, disarmed or cancelled):
          // the attempt stops being tracked, so the set holds only live timers.
          onLateWarningDone: () => {
            if (timeout !== undefined) this.#pendingLateWarnings.delete(timeout);
          },
          warn: (message, meta) => {
            try {
              (this.#logger?.warn ?? this.#logger?.error)?.call(this.#logger, message, meta);
            } catch {
              /* Diagnostics cannot change retries. */
            }
          },
        });
        this.#liveTimeouts.add(timeout);
        if (this.#jobsAborted) timeout.abortForShutdown();
        // Plan M149 D3: progress reaches the record store (Memory, Redis) and
        // the registration's `onProgress` handler. After the deadline the
        // attempt is INERT — the call resolves without writing or calling
        // (plan M149 F1).
        const attemptTimeout = timeout;
        const jobForHandlers = toJob(storedJob, {
          signal: attemptTimeout.signal,
          updateProgress: async (progress: JobProgress): Promise<void> => {
            if (attemptTimeout.inert) return;
            const progressJson = encodeJobProgress(progress);
            await this.#adapter.updateJobProgress?.(
              storedJob.name,
              storedJob.id,
              storedJob.claimToken ?? storedJob.id,
              progressJson,
            );
            await this.#notifyProgress(reg, jobForHandlers, progress);
          },
        });
        await runJob<T>(
          this.#runtime,
          this.#adapter,
          storedJob,
          reg.processor,
          (message, error, meta) => this.#report(message, error, meta),
          {
            ...(this.#retryDelayMs === undefined ? {} : { retryDelayMs: this.#retryDelayMs }),
            warn: (message) => {
              if (this.#retryWarned) return;
              this.#retryWarned = true;
              try {
                (this.#logger?.warn ?? this.#logger?.error)?.call(this.#logger, message);
              } catch {
                /* Diagnostics cannot change retries. */
              }
            },
            ...(reg.onFailed === undefined ? {} : { onFailed: reg.onFailed }),
            ...(reg.onCompleted === undefined ? {} : { onCompleted: reg.onCompleted }),
            timeout: attemptTimeout,
            updateProgress: jobForHandlers.updateProgress,
            ...(this.#results !== false && this.#adapter.getJobRecord !== undefined
              ? {
                  outcomeFor: (result: unknown): { resultJson?: string; failureName?: string } => {
                    // A processor that resolves with nothing has no result to
                    // keep — absent, not a failure.
                    if (result === undefined) return {};
                    const bounds = this.#results;
                    const maxBytes =
                      bounds === false || bounds === undefined
                        ? DEFAULT_RESULT_MAX_BYTES
                        : (bounds.maxBytes ?? DEFAULT_RESULT_MAX_BYTES);
                    const encoded = encodeJobResult(result, maxBytes);
                    if (encoded.ok) return { resultJson: encoded.value };
                    // Warned directly: a job completes once, so there is
                    // nothing to deduplicate. A broken logger must not lose
                    // the settlement.
                    try {
                      (this.#logger?.warn ?? this.#logger?.error)?.call(
                        this.#logger,
                        'queue result not stored: the resolved value is not JSON within the result bound',
                        { job: storedJob.id, name: storedJob.name, maxBytes },
                      );
                    } catch {
                      /* A broken logger must not take the dispatch down. */
                    }
                    return { failureName: JOB_RESULT_NOT_SERIALIZABLE };
                  },
                }
              : {}),
            onAbandoned: (running: Promise<unknown>) => {
              abandonedProcessor = running;
            },
            onProcessorOutcome: (name: string, outcome: JobOutcome) =>
              this.#collector?.jobSettled(name, outcome),
            ...(observed === null
              ? {}
              : {
                  onAttemptSettled: (outcome, settlement) => observed.settled(outcome, settlement),
                }),
          },
        );
      } finally {
        if (renewalTimer !== undefined) {
          this.#runtime.clearInterval(renewalTimer);
          this.#renewalHandles.delete(renewalTimer);
        }
        timeout?.dispose();
        this.#liveTimeouts.delete(timeout as AttemptTimeout);
        // M4: a deadline that fired with the processor still running leaves a
        // pending late warning whose timer must survive the dispatch (the
        // warning names a processor STILL running after its timeout), but it
        // is tracked so `disconnect` can clear it (nothing keeps the
        // process alive past stop) and so the set stays bounded.
        if (timeout?.pendingLateWarning === true) {
          if (this.#pendingLateWarnings.size >= MAX_PENDING_LATE_WARNINGS) {
            const oldest = this.#pendingLateWarnings.values().next().value;
            if (oldest !== undefined) {
              oldest.cancelLateWarning();
              this.#pendingLateWarnings.delete(oldest);
            }
          }
          this.#pendingLateWarnings.add(timeout);
        }
        // M98f: a runner that rejected before reporting a settlement must not
        // hold its observation slot for the life of the process. A no-op when
        // the settlement was reported.
        observed?.abandon();
      }
    };

    // Fire and forget. runJob handles a failing processor, but a failing adapter
    // call (ack / requeue / deadLetter) still rejects, and this promise is not
    // awaited: without a catch that rejection escapes and terminates the process.
    // The catch must NOT decrement inFlight — the release below owns the slot.
    // The promise is tracked so the drain can await the job's settlement.
    let abandonedProcessor: Promise<unknown> | undefined;
    const task = processor().catch((error: unknown) => {
      this.#report('queue job settlement failed', error, {
        job: storedJob.id,
        name: storedJob.name,
      });
    });
    const running = this.#running;
    running.add(task);
    void task.finally(() => running.delete(task));
    // Plan M149 D1: the concurrency slot is held until the job's settlement
    // AND — when the timeout abandoned a still-running processor — until that
    // processor's promise settles too. Its slot stays taken in this process
    // until it ends; its retry does not wait, and starts on a free slot.
    void task.then(async () => {
      if (abandonedProcessor !== undefined) {
        await abandonedProcessor.catch(() => undefined);
      }
      reg.inFlight--;
      this.#continueSoon(storedJob.name, reg as ProcessorRegistration<unknown>);
    });
  }

  /**
   * Begins observing one dispatched attempt, guarded: an observer that throws
   * is reported and the attempt runs unobserved, never differently.
   *
   * @param storedJob - The dispatched job
   * @returns The observation handle, or `null` when not observed
   */
  #beginObservation<T>(storedJob: StoredJob<T>): QueueAttemptHandle | null {
    if (this.#observer === undefined) {
      return null;
    }
    try {
      return this.#observer.begin(storedJob.name, storedJob.id, storedJob.attempts);
    } catch (error) {
      this.#report('queue diagnostics observer threw', error, { name: storedJob.name });
      return null;
    }
  }

  async #processRecurring(generation: number): Promise<void> {
    const read = this.#adapter.fetchRecurringDue;
    const fire = this.#adapter.fireRecurring;
    if (read === undefined || fire === undefined) return;
    const active = () => generation === this.#generation && !this.#intakeStopped;
    const { nowMs, due, restoreError } = await read.call(
      this.#adapter,
      this.#runtime.now(),
      () => this.#runtime.uuid(),
      active,
    );
    if (!active()) return;
    if (restoreError === undefined) {
      this.#loopRecovered('recurring-restore');
    } else {
      this.#loopFailed('recurring-restore', restoreError);
    }

    for (const row of due) {
      if (!active()) return;
      const rec = readRecurring(row.id, row.raw);
      const nextRunAtMs = this.#nextOccurrence(rec?.cron, row.nextRunAtMs, nowMs);
      const key = `recurring-enqueue:${row.id}`;
      const metadata = { id: row.id, ...(rec === null ? {} : { name: rec.name }) };
      const reg = rec === null ? undefined : this.#processors.get(rec.name);
      const next =
        rec === null || nextRunAtMs === null
          ? null
          : {
              nextRunAtMs,
              job: {
                id: this.#runtime.uuid(),
                name: rec.name,
                data: rec.data,
                attempts: 0,
                maxAttempts: this.#defaultMaxAttempts,
                availableAtMs: nowMs,
                ...(reg?.timeoutMs === undefined ? {} : { timeoutMs: reg.timeoutMs }),
              },
            };
      try {
        const applied = await fire.call(this.#adapter, row, next, active);
        if (generation !== this.#generation) return;
        this.#loopRecovered(key, 'queue recurring enqueue recovered', metadata);
        if (next === null && applied) {
          this.#warnUnreadableSchedule(row.id);
        }
      } catch (error) {
        if (generation !== this.#generation) return;
        this.#loopFailed(key, error, metadata, 'queue recurring enqueue failed');
      }
    }
  }

  #nextOccurrence(cron: string | undefined, dueAtMs: number, nowMs: number): number | null {
    if (cron === undefined || !isScheduleTime(dueAtMs)) return null;
    try {
      return nextRecurringTime(cron, Math.max(dueAtMs, nowMs));
    } catch {
      return null;
    }
  }

  #warnUnreadableSchedule(id: string): void {
    const logger = this.#logger;
    if (logger === undefined) return;
    try {
      (logger.warn ?? logger.error).call(
        logger,
        'queue set aside an unreadable recurring schedule',
        { id },
      );
    } catch {
      // A warning sink cannot interrupt the remaining schedules.
    }
  }
}
