/**
 * Plan M149 D4 — priorities: whole numbers 0–9, larger first, on the Memory
 * adapter's ready order; the RabbitMQ requeue keeps the message priority; the
 * SQS adapter refuses anything above 0.
 */
/*
 * The fake transports reproduce async SDK shapes whose stubs need no await;
 * the methods stay async so the fakes type-check against the adapters.
 */
/* eslint-disable require-await */

import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import type { IAmqpQueueChannel, IAmqpQueueConnection } from '../../src/interfaces/index.ts';
import { JobPriorityUnsupportedError } from '@setu-ts/common';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { SqsQueue } from '../../src/adapters/sqs-queue.ts';

describe('priority ordering (plan M149 D4)', () => {
  let runtime: FakeRuntimeServices;
  let adapter: MemoryQueue;
  let service: QueueService;

  beforeEach(() => {
    runtime = new FakeRuntimeServices(1_000);
    adapter = new MemoryQueue({ now: () => runtime.now() });
    service = new QueueService(adapter, runtime, { pollIntervalMs: 10_000 });
  });

  it('reserves higher priority first among due jobs', async () => {
    await service.connect();
    await service.add('orders', { n: 'low' }, { priority: 0 });
    await service.add('orders', { n: 'high' }, { priority: 9 });
    await service.add('orders', { n: 'mid' }, { priority: 5 });

    const due = await adapter.reserve<{ n: string }>('orders', 10, runtime.now());
    expect(due.map((job) => job.data.n)).toEqual(['high', 'mid', 'low']);
    await service.disconnect();
  });

  it('orders same-priority jobs by availability', async () => {
    await service.connect();
    await service.add('orders', { n: 'later' }, { delayMs: 200 });
    await service.add('orders', { n: 'sooner' });

    const due = await adapter.reserve<{ n: string }>('orders', 10, runtime.now());
    expect(due.map((job) => job.data.n)).toEqual(['sooner']);
    const later = await adapter.reserve<{ n: string }>('orders', 10, runtime.now() + 1_000);
    expect(later.map((job) => job.data.n)).toEqual(['later']);
    await service.disconnect();
  });

  it('a delayed job joins its priority level when it becomes due', async () => {
    await service.connect();
    await service.add('orders', { n: 'due-low' }, { priority: 0 });
    await service.add('orders', { n: 'delayed-high' }, { priority: 9, delayMs: 500 });
    await runtime.advanceMs(0);

    let due = await adapter.reserve<{ n: string }>('orders', 10, runtime.now());
    expect(due.map((job) => job.data.n)).toEqual(['due-low']);

    await runtime.advanceMs(1_000);
    due = await adapter.reserve<{ n: string }>('orders', 10, runtime.now());
    expect(due.map((job) => job.data.n)).toEqual(['delayed-high']);
    await service.disconnect();
  });

  it('a retried job keeps its priority', async () => {
    await service.connect();
    const id = await service.add('orders', { n: 'again' }, { priority: 7 });
    const [reserved] = await adapter.reserve<{ n: string }>('orders', 1, runtime.now());
    await adapter.requeue('orders', id, runtime.now(), 2, reserved!.claimToken!);

    const due = await adapter.reserve<{ n: string }>('orders', 10, runtime.now());
    expect(due.map((job) => job.data.n)).toEqual(['again']);
    expect(due[0]!.priority).toBe(7);
    await service.disconnect();
  });

  it('refuses a priority outside 0–9 at add, with a RangeError', async () => {
    await service.connect();
    for (const priority of [-1, 10, 1.5, Number.NaN]) {
      await expect(service.add('orders', {}, { priority })).rejects.toThrow(RangeError);
    }
    await expect(service.add('orders', {}, { priority: 0 })).resolves.toBeDefined();
    await expect(service.add('orders', {}, { priority: 9 })).resolves.toBeDefined();
    await service.disconnect();
  });
});

describe('RabbitMQ priority (plan M149 D4, F3)', () => {
  function channelWith(
    calls: Array<{ method: string; args: unknown[] }>,
    deliverFirst?: { body: string },
  ): IAmqpQueueConnection {
    let delivered = false;
    const channel: IAmqpQueueChannel = {
      assertExchange: () => Promise.resolve(),
      bindQueue: () => Promise.resolve(),
      bindExchange: () => Promise.resolve(),
      checkQueue: () => Promise.resolve({ messageCount: 0 }),
      nack: () => {},
      on: () => {},
      assertQueue: async (queue, options) => {
        calls.push({ method: 'assertQueue', args: [queue, options] });
        return { queue };
      },
      publish: (exchange, routingKey, content, options) => {
        calls.push({ method: 'publish', args: [exchange, routingKey, content, options] });
        return true;
      },
      get: async () => {
        if (deliverFirst !== undefined && !delivered) {
          delivered = true;
          calls.push({ method: 'get', args: ['he.queue.email.ready'] });
          return {
            content: Buffer.from(deliverFirst.body, 'utf8'),
            fields: {},
            properties: {},
          };
        }
        calls.push({ method: 'get', args: ['he.queue.email.ready'] });
        return false;
      },
      ack: () => {},
      close: async () => {},
    };
    return {
      createChannel: async () => channel,
      close: async () => {},
    };
  }

  it('declares the ready queue with x-max-priority: 9', async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const queue = new RabbitMqQueue(new FakeRuntimeServices(), {
      client: channelWith(calls),
      reportWarning: () => {},
    });
    await queue.connect();
    await queue.enqueue({
      id: 'j1',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
    });
    const ready = calls.find(
      (c) => c.method === 'assertQueue' && String(c.args[0]).endsWith('.ready'),
    );
    expect(ready?.args[1]).toMatchObject({ durable: true, maxPriority: 9 });
    await queue.disconnect();
  });

  it('publishes the job priority on both the ready and the delayed path', async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const queue = new RabbitMqQueue(new FakeRuntimeServices(1_000), {
      client: channelWith(calls),
      reportWarning: () => {},
    });
    await queue.connect();
    await queue.enqueue({
      id: 'j1',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 1000,
      priority: 7,
    });
    await queue.enqueue({
      id: 'j2',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 9000,
      priority: 3,
    });
    const publishes = calls.filter((c) => c.method === 'publish');
    expect(publishes[0]?.args[3]).toEqual({
      priority: 7,
      persistent: true,
      mandatory: true,
      messageId: expect.any(String),
    });
    expect(publishes[1]?.args[3]).toEqual({
      priority: 3,
      persistent: true,
      mandatory: true,
      messageId: expect.any(String),
    });
    await queue.disconnect();
  });

  it('leaves priority and persistence off when neither is requested', async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const queue = new RabbitMqQueue(new FakeRuntimeServices(1_000), {
      client: channelWith(calls),
      reportWarning: () => {},
      persistentMessages: false,
    });
    await queue.connect();
    await queue.enqueue({
      id: 'j1',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 1000,
    });
    const publishes = calls.filter((c) => c.method === 'publish');
    expect(publishes[0]?.args[3]).toEqual({ mandatory: true, messageId: expect.any(String) });
    await queue.disconnect();
  });

  it('requeue keeps the message priority', async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const job = {
      id: 'j1',
      name: 'email',
      data: {},
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 1000,
      priority: 6,
    };
    const queue = new RabbitMqQueue(new FakeRuntimeServices(1_000), {
      client: channelWith(calls, { body: JSON.stringify(job) }),
      reportWarning: () => {},
    });
    await queue.connect();
    const reserved = await queue.reserve('email', 1, 1000);
    expect(reserved).toHaveLength(1);

    await queue.requeue('email', reserved[0]!.id, 9000, 2, reserved[0]!.claimToken!);
    const publish = calls.filter((c) => c.method === 'publish').at(-1);
    // The replacement publish carries the job's priority again, so the
    // dead-letter exchange delivers the retried job at its level.
    expect(publish?.args[3]).toEqual({
      priority: 6,
      persistent: true,
      mandatory: true,
      messageId: expect.any(String),
    });
    await queue.disconnect();
  });
});

describe('the SQS priority refusal (plan M149 D4)', () => {
  it('refuses a priority above 0 at enqueue', async () => {
    const queue = new SqsQueue(new FakeRuntimeServices(), {
      queues: { email: 'https://sqs.local/email' },
      client: {
        send: async () => ({}),
        receive: async () => ({ messages: [] }),
        delete: async () => ({}),
        changeVisibility: async () => ({}),
        close: async () => {},
      } as never,
    });
    await queue.connect();
    await expect(
      queue.enqueue({
        id: 'j1',
        name: 'email',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
        priority: 1,
      }),
    ).rejects.toBeInstanceOf(JobPriorityUnsupportedError);
    await expect(
      queue.enqueue({
        id: 'j2',
        name: 'email',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
      }),
    ).resolves.toBeUndefined();
    await queue.disconnect();
  });

  it('accepts priority 0 silently', async () => {
    const queue = new SqsQueue(new FakeRuntimeServices(), {
      queues: { email: 'https://sqs.local/email' },
      client: {
        send: async () => ({}),
        receive: async () => ({ messages: [] }),
        delete: async () => ({}),
        changeVisibility: async () => ({}),
        close: async () => {},
      } as never,
    });
    await queue.connect();
    await expect(
      queue.enqueue({
        id: 'j1',
        name: 'email',
        data: {},
        attempts: 1,
        maxAttempts: 3,
        availableAtMs: 0,
        priority: 0,
      }),
    ).resolves.toBeUndefined();
    await queue.disconnect();
  });
});
