/**
 * In-memory queue adapter implementation.
 *
 * Uses in-process Maps and arrays for testing and local development.
 *
 * @module
 */

import type { JobProgress, JobStateRecord, RecurringSchedule } from '@setu-ts/common';
import { JobRecords, ReadyJobs } from './memory-job-store.ts';
import type {
  IRecurringBatch,
  IRecurringOccurrence,
  QueueAdapter,
  QueueDepths,
  ReserveOptions,
} from './queue-adapter.ts';
import { listRecurringRows, nextRecurringTime, readRecurring } from './queue-adapter.ts';
import type { MemoryQueueOptions, StoredJob } from '../interfaces/index.ts';
import { checks } from '../options.ts';
import { type QueueResultsOptions, resolveAdapterResults } from '../state/job-record.ts';

/**
 * In-memory queue adapter implementation.
 *
 * Provides a simple, synchronous-in-practice implementation using
 * in-process data structures. All methods are wrapped in Promises
 * to match the async adapter interface.
 *
 * Job ids must be unique within a name. Two running jobs with one id share one
 * entry, so when both are retried only one comes back. `QueuePlugin` gives every
 * job a new UUID; code that calls this class directly has to do the same.
 *
 * Job records (plan M149 D2) are kept when a clock is supplied, bounded by
 * the `results` option: at most `maxRecords` finished records per name,
 * oldest finished first out, and a finished record past its retention is
 * dropped on the next read or finish.
 *
 * A job's payload is stored as JSON text, the same representation RedisQueue
 * writes, and every delivery parses a fresh copy. A producer that mutates the
 * object after `enqueue`, or a handler that mutates it before a retry, never
 * changes what the next attempt receives. A payload JSON cannot write rejects
 * `enqueue` with the same error RedisQueue gives, and nothing is stored.
 *
 * @since 0.1.0
 */
export class MemoryQueue implements QueueAdapter {
  #connected = false;
  // Per-name: waiting jobs
  #ready: Map<string, ReadyJobs>;
  // Per-name: processing jobs (reserved but not acked/dead-lettered)
  #processing: Map<string, Map<string, StoredJob>>;
  // Per-name: dead-lettered jobs
  #dead: Map<string, StoredJob[]>;
  // Recurring jobs
  readonly #recurringJobs = new Map<string, IRecurringOccurrence>();
  // Per-name: stored job records
  readonly #records = new Map<string, JobRecords>();
  readonly #now: (() => number) | undefined;
  readonly #results: Required<QueueResultsOptions> | false;

  /**
   * @param options - Record clock and bounds; without a clock, no records
   *   are kept (timestamps and retention both need one)
   * @since 0.14.0
   */
  constructor(options?: MemoryQueueOptions) {
    checks.object('options', options);
    this.#ready = new Map();
    this.#processing = new Map();
    this.#dead = new Map();
    this.#now = checks.func('now', options?.now);
    this.#results = resolveAdapterResults(options?.results);
  }

  // eslint-disable-next-line require-await
  async connect(): Promise<void> {
    this.#ready = new Map();
    this.#processing = new Map();
    this.#dead = new Map();
    this.#recurringJobs.clear();
    this.#records.clear();
    this.#connected = true;
  }

  // eslint-disable-next-line require-await
  async disconnect(): Promise<void> {
    this.#ready = new Map();
    this.#processing = new Map();
    this.#dead = new Map();
    this.#recurringJobs.clear();
    this.#records.clear();
    this.#connected = false;
  }

  isReady(): boolean {
    return this.#connected;
  }

  /**
   * M70c: an in-memory queue has no backend to be unreachable, so it is always
   * reachable (M47).
   *
   * @returns `true`
   * @since 0.1.0
   */
  isHealthy(): Promise<boolean> {
    return Promise.resolve(true);
  }

  /**
   * M70k (X8-4): counts this name's three states. Free for an in-process store,
   * so there is no reason to omit it.
   *
   * @param name - Job name
   * @returns The depth of each state
   * @since 0.3.0
   */
  depths(name: string): Promise<QueueDepths> {
    return Promise.resolve({
      ready: this.#ready.get(name)?.size ?? 0,
      processing: this.#processing.get(name)?.size ?? 0,
      dead: this.#dead.get(name)?.length ?? 0,
    });
  }

  // eslint-disable-next-line require-await
  async enqueue<T>(job: StoredJob<T>, waitMs?: number): Promise<void> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    this.#enqueue(job, waitMs);
  }

  #enqueue(job: StoredJob, waitMs?: number): void {
    // Stored as JSON text, exactly as RedisQueue writes it, so a payload JSON
    // cannot write rejects here with that same error before anything is kept.
    const stored = this.#asText(this.#waitingUntil(job, waitMs));
    this.#getOrCreateReady(job.name).add(stored);
    this.#recordsOf(job.name)?.added(stored);
  }

  // eslint-disable-next-line require-await
  async reserve<T>(
    name: string,
    limit: number,
    nowMs: number,
    _options?: ReserveOptions,
  ): Promise<readonly StoredJob<T>[]> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    // Priority first, then availability (plan M149 D4). The service enforces a
    // registered limiter before calling, so the limiter option needs nothing here.
    const due = this.#getOrCreateReady(name).take(limit, nowMs);
    const processing = this.#getOrCreateProcessing(name);
    const delivered: StoredJob<T>[] = [];
    for (const job of due) {
      // Processing keeps the text; each delivery parses its own fresh object,
      // so a handler's mutation never reaches the next attempt.
      processing.set(job.id, { ...job });
      delivered.push(this.#parseJob<T>(job));
      const record = this.#records.get(name)?.get(job.id);
      if (record === undefined) continue;
      record.state = 'active';
      // The record counts the attempts that have STARTED: the attempt this
      // delivery begins is the stored attempt count, at least the first.
      record.attempts = Math.max(record.attempts, job.attempts, 1);
    }
    return delivered;
  }

  // eslint-disable-next-line require-await
  async ack(
    name: string,
    id: string,
    _claimToken?: string,
    resultJson?: string,
    failureName?: string,
  ): Promise<void> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    const processing = this.#getOrCreateProcessing(name);
    processing.delete(id);
    this.#recordsOf(name)?.finished(id, 'completed', resultJson, failureName);
  }

  // eslint-disable-next-line require-await
  async requeue(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    _claimToken?: string,
    waitMs?: number,
  ): Promise<void> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    const processing = this.#getOrCreateProcessing(name);
    const job = processing.get(id);

    if (!job) {
      return;
    }

    processing.delete(id);
    const record = this.#records.get(name)?.get(id);
    const updated: StoredJob = { ...this.#parseJob(job), availableAtMs, attempts };
    const waiting = this.#waitingUntil(updated, waitMs);
    if (record !== undefined) {
      record.state = 'delayed';
      // `attempts` is the number of the attempt that comes next, so one less
      // have counted: 0 for a job that was put back before its first run.
      record.attempts = Math.max(0, attempts - 1);
      record.availableAtMs = waiting.availableAtMs;
    }

    // Re-serialize with the new attempt count and availability, as RedisQueue
    // does, so the stored text never goes stale; the payload text is unchanged.
    this.#getOrCreateReady(name).add(this.#asText(waiting));
  }

  // eslint-disable-next-line require-await
  async deadLetter(
    name: string,
    id: string,
    _nowMs: number,
    _claimToken?: string,
    _reason?: 'attempts-exhausted' | 'abandoned',
    failureName?: string,
  ): Promise<void> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    const processing = this.#getOrCreateProcessing(name);
    const job = processing.get(id);

    if (!job) {
      return;
    }

    processing.delete(id);
    this.#recordsOf(name)?.finished(id, 'failed', undefined, failureName ?? 'Error');

    const dead = this.#getOrCreateDead(name);
    dead.push({ ...job });
  }

  /**
   * Writes one validated progress value into the job's stored record.
   * Resolves without writing when no records are kept, when the id holds no
   * record, or when the record is finished (a timed-out attempt must not
   * write — plan M149 F1).
   *
   * @param name - Job name
   * @param id - Job id
   * @param _claimToken - Unused: the memory adapter has no superseding
   *   delivery to fence against, and the record write is ordered by the
   *   attempt itself
   * @param progressJson - The validated progress value, JSON-encoded
   * @since 0.14.0
   */
  // eslint-disable-next-line require-await
  async updateJobProgress(
    name: string,
    id: string,
    _claimToken: string,
    progressJson: string,
  ): Promise<void> {
    const record = this.#records.get(name)?.get(id);
    if (record === undefined || record.finishedAtMs !== undefined) return;
    record.progressJson = progressJson;
  }

  /**
   * Reads one job's stored record, dropping it first when its retention has
   * elapsed (a completed record past `retainCompletedMs`, a failed one past
   * `retainFailedMs`).
   *
   * @param name - Job name
   * @param id - Job id
   * @returns The record, or `null` when none is kept
   * @since 0.14.0
   */
  // eslint-disable-next-line require-await
  async getJobRecord(name: string, id: string): Promise<JobStateRecord | null> {
    const record = this.#records.get(name)?.get(id);
    if (record === undefined) return null;
    // A record written as `delayed` reads `waiting` once its time has come,
    // without anybody taking it.
    const nowMs = this.#now?.();
    const state =
      record.state === 'delayed' && nowMs !== undefined && record.availableAtMs <= nowMs
        ? 'waiting'
        : record.state;
    return {
      id: record.id,
      name: record.name,
      state,
      attempts: record.attempts,
      ...(record.progressJson === undefined
        ? {}
        : { progress: JSON.parse(record.progressJson) as JobProgress }),
      ...(record.resultJson === undefined ? {} : { result: JSON.parse(record.resultJson) }),
      ...(record.failureName === undefined ? {} : { failure: { name: record.failureName } }),
      enqueuedAt: new Date(record.enqueuedAtMs),
      ...(record.finishedAtMs === undefined ? {} : { finishedAt: new Date(record.finishedAtMs) }),
    };
  }

  /** Writes a schedule using the queue service's wall clock. @since 0.15.0 */
  // eslint-disable-next-line require-await -- The memory store completes synchronously.
  async storeRecurring(id: string, cron: string, raw: string, nowMs: number): Promise<void> {
    this.#requireRecurringConnection();
    const previous = this.#recurringJobs.get(id);
    const nextRunAtMs =
      previous !== undefined &&
      Number.isFinite(previous.nextRunAtMs) &&
      readRecurring(id, previous.raw)?.cron === cron
        ? previous.nextRunAtMs
        : nextRecurringTime(cron, nowMs);
    this.#recurringJobs.set(id, { id, raw, nextRunAtMs });
  }

  /** Removes one schedule. @since 0.15.0 */
  // eslint-disable-next-line require-await -- The memory store completes synchronously.
  async removeRecurring(id: string): Promise<boolean> {
    this.#requireRecurringConnection();
    return this.#recurringJobs.delete(id);
  }

  /** Lists active schedules. @since 0.15.0 */
  // eslint-disable-next-line require-await -- The memory store completes synchronously.
  async listRecurring(): Promise<readonly RecurringSchedule[]> {
    this.#requireRecurringConnection();
    return listRecurringRows([...this.#recurringJobs.values()]);
  }

  /** Reads the schedules that are due on the supplied clock. @since 0.15.0 */
  // eslint-disable-next-line require-await -- The memory store completes synchronously.
  async fetchRecurringDue(nowMs: number): Promise<IRecurringBatch> {
    this.#requireRecurringConnection();
    const due = [...this.#recurringJobs.values()]
      .filter((row) => row.nextRunAtMs <= nowMs)
      .sort((a, b) => a.nextRunAtMs - b.nextRunAtMs);
    return { nowMs, due };
  }

  /** Adds the job and advances the schedule if it still matches. @since 0.15.0 */
  // eslint-disable-next-line require-await -- The job and score change in one synchronous turn.
  async fireRecurring(
    occurrence: IRecurringOccurrence,
    next: { readonly job: StoredJob; readonly nextRunAtMs: number } | null,
    active: () => boolean,
  ): Promise<boolean> {
    this.#requireRecurringConnection();
    const { id } = occurrence;
    if (!active() || this.#recurringJobs.get(id) !== occurrence) return false;
    if (next === null) {
      this.#recurringJobs.set(id, { ...occurrence, nextRunAtMs: NaN });
      return true;
    }
    this.#enqueue(next.job, 0);
    this.#recurringJobs.set(id, { ...occurrence, nextRunAtMs: next.nextRunAtMs });
    return true;
  }

  #requireRecurringConnection(): void {
    if (!this.#connected) throw new Error('MemoryQueue is not connected');
  }

  /**
   * Returns the jobs dead-lettered under a queue name, in the order they were
   * dead-lettered. A job lands here once it fails on its final attempt; the
   * queue never delivers it again.
   *
   * This is `MemoryQueue`-only observability: the Redis transport keeps its
   * dead set in Redis, so inspect it there.
   *
   * @typeParam T - The job payload type
   * @param name - Job name
   * @returns The dead-lettered jobs for that name
   * @throws {Error} If the adapter is not connected
   * @since 0.1.0
   */
  getDeadLetters<T>(name: string): readonly StoredJob<T>[] {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }
    // Parsed copies: the dead set keeps the text, and each read hands back its
    // own objects rather than the stored ones.
    return (this.#dead.get(name) ?? []).map((job) => this.#parseJob<T>(job));
  }

  /**
   * Stores a job as its JSON text, the same representation RedisQueue writes
   * with `JSON.stringify(job)`. Serializing the whole job means a payload JSON
   * cannot write (a `bigint`, a cycle) throws the identical error here, before
   * the job is kept. The metadata fields stay live for ordering and records;
   * the `data` field carries the text every read parses back.
   *
   * @param job - The job to store
   * @returns The job with its `data` replaced by the whole-job JSON text
   * @since 0.15.0
   */
  #asText(job: StoredJob): StoredJob {
    return { ...job, data: JSON.stringify(job) };
  }

  /**
   * Parses a stored job's JSON text into a fresh object, so every delivery and
   * every dead-letter read hands back its own copy rather than a shared one.
   *
   * @typeParam T - The job payload type
   * @param job - The stored job whose `data` holds the whole-job JSON text
   * @returns A freshly parsed job
   * @since 0.15.0
   */
  #parseJob<T>(job: StoredJob): StoredJob<T> {
    return JSON.parse(job.data as string) as StoredJob<T>;
  }

  /**
   * The job as it waits: when a wait was given, `waitMs` from this store's own
   * clock, so the stored time comes from this clock and not the caller's.
   * Left out — the exported class can be called directly — the job keeps the
   * time it carries. A store built without a clock has no "now" to measure a
   * wait from, and keeps the carried time there too.
   *
   * @typeParam T - The job payload type
   * @param job - The job as received
   * @param waitMs - The wait the caller asked for, when it did
   * @returns The job with the time it becomes available
   * @since 0.15.0
   */
  #waitingUntil<T>(job: StoredJob<T>, waitMs: number | undefined): StoredJob<T> {
    if (waitMs === undefined || this.#now === undefined) return job;
    return { ...job, availableAtMs: this.#now() + waitMs };
  }

  #getOrCreateReady(name: string): ReadyJobs {
    if (!this.#ready.has(name)) {
      this.#ready.set(name, new ReadyJobs());
    }
    return this.#ready.get(name)!;
  }

  #getOrCreateProcessing(name: string): Map<string, StoredJob> {
    if (!this.#processing.has(name)) {
      this.#processing.set(name, new Map());
    }
    return this.#processing.get(name)!;
  }

  #getOrCreateDead(name: string): StoredJob[] {
    if (!this.#dead.has(name)) {
      this.#dead.set(name, []);
    }
    return this.#dead.get(name)!;
  }

  /** The records of a name, created on first use; `undefined` when none are kept. */
  #recordsOf(name: string): JobRecords | undefined {
    if (this.#results === false || this.#now === undefined) return undefined;
    let records = this.#records.get(name);
    if (records === undefined) {
      records = new JobRecords(this.#results, this.#now);
      this.#records.set(name, records);
    }
    return records;
  }
}
