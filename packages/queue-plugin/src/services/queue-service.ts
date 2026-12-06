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
  describeError,
  toBackendFault,
  type HealthCheckResult,
  type HealthIndicatorFn,
  type IJob,
  type IQueue,
  type JobProcessor,
  type ProcessOptions,
  type RecurringOptions,
} from '@setu-ts/common';
import type { IRuntimeServices, QueueDepthScope, TimerHandle } from '@setu-ts/common';
import type { QueueAdapter, QueueDepths } from '../adapters/queue-adapter.ts';
import type { QueuePluginOptions, StoredJob, StoredRecurring } from '../interfaces/index.ts';
import { notifyFailed, runJob, toJob } from '../processors/job-processor.ts';
import { SqsDeadLetterTargetMissingError } from '../errors.ts';
import { toReportableError } from './reportable-error.ts';
import type { JobOutcome } from '../processors/job-processor.ts';
import type { QueueCollector } from '../metrics/queue-collector.ts';
import { cronNextMs } from '../scheduler/cron-calculator.ts';
import type {
  QueueAttemptHandle,
  QueueAttemptObserver,
  QueueDepthReader,
} from '../diagnostics/queue-observation-collector.ts';

/** Reachability outcome cache lifetime for the health probe (M90b), in ms. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout (M90b), in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Validates shared queue health and retry options at either construction entry.
 * @param options - Queue configuration subset
 * @returns Resolved health cache and timeout
 * @throws {RangeError} For invalid cache, timeout or retry delay
 * @since 0.14.0
 * @internal
 */
export function resolveQueueServiceOptions(options?: {
  health?: QueuePluginOptions['health'];
  retryDelayMs?: QueuePluginOptions['retryDelayMs'];
}): { probeCacheMs: number; probeTimeoutMs: number } {
  const probeCacheMs = options?.health?.probeCacheMs ?? PROBE_TTL_MS;
  const probeTimeoutMs = options?.health?.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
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
 * @since 0.14.0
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
  /**
   * The application's `ProcessOptions.onFailed`, kept per name because it is
   * registered per processor.
   */
  onFailed?: (job: IJob<T>, error: unknown) => void | Promise<void>;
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
   */
  readonly #running = new Set<Promise<void>>();
  /**
   * One promise per in-flight `#processRecurring()` call from the recurring
   * interval, maintained like `#reserveTasks`. The drain waits for these too.
   */
  readonly #recurringTicks = new Set<Promise<void>>();
  /** Set once the intake stops (the drain or the disconnect); nothing enqueues after. */
  #intakeStopped = false;
  /** The in-flight drain, memoised so concurrent and later calls share one. */
  #draining: Promise<void> | null = null;
  /** The longest a drain waits for in-flight work; the service's own default is 0. */
  readonly #drainTimeoutMs: number;
  /**
   * Per-loop failure state (M131a X88-9): the set of loop names currently in a
   * failure run, so a loop reports once per state change rather than per poll.
   */
  #loopFailing = new Map<string, number>();
  readonly #reserveTasks = new Set<Promise<void>>();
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
  ): void {
    const logger = this.#logger;
    const failures = this.#loopFailing.get(name);
    // The state clears first, whether or not the logger can say so: otherwise
    // a logger without `info` would never hear the loop's next failure.
    if (logger === undefined || !this.#loopFailing.delete(name) || logger.info === undefined) {
      return;
    }
    try {
      logger.info(message, { failures, ...meta });
    } catch {
      // A broken logger must not take the loop down.
    }
  }

  async connect(): Promise<void> {
    if (this.#connected) {
      return;
    }
    await this.#adapter.connect();
    this.#connected = true;
    // Intake restarts: the stopping flag and the memoised drain reset so the
    // next stop drains again, and the loops restart below.
    this.#intakeStopped = false;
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
    this.#generation++;
    this.#connected = false;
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

    try {
      await this.#adapter.disconnect();
    } finally {
      await Promise.allSettled(this.#reserveTasks);
      await Promise.allSettled(this.#preparations.values());
      this.#preparations.clear();
      this.#preparationRefused.clear();
      this.#preparationReported.clear();
      this.#preparationRetry.clear();
    }
  }

  /**
   * Stops intake and waits for in-flight work to settle, up to the bound.
   *
   * Stops the worker and recurring loops (in-flight recurring ticks are waited
   * for below, and enqueue nothing once the intake is stopped), then waits for
   * the in-flight reserve tasks, the in-flight recurring ticks and every
   * dispatched processor — together, up to `drainTimeoutMs`.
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
    // poll would hold the drain to its bound and could take a job after intake
    // stopped (M143v review, D17). A throwing adapter costs only the abort.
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
    this.#draining = this.#drainInternal();
    return this.#draining;
  }

  async #drainInternal(): Promise<void> {
    // `0` does not wait — it stops intake but arms no timer.
    if (this.#drainTimeoutMs === 0) {
      return;
    }
    const { promise: expiredPromise, resolve: resolveExpired } = Promise.withResolvers<void>();
    const deadline = this.#runtime.setTimeout(resolveExpired, this.#drainTimeoutMs);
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
    }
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
    const id = this.#runtime.uuid();
    const maxAttempts = options?.maxAttempts ?? this.#defaultMaxAttempts;
    const now = this.#runtime.now();
    const availableAtMs = options?.delayMs !== undefined ? now + options.delayMs : now;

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
      ...(options?.headers === undefined ? {} : { headers: options.headers }),
    };

    try {
      await this.#adapter.enqueue(job);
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
    this.#refuseUnusableName(name);
    const concurrency = options?.concurrency ?? 1;

    this.#processors.set(name, {
      processor: processor as JobProcessor<unknown>,
      concurrency,
      inFlight: 0,
      reserveInProgress: false,
      // Omitted rather than assigned `undefined` (`exactOptionalPropertyTypes`).
      ...(options?.onFailed === undefined ? {} : { onFailed: options.onFailed }),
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
      error instanceof SqsDeadLetterTargetMissingError &&
      (error.reason === 'attributes-unavailable' || error.reason === 'target-unresolvable')
    );
  }

  /** Refuses definite failures; transient failures back off without polling SQS. */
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
    const reason = error instanceof SqsDeadLetterTargetMissingError ? error.reason : 'other';
    const key = reason + ':' + name;
    if (!this.#preparationReported.has(key)) {
      this.#preparationReported.add(key);
      this.#report('queue consumer preparation failed', error, { name });
    }
  }

  async addRecurring<T>(name: string, data: T, options: RecurringOptions): Promise<void> {
    this.#refuseUnusableName(name);
    const id = this.#runtime.uuid();
    const now = this.#runtime.now();

    // Validate cron by computing next fire time
    const nextRunAtMs = cronNextMs(options.cron, now);

    const rec: StoredRecurring = {
      id,
      name,
      data,
      cron: options.cron,
      nextRunAtMs,
    };

    await this.#adapter.storeRecurring(rec);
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
    this.#recurringHandle = this.#runtime.setInterval(() => {
      // A tick settling after `disconnect()` reports nothing: its outcome
      // belongs to the connection that started it.
      const generation = this.#generation;
      const tick = this.#processRecurring(generation)
        .then(() => {
          if (generation === this.#generation) this.#loopRecovered('recurring');
        })
        .catch((error: unknown) => {
          // M131a X88-9: one warn when the failure starts, nothing per poll.
          if (generation === this.#generation) this.#loopFailed('recurring', error);
        });
      this.#recurringTicks.add(tick);
      void tick.finally(() => this.#recurringTicks.delete(tick));
    }, this.#pollIntervalMs);
  }

  // eslint-disable-next-line require-await -- A malformed iterator must reject through the poll backstop.
  async #poll(): Promise<void> {
    const generation = this.#generation;

    for (const [name, reg] of this.#processors.entries()) {
      // Definite refusals stay stopped; transient preparation waits for its backoff.
      if (this.#preparationRefused.has(name)) continue;
      const retry = this.#preparationRetry.get(name);
      if (retry !== undefined && retry.nextAttemptAt > this.#runtime.hrtime()) continue;
      // Skip if reserve is already in progress for this name
      if (reg.reserveInProgress) {
        continue;
      }

      // Skip if at concurrency limit
      if (reg.inFlight >= reg.concurrency) {
        continue;
      }

      // Compute how many jobs we can reserve
      const limit = reg.concurrency - reg.inFlight;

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
          }
          let jobs: readonly StoredJob<unknown>[];
          try {
            jobs = await this.#adapter.reserve<unknown>(name, limit, this.#runtime.now());
          } catch (error) {
            // One name's failure must not stop the names after it this tick
            // (M106 audit R4-1); it is reported and retried on the next tick.
            // A reserve the drain cancelled is not a failure.
            if (this.#connected && generation === this.#generation && !this.#intakeStopped)
              this.#loopFailed(`reserve:${name}`, error, { name }, 'queue reserve failed');
            return;
          }

          if (!this.#connected || generation !== this.#generation) return;
          // After the drain starts a reserve answers no jobs, which says
          // nothing about the backend: no recovery is reported then.
          if (!this.#intakeStopped) {
            this.#loopRecovered(`reserve:${name}`, 'queue reserve recovered', { name });
          }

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
          reg.reserveInProgress = false;
        }
      })().catch((error: unknown) => {
        if (this.#connected && generation === this.#generation)
          this.#loopFailed(`reserve:${name}`, error, { name }, 'queue reserve failed');
      });
      this.#reserveTasks.add(task);
      void task.finally(() => this.#reserveTasks.delete(task));
    }
    this.#loopRecovered('poll');
  }

  #dispatchJob<T>(storedJob: StoredJob<T>, reg: ProcessorRegistration<T>): void {
    // M98f: the attempt is observed from dispatch. The observer receives the
    // name (allowlist lookup), the raw id (alias lookup) and the attempt —
    // nothing else — and a throwing observer only costs the observation.
    const observed = this.#beginObservation(storedJob);
    const processor = async () => {
      let renewalTimer: TimerHandle | undefined;
      try {
        // Renewal starts before either path: an over-budget job's onFailed runs
        // under the claim too, or a callback slower than the lease is reclaimed
        // and handed to onFailed again on every period (M113c audit M1).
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
            if (pending) return;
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
          // attempt sends, BEFORE the dead-letter (the runJob order).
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
        // Decrement in-flight when the job settles
        reg.inFlight--;
        // M98f: a runner that rejected before reporting a settlement must not
        // hold its observation slot for the life of the process. A no-op when
        // the settlement was reported.
        observed?.abandon();
      }
    };

    // Fire and forget. runJob handles a failing processor, but a failing adapter
    // call (ack / requeue / deadLetter) still rejects, and this promise is not
    // awaited: without a catch that rejection escapes and terminates the process.
    // The catch must NOT decrement inFlight — the finally above already did.
    // The promise is tracked so the drain can await the job's settlement.
    const task = processor().catch((error: unknown) => {
      this.#report('queue job settlement failed', error, {
        job: storedJob.id,
        name: storedJob.name,
      });
    });
    this.#running.add(task);
    void task.finally(() => this.#running.delete(task));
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
    const now = this.#runtime.now();

    const due = await this.#adapter.fetchRecurringDue(now);

    for (const rec of due) {
      // Intake is stopped by the drain: nothing is enqueued once the flag is
      // set, and the entry stays due for the next intake.
      if (this.#intakeStopped) {
        return;
      }
      // Enqueue a concrete job. A failure is reported and leaves this entry
      // due, so it is retried next tick, without stopping the entries after
      // it (M106 audit R4-1).
      try {
        await this.#adapter.enqueue({
          id: this.#runtime.uuid(),
          name: rec.name,
          data: rec.data,
          attempts: 0,
          maxAttempts: this.#defaultMaxAttempts,
          availableAtMs: now,
        });
      } catch (error) {
        if (generation === this.#generation) {
          this.#loopFailed(
            `recurring-enqueue:${rec.id}`,
            error,
            { name: rec.name },
            'queue recurring enqueue failed',
          );
        }
        continue;
      }
      if (generation === this.#generation) {
        this.#loopRecovered(`recurring-enqueue:${rec.id}`, 'queue recurring enqueue recovered', {
          name: rec.name,
        });
      }

      // Advance the recurring schedule
      try {
        const nextRunAtMs = cronNextMs(rec.cron, now);
        await this.#adapter.advanceRecurring(rec.id, nextRunAtMs);
      } catch {
        // Skip invalid cron expressions (should not happen if stored correctly)
      }
    }
  }
}
