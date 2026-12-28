/**
 * Queue plugin errors. StaleClaimError and RabbitMqMessageTooLargeError are internal.
 *
 * @module
 */
import { queuePath } from './adapters/sqs-layout.ts';

/**
 * A settlement belongs to a delivery that no longer owns the job.
 * Internal — never barrel-exported. Tokens are delivery fences, not authorization.
 */
export class StaleClaimError extends Error {
  constructor() {
    super('queue job claim is stale');
    this.name = 'StaleClaimError';
  }
}

/**
 * Why {@linkcode SqsDeadLetterTargetMissingError} was raised.
 *
 * - `no-target`: no `deadLetterQueues` entry and the queue has no `RedrivePolicy`.
 * - `policy-unreadable`: the `RedrivePolicy` is not JSON, or its target ARN or
 *   `maxReceiveCount` is malformed.
 * - `attributes-unavailable`: the transport has no `getQueueAttributes`, or the
 *   read was refused, failed or timed out (the error is the `cause`).
 * - `target-unresolvable`: the policy names a target but the transport has no
 *   `getQueueUrl`, or resolving it failed (the error is the `cause`).
 *
 * @since 0.14.1
 */
export type SqsDeadLetterTargetMissingReason =
  'no-target' | 'policy-unreadable' | 'attributes-unavailable' | 'target-unresolvable';

const TARGET_MISSING_TEXT: Readonly<Record<SqsDeadLetterTargetMissingReason, string>> = {
  'no-target': 'no deadLetterQueues entry and the queue has no RedrivePolicy',
  'policy-unreadable': "the queue's RedrivePolicy cannot be read",
  'attributes-unavailable': "the queue's attributes (RedrivePolicy) could not be read",
  'target-unresolvable': "the RedrivePolicy target's queue URL could not be resolved",
};

/**
 * A consumer has no proven dead-letter target. Raised before its first poll.
 * @since 0.14.1
 */
export class SqsDeadLetterTargetMissingError extends Error {
  /** Why no target could be proved. @since 0.14.0 */
  readonly reason: SqsDeadLetterTargetMissingReason;

  /**
   * @param jobName - The consumed name
   * @param queueUrl - Source queue URL; the message shows its path only
   * @param reason - Why no target could be proved (default `no-target`)
   * @param cause - The underlying read error, when one occurred
   * @returns The refusal error
   * @throws Never
   * @since 0.14.0
   */
  constructor(
    jobName: string,
    queueUrl: string,
    reason: SqsDeadLetterTargetMissingReason = 'no-target',
    cause?: unknown,
  ) {
    super(
      `SQS job "${jobName}" at "${queuePath(queueUrl)}" has no dead-letter target: ${TARGET_MISSING_TEXT[reason]}. ` +
        `Add a deadLetterQueues entry, configure a redrive policy on the queue, or set deadLetterQueues: { '${jobName}': false } to discard exhausted jobs. ` +
        'Required IAM rights: sqs:GetQueueAttributes on the source, sqs:GetQueueUrl for a policy target, sqs:SendMessage on the target, and kms:GenerateDataKey and kms:Decrypt for a customer-managed encrypted target.',
      cause === undefined ? undefined : { cause },
    );
    this.name = 'SqsDeadLetterTargetMissingError';
    this.reason = reason;
  }
}

/**
 * RabbitMQ refused a queue, exchange or binding this plugin needs: one of that name exists
 * with other settings, or the server's default queue type does not support them
 * (`406`), or the user may not configure it (`403`). Not an outage, so repeating
 * the call does not help. It stops the start for a processor in `processors`,
 * and rejects `add()`. A processor registered while the application runs is
 * reported and stays stopped until a restart.
 *
 * @since 0.15.0
 */
export class RabbitMqQueueRefusedError extends Error {
  /** The RabbitMQ queue or exchange involved. */
  readonly queue: string;
  /** RabbitMQ's reply code, `403` or `406`. */
  readonly code: number;

  /**
   * @param queue - The RabbitMQ queue or exchange
   * @param code - RabbitMQ's reply code
   * @param settings - The settings it was declared with, for the message
   * @param cause - The driver's error
   * @param kind - The topology resource RabbitMQ refused
   * @since 0.15.0
   */
  constructor(
    queue: string,
    code: number,
    settings: string,
    cause: unknown,
    kind: 'queue' | 'exchange' | 'binding' | 'delay queue' = 'queue',
  ) {
    super(
      `RabbitMQ refused ${kind} ${JSON.stringify(queue)} (${code}): ` +
        (code === 403
          ? 'the user lacks the permission to declare it.'
          : kind === 'queue'
            ? `it exists with other settings than ${settings}, or the server's default queue type ` +
              'does not support them. If it exists, delete it once it is empty and restart the ' +
              'application, or use another prefix. If it does not, make classic the default queue ' +
              'type of the virtual host.'
            : kind === 'binding'
              ? `the broker refused ${settings}. Check the bound resources and their permissions, or use another prefix.`
              : `it exists with other settings than ${settings}. Delete it when the delay queues are empty, or use another prefix.`),
      { cause },
    );
    this.name = 'RabbitMqQueueRefusedError';
    this.queue = queue;
    this.code = code;
  }
}

/**
 * A publish exceeds the broker's message size limit.
 * @since 0.15.0
 */
export class RabbitMqMessageTooLargeError extends RangeError {
  /** Stable reason for the refusal. @since 0.15.0 */
  readonly code = 'MESSAGE_TOO_LARGE';

  /**
   * @param limit - The broker's limit in bytes
   * @since 0.15.0
   */
  constructor(limit: number) {
    super(`RabbitMQ cannot publish a job larger than the server's ${limit} bytes`);
  }
}

/**
 * Thrown by a queue backend's `connect()` when the runtime platform is
 * Cloudflare Workers and the SDK cannot function. The throw fails
 * `app.start()` at the earliest possible point.
 *
 * @since 0.1.0
 */
export class QueueBackendUnavailableError extends Error {
  constructor(backend: string, specifier: string) {
    super(
      `${backend} (${specifier}) is not available on Cloudflare Workers — ` +
        'the SDK requires Node/Deno/Bun',
    );
    this.name = 'QueueBackendUnavailableError';
  }
}

/**
 * Thrown by {@linkcode SqsQueue} when a job name is not mapped in the
 * `queues` configuration. The error message names the job name and the
 * configured names.
 *
 * @since 0.1.0
 */
export class SqsQueueNotConfiguredError extends Error {
  constructor(jobName: string, configuredNames: readonly string[]) {
    super(
      `SQS queue for job "${jobName}" is not configured — ` +
        `configured names: ${configuredNames.join(', ')}`,
    );
    this.name = 'SqsQueueNotConfiguredError';
  }
}

/**
 * Thrown by {@linkcode SqsQueue} when a job delay exceeds SQS's 900 s
 * `DelaySeconds` ceiling. The delay is NOT clamped (a clamp runs the job
 * early); the caller must adjust the value.
 *
 * @since 0.1.0
 */
export class SqsDelayTooLongError extends Error {
  constructor(delayMs: number) {
    super(
      `Job delay ${delayMs}ms exceeds SQS maximum of 900000ms (900s) — ` +
        'SQS does not clamp the value, so the job would run early',
    );
    this.name = 'SqsDelayTooLongError';
  }
}

/** This queue adapter does not store recurring schedules. @since 0.15.0 */
export class RecurringNotSupportedError extends Error {
  /**
   * @param adapter - Name of the queue adapter
   * @since 0.15.0
   */
  constructor(adapter: string) {
    super(
      `${adapter} does not support recurring schedules. Register a job with the scheduler plugin ` +
        'that calls queue.add(), and use a distributed lock when running more than one replica.',
    );
    this.name = 'RecurringNotSupportedError';
  }
}
