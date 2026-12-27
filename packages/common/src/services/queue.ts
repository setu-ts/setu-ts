/**
 * Background job queue contract, implemented by the QueuePlugin's adapters
 * (Memory, Redis, RabbitMQ, SQS) and by the Cloudflare plugin's `WorkersQueue`,
 * under `CAPABILITIES.QUEUE`.
 *
 * @module
 */
import type { JsonValue } from '../types.ts';

/**
 * Progress a processor reports through {@linkcode IJob.updateProgress}: a
 * percentage from 0 to 100, or a JSON object of at most 4 KiB when encoded.
 *
 * @since 0.14.0
 */
export type JobProgress = number | { readonly [key: string]: JsonValue | undefined };

/**
 * Where a job stands, as {@linkcode IQueue.getJob} reports it.
 *
 * - `waiting` — due and not yet reserved
 * - `delayed` — enqueued with a delay, or waiting out a retry backoff
 * - `active` — reserved by a processor
 * - `completed` — its processor resolved
 * - `failed` — dead-lettered after its last attempt
 *
 * @since 0.14.0
 */
export type JobState = 'waiting' | 'delayed' | 'active' | 'completed' | 'failed';

/**
 * The stored record of one job, read with {@linkcode IQueue.getJob}.
 *
 * A failure is kept as the thrown value's `name` only: an error message can
 * carry anything the processor saw, and this record may be shown to a user.
 *
 * @since 0.14.0
 */
export interface JobStateRecord {
  /** The job's id, as {@linkcode IQueue.add} returned it. */
  readonly id: string;
  /** The job name it was enqueued under. */
  readonly name: string;
  /** Where the job stands. */
  readonly state: JobState;
  /** Attempts made so far (0 before the first delivery). */
  readonly attempts: number;
  /** The last progress the processor reported, when it reported any. */
  readonly progress?: JobProgress;
  /**
   * The processor's resolved value for a `completed` job, when it was JSON
   * within the queue's result bound; absent otherwise.
   */
  readonly result?: JsonValue;
  /**
   * The error name for a `failed` job: the thrown `Error`'s `name`, or the
   * `typeof` of a thrown value that is not an `Error`. A name is kept only when
   * it matches `/^[A-Za-z_$][\w$.]{0,63}$/` (identifier-shaped, dots allowed, at
   * most 64 characters); any other name, or one that cannot be read, is stored
   * as `'Error'`. A `completed` job records `JobResultNotSerializableError`
   * here if its result fails JSON validation or exceeds the configured result
   * size.
   */
  readonly failure?: { readonly name: string };
  /** When the job was enqueued. */
  readonly enqueuedAt: Date;
  /** When the job completed or failed; absent while it is still pending. */
  readonly finishedAt?: Date;
}

/**
 * A queued job delivered to a processor.
 *
 * @typeParam T - The job payload type
 * @since 0.1.0
 */
export interface IJob<T = unknown> {
  /** Queue-assigned job ID. */
  readonly id: string;
  /** The job name it was enqueued under. */
  readonly name: string;
  /** The job payload. */
  readonly data: T;
  /** How many times this job has been attempted (1 on first delivery). */
  readonly attempts: number;
  /**
   * Transport headers carried with the job, mirroring
   * `MessageMetadata.headers` so the two ingresses cannot drift on
   * meaning: `{}` means the channel was read and carried nothing; **absent**
   * means there was no channel.
   *
   * This is the queue's half of trace propagation. A framework with a
   * `CAPABILITIES.TELEMETRY` provider writes a W3C `traceparent` here when the
   * job is enqueued, so the processor's work joins the trace of the request
   * that caused it; without one, the map holds only what the caller passed in
   * {@linkcode AddJobOptions.headers}.
   *
   * Absent is a real answer and never substituted with `{}`: an `IQueue`
   * implementation whose transport cannot carry a header omits the member
   * rather than reporting an empty one, so "this queue has no channel" stays
   * distinguishable from "the channel was empty".
   *
   * @since 0.5.0
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Aborted when the attempt runs past its `timeoutMs` (reason: a
   * `JobTimeoutError`) or shortly before the queue's shutdown drain runs out of
   * time (reason: a `QueueShutdownError`). Pass it to `fetch`, drivers and loops so
   * the work actually stops: the queue settles a timed-out attempt as failed at
   * the deadline, but cannot stop a processor that ignores the signal.
   *
   * @since 0.14.0
   */
  readonly signal: AbortSignal;
  /**
   * Reports progress. The value reaches every `onProgress` handler and, on an
   * adapter that keeps job records (Memory, Redis), the record
   * {@linkcode IQueue.getJob} reads.
   *
   * @param progress - A number from 0 to 100, or a JSON object of at most 4 KiB
   * @returns Resolves once the progress is recorded
   * @throws {RangeError} When the value is out of range, not JSON, or too large
   * @since 0.14.0
   */
  updateProgress(progress: JobProgress): Promise<void>;
}

/**
 * Processes jobs of one name. The resolved value is the job's result: it
 * reaches `onCompleted` and, when it is JSON within the queue's result bound,
 * the record {@linkcode IQueue.getJob} reads.
 *
 * @typeParam T - The job payload type
 * @param job - The delivered job
 * @returns The job's result (anything, including nothing)
 * @since 0.1.0
 */
export type JobProcessor<T = unknown> = (job: IJob<T>) => unknown;

/**
 * A per-name start-rate limit, global across every instance sharing the
 * queue's backend.
 *
 * @since 0.14.0
 */
export interface QueueRateLimit {
  /** Most jobs started in any window; a whole number of at least 1. */
  readonly max: number;
  /** The window's length in milliseconds; a whole number of at least 1. */
  readonly durationMs: number;
}

/**
 * Options accepted when enqueueing a job.
 *
 * @since 0.1.0
 */
export interface AddJobOptions {
  /**
   * Delay before the job becomes available, in milliseconds. `QueuePlugin`'s
   * queue refuses a value that is not a finite number with a `RangeError`.
   */
  readonly delayMs?: number;
  /**
   * Maximum attempts before the job is dead-lettered: a whole number from 1
   * to 1000000.
   */
  readonly maxAttempts?: number;
  /**
   * Time limit for each attempt of this job, in milliseconds; overrides
   * {@linkcode ProcessOptions.timeoutMs}. A whole number from 1 to 2147483647.
   *
   * @since 0.14.0
   */
  readonly timeoutMs?: number;
  /**
   * A whole number from 0 to 9; among due jobs, a larger number starts first.
   * Defaults to 0. SQS, Cloudflare Queues and Redis clients without `eval`
   * refuse a value above 0 with `JobPriorityUnsupportedError`.
   *
   * @since 0.14.0
   */
  readonly priority?: number;
  /**
   * Transport headers to carry with the job, delivered to the processor as
   * {@linkcode IJob.headers}.
   *
   * Delivery does NOT depend on which capabilities are registered: a map
   * passed here reaches the processor whether or not telemetry is present.
   * With a `CAPABILITIES.TELEMETRY` provider the framework ADDS a W3C
   * `traceparent` to whatever the caller supplied, so an enqueued job joins
   * the trace of the request that enqueued it.
   *
   * @since 0.5.0
   */
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Options accepted when registering a processor.
 *
 * @since 0.1.0
 */
export interface ProcessOptions {
  /** Jobs processed concurrently by this worker: a whole number of at least 1 (default 1). */
  readonly concurrency?: number;
  /**
   * Default time limit for each attempt of this name's jobs, in milliseconds;
   * {@linkcode AddJobOptions.timeoutMs} overrides it. A whole number from 1 to
   * 2147483647. Absent means no limit.
   *
   * At the deadline the queue aborts {@linkcode IJob.signal} and settles the
   * attempt as failed with a `JobTimeoutError` (retried, or dead-lettered on
   * the last attempt). The concurrency slot of an attempt whose processor
   * ignored the signal stays taken in this process until that processor
   * ends; its retry does not wait for it, and starts on a free slot here or
   * on another replica.
   *
   * @since 0.14.0
   */
  readonly timeoutMs?: number;
  /**
   * A start-rate limit for this name. Redis shares the window across instances.
   * Memory enforces the limit in process. A job held back keeps its attempt count.
   * RabbitMQ, SQS, Cloudflare Queues and Redis clients without `eval`
   * refuse this option with `QueueRateLimitUnsupportedError`.
   *
   * @since 0.14.0
   */
  readonly limiter?: QueueRateLimit;
  /**
   * Invoked in the process that ran the job, after its processor resolved and
   * the job was acknowledged. A callback that throws is reported through the
   * application's logger and swallowed.
   *
   * @param job - The job as its processor received it
   * @param result - The processor's resolved value
   * @since 0.14.0
   */
  readonly onCompleted?: (job: IJob, result: unknown) => void | Promise<void>;
  /**
   * Invoked in the process that ran the job, each time its processor calls
   * {@linkcode IJob.updateProgress}. A callback that throws is reported through
   * the application's logger and swallowed.
   *
   * @param job - The job reporting progress
   * @param progress - The validated progress value
   * @since 0.14.0
   */
  readonly onProgress?: (job: IJob, progress: JobProgress) => void | Promise<void>;
  /**
   * Invoked when a job has exhausted its attempts, immediately before it is
   * dead-lettered — the only programmatic notice that work was permanently
   * abandoned. It can run more than once for one job, so keep it safe to
   * repeat. It does NOT fire on an attempt that will be retried.
   *
   * Without it a dead-lettered job is reachable only through
   * {@linkcode IQueue.getJob}, which reads it on the adapters that keep job
   * records (Memory, Redis); the adapters' dead-letter structures are internal.
   *
   * A callback that throws is reported through the application's logger and
   * swallowed; the dead-letter still happens, because losing the job as well as
   * the notification would be strictly worse than losing the notification.
   *
   * @param job - The job as its processor last received it, with the final
   * `attempts` count
   * @param error - The value the processor threw on the final attempt
   * @since 0.3.0
   */
  readonly onFailed?: (job: IJob, error: unknown) => void | Promise<void>;
}

/**
 * Options accepted when scheduling a recurring job.
 *
 * @since 0.1.0
 */
export interface RecurringOptions {
  /** Cron expression controlling the schedule. */
  readonly cron: string;
  /** Schedule identifier within the queue. Defaults to the job name. @since 0.15.0 */
  readonly id?: string;
}

/** A recurring schedule and its next due time. @since 0.15.0 */
export interface RecurringSchedule {
  /** Schedule identifier within the queue. @since 0.15.0 */
  readonly id: string;
  /** Name of the job added on each occurrence. @since 0.15.0 */
  readonly name: string;
  /** Cron expression controlling the schedule. @since 0.15.0 */
  readonly cron: string;
  /** Next due time. @since 0.15.0 */
  readonly nextRunAt: Date;
}

/**
 * Background job queue.
 *
 * @example
 * ```typescript
 * const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);
 * await queue.add('send-email', { to: user.email, template: 'welcome' });
 * queue.process<SendEmailJob>('send-email', async (job) => {
 *   await mailer.send(job.data);
 * }, { concurrency: 3 });
 * ```
 * @since 0.1.0
 */
export interface IQueue {
  /**
   * Enqueues a job.
   *
   * @typeParam T - The payload type
   * @param name - Job name: non-blank text without control characters
   * @param data - Job payload, a value JSON can write; `null` for a job without data
   * @param options - Delay and retry behavior
   * @returns The queue-assigned job ID
   */
  add<T>(name: string, data: T, options?: AddJobOptions): Promise<string>;
  /**
   * Registers a processor for a job name. One job name holds one processor:
   * a second registration under a name that has one throws, and the first
   * registration stands.
   *
   * @typeParam T - The payload type
   * @param name - Job name
   * @param processor - Invoked per job
   * @param options - Concurrency
   * @throws {DuplicateProcessorError} When a processor is already registered
   *   under this name
   * @since 0.1.0
   */
  process<T>(name: string, processor: JobProcessor<T>, options?: ProcessOptions): void;
  /**
   * Creates or replaces a schedule. An unchanged cron keeps its next run time
   * when the schedule is still due to run. Without an explicit id, remove the
   * schedule before registering different cron or data under the same name.
   *
   * @typeParam T - The payload type
   * @param name - Job name
   * @param data - Payload delivered on each occurrence; `null` for none
   * @param options - Cron expression and optional id
   * @throws {Error} If the backend does not support recurring schedules, or an
   *   implicit id would replace a different registration
   */
  addRecurring<T>(name: string, data: T, options: RecurringOptions): Promise<void>;
  /**
   * Removes a schedule. Jobs it has already added stay in the queue.
   * @param id - Schedule identifier
   * @returns Whether the schedule existed
   * @throws {Error} If the backend does not support recurring schedules
   * @since 0.15.0
   */
  removeRecurring(id: string): Promise<boolean>;
  /**
   * Lists active schedules by id.
   * @returns Schedule metadata, sorted by id
   * @throws {Error} If the backend does not support recurring schedules
   * @since 0.15.0
   */
  listRecurring(): Promise<readonly RecurringSchedule[]>;
  /**
   * Reads a job's stored record. Completed records are kept 24 hours and
   * failed ones 7 days unless the queue is configured otherwise.
   *
   * @param name - The job name the job was added under
   * @param id - The id {@linkcode IQueue.add} returned
   * @returns The record, or `null` when no record exists (never enqueued, or
   *   past its retention)
   * @throws {JobStateUnavailableError} On an adapter that keeps no job records
   *   (RabbitMQ, SQS, Cloudflare Queues), with `results: false`, or on a Redis
   *   client without `eval`
   * @throws {Error} After the queue stopped; records are read while the
   *   queue is running
   * @since 0.14.0
   */
  getJob(name: string, id: string): Promise<JobStateRecord | null>;
}
