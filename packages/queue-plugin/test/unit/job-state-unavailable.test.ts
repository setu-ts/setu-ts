/**
 * Plan M149 D2 (R2) — `IQueue.getJob` refuses by name on the adapters that
 * keep no job records.
 */
/*
 * The fake transports reproduce async SDK shapes whose stubs need no await;
 * the methods stay async so the fakes type-check against the adapters.
 */
/* eslint-disable require-await */

import { describe, expect, it } from 'vitest';
import { JobStateUnavailableError } from '@setu-ts/common';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { SqsQueue } from '../../src/adapters/sqs-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';

describe('job state unavailable (plan M149 D2)', () => {
  it('the RabbitMQ-backed queue rejects getJob with the adapter named', async () => {
    const adapter = new RabbitMqQueue(new FakeRuntimeServices(), {
      client: {
        createChannel: async () => {
          throw new Error('unused');
        },
        close: async () => {},
      },
    });
    const service = new QueueService(adapter, new FakeRuntimeServices());
    await expect(service.getJob('email', 'j1')).rejects.toThrow(JobStateUnavailableError);
    await expect(service.getJob('email', 'j1')).rejects.toThrow(/RabbitMqQueue/);
  });

  it('the SQS-backed queue rejects getJob with the adapter named', async () => {
    const adapter = new SqsQueue(new FakeRuntimeServices(), {
      queues: { email: 'https://sqs.local/email' },
      client: {
        send: async () => ({}),
        receive: async () => ({ messages: [] }),
        delete: async () => ({}),
        changeVisibility: async () => ({}),
        close: async () => {},
      } as never,
    });
    const service = new QueueService(adapter, new FakeRuntimeServices());
    await expect(service.getJob('email', 'j1')).rejects.toThrow(JobStateUnavailableError);
    await expect(service.getJob('email', 'j1')).rejects.toThrow(/SqsQueue/);
  });

  it('results: false rejects getJob even where a store exists', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({ now: () => runtime.now(), results: false });
    const service = new QueueService(adapter, runtime, { results: false });
    await expect(service.getJob('email', 'j1')).rejects.toThrow(JobStateUnavailableError);
  });

  it('a Redis client without eval rejects getJob (plan M149 F2)', async () => {
    const queue = new RedisQueue({ client: new FakeRedisClient() });
    await queue.connect();
    const service = new QueueService(queue, new FakeRuntimeServices());
    await expect(service.getJob('email', 'j1')).rejects.toThrow(JobStateUnavailableError);
    await queue.disconnect();
  });

  it('the refusal names the remedy, not the caller input', async () => {
    const adapter = new RabbitMqQueue(new FakeRuntimeServices(), {
      client: {
        createChannel: async () => {
          throw new Error('unused');
        },
        close: async () => {},
      },
    });
    const service = new QueueService(adapter, new FakeRuntimeServices());
    const error = await service.getJob('secret-name', 'secret-id').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobStateUnavailableError);
    expect((error as Error).message).toContain('onCompleted');
    expect((error as Error).message).not.toContain('secret-name');
    expect((error as Error).message).not.toContain('secret-id');
  });
});
