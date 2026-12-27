import { describe, expect, it } from 'vitest';
import {
  BatchConsumptionUnsupportedError,
  DuplicateProcessorError,
  httpStatusHintOf,
  JobPriorityUnsupportedError,
  JobStateUnavailableError,
  JobTimeoutError,
  QueueRateLimitUnsupportedError,
  QueueShutdownError,
  ScheduledDeliveryUnsupportedError,
  StorageOperationUnsupportedError,
} from '../../src/index.ts';

// Each refusal: the instance, its stable name, its fields and its exact
// message. None is a caller fault, so none carries an HTTP status hint.
const cases: {
  readonly error: Error;
  readonly name: string;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
}[] = [
  {
    error: new JobTimeoutError('reports', 250),
    name: 'JobTimeoutError',
    message: 'Job "reports" ran past its 250 ms time limit',
    fields: { jobName: 'reports', timeoutMs: 250 },
  },
  {
    error: new QueueShutdownError(),
    name: 'QueueShutdownError',
    message: 'The queue is shutting down',
    fields: {},
  },
  {
    error: new DuplicateProcessorError('reports'),
    name: 'DuplicateProcessorError',
    message: 'A processor for the job "reports" is already registered; register each job name once',
    fields: { jobName: 'reports' },
  },
  {
    error: new JobStateUnavailableError('sqs'),
    name: 'JobStateUnavailableError',
    message:
      'The sqs queue adapter does not support job records; keep results from an onCompleted handler instead',
    fields: { adapter: 'sqs' },
  },
  {
    error: new JobPriorityUnsupportedError('workers'),
    name: 'JobPriorityUnsupportedError',
    message:
      'The workers queue adapter does not support job priorities; use one job name per priority instead',
    fields: { adapter: 'workers' },
  },
  {
    error: new QueueRateLimitUnsupportedError('rabbitmq'),
    name: 'QueueRateLimitUnsupportedError',
    message:
      'The rabbitmq queue adapter does not support rate limits; bound throughput with concurrency times the number of instances',
    fields: { adapter: 'rabbitmq' },
  },
  {
    error: new ScheduledDeliveryUnsupportedError('kafka'),
    name: 'ScheduledDeliveryUnsupportedError',
    message:
      'The kafka broker cannot deliver a message later; enqueue a delayed queue job that publishes it instead',
    fields: { broker: 'kafka' },
  },
  {
    error: new ScheduledDeliveryUnsupportedError('nats', 'enable allow_msg_schedules on stream S'),
    name: 'ScheduledDeliveryUnsupportedError',
    message:
      'The nats broker cannot deliver a message later: enable allow_msg_schedules on stream S',
    fields: { broker: 'nats' },
  },
  {
    error: new BatchConsumptionUnsupportedError('custom'),
    name: 'BatchConsumptionUnsupportedError',
    message: 'The custom broker does not implement subscribeBatch; subscribe per message instead',
    fields: { broker: 'custom' },
  },
  {
    error: new BatchConsumptionUnsupportedError(
      'configured',
      "Orders.onBatch (@SubscribeBatch 'orders')",
    ),
    name: 'BatchConsumptionUnsupportedError',
    message:
      "The configured broker does not implement subscribeBatch, which Orders.onBatch (@SubscribeBatch 'orders') needs; subscribe per message instead",
    fields: { broker: 'configured' },
  },
  {
    error: new StorageOperationUnsupportedError('b2', 'getSignedUploadUrl maxBytes'),
    name: 'StorageOperationUnsupportedError',
    message: 'The b2 storage provider does not support getSignedUploadUrl maxBytes',
    fields: { provider: 'b2', operation: 'getSignedUploadUrl maxBytes' },
  },
];

describe('background-work refusals', () => {
  for (const { error, name, message, fields } of cases) {
    it(`${name}: ${message}`, () => {
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe(name);
      expect(error.message).toBe(message);
      for (const [key, value] of Object.entries(fields)) {
        expect((error as unknown as Record<string, unknown>)[key]).toBe(value);
      }
      expect(httpStatusHintOf(error)).toBeUndefined();
    });
  }
});
