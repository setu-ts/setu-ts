/**
 * In-memory queue adapter implementation.
 *
 * Uses in-process Maps and arrays for testing and local development.
 *
 * @module
 */

import type { JobProgress, JobState, JobStateRecord } from '@setu-ts/common';
import type { QueueAdapter, QueueDepths, ReserveOptions } from './queue-adapter.ts';
import type { MemoryQueueOptions, StoredJob, StoredRecurring } from '../interfaces/index.ts';
import {
  DEFAULT_MAX_RECORDS,
  DEFAULT_RETAIN_COMPLETED_MS,
  DEFAULT_RETAIN_FAILED_MS,
  type QueueResultsOptions,
} from '../state/job-record.ts';

/**
 * One job's stored record, as the Memory adapter holds it before it is read
 * back through `getJob`.
 */
interface MemoryRecord {
  id: string;
  name: string;
  state: JobState;
  attempts: number;
  progressJson: string | undefined;
  resultJson: string | undefined;
  failureName: string | undefined;
  enqueuedAtMs: number;
  finishedAtMs: number | undefined;
}

/**
 * In-memory queue adapter implementation.
 *
 * Provides a simple, synchronous-in-practice implementation using
 * in-process data structures. All methods are wrapped in Promises
 * to match the async adapter interface.
 *
 * Job records (plan M149 D2) are kept when a clock is supplied, bounded by
 * the `results` option: at most `maxRecords` finished records per name,
 * oldest finished first out, and a finished record past its retention is
 * dropped on the next read or finish.
 *
 * @since 0.1.0
 */
export class MemoryQueue implements QueueAdapter {
  #connected = false;
  // Per-name: ready jobs sorted by priority (larger first), then availability
  #ready: Map<string, StoredJob[]>;
  // Per-name: processing jobs (reserved but not acked/dead-lettered)
  #processing: Map<string, Map<string, StoredJob>>;
  // Per-name: dead-lettered jobs
  #dead: Map<string, StoredJob[]>;
  // Recurring jobs
  #recurringDue: StoredRecurring[];
  #recurringJobs: Map<string, StoredRecurring>;
  // Per-name: stored job records, insertion ordered
  readonly #records = new Map<string, Map<string, MemoryRecord>>();
  readonly #now: (() => number) | undefined;
  readonly #results: Required<QueueResultsOptions> | false;

  /**
   * @param options - Record clock and bounds; without a clock, no records
   *   are kept (timestamps and retention both need one)
   * @since 0.14.0
   */
  constructor(options?: MemoryQueueOptions) {
    this.#ready = new Map();
    this.#processing = new Map();
    this.#dead = new Map();
    this.#recurringDue = [];
    this.#recurringJobs = new Map();
    this.#now = options?.now;
    const results = options?.results;
    this.#results =
      results === false
        ? false
        : {
            maxBytes: results?.maxBytes ?? 65536,
            retainCompletedMs: results?.retainCompletedMs ?? DEFAULT_RETAIN_COMPLETED_MS,
            retainFailedMs: results?.retainFailedMs ?? DEFAULT_RETAIN_FAILED_MS,
            maxRecords: results?.maxRecords ?? DEFAULT_MAX_RECORDS,
          };
  }

  // eslint-disable-next-line require-await
  async connect(): Promise<void> {
    this.#ready = new Map();
    this.#processing = new Map();
    this.#dead = new Map();
    this.#recurringDue = [];
    this.#recurringJobs = new Map();
    this.#records.clear();
    this.#connected = true;
  }

  // eslint-disable-next-line require-await
  async disconnect(): Promise<void> {
    this.#ready = new Map();
    this.#processing = new Map();
    this.#dead = new Map();
    this.#recurringDue = [];
    this.#recurringJobs = new Map();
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
      ready: this.#ready.get(name)?.length ?? 0,
      processing: this.#processing.get(name)?.size ?? 0,
      dead: this.#dead.get(name)?.length ?? 0,
    });
  }

  // eslint-disable-next-line require-await
  async enqueue<T>(job: StoredJob<T>): Promise<void> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    const ready = this.#getOrCreateReady(job.name);
    ready.push({ ...job });
    // Priority orders jobs that are due: larger first, then earlier
    // availability (plan M149 D4).
    ready.sort(
      (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.availableAtMs - b.availableAtMs,
    );
    this.#recordEnqueued(job);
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

    const ready = this.#getOrCreateReady(name);
    const processing = this.#getOrCreateProcessing(name);

    // Find due jobs and move them to processing, in ready order — priority
    // first, then availability. The service enforces a registered limiter
    // before calling, so the limiter option needs nothing here.
    const due: StoredJob<T>[] = [];
    const remaining: StoredJob<T>[] = [];

    for (const job of ready) {
      if (job.availableAtMs <= nowMs && due.length < limit) {
        due.push(job as StoredJob<T>);
        processing.set(job.id, { ...job });
      } else {
        remaining.push(job as StoredJob<T>);
      }
    }

    // Update ready list
    this.#setReady(name, remaining);
    for (const job of due) this.#recordReserved(name, job.id);
    return due as readonly StoredJob<T>[];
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
    this.#recordFinished(name, id, 'completed', resultJson, failureName);
  }

  // eslint-disable-next-line require-await
  async requeue<T>(
    name: string,
    id: string,
    availableAtMs: number,
    attempts: number,
    _claimToken?: string,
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
    this.#recordRequeued(name, id, attempts);

    // Update job
    const updated = { ...job, availableAtMs, attempts } as StoredJob<T>;

    const ready = this.#getOrCreateReady(name);
    ready.push(updated);
    ready.sort(
      (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.availableAtMs - b.availableAtMs,
    );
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
    this.#recordFinished(name, id, 'failed', undefined, failureName ?? 'Error');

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
    if (this.#results === false) return;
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
    if (this.#results === false) return null;
    const records = this.#records.get(name);
    const record = records?.get(id);
    if (record === undefined) return null;
    if (!this.#retained(record)) {
      records!.delete(id);
      return null;
    }
    return {
      id: record.id,
      name: record.name,
      state: record.state,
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

  // eslint-disable-next-line require-await
  async storeRecurring(rec: StoredRecurring): Promise<void> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    this.#recurringJobs.set(rec.id, { ...rec });
    this.#recurringDue.push({ ...rec });
    this.#recurringDue.sort((a, b) => a.nextRunAtMs - b.nextRunAtMs);
  }

  // eslint-disable-next-line require-await
  async fetchRecurringDue(nowMs: number): Promise<readonly StoredRecurring[]> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    return this.#recurringDue.filter((r) => r.nextRunAtMs <= nowMs);
  }

  // eslint-disable-next-line require-await
  async advanceRecurring(id: string, nextRunAtMs: number): Promise<void> {
    if (!this.#connected) {
      throw new Error('MemoryQueue is not connected');
    }

    const rec = this.#recurringJobs.get(id);
    if (!rec) {
      return;
    }

    // Update nextRunAtMs
    const updated: StoredRecurring = { ...rec, nextRunAtMs };
    this.#recurringJobs.set(id, updated);

    // Update in due list
    const idx = this.#recurringDue.findIndex((r) => r.id === id);
    if (idx >= 0) {
      this.#recurringDue[idx] = updated;
      this.#recurringDue.sort((a, b) => a.nextRunAtMs - b.nextRunAtMs);
    }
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
    const dead = this.#getOrCreateDead(name);
    return [...dead] as readonly StoredJob<T>[];
  }

  #getOrCreateReady(name: string): StoredJob[] {
    if (!this.#ready.has(name)) {
      this.#ready.set(name, []);
    }
    return this.#ready.get(name)!;
  }

  #setReady(name: string, jobs: StoredJob[]): void {
    this.#ready.set(name, jobs);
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

  /** The record map for a name, created on first use; `undefined` when off. */
  #recordMap(name: string): Map<string, MemoryRecord> | undefined {
    if (this.#results === false || this.#now === undefined) return undefined;
    const records = this.#records.get(name);
    if (records !== undefined) return records;
    const created = new Map<string, MemoryRecord>();
    this.#records.set(name, created);
    return created;
  }

  #recordEnqueued<T>(job: StoredJob<T>): void {
    const records = this.#recordMap(job.name);
    const clock = this.#now;
    if (records === undefined || clock === undefined) return;
    const nowMs = clock();
    records.set(job.id, {
      id: job.id,
      name: job.name,
      state: job.availableAtMs > nowMs ? 'delayed' : 'waiting',
      attempts: 0,
      progressJson: undefined,
      resultJson: undefined,
      failureName: undefined,
      enqueuedAtMs: nowMs,
      finishedAtMs: undefined,
    });
  }

  #recordReserved(name: string, id: string): void {
    const record = this.#recordPeek(name)?.get(id);
    if (record === undefined) return;
    record.state = 'active';
    record.attempts = Math.max(record.attempts, 1);
  }

  #recordRequeued(name: string, id: string, attempts: number): void {
    const record = this.#recordPeek(name)?.get(id);
    if (record === undefined) return;
    record.state = 'delayed';
    record.attempts = attempts;
  }

  /** Finishes a record and applies the finished-record bounds. */
  #recordFinished(
    name: string,
    id: string,
    state: Extract<JobState, 'completed' | 'failed'>,
    resultJson: string | undefined,
    failureName: string | undefined,
  ): void {
    const records = this.#recordMap(name);
    const clock = this.#now;
    if (records === undefined || clock === undefined) return;
    const nowMs = clock();
    const record = records.get(id);
    if (record !== undefined) {
      record.state = state;
      record.resultJson = resultJson;
      record.failureName = failureName;
      record.finishedAtMs = nowMs;
    }
    if (this.#results === false) return;
    this.#dropRetired(records, nowMs);
    this.#trimFinished(records, this.#results.maxRecords);
  }

  /** The per-name record map without creating one, or `undefined` when off. */
  #recordPeek(name: string): Map<string, MemoryRecord> | undefined {
    if (this.#results === false || this.#now === undefined) return undefined;
    return this.#records.get(name);
  }

  /** Whether a finished record is still within its retention. */
  #retained(record: MemoryRecord): boolean {
    if (this.#results === false) return true;
    const clock = this.#now;
    if (clock === undefined || record.finishedAtMs === undefined) return true;
    const retainMs =
      record.state === 'completed' ? this.#results.retainCompletedMs : this.#results.retainFailedMs;
    return clock() - record.finishedAtMs < retainMs;
  }

  /** Drops finished records whose retention has elapsed. */
  #dropRetired(records: Map<string, MemoryRecord>, nowMs: number): void {
    if (this.#results === false) return;
    for (const [id, record] of records) {
      if (record.finishedAtMs === undefined) continue;
      const retainMs =
        record.state === 'completed'
          ? this.#results.retainCompletedMs
          : this.#results.retainFailedMs;
      if (nowMs - record.finishedAtMs >= retainMs) records.delete(id);
    }
  }

  /** Keeps at most `maxRecords` finished records per name, oldest first out. */
  #trimFinished(records: Map<string, MemoryRecord>, maxRecords: number): void {
    const finished = [...records.values()].filter((record) => record.finishedAtMs !== undefined);
    if (finished.length <= maxRecords) return;
    finished.sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0));
    for (const record of finished.slice(0, finished.length - maxRecords)) {
      records.delete(record.id);
    }
  }
}
