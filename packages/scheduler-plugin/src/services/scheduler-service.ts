/* eslint-disable require-await */
/**
 * Scheduler service implementation.
 *
 * Implements `IScheduler` with in-process, runtime-timer-driven
 * execution supporting cron, every (fixed-interval), and delay
 * (one-shot) jobs with retry, distributed locking, pause/resume/remove.
 *
 * Mirrors the QueueService precedent: `connect()` arms timers,
 * `disconnect()` clears them, `createHealthIndicator()` returns
 * the health check function.
 *
 * @module
 */
import {
  observeRefusedInput,
  callbackAnswers,
  createCachedProbe,
  deadlineRangeError,
  resolveProbeTiming,
  withDeadline,
} from '@setu-ts/common';
import type {
  CronScheduleOptions,
  HealthCheckResult,
  HealthIndicatorFn,
  ILogger,
  IRuntimeServices,
  IScheduler,
  ProbeTiming,
  ScheduleOptions,
  SchedulerJobHandler,
  TimerHandle,
} from '@setu-ts/common';
import type {
  CronRegistryEntry,
  DelayRegistryEntry,
  EveryRegistryEntry,
  IDistributedLock,
  RegistryEntry,
} from '../interfaces/index.ts';
import { compileCron } from '../cron/cron-parser.ts';
import { assertTimeZone, DEFAULT_TIME_ZONE, ZoneClock } from '../cron/time-zone.ts';
import { cronNextInZone } from '../cron/zoned-next.ts';
import { DEFAULT_ACQUIRE_TIMEOUT_MS } from '../lock/distributed-lock.ts';
import { JobRegistry } from '../jobs/job-registry.ts';
import { copyJobData, messageOf, run } from '../jobs/job-executor.ts';
import type { RunOutcome } from '../jobs/job-executor.ts';
import { checkJob, refusing } from '../options.ts';
import { armAt, sleepUntil } from '../timers/bounded-timer.ts';
import { SchedulerLockUnavailableError, SchedulerShutdownError } from '../errors.ts';
import { MemoryLock } from '../lock/memory-lock.ts';
import { RedisLock } from '../lock/redis-lock.ts';
import type { FireObservation } from '../diagnostics/scheduler-observations.ts';
import type { SchedulerObservationCollector } from '../diagnostics/scheduler-observations.ts';

/**
 * Writes a service's private collector slot; bound in the class's static
 * block. The M98i pattern: the only writer of the private field, reachable
 * only through {@linkcode attachSchedulerCollector} /
 * {@linkcode detachSchedulerCollector} — neither exported from the package
 * barrel, so application code can never observe or replace a service's
 * collector.
 */
let writeSchedulerCollector: (
  service: SchedulerService,
  collector: SchedulerObservationCollector | undefined,
) => void;

/**
 * Construction options for {@linkcode SchedulerService}.
 */
export interface SchedulerServiceOptions {
  /** Receives fire, lock and handler failures. */
  logger?: ILogger | undefined;
  /** Reads the current logger. @since 0.15.0 */
  getLogger?: () => ILogger | undefined;
  /** Prefix shared by replicas of one application. @since 0.15.0 */
  keyPrefix?: string | undefined;
  /** Lock TTL in milliseconds. @default 30000 */
  ttlMs?: number | undefined;
  /**
   * Bound on one lock acquire; `0` disables it (M101a V8-24).
   *
   * @default 5000
   */
  acquireTimeoutMs?: number | undefined;
  /**
   * The zone a cron job is read in when it sets none. Refused with a
   * `RangeError` at construction if it is not an IANA zone name.
   *
   * @default 'UTC'
   */
  defaultTimeZone?: string | undefined;
  /**
   * How long {@linkcode SchedulerService.drain} waits for running fires;
   * `0` does not wait. The plugin always passes its resolved
   * `drainTimeoutMs`, so only code that builds the service directly sees
   * this default.
   *
   * @default 0
   * @since 0.15.0
   */
  drainTimeoutMs?: number | undefined;
}

/** The lock answered an acquire with neither a token nor `null`. */
class UnusableLockAnswer extends Error {}

/** Whether an acquire's answer proves the lock is held here. */
function isLockToken(answer: unknown): answer is string {
  return typeof answer === 'string' && answer !== '';
}

/** The largest delay a runtime timer accepts (2^31 - 1 ms). */
const MAX_DRAIN_TIMEOUT_MS = 2_147_483_647;

/** The default bound on the drain, in milliseconds. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 5000;

/**
 * Resolves the plugin's `drainTimeoutMs` option, refusing a value the runtime
 * timer could not honour.
 *
 * `NaN` (what `Number(env.X)` yields for an unset variable) and a fraction
 * would otherwise reach the timer silently. The message is fixed and never
 * echoes the value.
 *
 * @param value - The declared value, or `undefined` for the default
 * @returns The bound in milliseconds; `0` means the drain does not wait
 * @throws {RangeError} If the value is not a whole number from `0` to
 *   `2147483647`
 * @since 0.15.0
 */
export function resolveDrainTimeoutMs(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_DRAIN_TIMEOUT_MS;
  }
  if (!Number.isInteger(value) || value < 0 || value > MAX_DRAIN_TIMEOUT_MS) {
    throw new RangeError(
      `scheduler-plugin: options.drainTimeoutMs must be a whole number of milliseconds ` +
        `from 0 to ${MAX_DRAIN_TIMEOUT_MS}`,
    );
  }
  return value;
}

/**
 * Scheduler service implementing IScheduler.
 *
 * Owns the job registry, timer arming, job executor, and distributed
 * lock. The runtime supplies both the wall and monotonic clocks and all timers.
 */
export class SchedulerService implements IScheduler {
  #registry: JobRegistry;
  #runtime: IRuntimeServices;
  #lock: IDistributedLock;
  #getLogger: () => ILogger | undefined;
  #keyPrefix: string;
  #handlers = new Map<RegistryEntry, AbortController>();
  #executing = new Set<string>();
  #overdue = new Set<RegistryEntry>();

  get #logger(): ILogger | undefined {
    return this.#getLogger();
  }
  #ttlMs: number;
  #acquireTimeoutMs: number;
  #timing: ProbeTiming;
  #defaultTimeZone: string;
  #drainTimeoutMs: number;
  /** One clock (and `Intl` formatter) per canonical zone name in use. */
  #clocks = new Map<string, ZoneClock>();
  #connected = false;
  #names: Set<string> = new Set();
  /** One cancellation scope per entry's scheduled fire, replaced on resume/re-arm. */
  #runControllers = new WeakMap<RegistryEntry<unknown>, AbortController>();
  /**
   * Each running fire, keyed by its entry, with the promise that settles once
   * the fire has — lock release included. One fire per entry runs at a time.
   * A settled fire leaves no entry behind.
   */
  #running = new Map<RegistryEntry<unknown>, Promise<void>>();
  /** Entries resumed while a fire was in flight; armed when that fire settles. */
  #rearmOnSettle = new WeakSet<RegistryEntry<unknown>>();
  /** The last queued claim for each delay name, including its cleanup. */
  #pendingDelayClaims = new Map<string, { entry: DelayRegistryEntry; claim: Promise<void> }>();
  /** Delays that are over or removed, while their slot is still being released. */
  #ended = new WeakSet<RegistryEntry<unknown>>();
  /** Counts pause() calls per entry, so a resume can see a pause made during its await. */
  #pauseCount = new WeakMap<RegistryEntry<unknown>, number>();
  /** Set once a drain began: nothing arms a timer or starts a fire until the next connect(). */
  #intakeStopped = false;
  /** Whether the lock's last answer to an acquire was neither a token nor `null`. */
  #lockAnswerUnusable = false;
  /** Whether that was already logged at `warn`. */
  #warnedLockAnswer = false;
  /** Reads the lock's own health answer. */
  readonly #lockHealthAnswers = callbackAnswers(
    'scheduler-plugin',
    'distributedLock.lock.isHealthy',
    () => this.#logger,
  );
  /** The drain in progress or completed since the last connect(); shared by every caller. */
  #draining: Promise<void> | null = null;

  /**
   * The collector is set by the owning plugin through {@linkcode attachSchedulerCollector}.
   * A fire without a collector derives no observation labels.
   */
  #collector: SchedulerObservationCollector | undefined = undefined;

  static {
    writeSchedulerCollector = (service, collector) => {
      service.#collector = collector;
    };
  }

  constructor(
    runtime: IRuntimeServices,
    lock: IDistributedLock,
    options?: SchedulerServiceOptions,
  ) {
    const acquireTimeoutMs = options?.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
    const refusal = deadlineRangeError('acquireTimeoutMs', acquireTimeoutMs);
    if (refusal !== null) {
      throw refusal;
    }
    this.#registry = new JobRegistry();
    this.#runtime = runtime;
    this.#lock = lock;
    this.#getLogger = options?.getLogger ?? (() => options?.logger);
    this.#keyPrefix = options?.keyPrefix ?? '';
    this.#ttlMs = options?.ttlMs ?? 30000;
    this.#acquireTimeoutMs = acquireTimeoutMs;
    // The plugin validates and passes its bound; a service built directly does not wait.
    this.#drainTimeoutMs = options?.drainTimeoutMs ?? 0;
    this.#timing = resolveProbeTiming(runtime);
    const configuredZone: unknown = options?.defaultTimeZone;
    this.#defaultTimeZone = assertTimeZone(
      configuredZone === undefined ? DEFAULT_TIME_ZONE : configuredZone,
      'SchedulerService defaultTimeZone',
    );
  }

  /**
   * The cached clock for a zone already accepted by `assertTimeZone`. Keys are
   * canonical names, so the cache is bounded by the runtime's zone list.
   */
  #clockFor(timeZone: string): ZoneClock {
    let clock = this.#clocks.get(timeZone);
    if (clock === undefined) {
      clock = new ZoneClock(timeZone);
      this.#clocks.set(timeZone, clock);
    }
    return clock;
  }

  /**
   * One lock acquire under the acquire bound (M101a V8-24).
   *
   * `IDistributedLock.acquire` takes no cancellation signal, so the bound
   * cannot STOP an acquire — it abandons it, and the rejection takes the
   * caller's existing catch arm (logged, the fire skipped and counted
   * `lock-failed`, the schedule re-armed). An abandoned acquire that later
   * resolves to a token would hold a lock nobody releases — every later fire
   * of the job contended until the TTL — so the bound attaches a continuation
   * that releases a late token, best-effort, and ignores a late `null` or
   * rejection. That continuation is the guarantee for every lock
   * implementation, not only Redis.
   *
   * An answer that is neither a non-empty string nor `null` is no proof that
   * this instance holds the lock, so it rejects too and the fire is skipped.
   *
   * @param key - The lock key
   * @param ttlMs - The lock TTL
   * @param jobName - The job the acquire serves, for the late-release log
   * @returns The token, or `null` when another instance holds the lock
   * @throws {UnusableLockAnswer} When the lock answered with anything else
   * @throws The acquire's own rejection, or an error when the bound fires
   */
  async #acquire(key: string, ttlMs: number, jobName: string): Promise<string | null> {
    const answer: unknown =
      this.#acquireTimeoutMs === 0 || this.#lock instanceof RedisLock
        ? await this.#lock.acquire(key, ttlMs)
        : await this.#acquireBounded(key, ttlMs, jobName);
    if (answer === null || isLockToken(answer)) {
      this.#lockAnswerUnusable = false;
      this.#warnedLockAnswer = false;
      return answer;
    }
    this.#lockAnswerUnusable = true;
    throw new UnusableLockAnswer("The lock's acquire must return a non-empty string or null");
  }

  /** The acquire under its bound; {@linkcode #acquire} has the rules. */
  #acquireBounded(key: string, ttlMs: number, jobName: string): Promise<string | null> {
    let pending: Promise<string | null> | undefined;
    const timeoutMs = this.#acquireTimeoutMs;
    return withDeadline(() => (pending = this.#lock.acquire(key, ttlMs)), {
      timeoutMs,
      timing: this.#timing,
      onTimeout: () => {
        pending?.then(
          (late) => {
            if (isLockToken(late)) {
              void this.#releaseAbandoned(key, late, jobName);
            }
          },
          () => {},
        );
        return new Error(`lock acquire did not settle within ${timeoutMs} ms`);
      },
    });
  }

  /**
   * Logs an acquire that failed. A lock that answers wrongly does so on every
   * fire, so that is one `warn` and then `debug`; anything else is an `error`.
   */
  #reportAcquireFailure(message: string, error: unknown): void {
    const data = { error: messageOf(error) };
    if (!(error instanceof UnusableLockAnswer)) {
      this.#logger?.error(message, data);
    } else if (this.#warnedLockAnswer) {
      this.#logger?.debug(message, data);
    } else {
      this.#warnedLockAnswer = true;
      this.#logger?.warn(message, data);
    }
  }

  /**
   * Releases a token an abandoned acquire returned after its bound fired.
   * Best-effort: a failure is logged and the lock expires on its own TTL.
   */
  async #releaseAbandoned(key: string, token: string, jobName: string): Promise<void> {
    try {
      await this.#lock.release(key, token);
    } catch (error) {
      this.#logger?.error(`Job '${jobName}': could not release an abandoned lock`, {
        error: messageOf(error),
      });
    }
  }

  /**
   * Connect the service: start accepting schedules. A drain that ran before
   * is forgotten, so the next one waits again for what runs from now on.
   */
  async connect(): Promise<void> {
    this.#intakeStopped = false;
    this.#draining = null;
    this.#connected = true;
  }

  /**
   * Disconnect the service: stop future attempts, clear timers, and release
   * every one-shot slot this service holds, each release bounded by the
   * acquire timeout. In-flight handlers may still reach a final outcome. A
   * delay claim that is answered later gives its token back while the lock
   * still can; otherwise the slot expires on its own TTL. It does not wait for
   * a running fire: {@linkcode SchedulerService.drain} does that.
   */
  async disconnect(): Promise<void> {
    this.#connected = false;

    const releases: Promise<void>[] = [];
    for (const name of this.#names) {
      try {
        const entry = this.#registry.get(name);
        this.#runControllers.get(entry)?.abort();
        if (entry.timerHandle !== null) {
          this.#runtime.clearTimeout(entry.timerHandle);
        }
        if (entry.kind === 'delay') {
          releases.push(this.#releaseDelaySlot(entry));
        }
      } catch {
        // ignore — entry may have been removed during disconnect
      }
    }
    this.#names.clear();
    await Promise.all(releases);
  }

  /**
   * Stops every job from firing again and waits for the fires still running.
   *
   * From the moment it is called no fire starts, whatever would start one: an
   * armed timer, a re-arm after a fire, a resume, or a job registered from now
   * on. Waiting retries are cancelled through their abort signals, so a
   * handler waiting out its backoff ends at once. A running handler is signaled
   * shortly before the drain ends. The drain waits for running fires and their
   * lock releases or until `drainTimeoutMs` passes, when one warning names the
   * jobs still running and it resolves. With a bound of `0` it does not wait.
   *
   * `cron()`, `every()`, `delay()` and `remove()` keep working while it
   * drains; a job registered then never fires in this process. Never rejects,
   * and repeated calls share one promise until the next `connect()`.
   *
   * @returns Resolves when the running fires settled or the bound passed
   * @since 0.15.0
   */
  drain(): Promise<void> {
    if (this.#draining !== null) {
      return this.#draining;
    }
    this.#intakeStopped = true;
    this.#cancelWaits();
    this.#draining = this.#drainInternal();
    return this.#draining;
  }

  /**
   * Cancels every armed timer and every waiting retry. A handler that is
   * already running keeps its entry and finishes on its own.
   */
  #cancelWaits(): void {
    for (const name of this.#names) {
      try {
        const entry = this.#registry.get(name);
        this.#runControllers.get(entry)?.abort();
        if (entry.timerHandle !== null) {
          this.#runtime.clearTimeout(entry.timerHandle);
          entry.timerHandle = null;
        }
      } catch {
        // The job was removed while its name was still listed: nothing to cancel.
      }
    }
  }

  async #drainInternal(): Promise<void> {
    const abortHandlers = (): void => {
      for (const controller of this.#handlers.values()) {
        controller.abort(new SchedulerShutdownError());
      }
    };
    if (this.#drainTimeoutMs === 0) {
      abortHandlers();
      return;
    }
    const abortAt = this.#drainTimeoutMs - Math.min(1000, Math.ceil(this.#drainTimeoutMs / 2));
    const abortTimer = this.#timing.setTimer(abortHandlers, abortAt);
    const { promise: expired, resolve: expire } = Promise.withResolvers<void>();
    const deadline = this.#timing.setTimer(expire, this.#drainTimeoutMs);
    try {
      // One race is enough: no fire can start during a drain, so the running
      // set only shrinks, and a settled fire removes its own entry.
      const settled = Promise.allSettled(this.#running.values()).then(() => 'settled' as const);
      const outcome = await Promise.race([settled, expired.then(() => 'expired' as const)]);
      if (outcome === 'expired') {
        this.#reportDrainTimeout();
      }
    } finally {
      this.#timing.clearTimer(deadline);
      this.#timing.clearTimer(abortTimer);
    }
  }

  /**
   * Reports the bound passing through the logger's `warn`, guarded: the drain
   * must still resolve once the logger has failed.
   */
  #reportDrainTimeout(): void {
    const logger = this.#logger;
    if (logger === undefined) {
      return;
    }
    try {
      logger.warn('scheduler drain timed out', {
        jobs: [...this.#running.keys()].map((entry) => entry.name),
        drainTimeoutMs: this.#drainTimeoutMs,
      });
    } catch {
      // The logger itself failed; nothing further can report it.
    }
  }

  /**
   * Check if the service is ready.
   */
  isReady(): boolean {
    return this.#connected;
  }

  /**
   * Create a health indicator function.
   */
  createHealthIndicator(): HealthIndicatorFn {
    const probe = createCachedProbe<boolean | undefined>({
      probe: async () => {
        const answer: unknown = await this.#lock.isHealthy?.();
        return answer === undefined ? undefined : this.#lockHealthAnswers.yesNo(answer, false);
      },
      fallback: undefined,
      ttlMs: 5000,
      timeoutMs: 2000,
      ...this.#timing,
    });
    return async (): Promise<HealthCheckResult> => {
      const connected = this.#connected;
      const reachable = connected ? await probe() : undefined;
      return {
        // A shared lock outage stops job fires, not request serving. Keep
        // readiness tied to lifecycle and expose reachability for alerting. A
        // lock whose answers cannot be used counts as unreachable.
        status: connected ? 'up' : 'down',
        data: {
          connected,
          overdue: this.#overdue.size,
          lock: { reachable: this.#lockAnswerUnusable ? false : (reachable ?? 'unknown') },
        },
      };
    };
  }

  /**
   * Schedule a recurring job using a 5-field cron expression, read in
   * `options.timeZone` or the service's default zone (see `IScheduler.cron`
   * for the daylight-saving rule).
   * Long waits use bounded chunks and never dispatch before the due time.
   * @throws {TypeError} Rejects a name that is blank or holds a control character,
   * a handler that is no function, options or a `retry` that are no object, a
   * `retry.limit` that is no number, or an unknown `retry.backoff`.
   * @throws {RangeError} Rejects a non-finite or negative `retry.delay`, a
   * `retry.limit` that is not a whole number of at least 1, or a `timeZone` that
   * is not an IANA zone name.
   */
  async cron<T = unknown>(
    name: string,
    expression: string,
    handler: SchedulerJobHandler<T>,
    options?: CronScheduleOptions<T>,
  ): Promise<void> {
    if (!this.#connected) {
      throw new Error('SchedulerService is not connected');
    }

    checkJob(name, handler, options, expression);

    const { clock, compiled } = refusing([expression, options], () => ({
      clock: this.#clockFor(
        options?.timeZone === undefined
          ? this.#defaultTimeZone
          : assertTimeZone(options.timeZone, `Job '${name}': timeZone`),
      ),
      compiled: compileCron(expression),
    }));
    const now = this.#runtime.now();
    const nextRunAtMs = cronNextInZone(compiled, clock, now);

    const entry: CronRegistryEntry<unknown> = {
      name,
      kind: 'cron',
      expression,
      compiled,
      clock,
      handler: handler as SchedulerJobHandler<unknown>,
      paused: false,
      nextRunAtMs,
      timerHandle: null,
      data: copyJobData(name, options?.data),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.retry !== undefined ? { retry: options.retry } : {}),
    };

    this.#registry.add(entry);
    this.#names.add(name);
    this.#armTimer(entry);
  }

  /**
   * Schedule a recurring job that fires every `intervalMs` milliseconds.
   *
   * The first fire is grid-aligned: it lands on the next epoch multiple of
   * the interval rather than a full interval after registration, so replicas
   * registered at different instants compute IDENTICAL fire times and agree
   * on distributed-lock slot keys (M70l). The period is unchanged; only the
   * phase moves, and never later than `intervalMs` after registration.
   * Long intervals use bounded timer chunks without an upper interval limit.
   * @throws {TypeError} Rejects a bad name, handler or `retry.backoff`, as `cron()` does.
   * @throws {RangeError} Rejects an `intervalMs` that is not finite or is below 1,
   * and a bad `retry.delay` or `retry.limit`, as `cron()` does.
   */
  async every<T = unknown>(
    name: string,
    intervalMs: number,
    handler: SchedulerJobHandler<T>,
    options?: ScheduleOptions<T>,
  ): Promise<void> {
    if (!this.#connected) {
      throw new Error('SchedulerService is not connected');
    }

    checkJob(name, handler, options, intervalMs);
    if (!Number.isFinite(intervalMs) || intervalMs < 1) {
      observeRefusedInput([intervalMs, options]);
      throw new RangeError(`Job '${name}': intervalMs must be a finite number >= 1`);
    }

    const now = this.#runtime.now();
    const nextRunAtMs = this.#gridAlignedNextRun(now, intervalMs);

    const entry: EveryRegistryEntry<unknown> = {
      name,
      kind: 'every',
      intervalMs,
      dueAt: this.#runtime.hrtime() + (nextRunAtMs - now),
      handler: handler as SchedulerJobHandler<unknown>,
      paused: false,
      nextRunAtMs,
      timerHandle: null,
      data: copyJobData(name, options?.data),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.retry !== undefined ? { retry: options.retry } : {}),
    };

    this.#registry.add(entry);
    this.#names.add(name);
    // F1: arm for the delay to the grid boundary, not a full interval.
    this.#armTimer(entry);
  }

  /**
   * Schedule a one-shot delayed job.
   * Long delays use bounded chunks and never dispatch before the due time.
   * Zero is accepted; there is no upper delay limit.
   * @throws {TypeError} Rejects a bad name, handler or `retry.backoff`, as `cron()` does.
   * @throws {RangeError} Rejects a non-finite or negative `delayMs`, and a bad
   * `retry.delay` or `retry.limit`, as `cron()` does.
   */
  async delay<T = unknown>(
    name: string,
    delayMs: number,
    handler: SchedulerJobHandler<T>,
    options?: ScheduleOptions<T>,
  ): Promise<void> {
    if (!this.#connected) {
      throw new Error('SchedulerService is not connected');
    }

    checkJob(name, handler, options, delayMs);
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      observeRefusedInput([delayMs, options]);
      throw new RangeError(`Job '${name}': delayMs must be a finite number >= 0`);
    }

    const now = this.#runtime.now();
    const nextRunAtMs = now + delayMs;

    const entry: DelayRegistryEntry<unknown> = {
      name,
      kind: 'delay',
      delayMs,
      dueAt: this.#runtime.hrtime() + delayMs,
      handler: handler as SchedulerJobHandler<unknown>,
      paused: false,
      nextRunAtMs,
      timerHandle: null,
      contended: false,
      slotExpiresAt: 0,
      slotToken: null,
      data: copyJobData(name, options?.data),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.retry !== undefined ? { retry: options.retry } : {}),
    };

    this.#registry.add(entry);
    this.#names.add(name);
    try {
      await this.#claimDelaySlot(entry, delayMs + this.#ttlMs);
    } catch (error) {
      this.#forget(entry);
      throw error;
    }
    if (this.#canArmDelay(entry) && !entry.paused) this.#armTimer(entry);
  }

  #isRegistered(entry: RegistryEntry): boolean {
    return this.#registry.has(entry.name) && this.#registry.get(entry.name) === entry;
  }

  #forget(entry: RegistryEntry): void {
    if (!this.#isRegistered(entry)) return;
    if (entry.timerHandle !== null) this.#runtime.clearTimeout(entry.timerHandle);
    this.#registry.remove(entry.name);
    this.#names.delete(entry.name);
  }

  /**
   * Pause a scheduled job.
   *
   * Cancels the main timer and ends the current retry run, including its
   * backoff. An in-flight handler may settle, but cannot retry. Configuration
   * is retained for unfinished jobs: a one-shot that reaches success or
   * exhausts its retries is removed even while paused and is not re-run.
   * A one-shot paused mid-retry resumes from attempt 1 using the original
   * delay; recurring jobs use their next cron/interval boundary. Remaining
   * backoff is discarded. A cancelled fire is not reported as successful.
   */
  async pause(name: string): Promise<void> {
    this.#registry.pause(name, (handle) => {
      this.#runtime.clearTimeout(handle);
    });
    const entry = this.#registry.get(name);
    this.#pauseCount.set(entry, (this.#pauseCount.get(entry) ?? 0) + 1);
    this.#runControllers.get(entry)?.abort();
  }

  /**
   * Resume a paused job.
   *
   * Rejects on a disconnected service. When a fire paused earlier is still
   * settling, the job is armed only once that fire has settled, so the
   * resumed fire never overlaps it; a one-shot that fire finished is not
   * re-armed. A one-shot whose slot was released by a disconnect re-claims it;
   * a pause, remove or disconnect during that claim wins over this resume, and
   * a concurrent resume waits for it rather than claiming a second time.
   */
  async resume(name: string): Promise<void> {
    if (!this.#connected) {
      throw new Error('SchedulerService is not connected');
    }
    const entry = this.#registry.get(name);
    if (!entry.paused) {
      // Idempotent — already running
      return;
    }

    if (entry.kind === 'delay') {
      const pauses = this.#pauseCount.get(entry) ?? 0;
      const pending = this.#pendingDelayClaims.get(name);
      if (pending?.entry === entry) {
        try {
          await pending.claim;
        } catch (error) {
          // The claim of a fire that was paused; this resume makes its own.
          if (!this.#isRegistered(entry)) throw error;
        }
        if (!this.#canArmDelay(entry) || (this.#pauseCount.get(entry) ?? 0) !== pauses) return;
        // A renewal may have been cancelled before taking a token.
        return this.resume(name);
      }

      if (!entry.contended && entry.slotToken === null) {
        await this.#claimDelaySlot(entry, entry.delayMs + this.#ttlMs);
        if (!this.#canArmDelay(entry) || (this.#pauseCount.get(entry) ?? 0) !== pauses) return;
      }
    }

    if (this.#running.has(entry)) {
      entry.paused = false;
      this.#rearmOnSettle.add(entry);
      return;
    }

    this.#armResumed(entry);
  }

  /** Computes the resumed entry's next fire and arms it. */
  #armResumed(entry: RegistryEntry<unknown>): void {
    const now = this.#runtime.now();

    let nextRunAtMs: number;
    // Exhaustive over the `RegistryEntry` discriminated union: TypeScript
    // guarantees `nextRunAtMs` is assigned in every case, so no `default`
    // arm is needed (or reachable).
    switch (entry.kind) {
      case 'cron':
        nextRunAtMs = cronNextInZone(entry.compiled, entry.clock, now);
        break;
      case 'every':
        nextRunAtMs = this.#gridAlignedNextRun(now, entry.intervalMs);
        break;
      case 'delay':
        nextRunAtMs = now + entry.delayMs;
        break;
    }

    entry.nextRunAtMs = nextRunAtMs;
    if (entry.kind !== 'cron') {
      entry.dueAt = this.#runtime.hrtime() + (nextRunAtMs - now);
    }

    this.#armTimer(entry);

    entry.paused = false;
  }

  /**
   * Remove a scheduled job entirely.
   */
  async remove(name: string): Promise<void> {
    const entry = this.#registry.get(name);
    this.#runControllers.get(entry)?.abort();
    if (entry.timerHandle !== null) {
      this.#runtime.clearTimeout(entry.timerHandle);
    }
    // F2: a delay entry leaving the registry through remove() releases its
    // registration-time slot, so the name can be re-registered fresh.
    if (entry.kind === 'delay') {
      this.#ended.add(entry);
      await this.#releaseDelaySlot(entry);
    }
    this.#forget(entry);
  }

  /**
   * Returns the next fire on the wall clock. A running delay has no next fire.
   */
  async getNextRun(name: string): Promise<number> {
    const entry = this.#registry.get(name);
    const scheduled = this.#registry.getNextRun(name);
    const now = this.#runtime.now();
    const running = this.#running.has(entry);
    switch (entry.kind) {
      case 'delay':
        if (running) throw new Error(`Job '${name}' is already running`);
        return now + Math.max(0, entry.dueAt - this.#runtime.hrtime());
      case 'every': {
        const mono = this.#runtime.hrtime();
        const dueAt = running ? this.#planEvery(entry, now, mono).dueAt : entry.dueAt;
        const armed = now + (dueAt - mono);
        if (this.#connected && !this.#intakeStopped && armed > now) {
          return this.#plannedEveryRun(entry, now, armed);
        }
        return this.#gridAlignedNextRun(now, entry.intervalMs);
      }
      case 'cron':
        return running || scheduled <= now
          ? cronNextInZone(entry.compiled, entry.clock, now)
          : scheduled;
    }
  }

  // --- Internal helpers ---

  /** The next wait of an `every` job after the fire that set its last occurrence. */
  #planEvery(
    entry: EveryRegistryEntry<unknown>,
    wall: number,
    mono: number,
  ): { nextRunAtMs: number; dueAt: number } {
    let nextRunAtMs = this.#gridAlignedNextRun(wall, entry.intervalMs);
    if (entry.realigns !== true) {
      const intervals = Math.max(1, Math.floor((mono - entry.dueAt) / entry.intervalMs) + 1);
      return { nextRunAtMs, dueAt: entry.dueAt + intervals * entry.intervalMs };
    }
    // Align the next wait after a clock step or a repeated rounded occurrence.
    if (nextRunAtMs === entry.lastOccurrence) nextRunAtMs += entry.intervalMs;
    return { nextRunAtMs, dueAt: mono + (nextRunAtMs - wall) };
  }

  /** When a timer of an `every` job armed for `armed` leads to a run. */
  #plannedEveryRun(entry: EveryRegistryEntry<unknown>, now: number, armed: number): number {
    const occurrence = Math.round(armed / entry.intervalMs) * entry.intervalMs;
    const early = occurrence - armed;
    const waits = !this.#isLocalLock() && early >= this.#ttlMs / 2;
    if (occurrence === entry.lastOccurrence) {
      // That occurrence ran already: the timer only realigns to a later one.
      const next = this.#gridAlignedNextRun(waits ? occurrence : armed, entry.intervalMs);
      return next === occurrence ? next + entry.intervalMs : next;
    }
    // A small difference is the drift of two clocks, not a clock step.
    const drift = Math.min(1000, entry.intervalMs / 10);
    const onGrid = waits || Math.abs(early) < drift;
    return onGrid && occurrence > now ? occurrence : Math.ceil(armed);
  }

  /** Whether the lock is this process's own, so that no replica shares its slots. */
  #isLocalLock(): boolean {
    return Object.getPrototypeOf(this.#lock) === MemoryLock.prototype;
  }

  /**
   * Arms bounded waits on the wall clock for cron and on the monotonic clock
   * for interval and delay jobs. Each re-arm stores the handle used by pause,
   * remove and disconnect. A draining service arms no timers.
   */
  #armTimer(entry: RegistryEntry<unknown>): void {
    if (this.#intakeStopped) {
      return;
    }
    // disconnect() clears #names; the next one must find a job armed since.
    this.#names.add(entry.name);
    const controller = new AbortController();
    this.#runControllers.set(entry, controller);
    armAt(
      this.#runtime,
      entry.kind === 'cron' ? entry.nextRunAtMs : entry.dueAt,
      () => {
        entry.timerHandle = null;
        return this.#track(entry, this.#fire(entry, controller.signal));
      },
      (handle) => {
        entry.timerHandle = handle;
      },
      entry.kind === 'cron' ? undefined : () => this.#runtime.hrtime(),
    );
  }

  /**
   * The next grid-aligned fire time for an `every` job.
   *
   * `(floor(now / interval) + 1) * interval` — the first epoch multiple of
   * the interval strictly after `now`. Two replicas started any distance
   * apart compute the SAME value in the same tick, which is what makes the
   * slot key in {@linkcode #fire} collide across replicas (M70l §3.3).
   *
   * @param now - The current runtime time in epoch ms
   * @param intervalMs - The job's fixed interval
   * @returns The next epoch-multiple fire time
   */
  #gridAlignedNextRun(now: number, intervalMs: number): number {
    return (Math.floor(now / intervalMs) + 1) * intervalMs;
  }

  /** The named slot shared by replicas that register the same delay. */
  #delaySlotKey(entry: DelayRegistryEntry): string {
    return `${this.#keyPrefix}scheduler:once:${entry.name}`;
  }

  #canArmDelay(entry: DelayRegistryEntry): boolean {
    return (
      this.#connected &&
      !this.#intakeStopped &&
      this.#isRegistered(entry) &&
      !this.#ended.has(entry)
    );
  }

  /**
   * Queues the claim behind the previous claim of the name, and behind the
   * release of a token that claim took for a delay that is gone. A lock whose
   * acquire is answered after its bound is not waited for.
   */
  #claimDelaySlot(entry: DelayRegistryEntry, ttlMs: number, renewal?: AbortSignal): Promise<void> {
    const name = entry.name;
    const previous = this.#pendingDelayClaims.get(name)?.claim;
    const ready = previous?.catch(() => {}) ?? Promise.resolve();
    const claim = ready
      .then(() => this.#takeDelaySlot(entry, ttlMs, renewal))
      .finally(() => {
        if (this.#pendingDelayClaims.get(name)?.claim === claim)
          this.#pendingDelayClaims.delete(name);
      });
    this.#pendingDelayClaims.set(name, { entry, claim });
    return claim;
  }

  async #takeDelaySlot(
    entry: DelayRegistryEntry,
    ttlMs: number,
    renewal?: AbortSignal,
  ): Promise<void> {
    if (
      !this.#connected ||
      !this.#isRegistered(entry) ||
      this.#ended.has(entry) ||
      renewal?.aborted
    ) {
      return;
    }
    const key = this.#delaySlotKey(entry);
    try {
      if (renewal !== undefined && entry.slotToken !== null) {
        await this.#releaseBounded(key, entry.slotToken);
        entry.slotToken = null;
        if (renewal.aborted) return;
      }
      const expiresAt = this.#runtime.hrtime() + ttlMs;
      const token = await this.#acquire(key, ttlMs, entry.name);
      entry.slotToken = token;
      entry.contended = token === null;
      entry.slotExpiresAt = expiresAt;
    } catch (error) {
      throw new SchedulerLockUnavailableError(entry.name, error);
    }
    if (!this.#canArmDelay(entry)) return this.#releaseDelaySlot(entry);
    // A disconnect during the claim cleared the names; the next one must find this slot.
    this.#names.add(entry.name);
  }

  /**
   * Releases a delay entry's fire slot.
   *
   * Called on every path by which a delay entry leaves the registry. A
   * failed release is contained: the slot expires on its own TTL, and a
   * release failure must never kill the job.
   */
  async #releaseDelaySlot(entry: DelayRegistryEntry<unknown>): Promise<void> {
    if (entry.slotToken === null) {
      return; // This entry never held the slot — nothing to release.
    }
    // Claim the release synchronously so remove/disconnect/fire cleanup cannot
    // release twice, or later release a replacement entry's claim.
    const token = entry.slotToken;
    entry.slotToken = null;
    await this.#releaseSlot(entry.name, this.#delaySlotKey(entry), token);
  }

  /** Gives a fire slot back and reports a failed release. */
  async #releaseSlot(name: string, slotKey: string, token: string): Promise<void> {
    try {
      await this.#releaseBounded(slotKey, token);
    } catch (error) {
      this.#logger?.error(`Job '${name}': could not release fire slot`, {
        error: messageOf(error),
      });
    }
  }

  async #releaseBounded(key: string, token: string): Promise<void> {
    if (this.#acquireTimeoutMs === 0) return this.#lock.release(key, token);
    return withDeadline(() => this.#lock.release(key, token), {
      timeoutMs: this.#acquireTimeoutMs,
      timing: this.#timing,
      onTimeout: () => new Error('The lock release timed out'),
    });
  }

  /**
   * Acquire the handler-mutex lock, run the handler, and release — containing
   * every failure.
   *
   * This lock is the OVERLAP mutex: it skips a fire whose predecessor of the
   * same job is still running. Per-fire dedup across replicas is a separate
   * guarantee, owned by the never-released slot lock in {@linkcode #fire}
   * (M70l C3): slot N+1 is a different key from slot N, so this mutex cannot
   * see it — and dedup cannot see a still-running previous fire. Two locks,
   * because they answer two different questions.
   *
   * A contended or failed acquire skips a recurring fire. A delay keeps its slot
   * and may retry the acquire. A failed release is contained on either path.
   */
  async #runWithLock(
    entry: RegistryEntry<unknown>,
    lockKey: string,
    fireObs: FireObservation | null,
    signal: AbortSignal,
    reportLockFailure = true,
  ): Promise<RunOutcome | null> {
    const collector = this.#collector;
    let token: string | null;
    try {
      token = this.#executing.has(entry.name)
        ? null
        : await this.#acquire(lockKey, this.#ttlMs, entry.name);
    } catch (error) {
      // Lock backend unreachable — skip this fire, keep the schedule.
      if (reportLockFailure)
        this.#reportAcquireFailure(`Job '${entry.name}': could not acquire lock`, error);
      if (entry.kind !== 'delay') collector?.fireSettled(fireObs, 'lock-failed', null, null);
      return null;
    }

    if (token === null) {
      // Another instance holds the handler mutex — a previous fire of this
      // same job is still running there. This is overlap protection, NOT
      // per-fire dedup; that is the slot lock's job (M70l C3).
      if (entry.kind !== 'delay') {
        this.#logger?.debug(`Job '${entry.name}': lock held elsewhere, skipping this fire`);
        collector?.fireSettled(fireObs, 'contended', null, null);
      }
      return null;
    }

    this.#executing.add(entry.name);
    // Observed dispatch: clocks are read ONLY here, and only through the
    // collector's guard — an unattached service never reads one (the plan's
    // hot-path rule). The attempt observer is resolved once per dispatch; an
    // unapproved job gets `undefined` and the executor allocates nothing.
    const observed = collector !== undefined && fireObs !== null;
    const attempts = observed
      ? ((collector as SchedulerObservationCollector).attemptObserver(entry.name) ?? undefined)
      : undefined;
    // Timed through the collector's guarded clock, never the runtime's
    // directly: a throwing clock latches collection-failed there and cannot
    // escape between the lock acquire above and the release below.
    const dispatchStart = observed
      ? (collector as SchedulerObservationCollector).monotonic()
      : null;
    let overdueTimer: TimerHandle | undefined;
    const clearOverdueTimer = (): void => {
      if (overdueTimer !== undefined) this.#runtime.clearTimeout(overdueTimer);
    };
    let missedNext = false;
    let timedOut = false;
    let warned = false;
    const warnOverdue = (): void => {
      if (missedNext && !warned && (entry.timeoutMs === undefined || timedOut)) {
        warned = true;
        this.#logger?.warn(`Job '${entry.name}': still running at its next scheduled time`);
      }
    };
    try {
      if (entry.kind !== 'delay' && !signal.aborted) {
        signal.addEventListener('abort', clearOverdueTimer, { once: true });
        const clock =
          entry.kind === 'cron' ? () => this.#runtime.now() : () => this.#runtime.hrtime();
        const next =
          entry.kind === 'cron'
            ? cronNextInZone(entry.compiled, entry.clock, entry.nextRunAtMs)
            : entry.dueAt + entry.intervalMs;
        armAt(
          this.#runtime,
          next,
          () => {
            missedNext = true;
            this.#overdue.add(entry);
            warnOverdue();
          },
          (handle) => {
            overdueTimer = handle;
          },
          clock,
        );
      }
      const outcome = await run(
        this.#runtime.uuid(),
        entry.name,
        entry.handler,
        entry.data,
        entry.retry,
        {
          runtime: this.#runtime,
          getLogger: this.#getLogger,
          attempts,
          signal,
          timeoutMs: entry.timeoutMs,
          onAttempt: (controller) => {
            if (controller === undefined) this.#handlers.delete(entry);
            else this.#handlers.set(entry, controller);
          },
          onTimeout: () => {
            timedOut = true;
            warnOverdue();
          },
        },
      );
      collector?.fireSettled(
        fireObs,
        'dispatched',
        outcome === 'shutdown' ? null : outcome === 'succeeded',
        collector?.elapsedSince(dispatchStart) ?? null,
      );
      return outcome;
    } catch (error) {
      this.#logger?.error(`Job '${entry.name}' failed permanently`, { error: messageOf(error) });
      collector?.fireSettled(
        fireObs,
        'dispatched',
        false,
        collector?.elapsedSince(dispatchStart) ?? null,
      );
      return 'failed';
    } finally {
      clearOverdueTimer();
      signal.removeEventListener('abort', clearOverdueTimer);
      this.#overdue.delete(entry);
      try {
        await this.#releaseBounded(lockKey, token);
      } catch (error) {
        this.#logger?.error(`Job '${entry.name}': could not release lock`, {
          error: messageOf(error),
        });
      } finally {
        this.#executing.delete(entry.name);
      }
    }
  }

  /**
   * Records a running fire and, once it settles, arms an entry that was
   * resumed meanwhile — unless the fire removed it, it was paused again, or
   * the service disconnected. A fire that rejects (only an unexpected fault,
   * such as a throwing logger, can do so) is contained here and reported
   * through the logger, best-effort, rather than escaping from a timer. The
   * returned promise settles once the fire has, and never rejects.
   */
  #track(entry: RegistryEntry<unknown>, fire: Promise<void>): Promise<void> {
    const settle = (): void => {
      this.#running.delete(entry);
      if (!this.#rearmOnSettle.delete(entry)) return;
      if (
        this.#connected &&
        !entry.paused &&
        !this.#ended.has(entry) &&
        this.#registry.has(entry.name) &&
        this.#registry.get(entry.name) === entry
      ) {
        this.#armResumed(entry);
      }
    };
    // The settled promise is what the drain waits for, so it is the one kept.
    const settled = fire.then(settle, (error: unknown) => {
      settle();
      try {
        this.#logger?.error(`Job '${entry.name}': fire failed unexpectedly`, {
          error: messageOf(error),
        });
      } catch {
        // The logger itself failed; nothing further can report it.
      }
    });
    this.#running.set(entry, settled);
    return settled;
  }

  async #fire(entry: RegistryEntry, signal: AbortSignal): Promise<void> {
    if (entry.kind === 'delay') {
      await this.#fireDelay(entry, signal);
      return;
    }

    const now = this.#runtime.now();
    const occurrence =
      entry.kind === 'every'
        ? Math.round(now / entry.intervalMs) * entry.intervalMs
        : entry.nextRunAtMs;
    const previous = entry.kind === 'every' ? entry.lastOccurrence : undefined;
    const high = entry.kind === 'every' ? entry.highestOccurrence : undefined;
    const local = entry.kind === 'every' && this.#isLocalLock();
    let realign = false;
    if (entry.kind === 'every') {
      if (!local && occurrence - now >= this.#ttlMs / 2) {
        // Wait for the grid time so the slot claim still covers replicas that fire there.
        entry.nextRunAtMs = occurrence;
        entry.dueAt = this.#runtime.hrtime() + (occurrence - now);
        this.#armTimer(entry);
        return;
      }
      if (occurrence === previous && entry.lastOccurrenceDueAt !== undefined) {
        // A full interval can round back to the same slot. Restore the timer's grid phase.
        realign = this.#runtime.hrtime() >= entry.lastOccurrenceDueAt + entry.intervalMs;
      } else {
        entry.lastOccurrenceDueAt = entry.dueAt;
      }
      entry.lastOccurrence = occurrence;
      entry.realigns = realign || Math.abs(now - occurrence) >= this.#ttlMs / 2;
      entry.highestOccurrence = Math.max(high ?? occurrence, occurrence);
    }

    if (occurrence !== previous) {
      const fireObs = this.#collector?.fireBegin(entry.name, occurrence) ?? null;
      const localClockStep = local && high !== undefined && occurrence <= high;
      const slotKey = `${this.#keyPrefix}scheduler:slot:${occurrence}:${entry.name}`;
      const lockKey = `${this.#keyPrefix}scheduler:run:${entry.name}`;
      if (localClockStep) {
        await this.#runWithLock(entry, lockKey, fireObs, signal);
      } else {
        const token = await this.#claimRecurringSlot(entry, slotKey, fireObs);
        if (token !== null) {
          const outcome = await this.#runWithLock(entry, lockKey, fireObs, signal);
          // A fire that stopped before the handler started leaves the slot available.
          if (outcome === 'not-started') await this.#releaseSlot(entry.name, slotKey, token);
        }
      }
    }

    if (signal.aborted || !this.#connected || !this.#isRegistered(entry)) return;
    const wall = this.#runtime.now();
    if (entry.kind === 'cron') {
      entry.nextRunAtMs = cronNextInZone(entry.compiled, entry.clock, wall);
    } else {
      Object.assign(entry, this.#planEvery(entry, wall, this.#runtime.hrtime()));
    }
    this.#armTimer(entry);
  }

  async #claimRecurringSlot(
    entry: RegistryEntry,
    key: string,
    fireObs: FireObservation | null,
  ): Promise<string | null> {
    try {
      const token = await this.#acquire(key, this.#ttlMs, entry.name);
      if (token === null) {
        this.#logger?.debug(
          `Job '${entry.name}': fire slot already claimed by another instance, skipping`,
        );
        this.#collector?.fireSettled(fireObs, 'contended', null, null);
      }
      return token;
    } catch (error) {
      this.#reportAcquireFailure(`Job '${entry.name}': could not claim fire slot`, error);
      this.#collector?.fireSettled(fireObs, 'lock-failed', null, null);
      return null;
    }
  }

  async #fireDelay(entry: DelayRegistryEntry, signal: AbortSignal): Promise<void> {
    const fireObs = this.#collector?.fireBegin(entry.name, entry.nextRunAtMs) ?? null;
    const lockKey = `${this.#keyPrefix}scheduler:run:${entry.name}`;
    let waitMs = 1000;
    let renewalFailed = false;
    let outcome: RunOutcome | null = null;
    while (!signal.aborted && !entry.contended) {
      let ready = true;
      if (entry.slotExpiresAt <= this.#runtime.hrtime() || entry.slotToken === null) {
        try {
          await this.#claimDelaySlot(entry, this.#ttlMs, signal);
          // Given up without an answer: the job is being removed or stopped.
          if (entry.slotToken === null) break;
          renewalFailed = false;
        } catch (error) {
          if (!renewalFailed) {
            this.#logger?.warn(`Job '${entry.name}': could not renew fire slot`, {
              error: messageOf(
                error instanceof SchedulerLockUnavailableError ? error.cause : error,
              ),
            });
          }
          renewalFailed = true;
          ready = false;
        }
        if (signal.aborted || entry.contended) break;
      }
      if (ready) {
        outcome = await this.#runWithLock(entry, lockKey, fireObs, signal, waitMs === 1000);
        if (outcome !== null) break;
      }
      await sleepUntil(this.#runtime, this.#runtime.hrtime() + waitMs, signal, () =>
        this.#runtime.hrtime(),
      );
      waitMs = Math.min(waitMs * 2, 30_000);
    }
    if (entry.contended) {
      this.#logger?.debug(`Job '${entry.name}': fire slot claimed by another instance, skipping`);
      this.#collector?.fireSettled(fireObs, 'contended', null, null);
    }

    // A paused delay that never reached a final result can be resumed.
    if (
      signal.aborted &&
      this.#connected &&
      this.#isRegistered(entry) &&
      outcome !== 'succeeded' &&
      outcome !== 'failed' &&
      outcome !== 'shutdown'
    )
      return;
    this.#ended.add(entry);
    await this.#releaseDelaySlot(entry);
    this.#forget(entry);
  }
}

/**
 * Attaches the owning plugin's collector to its service (M98k). INTERNAL:
 * not exported from the package barrel, so application code cannot observe
 * or replace a service's collector.
 *
 * @param service - The plugin-owned service
 * @param collector - Its collector
 * @internal
 */
export function attachSchedulerCollector(
  service: SchedulerService,
  collector: SchedulerObservationCollector,
): void {
  writeSchedulerCollector(service, collector);
}

/**
 * Detaches a service's collector. The plugin's close hook detaches FIRST
 * and then clears the collector, so no late fire or attempt is observed.
 *
 * @param service - The plugin-owned service
 * @internal
 */
export function detachSchedulerCollector(service: SchedulerService): void {
  writeSchedulerCollector(service, undefined);
}
