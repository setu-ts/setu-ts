/**
 * Internal queue adapter interface.
 *
 * This is the transport seam that QueueService uses to delegate storage.
 * It is intentionally NOT barrel-exported.
 *
 * @module
 */

import type { JobStateRecord, RecurringSchedule } from '@setu-ts/common';
import { checkJobName } from '../options.ts';
import { cronNextMs } from '../scheduler/cron-calculator.ts';
import type { StoredJob, StoredRecurring } from '../interfaces/index.ts';

/**
 * How many jobs are in each of one name's states.
 *
 * @since 0.3.0
 */
export interface QueueDepths {
  /** Jobs available to be reserved now or later. */
  readonly ready: number;
  /** Jobs reserved and being processed. */
  readonly processing: number;
  /** Jobs that exhausted their attempts and were dead-lettered. */
  readonly dead: number;
}

/**
 * What the reserve call may apply on the adapter's side, passed by
 * `QueueService` when a processor registered a `ProcessOptions.limiter`.
 * Adapters that refuse a limiter never receive one (the service refuses at
 * `process()`); the Memory adapter ignores it because the service enforces
 * the window itself.
 *
 * @since 0.14.1
 */
export interface ReserveOptions {
  /** The name's start-rate limit, global across instances sharing the backend. */
  readonly limiter?: { readonly max: number; readonly durationMs: number };
}

/** A schedule read with its exact stored text and due score. @since 0.15.0 */
export interface IRecurringOccurrence {
  /** Id in the due set. @since 0.15.0 */
  readonly id: string;
  /** Exact text in the schedule hash, or null if missing. @since 0.15.0 */
  readonly raw: string | null;
  /** Due time in milliseconds. @since 0.15.0 */
  readonly nextRunAtMs: number;
  /** Digest of the stored bytes, from a store that compares by digest. @since 0.15.0 */
  readonly digest?: string;
}

/** The timestamp and schedules returned by one due check. @since 0.15.0 */
export interface IRecurringBatch {
  /** Store's current time in milliseconds. @since 0.15.0 */
  readonly nowMs: number;
  /** Schedules to consider on this tick. @since 0.15.0 */
  readonly due: readonly IRecurringOccurrence[];
  /** Why a lost schedule could not be stored again; the due rows are still good. @since 0.15.0 */
  readonly restoreError?: Error;
}

/** Decodes a schedule body without retaining errors from stored text. @since 0.15.0 */
export function readRecurring(id: string, raw: string | null): StoredRecurring | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const body = value as Partial<StoredRecurring>;
    if (body.id !== id || typeof body.cron !== 'string' || !Object.hasOwn(body, 'data')) {
      return null;
    }
    checkJobName(body.id);
    checkJobName(body.name);
    return { id: body.id, name: body.name, cron: body.cron, data: body.data };
  } catch {
    return null;
  }
}

/** Computes a schedule time strictly after the supplied store time. @since 0.15.0 */
export function nextRecurringTime(cron: string, fromMs: number): number {
  const next = cronNextMs(cron, fromMs);
  if (!isScheduleTime(next) || next <= fromMs) {
    throw new RangeError('queue-plugin: recurring schedule has no next run time');
  }
  return next;
}

/** Whether a score can be read as a schedule date. @since 0.15.0 */
export function isScheduleTime(ms: number): boolean {
  return Number.isSafeInteger(ms) && Math.abs(ms) <= 8_640_000_000_000_000;
}

/** Whether a schedule can run at a stored time. @since 0.15.0 */
export function isTimeOf(cron: string, ms: number): boolean {
  if (!isScheduleTime(ms)) return false;
  try {
    return nextRecurringTime(cron, ms - 1) === ms;
  } catch {
    return false;
  }
}

/** Returns public schedule metadata without the stored payload. @since 0.15.0 */
export function listRecurringRows(rows: readonly IRecurringOccurrence[]): RecurringSchedule[] {
  return rows
    .flatMap(({ id, raw, nextRunAtMs }) => {
      const body = readRecurring(id, raw);
      if (body === null || !isScheduleTime(nextRunAtMs)) return [];
      return [{ id, name: body.name, cron: body.cron, nextRunAt: new Date(nextRunAtMs) }];
    })
    .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

/**
 * Internal queue adapter interface.
 *
 * Provides the minimal storage primitives for a delayed-job queue.
 * Mirrors the MessageBrokerAdapter pattern from messaging-plugin.
 *
 * @since 0.1.0
 */
export interface QueueAdapter {
  /**
   * Proves this consumed name is safe before polling. Not barrel-exported.
   * @param name - Consumed name
   * @returns Resolves after preparation
   * @throws {Error} If consumption must be refused
   * @since 0.14.0
   */
  prepareConsumer?(name: string): Promise<void>;
  /**
   * Optional renewed delivery lease. Absent when the backend cannot renew.
   * `extend` returns false when the claim no longer belongs to this delivery.
   */
  readonly claimRenewal?: {
    readonly intervalMs: number;
    extend(name: string, id: string, claimToken: string): Promise<boolean>;
  };

  /**
   * Why this backend cannot use a job name, or `null` when it can. Optional:
   * an adapter with no naming limit omits it. `QueueService` calls it when a
   * processor or recurring job is registered, so a name the backend will
   * always refuse fails there instead of on every poll (M106 audit R4-1).
   *
   * @param name - The job name
   * @returns The refusal text, or `null`
   */
  jobNameProblem?(name: string): string | null;

  /**
   * Whether the adapter can hold a shared rate window for
   * `ProcessOptions.limiter`. Optional: absent means supported (Memory
   * enforces it in process, Redis in its reserve script). `false` — RabbitMQ
   * and SQS — makes `QueueService.process` refuse the option with a
   * `QueueRateLimitUnsupportedError`.
   *
   * @since 0.14.0
   */
  readonly supportsRateLimit?: boolean;

  /**
   * Writes one progress value into the job's stored record. Optional: an
   * adapter that keeps no job records omits it, and `IJob.updateProgress`
   * then only validates the value and reaches the `onProgress` handler.
   * Returns without writing when the claim token no longer owns the job, so
   * a superseded or timed-out attempt cannot write (plan M149 F1).
   *
   * @param name - Job name
   * @param id - Job id
   * @param claimToken - The delivery token `runJob` settles with
   * @param progressJson - The validated progress value, JSON-encoded
   * @returns Resolves once the write was attempted
   * @since 0.14.0
   */
  updateJobProgress?(
    name: string,
    id: string,
    claimToken: string,
    progressJson: string,
  ): Promise<void>;

  /**
   * Reads one job's stored record. Optional: an adapter that keeps no job
   * records (RabbitMQ, SQS) omits it, and `QueueService.getJob` then rejects
   * with a `JobStateUnavailableError` naming the adapter.
   *
   * @param name - Job name
   * @param id - Job id
   * @returns The record, or `null` when no record exists
   * @since 0.14.0
   */
  getJobRecord?(name: string, id: string): Promise<JobStateRecord | null>;

  /**
   * Cancels every reserve call that is waiting on the backend, and makes later
   * reserve calls answer no jobs until the next `connect()`. Optional: only a
   * backend whose `reserve` blocks — SQS's long poll — needs it. `QueueService`
   * calls it when its drain starts, so an idle long poll does not hold the
   * drain to its bound. The backend may still have handed over a job; that job
   * comes back as a redelivery. A cancelled reserve rejects; the service does
   * not report that rejection. Not barrel-exported.
   *
   * @since 0.14.0
   */
  abortReserves?(): void;

  /**
   * Connects the adapter to its backend.
   *
   * @returns Resolves when connected
   * @since 0.1.0
   */
  connect(): Promise<void>;

  /**
   * Disconnects the adapter.
   *
   * @returns Resolves when disconnected
   * @since 0.1.0
   */
  disconnect(): Promise<void>;

  /**
   * Checks if the adapter is ready/connected.
   *
   * @returns `true` if connected
   * @since 0.1.0
   */
  isReady(): boolean;

  /**
   * M70c: reports whether the adapter's backend is reachable right now, for
   * the service's health indicator.
   *
   * Optional: an adapter with no meaningful liveness check omits it, and the
   * indicator then reports only the lifecycle state (`isReady`). This answers a
   * fact (reachability), not a policy: the indicator owns the `up`/`down`
   * mapping.
   *
   * @param probeTimeoutMs - Outer health bound; adapters can budget their own requests below it
   * @returns `true` when the backend is reachable
   * @since 0.1.0
   */
  isHealthy?(probeTimeoutMs?: number): Promise<boolean>;

  /**
   * M70k (X8-4): reports how many jobs are sitting in each of this name's three
   * states, for the service's health indicator.
   *
   * Optional, and its ABSENCE is reported rather than substituted with zeros:
   * "this adapter cannot tell you" and "there is nothing there" are different
   * answers, and an operator acting on a dead-letter alert needs to know which
   * one they have. Implemented where the count is one cheap call (memory,
   * redis `zcard`) and omitted where it needs a management API or
   * `GetQueueAttributes` — that cost belongs to whoever needs it.
   *
   * This is the durable view the counters cannot give: `queue_jobs_total` is
   * per-process and resets on restart, so a restarted replica would report zero
   * dead letters while the backend still held them.
   *
   * @param name - Job name
   * @returns The depth of each state
   * @since 0.3.0
   */
  depths?(name: string): Promise<QueueDepths>;

  /**
   * Enqueues a job.
   *
   * @param job - The job to enqueue
   * @param waitMs - How long from now the job waits, in whole milliseconds, 0
   *   for none. Left out — the exported store classes can be called directly —
   *   the store goes by `availableAtMs`. Adapters whose backend
   *   keeps its own clock may use the wait instead of the caller's time.
   * @returns Resolves when enqueued
   * @throws {Error} If the adapter is not connected
   * @since 0.1.0
   */
  enqueue<T>(job: StoredJob<T>, waitMs?: number): Promise<void>;

  /**
   * Reserves up to `limit` due jobs. Redis scripts use server time; adapters
   * without a server clock compare availableAtMs to nowMs.
   *
   * CLAIMS jobs: moves them from ready set to processing set.
   * A reserved job is not returned by subsequent reserve calls.
   *
   * @param name - Job name
   * @param limit - Maximum jobs to reserve
   * @param nowMs - Caller timestamp in ms, used when there is no server clock
   * @param options - The name's limiter, when one is registered; the Redis
   *   adapter enforces it in the reserve script
   * @returns The reserved jobs
   * @throws {Error} If the adapter is not connected
   * @since 0.1.0
   */
  reserve<T>(
    name: string,
    limit: number,
    nowMs: number,
    options?: ReserveOptions,
  ): Promise<readonly StoredJob<T>[]>;

  /**
   * Acknowledges a job as successfully processed.
   *
   * @param name - Job name
   * @param id - Job ID (stable public identity)
   * @param claimToken - Opaque claim token returned from reserve (prevents stale settlement)
   * @param resultJson - The processor's resolved value, JSON-encoded, when it
   *   round-trips within the queue's result bound and records are kept
   * @param failureName - The name stored under `failure` when the resolved
   *   value was NOT kept (`JobResultNotSerializableError`)
   * @returns Resolves when acknowledged
   * @throws {Error} If the adapter is not connected
   * @since 0.1.0
   */
  ack(
    name: string,
    id: string,
    claimToken: string,
    resultJson?: string,
    failureName?: string,
  ): Promise<void>;

  /**
   * Requeues a job with a new available timestamp.
   *
   * @param name - Job name
   * @param id - Job ID (stable public identity)
   * @param availableAtMs - When the job becomes available again
   * @param attempts - Updated attempt count
   * @param claimToken - Opaque claim token returned from reserve (prevents stale settlement)
   * @param waitMs - How long from now the job waits, in whole milliseconds, 0
   *   for none. Left out — the exported store classes can be called directly —
   *   the store goes by `availableAtMs`. Adapters whose backend
   *   keeps its own clock may use the wait instead of the caller's time.
   * @param unstarted - Whether the job is given back before its processor
   *   ran, so that a shared start-rate window does not count it
   * @returns Resolves when requeued
   * @throws {Error} If the adapter is not connected
   * @since 0.1.0
   */
  requeue(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    claimToken: string,
    waitMs?: number,
    unstarted?: boolean,
  ): Promise<void>;

  /**
   * Moves a job to the dead letter queue.
   *
   * @param name - Job name
   * @param id - Job ID (stable public identity)
   * @param nowMs - Current timestamp in ms (for dead-letter timestamp)
   * @param claimToken - Opaque claim token returned from reserve (prevents stale settlement)
   * @param reason - Final processor failure or dead-worker abandonment
   * @param failureName - The thrown value's `name`, written into the job's
   *   stored record when records are kept
   * @returns Resolves after retention, or discarded after an explicit opt-out delete
   * @throws {Error} If the adapter is not connected
   * @since 0.1.0
   */
  deadLetter(
    name: string,
    id: string,
    nowMs: number,
    claimToken: string,
    reason?: 'attempts-exhausted' | 'abandoned',
    failureName?: string,
  ): Promise<void | 'discarded'>;

  /** Whether this adapter supports recurring schedules. @since 0.15.0 */
  readonly supportsRecurring?: boolean;

  /** Writes a schedule, preserving its due time for an unchanged cron. @since 0.15.0 */
  storeRecurring?(
    id: string,
    cron: string,
    raw: string,
    nowMs: number,
    epoch: string,
  ): Promise<void>;

  /** Deletes one schedule by id. @since 0.15.0 */
  removeRecurring?(id: string): Promise<boolean>;

  /** Lists the active schedules. @since 0.15.0 */
  listRecurring?(): Promise<readonly RecurringSchedule[]>;

  /** Reads due schedules and checks the store's remembered registrations. @since 0.15.0 */
  fetchRecurringDue?(
    nowMs: number,
    newEpoch: () => string,
    active: () => boolean,
  ): Promise<IRecurringBatch>;

  /**
   * Adds a job and advances its schedule if the observed text and score still
   * match. A null job removes the due entry and keeps the stored text.
   * @since 0.15.0
   */
  fireRecurring?(
    occurrence: IRecurringOccurrence,
    next: { readonly job: StoredJob; readonly nextRunAtMs: number } | null,
    active: () => boolean,
  ): Promise<boolean>;
}
