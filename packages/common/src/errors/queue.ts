/**
 * Named queue errors, thrown by the QueuePlugin's service and adapters and by
 * the Cloudflare plugin's `WorkersQueue` (two packages that may not import one
 * another, so the classes live here). None carries an HTTP status hint: each is
 * a server-side condition, answered as a masked 500 if it reaches a request.
 *
 * @module
 */

/**
 * An attempt ran past its time limit. It is the abort reason of
 * `IJob.signal` and the failure the attempt settles with.
 *
 * @example
 * ```typescript
 * import { JobTimeoutError } from '@setu-ts/common';
 *
 * const error = new JobTimeoutError('resize', 30_000);
 * // error.message → 'Job "resize" ran past its 30000 ms time limit'
 * ```
 * @since 0.14.0
 */
export class JobTimeoutError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'JobTimeoutError';

  /** The job name whose attempt timed out. */
  readonly jobName: string;

  /** The time limit, in milliseconds. */
  readonly timeoutMs: number;

  /**
   * @param jobName - The job name whose attempt timed out
   * @param timeoutMs - The time limit, in milliseconds
   */
  constructor(jobName: string, timeoutMs: number) {
    super(`Job ${JSON.stringify(jobName)} ran past its ${timeoutMs} ms time limit`);
    this.jobName = jobName;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The queue's shutdown drain is about to run out of time with the job still
 * running: one second before its bound, or halfway through a bound under two
 * seconds. It is the abort reason of `IJob.signal`; the job is redelivered by adapters that
 * redeliver unacknowledged work, and lost with the process on the memory
 * adapter.
 *
 * @example
 * ```typescript
 * import { QueueShutdownError } from '@setu-ts/common';
 *
 * const reason = new QueueShutdownError();
 * // reason.message → 'The queue is shutting down'
 * ```
 * @since 0.14.0
 */
export class QueueShutdownError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'QueueShutdownError';

  constructor() {
    super('The queue is shutting down');
  }
}

/**
 * A processor was registered under a job name that already has one. The
 * first registration stands; the second `process()` call throws, and two
 * declared processors under one name stop the start.
 *
 * @example
 * ```typescript
 * import { DuplicateProcessorError } from '@setu-ts/common';
 *
 * const error = new DuplicateProcessorError('send-email');
 * // error.message →
 * // 'A processor for the job "send-email" is already registered; register each job name once'
 * ```
 * @since 0.15.0
 */
export class DuplicateProcessorError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'DuplicateProcessorError';

  /** The job name that was registered twice. */
  readonly jobName: string;

  /** @param jobName - The job name that was registered twice */
  constructor(jobName: string) {
    super(
      `A processor for the job ${JSON.stringify(jobName)} is already registered; ` +
        'register each job name once',
    );
    this.jobName = jobName;
  }
}

/**
 * Base text shared by the three refusals an adapter without a feature
 * answers with, so each names the adapter and the feature the same way.
 */
function unsupported(adapter: string, feature: string, remedy: string): string {
  return `The ${adapter} queue adapter does not support ${feature}; ${remedy}`;
}

/**
 * `IQueue.getJob` was called where no job records are kept: on RabbitMQ, SQS
 * or Cloudflare Queues, with `results: false`, or on a Redis client without
 * `eval`.
 *
 * @example
 * ```typescript
 * import { JobStateUnavailableError } from '@setu-ts/common';
 *
 * const error = new JobStateUnavailableError('sqs');
 * // error.adapter → 'sqs'
 * ```
 * @since 0.14.0
 */
export class JobStateUnavailableError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'JobStateUnavailableError';

  /** The adapter that keeps no job records. */
  readonly adapter: string;

  /** @param adapter - The adapter that keeps no job records */
  constructor(adapter: string) {
    super(unsupported(adapter, 'job records', 'keep results from an onCompleted handler instead'));
    this.adapter = adapter;
  }
}

/**
 * `AddJobOptions.priority` above 0 was passed to an adapter without
 * priorities (SQS, Cloudflare Queues or Redis without `eval`).
 *
 * @example
 * ```typescript
 * import { JobPriorityUnsupportedError } from '@setu-ts/common';
 *
 * const error = new JobPriorityUnsupportedError('sqs');
 * // error.adapter → 'sqs'
 * ```
 * @since 0.14.0
 */
export class JobPriorityUnsupportedError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'JobPriorityUnsupportedError';

  /** The adapter without priorities. */
  readonly adapter: string;

  /** @param adapter - The adapter without priorities */
  constructor(adapter: string) {
    super(unsupported(adapter, 'job priorities', 'use one job name per priority instead'));
    this.adapter = adapter;
  }
}

/**
 * `ProcessOptions.limiter` was passed to an adapter that cannot enforce it
 * (RabbitMQ, SQS, Cloudflare Queues or Redis without `eval`).
 *
 * @example
 * ```typescript
 * import { QueueRateLimitUnsupportedError } from '@setu-ts/common';
 *
 * const error = new QueueRateLimitUnsupportedError('rabbitmq');
 * // error.adapter → 'rabbitmq'
 * ```
 * @since 0.14.0
 */
export class QueueRateLimitUnsupportedError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'QueueRateLimitUnsupportedError';

  /** The adapter without a shared rate window. */
  readonly adapter: string;

  /** @param adapter - The adapter without a shared rate window */
  constructor(adapter: string) {
    super(
      unsupported(
        adapter,
        'rate limits',
        'bound throughput with concurrency times the number of instances',
      ),
    );
    this.adapter = adapter;
  }
}
