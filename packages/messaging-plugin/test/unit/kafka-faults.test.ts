/** What the caller of a Kafka publish is told when the send fails. */
import * as kafkajs from 'kafkajs';
import {
  KafkaJSConnectionError,
  KafkaJSNonRetriableError,
  KafkaJSNumberOfRetriesExceeded,
  KafkaJSProtocolError,
  KafkaJSRequestTimeoutError,
} from 'kafkajs';
import { describe, expect, it, vi } from 'vitest';
import { BackendOutcomeUnknownError } from '@setu-ts/common';
import { classifyPublishFailure } from '../../src/brokers/kafka-faults.ts';
import { JsonSerializer, KafkaBroker } from '../../src/index.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeKafkaFactory } from '../fixtures/fake-kafkajs-client.ts';

// Exported, but missing from the library's types.
const { KafkaJSConnectionClosedError } = kafkajs as unknown as {
  KafkaJSConnectionClosedError: new (
    message: string,
    options: { host: string; port: number },
  ) => Error;
};
const retried = (cause: Error): Error =>
  new KafkaJSNumberOfRetriesExceeded(cause, { retryCount: 5, retryTime: 100 });

describe('a failed Kafka publish', () => {
  // kafkajs's own classes: matching by name must match what the library throws.
  it.each<[string, Error]>([
    ['a connection error', new KafkaJSConnectionError('connect ECONNREFUSED')],
    [
      'a closed connection',
      new KafkaJSConnectionClosedError('Closed', { host: 'kafka', port: 9092 }),
    ],
    ['a request timeout', new KafkaJSRequestTimeoutError('Request Produce timed out')],
    ['the last of several tries', retried(new KafkaJSConnectionError('connect ECONNREFUSED'))],
  ])('is an outage for %s', (_name, error) => {
    const classified = classifyPublishFailure(error);
    expect(classified).toBeInstanceOf(BackendOutcomeUnknownError);
    expect((classified as Error).cause).toBe(error);
  });

  it.each<[string, unknown]>([
    ['a refusal', new KafkaJSProtocolError(new Error('MESSAGE_TOO_LARGE'))],
    ['the last refusal of several', retried(new KafkaJSProtocolError(new Error('NOT_LEADER')))],
    ['an error of the client', new KafkaJSNonRetriableError('Invalid message')],
    ['no error at all', 'text'],
  ])('is handed on for %s', (_name, error) => {
    expect(classifyPublishFailure(error)).toBe(error);
  });

  it('ends at a cause that points back at itself', () => {
    const error = new Error('loop');
    error.cause = error;
    expect(classifyPublishFailure(error)).toBe(error);
  });

  it.each([undefined, { orderingKey: 'k' }])(
    'reaches the caller with options %j',
    async (options) => {
      const clock = clockRuntime();
      const factory = new FakeKafkaFactory();
      const broker = new KafkaBroker(clock.runtime, new JsonSerializer(), {
        client: factory as never,
      });
      await broker.connect();
      const cause = new KafkaJSConnectionError('connect ECONNREFUSED');
      vi.spyOn(factory.producer(), 'send').mockRejectedValue(cause);
      await expect(broker.publish('t', 1, options)).rejects.toMatchObject({
        name: 'BackendOutcomeUnknownError',
        cause,
      });
      await clock.finish(broker.disconnect());
    },
  );
});
