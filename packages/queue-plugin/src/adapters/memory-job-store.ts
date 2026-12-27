/**
 * The in-process structures behind `MemoryQueue`, so one job costs a logarithm
 * of the backlog and never a walk over it.
 *
 * Internal — never barrel-exported.
 *
 * @module
 */
import type { JobState } from '@setu-ts/common';
import type { StoredJob } from '../interfaces/index.ts';
import type { QueueResultsOptions } from '../state/job-record.ts';

/** A waiting job, and its place among jobs due at the same time. */
interface Waiting {
  readonly job: StoredJob;
  readonly order: number;
}

const before = (a: Waiting, b: Waiting): boolean =>
  a.job.availableAtMs === b.job.availableAtMs
    ? a.order < b.order
    : a.job.availableAtMs < b.job.availableAtMs;

/** Adds to a binary heap whose first element is the earliest job. */
function push(heap: Waiting[], entry: Waiting): void {
  let at = heap.length;
  while (at > 0) {
    const parent = (at - 1) >> 1;
    if (!before(entry, heap[parent])) break;
    heap[at] = heap[parent];
    at = parent;
  }
  heap[at] = entry;
}

/** Removes the first element of a heap that is not empty. */
function shift(heap: Waiting[]): Waiting {
  const first = heap[0];
  const last = heap.pop()!;
  if (heap.length === 0) return first;
  let at = 0;
  for (;;) {
    let child = 2 * at + 1;
    if (child + 1 < heap.length && before(heap[child + 1], heap[child])) child += 1;
    if (child >= heap.length || !before(heap[child], last)) break;
    heap[at] = heap[child];
    at = child;
  }
  heap[at] = last;
  return first;
}

/** The waiting jobs of one name: higher priority first, then time, then arrival. */
export class ReadyJobs {
  /** Highest priority first. */
  readonly #levels: { readonly priority: number; readonly heap: Waiting[] }[] = [];
  #arrivals = 0;
  #size = 0;

  /** How many jobs wait, due or not. */
  get size(): number {
    return this.#size;
  }

  /** @param job - The job to add */
  add(job: StoredJob): void {
    const priority = job.priority ?? 0;
    let at = this.#levels.findIndex((level) => level.priority <= priority);
    if (at === -1) at = this.#levels.length;
    if (this.#levels[at]?.priority !== priority) {
      this.#levels.splice(at, 0, { priority, heap: [] });
    }
    push(this.#levels[at].heap, { job, order: this.#arrivals++ });
    this.#size += 1;
  }

  /**
   * Removes the jobs that are due.
   *
   * @param limit - The most to take
   * @param nowMs - The time a job must have reached
   * @returns The jobs, in the order they should run
   */
  take(limit: number, nowMs: number): StoredJob[] {
    const due: StoredJob[] = [];
    for (const { heap } of this.#levels) {
      while (due.length < limit && heap.length > 0 && heap[0].job.availableAtMs <= nowMs) {
        due.push(shift(heap).job);
      }
    }
    this.#size -= due.length;
    return due;
  }
}

/** One job's stored record, before `getJob` decodes it. */
export interface MemoryRecord {
  readonly id: string;
  readonly name: string;
  state: JobState;
  /** The stored time the job becomes available; a `delayed` record reads `waiting` once it has come. */
  availableAtMs: number;
  attempts: number;
  progressJson: string | undefined;
  resultJson: string | undefined;
  failureName: string | undefined;
  readonly enqueuedAtMs: number;
  finishedAtMs: number | undefined;
  /** Its place among the finished records: two can finish in one millisecond. */
  finishOrder: number | undefined;
}

type FinishedState = Extract<JobState, 'completed' | 'failed'>;

/** The job records of one name, with the finished ones bounded in number and time. */
export class JobRecords {
  readonly #byId = new Map<string, MemoryRecord>();
  /** Finished records per state, in the order they finished. */
  readonly #finished: Readonly<Record<FinishedState, Map<string, MemoryRecord>>> = {
    completed: new Map(),
    failed: new Map(),
  };
  readonly #bounds: Required<QueueResultsOptions>;
  readonly #now: () => number;
  #finishes = 0;

  /**
   * @param bounds - How many finished records to keep, and how long
   * @param now - The clock records are stamped with
   */
  constructor(bounds: Required<QueueResultsOptions>, now: () => number) {
    this.#bounds = bounds;
    this.#now = now;
  }

  /** @param job - A job just added; a record under its id is replaced */
  added(job: StoredJob): void {
    this.#drop(job.id);
    const nowMs = this.#now();
    this.#byId.set(job.id, {
      id: job.id,
      name: job.name,
      state: job.availableAtMs > nowMs ? 'delayed' : 'waiting',
      availableAtMs: job.availableAtMs,
      attempts: 0,
      progressJson: undefined,
      resultJson: undefined,
      failureName: undefined,
      enqueuedAtMs: nowMs,
      finishedAtMs: undefined,
      finishOrder: undefined,
    });
  }

  /**
   * @param id - The job id
   * @returns Its record, or `undefined` when none is kept any more
   */
  get(id: string): MemoryRecord | undefined {
    const record = this.#byId.get(id);
    if (record === undefined || !this.#expired(record, this.#now())) return record;
    this.#drop(id);
    return undefined;
  }

  /**
   * Finishes a record, then drops the finished ones beyond the bounds.
   *
   * @param id - The job id
   * @param state - How it ended
   * @param resultJson - Its result, when stored
   * @param failureName - The failure's name, when there is one
   */
  finished(
    id: string,
    state: FinishedState,
    resultJson: string | undefined,
    failureName: string | undefined,
  ): void {
    const nowMs = this.#now();
    const record = this.#byId.get(id);
    if (record !== undefined) {
      this.#drop(id);
      const finishOrder = this.#finishes++;
      Object.assign(record, { state, resultJson, failureName, finishedAtMs: nowMs, finishOrder });
      this.#byId.set(id, record);
      this.#finished[state].set(id, record);
    }
    const { completed, failed } = this.#finished;
    for (const records of [completed, failed]) {
      for (const [oldId, old] of records) {
        if (!this.#expired(old, nowMs)) break;
        this.#drop(oldId);
      }
    }
    while (completed.size + failed.size > this.#bounds.maxRecords) {
      const [a, b] = [completed, failed].map((records) => records.values().next().value);
      const oldest = b === undefined || (a !== undefined && a.finishOrder! < b.finishOrder!);
      this.#drop((oldest ? a : b)!.id);
    }
  }

  #drop(id: string): void {
    this.#byId.delete(id);
    this.#finished.completed.delete(id);
    this.#finished.failed.delete(id);
  }

  #expired(record: MemoryRecord, nowMs: number): boolean {
    if (record.finishedAtMs === undefined) return false;
    const { retainCompletedMs, retainFailedMs } = this.#bounds;
    const retainMs = record.state === 'completed' ? retainCompletedMs : retainFailedMs;
    return nowMs - record.finishedAtMs >= retainMs;
  }
}
