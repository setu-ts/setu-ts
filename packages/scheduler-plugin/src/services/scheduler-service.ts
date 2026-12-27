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
  callbackAnswers,
  createCachedProbe,
  deadlineRangeError,
  describeValueKind,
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
import { run } from '../jobs/job-executor.ts';
import type { RunOutcome } from '../jobs/job-executor.ts';
import { checkJob } from '../options.ts';
import { armAt } from '../timers/bounded-timer.ts';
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
 * lock. All times come from `runtime.now()`, all timers from
 * `runtime.set*` / `runtime.clear*`.
 */
export class SchedulerService implements IScheduler {
  #registry: JobRegistry;
  #runtime: IRuntimeServices;
  #lock: IDistributedLock;
  #logger: ILogger | undefined;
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
  /** A resume still awaiting its slot re-claim; a second resume waits for it. */
  #pendingResume = new WeakMap<RegistryEntry<unknown>, Promise<void>>();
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
   * The M98k collector, set only by the owning SchedulerPlugin through
   * {@linkcode attachSchedulerCollector}. `undefined` means unobserved:
   * every fire then runs the pre-M98k path — the only added work is this
   * field read; no clock is read and no label is derived.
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
    this.#logger = options?.logger;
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
      this.#acquireTimeoutMs === 0
        ? await this.#lock.acquire(key, ttlMs)
        : await this.#acquireBounded(key, ttlMs, jobName);
    if (answer === null || isLockToken(answer)) {
      this.#lockAnswerUnusable = false;
      return answer;
    }
    this.#lockAnswerUnusable = true;
    throw new UnusableLockAnswer(
      `the lock's acquire must return a non-empty string or null; received ${describeValueKind(answer)}`,
    );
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
    const data = { error: error instanceof Error ? error.message : String(error) };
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
        error: error instanceof Error ? error.message : String(error),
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
   * slot still being claimed by an unfinished `delay()` call is not released
   * here; it expires on its own TTL. It does not wait for a running fire:
   * {@linkcode SchedulerService.drain} does that.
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
   * handler waiting out its backoff ends at once; a handler already running
   * continues to its end and its outcome is recorded as for any fire. The
   * drain then waits until every running fire has settled, its lock release
   * included, or until `drainTimeoutMs` passes, when one warning names the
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
    // `0` does not wait: no timer is armed and nothing is awaited, so the
    // fires still running finish after the drain has resolved.
    if (this.#drainTimeoutMs === 0) {
      return;
    }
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

    checkJob(name, handler, options);

    const clock = this.#clockFor(
      options?.timeZone === undefined
        ? this.#defaultTimeZone
        : assertTimeZone(options.timeZone, `Job '${name}': timeZone`),
    );
    const compiled = compileCron(expression);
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
      generation: 0,
      ...(options?.data !== undefined ? { data: options.data as unknown } : {}),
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

    checkJob(name, handler, options);
    if (!Number.isFinite(intervalMs) || intervalMs < 1) {
      throw new RangeError(`Job '${name}': intervalMs must be a finite number >= 1`);
    }

    const now = this.#runtime.now();
    const nextRunAtMs = this.#gridAlignedNextRun(now, intervalMs);

    const entry: EveryRegistryEntry<unknown> = {
      name,
      kind: 'every',
      intervalMs,
      handler: handler as SchedulerJobHandler<unknown>,
      paused: false,
      nextRunAtMs,
      timerHandle: null,
      generation: 0,
      ...(options?.data !== undefined ? { data: options.data as unknown } : {}),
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

    checkJob(name, handler, options);
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new RangeError(`Job '${name}': delayMs must be a finite number >= 0`);
    }

    const now = this.#runtime.now();
    const nextRunAtMs = now + delayMs;

    const entry: DelayRegistryEntry<unknown> = {
      name,
      kind: 'delay',
      delayMs,
      handler: handler as SchedulerJobHandler<unknown>,
      paused: false,
      nextRunAtMs,
      timerHandle: null,
      generation: 0,
      slotClaim: 'failed',
      slotToken: null,
      ...(options?.data !== undefined ? { data: options.data as unknown } : {}),
      ...(options?.retry !== undefined ? { retry: options.retry } : {}),
    };

    this.#registry.add(entry);
    // F2: claim the fire slot at REGISTRATION, not at fire time. A delay's
    // `nextRunAtMs` is `now + delayMs`, which carries per-replica startup
    // skew — two replicas registering the same delay 700 ms apart would
    // compute different fire times and a fire-time key on `nextRunAtMs`
    // would never collide. The slot is therefore keyed on the job NAME
    // (skew-independent): the first registration claims it, a later
    // replica's registration finds it held and marks its entry
    // not-claimed, so exactly one replica runs the handler when the
    // timers fire. The slot is released when the entry leaves the
    // registry (fire, `remove`, or the lock's own ttl expiry), so a
    // re-registration under the same name gets a fresh slot.
    await this.#claimDelaySlot(entry);
    this.#names.add(name);
    this.#armTimer(entry);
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

    const pending = this.#pendingResume.get(entry);
    if (pending !== undefined) {
      await pending;
      return this.resume(name);
    }

    if (entry.kind === 'delay' && entry.slotClaim === 'claimed' && entry.slotToken === null) {
      // The slot was released at disconnect; another replica may hold it now.
      const pauses = this.#pauseCount.get(entry) ?? 0;
      const claim = this.#claimDelaySlot(entry);
      this.#pendingResume.set(entry, claim);
      try {
        await claim;
      } finally {
        this.#pendingResume.delete(entry);
      }
      if (!this.#connected || !this.#registry.has(name) || this.#registry.get(name) !== entry) {
        // Removed, replaced or disconnected during the claim: give back the
        // slot just taken, or no replica could run the job until its TTL.
        await this.#releaseDelaySlot(entry);
        return;
      }
      // A pause during the claim wins; the entry stays paused, slot held.
      if ((this.#pauseCount.get(entry) ?? 0) !== pauses) return;
    }

    if (this.#running.has(entry)) {
      entry.paused = false;
      entry.generation = (entry.generation ?? 0) + 1;
      this.#rearmOnSettle.add(entry);
      return;
    }

    this.#armResumed(entry);
  }

  /** Computes the resumed entry's next fire and arms it. */
  #armResumed(entry: RegistryEntry<unknown>): void {
    // disconnect() clears #names; a job armed after a reconnect must be
    // visible to the next disconnect, which walks #names.
    this.#names.add(entry.name);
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

    // C1 FIX: Assign nextRunAtMs BEFORE arming the timer so #armTimer uses the fresh value
    entry.nextRunAtMs = nextRunAtMs;

    this.#armTimer(entry);

    entry.paused = false;
    // C4 FIX: Increment generation to prevent double-fire if pause()+resume() fires during an in-flight job
    entry.generation = (entry.generation ?? 0) + 1;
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
      await this.#releaseDelaySlot(entry);
    }
    // An in-flight fire may have removed this entry, and a new one may have
    // been registered under the name, while the release was awaited.
    if (this.#registry.has(name) && this.#registry.get(name) === entry) {
      this.#registry.remove(name);
      this.#names.delete(name);
    }
  }

  /**
   * Return the next scheduled fire time.
   */
  async getNextRun(name: string): Promise<number> {
    return this.#registry.getNextRun(name);
  }

  // --- Internal helpers ---

  /**
   * Arms bounded chunks to `nextRunAtMs`, checking the due time on every wake.
   * `every` retains its epoch grid alignment. Every re-arm updates the live
   * handle so pause, remove and disconnect cancel the current chunk. A
   * draining service arms nothing: the timer would start a fire after the
   * drain began.
   */
  #armTimer(entry: RegistryEntry<unknown>): void {
    if (this.#intakeStopped) {
      return;
    }
    const controller = new AbortController();
    this.#runControllers.set(entry, controller);
    armAt(
      this.#runtime,
      entry.nextRunAtMs,
      () => this.#track(entry, this.#fire(entry, controller.signal)),
      (handle) => {
        entry.timerHandle = handle;
      },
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

  /**
   * The fire-slot key for a `delay` entry.
   *
   * F2: keyed on the job NAME, never on `nextRunAtMs`. A delay's intended
   * fire time is `now + delayMs`, which carries per-replica startup skew —
   * two replicas registering the same delay 700 ms apart would compute
   * different instants, and a fire-time key on the instant would never
   * collide, so both replicas would run. The name is what identifies "the
   * same one-shot job" across replicas, and it is skew-independent.
   *
   * The `:once` suffix keeps the slot distinct from the per-handler
   * OVERLAP mutex, which is keyed `scheduler:job:<name>`: the slot is held
   * from registration until the fire settles, and a bare-name key would
   * make the mutex acquire at fire time always lose to the slot's own
   * claim.
   */
  #delaySlotKey(entry: DelayRegistryEntry<unknown>): string {
    return `scheduler:job:${entry.name}:once`;
  }

  /**
   * Claims the fire slot for a `delay` entry at REGISTRATION time (F2).
   *
   * The claim happens here, not in {@linkcode #fire}, because the dedup must
   * be decided before either replica's timer fires: the first registration
   * claims the name slot, a later replica's registration finds it held and
   * marks its entry not-claimed, so exactly one replica runs the handler
   * when the timers fire. The slot lives for the entry's whole life — the
   * delay itself plus the handler's worst-case runtime (`ttlMs`) — and is
   * released when the entry leaves the registry ({@linkcode #fire},
   * {@linkcode remove}), so a re-registration under the same name gets a
   * fresh slot. A lock failure is treated as not-claimed (skip the run),
   * never as a reason to drop the schedule.
   *
   * **Known limitation — the job is LOST if this replica leaves before it
   * fires.** Because the claim is decided here rather than at fire time, a
   * replica that finds the slot held sets `slotClaim = 'contended'` once and never
   * re-attempts. If the claiming replica then dies — a crash, or a graceful
   * {@linkcode disconnect}, which clears timers and releases the slot —
   * between this registration and the fire, the original due fire is lost on
   * every replica already registered and nothing reports it; a graceful
   * disconnect frees the slot, so a LATER registration of the name can claim it
   * and schedule a new fire. The exposure window is `delayMs`. `cron` and `every`
   * do not share it: they claim at fire time, so the next fire re-contends.
   */
  async #claimDelaySlot(entry: DelayRegistryEntry<unknown>): Promise<void> {
    const slotKey = this.#delaySlotKey(entry);
    try {
      const token = await this.#acquire(slotKey, this.#ttlMs + entry.delayMs, entry.name);
      if (token === null) {
        // Another replica registered this delay first; its fire runs the
        // handler. This replica keeps its armed timer (it must still leave
        // the registry cleanly) but skips the run.
        entry.slotClaim = 'contended';
        return;
      }
      entry.slotToken = token;
      entry.slotClaim = 'claimed';
    } catch (error) {
      // Lock backend unreachable — treat as not-claimed rather than risk a
      // duplicate run; the schedule is kept, the run is skipped.
      this.#reportAcquireFailure(`Job '${entry.name}': could not claim fire slot`, error);
      entry.slotClaim = 'failed';
    }
  }

  /**
   * Releases the fire slot a `delay` entry claimed at registration (F2).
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

  /** Gives a fire slot back within the acquire bound; a failure is logged and never thrown. */
  async #releaseSlot(name: string, slotKey: string, token: string): Promise<void> {
    try {
      if (this.#acquireTimeoutMs === 0) {
        await this.#lock.release(slotKey, token);
      } else {
        const timeoutMs = this.#acquireTimeoutMs;
        await withDeadline(() => this.#lock.release(slotKey, token), {
          timeoutMs,
          timing: this.#timing,
          onTimeout: () => new Error(`lock release did not settle within ${timeoutMs} ms`),
        });
      }
    } catch (error) {
      this.#logger?.error(`Job '${name}': could not release fire slot`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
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
   * A `null` token (another instance holds the lock) and a rejecting
   * `acquire`/`release` are all skip-this-fire conditions, never
   * cancel-the-schedule conditions, so this never throws to the caller.
   */
  async #runWithLock(
    entry: RegistryEntry<unknown>,
    lockKey: string,
    fireObs: FireObservation | null,
    signal: AbortSignal,
  ): Promise<RunOutcome | null> {
    const collector = this.#collector;
    let token: string | null;
    try {
      token = await this.#acquire(lockKey, this.#ttlMs, entry.name);
    } catch (error) {
      // Lock backend unreachable — skip this fire, keep the schedule.
      this.#reportAcquireFailure(`Job '${entry.name}': could not acquire lock`, error);
      collector?.fireSettled(fireObs, 'lock-failed', null, null);
      return null;
    }

    if (token === null) {
      // Another instance holds the handler mutex — a previous fire of this
      // same job is still running there. This is overlap protection, NOT
      // per-fire dedup; that is the slot lock's job (M70l C3).
      this.#logger?.debug(`Job '${entry.name}': lock held elsewhere, skipping this fire`);
      collector?.fireSettled(fireObs, 'contended', null, null);
      return null;
    }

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
    try {
      const jobId = this.#runtime.uuid();
      const runOptions =
        attempts === undefined
          ? { runtime: this.#runtime, logger: this.#logger, signal }
          : { runtime: this.#runtime, logger: this.#logger, attempts, signal };
      const outcome = await run(
        jobId,
        entry.name,
        entry.handler,
        entry.data,
        entry.retry,
        runOptions,
      );
      collector?.fireSettled(
        fireObs,
        'dispatched',
        // The collector counts null as failed too: false honestly means this
        // fire did not succeed, including cancellation before attempt 1.
        outcome === 'succeeded',
        collector?.elapsedSince(dispatchStart) ?? null,
      );
      return outcome;
    } catch (error) {
      // Handler exhausted retries — log but do not crash the scheduler loop.
      this.#logger?.error(`Job '${entry.name}' failed permanently`, {
        error: error instanceof Error ? error.message : String(error),
      });
      collector?.fireSettled(
        fireObs,
        'dispatched',
        false,
        collector?.elapsedSince(dispatchStart) ?? null,
      );
      return 'failed';
    } finally {
      try {
        await this.#lock.release(lockKey, token);
      } catch (error) {
        // The lock expires on its own TTL — a failed release must not kill the job.
        this.#logger?.error(`Job '${entry.name}': could not release lock`, {
          error: error instanceof Error ? error.message : String(error),
        });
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
          error: error instanceof Error ? error.message : String(error),
        });
      } catch {
        // The logger itself failed; nothing further can report it.
      }
    });
    this.#running.set(entry, settled);
    return settled;
  }

  async #fire(entry: RegistryEntry<unknown>, signal: AbortSignal): Promise<void> {
    // C4 FIX: Capture generation at fire START to detect if pause()+resume() fires during await
    const fireGen = entry.generation ?? 0;

    // M98k: observe the fire at its entry. The attachment check gates every
    // clock read — an unattached service reads no clock and derives no
    // label; an unapproved job resolves to `null` after one map lookup.
    const fireObs =
      this.#collector === undefined
        ? null
        : this.#collector.fireBegin(entry.name, entry.nextRunAtMs);

    // The fire-slot lock — per-fire dedup across replicas (X10-2), distinct
    // from the per-handler overlap mutex below. The keying differs by kind
    // because the two kinds of "same fire" are different:
    //
    // `cron`/`every`: keyed on the time this fire was INTENDED for
    // (`nextRunAtMs`, grid-aligned by §3.3), acquired HERE at fire time,
    // never released, and expired by the shared ttlMs. Two replicas whose
    // timers land anywhere in the same intended slot therefore agree that
    // exactly ONE of them runs: the second `acquire` returns null and the
    // fire is skipped locally while the local schedule still re-arms below.
    // Keying on the intended instant rather than `runtime.now()` makes the
    // slot immune to timer jitter — `#armTimer` uses
    // `Math.max(0, nextRunAtMs - now)`, so a late timer still computes the
    // slot it was armed for.
    //
    // `delay` (F2): keyed on the job NAME and claimed at REGISTRATION time
    // in `delay()` — see {@linkcode #claimDelaySlot}. The name is what
    // identifies "the same one-shot job" across replicas; `nextRunAtMs`
    // cannot be the key because it carries per-replica skew. The slot is
    // released when the entry leaves the registry, so re-registration gets
    // a fresh slot.
    let slotClaimed: boolean;
    let slot: { readonly key: string; readonly token: string } | undefined;
    if (entry.kind === 'delay') {
      slotClaimed = entry.slotClaim === 'claimed';
      if (entry.slotClaim === 'contended') {
        // Another replica registered this delay first and will run it.
        this.#logger?.debug(`Job '${entry.name}': fire slot claimed by another instance, skipping`);
        this.#collector?.fireSettled(fireObs, 'contended', null, null);
      } else if (entry.slotClaim === 'failed') {
        // The claim at registration could not reach the lock backend (logged
        // there). Count it as the every/cron arm counts the same failure.
        this.#collector?.fireSettled(fireObs, 'lock-failed', null, null);
      }
    } else {
      const slotKey = `scheduler:job:${entry.name}:${String(entry.nextRunAtMs)}`;
      slotClaimed = true;
      try {
        const slotToken = await this.#acquire(slotKey, this.#ttlMs, entry.name);
        if (slotToken === null) {
          // Another replica claimed this exact fire. Skip the run — but keep
          // the local re-arm logic below, or this replica would silently stop
          // scheduling after the first contended tick.
          this.#logger?.debug(
            `Job '${entry.name}': fire slot already claimed by another instance, skipping`,
          );
          slotClaimed = false;
          this.#collector?.fireSettled(fireObs, 'contended', null, null);
        } else {
          slot = { key: slotKey, token: slotToken };
        }
      } catch (error) {
        // Lock backend unreachable — treat as unclaimed-but-unprovable and skip
        // the run rather than risk a duplicate; the schedule still re-arms.
        this.#reportAcquireFailure(`Job '${entry.name}': could not claim fire slot`, error);
        slotClaimed = false;
        this.#collector?.fireSettled(fireObs, 'lock-failed', null, null);
      }
    }

    const lockKey = `scheduler:job:${entry.name}`;

    // Skipping a fire must never cancel the schedule: a contended lock is the
    // NORMAL multi-instance path, and a lock backend blip is transient. Every
    // lock failure below is contained here so the re-arm logic still runs.
    const outcome = slotClaimed ? await this.#runWithLock(entry, lockKey, fireObs, signal) : null;

    // Stopped or paused before the handler's first call: give the slot back, so that another
    // replica whose timer has yet to fire can run this one.
    if (slot !== undefined && outcome === 'not-started') {
      await this.#releaseSlot(entry.name, slot.key, slot.token);
    }

    // One-shot delay jobs are removed after firing, regardless of pause state.
    if (entry.kind === 'delay') {
      // Only an unfinished paused fire is resumable. Success and exhausted
      // retries are final even if pause aborted the fire while it was running.
      // Disconnect must release the slot regardless of the run's outcome.
      if (signal.aborted && this.#connected && outcome !== 'succeeded' && outcome !== 'failed') {
        return;
      }
      // F2: the entry is leaving the registry — release the slot it claimed
      // at registration so a later re-registration under the same name gets
      // a fresh slot. (No-op when this entry never held it.)
      await this.#releaseDelaySlot(entry);
      // C6 FIX: Guard against mid-fire remove() — if remove() was called while
      // the handler was in flight, the entry is already gone; skip removing again.
      if (this.#registry.has(entry.name) && this.#registry.get(entry.name) === entry) {
        // Resume may already have armed this entry again while its handler
        // settled. A final result must not leave that timer live.
        if (entry.timerHandle !== null) this.#runtime.clearTimeout(entry.timerHandle);
        this.#registry.remove(entry.name);
        this.#names.delete(entry.name);
      }
      return;
    }

    // Only a non-aborted recurring fire may re-arm.
    if (signal.aborted) return;

    // C3 FIX: Guard for disconnect() — if service disconnected while fire was in flight,
    // do not re-arm a new timer.
    if (!this.#connected) {
      return;
    }

    // C3 FIX: Guard for remove() — if entry was removed while fire was in flight,
    // do not re-arm.
    if (!this.#registry.has(entry.name)) {
      return;
    }

    // If the job was paused while this fire was in flight (across the lock /
    // handler awaits), do not re-arm — resume() arms a fresh timer instead.
    if (entry.paused) {
      return;
    }

    // C4 FIX: Re-check generation — if it changed, a resume() armed a new timer; skip.
    if (entry.generation !== fireGen) {
      // Generation changed due to pause()+resume() during this fire.
      // The resume() already armed a new timer, so skip re-arming here.
      // Reset generation to allow normal re-arming on the NEXT fire.
      entry.generation = fireGen;
      return;
    }

    if (entry.kind === 'cron') {
      entry.nextRunAtMs = cronNextInZone(entry.compiled, entry.clock, this.#runtime.now());
      this.#armTimer(entry);
    } else {
      entry.nextRunAtMs = this.#gridAlignedNextRun(this.#runtime.now(), entry.intervalMs);
      // F1: re-arm for the delay to the NEXT grid boundary, not a full
      // interval — the boundary is what `nextRunAtMs` already points at.
      this.#armTimer(entry);
    }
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
