import { describeValueKind, DuplicateProcessorError } from '@setu-ts/common';
import type {
  AddJobOptions,
  IJob,
  IQueue,
  JobProcessor,
  JobProgress,
  JobStateRecord,
  JsonValue,
  ProcessOptions,
  RecurringOptions,
  RecurringSchedule,
} from '@setu-ts/common';
import { assertRecorded } from './assert-recorded.ts';

/** One recorded add: a job (`kind: 'job'`) or a recurring registration (`kind: 'recurring'`). */
export type FakeQueueEntry = {
  readonly id: string;
  readonly name: string;
  readonly data: unknown;
} & (
  | { readonly kind: 'job'; readonly options: AddJobOptions | undefined }
  | { readonly kind: 'recurring'; readonly options: RecurringOptions }
);

interface RecordedJob {
  /** The recorded entry, holding a copy of the payload. */
  readonly entry: FakeQueueEntry;
  /** The payload as JSON text; the processor gets a copy read from it. */
  readonly text: string;
  record: JobStateRecord;
}

interface Registration {
  readonly processor: JobProcessor;
  readonly options: ProcessOptions | undefined;
}

/** An in-memory queue with a recording, assertions, and manually driven processors. */
export interface FakeQueue extends IQueue {
  /** Job and recurring adds in call order, distinguished by `kind`. */
  readonly added: readonly FakeQueueEntry[];
  /** Asserts at least one match, or exactly `times` matches when supplied. */
  assertAdded(predicate?: (entry: FakeQueueEntry) => boolean, times?: number): void;
  /** Asserts that no entry matches the predicate. */
  assertNotAdded(predicate: (entry: FakeQueueEntry) => boolean): void;
  /** Asserts that no job or recurring add was recorded. */
  assertNothingAdded(): void;
  /** Empties the recording and job states while retaining processor registrations. */
  clear(): void;
  /**
   * Attempts each waiting job present at the start of this call once, in add order.
   * A recurring registration supplies one job for manual execution. Jobs without
   * a registered processor stay waiting and can run on a later call. Read
   * outcomes with `getJob`.
   */
  runAll(): Promise<void>;
}

/**
 * The payload as the real queue stores it: JSON text. A `Date` arrives as text
 * and a function not at all.
 */
function asStored(data: unknown): string {
  const text = JSON.stringify({ data });
  if (text === '{}') {
    throw new TypeError(
      `queue-plugin: 'data' must be a value JSON can write; received ${describeValueKind(data)}. ` +
        'Use null for a job without data.',
    );
  }
  return text;
}

/** A copy of its own for each reader. */
function read(text: string): unknown {
  return (JSON.parse(text) as { readonly data: unknown }).data;
}

function describeJob(entry: FakeQueueEntry): string {
  return `${entry.kind} ${JSON.stringify(entry.name)} (${entry.id})`;
}

async function notify<T>(
  callback: ((job: IJob, value: T) => void | Promise<void>) | undefined,
  job: IJob,
  value: T,
): Promise<void> {
  try {
    await callback?.(job, value);
  } catch {
    // A callback failure cannot change the attempt's outcome.
  }
}

function failureName(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : typeof error;
    return typeof name === 'string' && /^[A-Za-z_$][\w$.]{0,63}$/.test(name) ? name : 'Error';
  } catch {
    return 'Error';
  }
}

function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object' || depth >= 64) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    return prototype === Array.prototype && value.every((item) => isJsonValue(item, depth + 1));
  }
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.values(value).every((item) => isJsonValue(item, depth + 1))
  );
}

function resultFields(result: unknown): Pick<JobStateRecord, 'result' | 'failure'> {
  if (result === undefined) return {};
  try {
    if (isJsonValue(result)) {
      const json = JSON.stringify(result);
      if (new TextEncoder().encode(json).length <= 65_536) {
        return { result: JSON.parse(json) as JsonValue };
      }
    }
  } catch {
    // Treat an unreadable result like an unserializable value.
  }
  return { failure: { name: 'JobResultNotSerializableError' } };
}

function snapshotProgress(progress: JobProgress): JobProgress {
  if (typeof progress === 'number') {
    if (Number.isFinite(progress) && progress >= 0 && progress <= 100) return progress;
    throw new RangeError('queue job progress must be a number from 0 to 100');
  }
  // `null` and `undefined` have no prototype to read.
  if (progress === null || progress === undefined) {
    throw new RangeError('queue job progress must be a number from 0 to 100 or a JSON object');
  }
  const prototype: unknown = Object.getPrototypeOf(progress);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new RangeError('queue job progress must be a JSON object');
  }
  try {
    const json = JSON.stringify(progress);
    if (new TextEncoder().encode(json).length <= 4096) {
      const read = JSON.parse(json) as unknown;
      // A `toJSON` can turn the object into another kind of value.
      if (typeof read === 'number' && read >= 0 && read <= 100) return read;
      if (typeof read === 'object' && read !== null && !Array.isArray(read)) {
        return read as JobProgress;
      }
    }
  } catch {
    // Encoding can fail on a cyclic object.
  }
  throw new RangeError('queue job progress must be a JSON object of at most 4096 bytes');
}

/**
 * Creates a recording queue. Each job runs only when `runAll()` is called.
 * Progress is stored before `onProgress`, completion before `onCompleted`,
 * and `onFailed` runs while the failed attempt is still active. Callbacks
 * are awaited and their errors are swallowed.
 *
 * Delay, retry, concurrency, timeoutMs, priority, limiter, cron scheduling,
 * and record retention are not simulated. The job signal stays unaborted.
 * A schedule's next time is the recording clock when its cron is set.
 * Options are recorded as given, without the real queue's checks. A payload is
 * stored as JSON, as in the real queue: the entry and the processor each get a
 * copy in which a `Date` is text and a function is missing, and `add` rejects a
 * value JSON cannot write.
 *
 * @param now - Clock returning epoch milliseconds for job records, defaulting to a fixed Unix epoch.
 */
export function fakeQueue(now: () => number = () => 0): FakeQueue {
  const jobs = new Map<string, RecordedJob>();
  const processors = new Map<string, Registration>();
  const schedules = new Map<string, RecurringSchedule>();
  const implicit = new Map<string, string>();
  const scheduleJobs = new Map<string, string>();
  let nextId = 0;

  function recordAdd(entry: FakeQueueEntry): void {
    const { id, name } = entry;
    const text = asStored(entry.data);
    jobs.set(id, {
      entry: { ...entry, data: read(text) },
      text,
      record: { id, name, state: 'waiting', attempts: 0, enqueuedAt: new Date(now()) },
    });
  }

  function added(): readonly FakeQueueEntry[] {
    return Array.from(jobs.values(), ({ entry }) => entry);
  }

  async function run({ processor, options }: Registration, stored: RecordedJob): Promise<void> {
    const { id, name } = stored.entry;
    const data = read(stored.text);
    const headers = stored.entry.kind === 'job' ? stored.entry.options?.headers : undefined;
    stored.record = { ...stored.record, state: 'active', attempts: 1 };
    const job: IJob = {
      id,
      name,
      data,
      attempts: 1,
      ...(headers === undefined ? {} : { headers }),
      signal: new AbortController().signal,
      async updateProgress(progress) {
        if (stored.record.state !== 'active') return;
        stored.record = { ...stored.record, progress: snapshotProgress(progress) };
        await notify(options?.onProgress, progressJob, progress);
      },
    };
    const progressJob = { ...job };

    let result: unknown;
    try {
      result = await processor(job);
    } catch (error) {
      await notify(options?.onFailed, job, error);
      stored.record = {
        ...stored.record,
        state: 'failed',
        failure: { name: failureName(error) },
        finishedAt: new Date(now()),
      };
      return;
    }

    stored.record = {
      ...stored.record,
      state: 'completed',
      ...resultFields(result),
      finishedAt: new Date(now()),
    };
    await notify(options?.onCompleted, job, result);
  }

  return {
    get added() {
      return added();
    },
    // eslint-disable-next-line require-await -- A payload JSON cannot write rejects, as in the real queue.
    async add(name, data, options) {
      const id = String(++nextId);
      recordAdd({
        kind: 'job',
        id,
        name,
        data,
        options: options && { ...options },
      });
      return id;
    },
    // eslint-disable-next-line require-await -- Recording changes are synchronous.
    async addRecurring(name, data, options) {
      asStored(data);
      const id = options.id ?? name;
      if (options.id === undefined) {
        let raw: string;
        try {
          raw = JSON.stringify({ cron: options.cron, data });
        } catch {
          throw new TypeError('queue-plugin: data must be a value JSON can write');
        }
        const previous = implicit.get(id);
        if (previous !== undefined && previous !== raw) {
          throw new Error(
            `queue-plugin: addRecurring was already called for job ${JSON.stringify(name)} with another cron ` +
              'or other data. Give each schedule its own id, or call removeRecurring first.',
          );
        }
        implicit.set(id, raw);
      }
      const previous = schedules.get(id);
      schedules.set(id, {
        id,
        name,
        cron: options.cron,
        nextRunAt: previous?.cron === options.cron ? previous.nextRunAt : new Date(now()),
      });
      const jobId = String(++nextId);
      scheduleJobs.set(id, jobId);
      recordAdd({
        kind: 'recurring',
        id: jobId,
        name,
        data,
        options: { ...options },
      });
    },
    removeRecurring(id) {
      implicit.delete(id);
      scheduleJobs.delete(id);
      return Promise.resolve(schedules.delete(id));
    },
    listRecurring() {
      return Promise.resolve(
        [...schedules.keys()].sort().map((id) => {
          const schedule = schedules.get(id)!;
          return { ...schedule, nextRunAt: new Date(schedule.nextRunAt.getTime()) };
        }),
      );
    },
    process<T>(name: string, processor: JobProcessor<T>, options?: ProcessOptions) {
      // The caller binds the payload type to the job name, as in IQueue.process.
      if (processors.has(name)) throw new DuplicateProcessorError(name);
      processors.set(name, { processor: processor as JobProcessor, options });
    },
    getJob(name, id) {
      const record = jobs.get(id)?.record;
      return Promise.resolve(record?.name === name ? record : null);
    },
    async runAll() {
      for (const id of [...jobs.keys()]) {
        const stored = jobs.get(id);
        if (stored?.record.state !== 'waiting') continue;
        if (
          stored.entry.kind === 'recurring' &&
          scheduleJobs.get(stored.entry.options.id ?? stored.entry.name) !== id
        )
          continue;
        const registration = processors.get(stored.entry.name);
        if (registration !== undefined) await run(registration, stored);
      }
    },
    assertAdded(predicate, times) {
      assertRecorded(added(), describeJob, 'jobs to be added', predicate, times);
    },
    assertNotAdded(predicate) {
      assertRecorded(added(), describeJob, 'jobs to be added', predicate, 0);
    },
    assertNothingAdded() {
      assertRecorded(added(), describeJob, 'jobs to be added', undefined, 0);
    },
    clear() {
      jobs.clear();
      schedules.clear();
      implicit.clear();
      scheduleJobs.clear();
    },
  };
}
