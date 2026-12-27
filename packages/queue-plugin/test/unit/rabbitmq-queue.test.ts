/**
 * Unit tests for RabbitMqQueue adapter.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { RabbitMqQueue, validateClient } from '../../src/adapters/rabbitmq-queue.ts';
import { createFakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeAmqpQueueChannel } from '../fixtures/fake-amqplib-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

describe('RabbitMqQueue', () => {
  it('probes a throwaway channel, closes it, refuses faults and failed round trips', async () => {
    const runtime = new FakeRuntimeServices(0);
    const consumer = new FakeAmqpQueueChannel();
    const shared = new FakeAmqpQueueChannel();
    const temporary = new FakeAmqpQueueChannel();
    const close = vi.spyOn(temporary, 'close');
    const sharedClose = vi.spyOn(shared, 'close');
    const open = vi
      .fn(() => Promise.resolve(temporary))
      .mockResolvedValueOnce(consumer)
      .mockResolvedValueOnce(new FakeAmqpQueueChannel());
    const connection = Object.assign(new EventEmitter(), {
      createConfirmChannel: () => Promise.resolve(shared),
      createChannel: open,
      close: async () => {},
    });
    const queue = new RabbitMqQueue(runtime, { client: connection });
    await queue.connect();
    try {
      expect(await queue.isHealthy!()).toBe(true);
      expect(open).toHaveBeenCalledTimes(3);
      expect(close).toHaveBeenCalledTimes(1);
      expect(sharedClose).not.toHaveBeenCalled();
      open.mockRejectedValueOnce(new Error('broker refused channel'));
      expect(await queue.isHealthy!()).toBe(false);
      close.mockRejectedValueOnce(new Error('broker closed channel'));
      expect(await queue.isHealthy!()).toBe(false);
      const beforeFault = open.mock.calls.length;
      connection.emit('error', new Error('connection lost'));
      expect(await queue.isHealthy!()).toBe(false);
      expect(open).toHaveBeenCalledTimes(beforeFault);
    } finally {
      await queue.disconnect();
    }
  });
  describe('validateClient', () => {
    it('rejects null', () => {
      expect(validateClient(null)).toBe(false);
    });

    it('rejects non-object', () => {
      expect(validateClient('string')).toBe(false);
      expect(validateClient(123)).toBe(false);
      expect(validateClient(true)).toBe(false);
    });

    it('rejects object missing methods', () => {
      expect(validateClient({})).toBe(false);
      expect(validateClient({ createChannel: () => {} })).toBe(false);
    });

    it('accepts object with all required methods', () => {
      const client = {
        createChannel: () => Promise.resolve({}),
        close: () => Promise.resolve(),
      };
      expect(validateClient(client)).toBe(true);
    });
  });

  describe('lifecycle', () => {
    it('isReady() is false before connect', () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);
      expect(queue.isReady()).toBe(false);
    });

    it('isReady() is true after connect with fake client', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();
      expect(queue.isReady()).toBe(true);
    });

    it('isReady() is false after disconnect', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();
      await queue.disconnect();
      expect(queue.isReady()).toBe(false);
    });

    it('connect() is idempotent', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();
      await queue.connect(); // Second call should not error
      expect(queue.isReady()).toBe(true);
    });
  });

  describe('AMQP short-string limits', () => {
    // An encoded routing word has room for 199 bytes.
    const job = (name: string) => ({
      id: '1',
      name,
      data: {},
      attempts: 0,
      maxAttempts: 1,
      availableAtMs: 0,
    });

    it('refuses a prefix that leaves no room for a job name, at construction', () => {
      const runtime = new FakeRuntimeServices();
      // The undeliverable queue suffix occupies 20 bytes.
      expect(() => new RabbitMqQueue(runtime, { prefix: 'p'.repeat(236) })).toThrow(
        'prefix leaves no room',
      );
      expect(() => new RabbitMqQueue(runtime, { prefix: 'p'.repeat(235) })).not.toThrow();
    });

    it('refuses an oversized job name before any channel operation', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();
      const before = fakeClient.calls.length;

      const longName = 'n'.repeat(200);
      await expect(queue.enqueue(job(longName))).rejects.toThrow(
        'its encoded name exceeds 199 UTF-8 bytes',
      );
      await expect(queue.reserve(longName, 1, 0)).rejects.toThrow('its encoded name exceeds');
      expect(fakeClient.calls.length).toBe(before);

      // An encoded name of exactly 199 bytes is accepted.
      await queue.enqueue(job('n'.repeat(199)));
      expect(fakeClient.calls.some((c) => c.method === 'assertQueue')).toBe(true);
      await queue.disconnect();
    });
  });

  describe('enqueue and reserve with fake client', () => {
    let runtime: FakeRuntimeServices;
    let fakeClient: ReturnType<typeof createFakeAmqpConnection>;
    let queue: RabbitMqQueue;
    let channel: FakeAmqpQueueChannel;

    beforeEach(async () => {
      runtime = new FakeRuntimeServices();
      fakeClient = createFakeAmqpConnection();
      queue = new RabbitMqQueue(runtime, { client: fakeClient, prefix: 'test.queue' });
      await queue.connect();

      channel = fakeClient.consumer;
    });

    it('enqueue (no delay) publishes to ready queue', async () => {
      const job = {
        id: '1',
        name: 'test',
        data: { foo: 'bar' },
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now(),
      };

      await queue.enqueue(job);

      const readyBuffer = channel.getReadyBuffer('test.queue.test.ready');
      expect(readyBuffer.length).toBe(1);
      expect(Buffer.isBuffer(readyBuffer[0].content)).toBe(true);

      // Verify content round-trips
      const decoded = JSON.parse(readyBuffer[0].content.toString('utf8'));
      expect(decoded.id).toBe('1');
      expect(decoded.data.foo).toBe('bar');
    });

    it('enqueue routes a delayed job through the highest delay level', async () => {
      const job = {
        id: '2',
        name: 'test',
        data: { baz: 'qux' },
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now() + 5000,
      };

      await queue.enqueue(job);

      const delayBuffer = channel.getDelayBuffer('test.queue.delay.5');
      expect(delayBuffer).toHaveLength(1);
      expect(delayBuffer[0]!.options).not.toHaveProperty('expiration');
      expect(channel.getReadyBuffer('test.queue.test.ready')).toHaveLength(0);
    });

    it('reserve polls via get() and returns jobs', async () => {
      // First enqueue a job
      const job = {
        id: '3',
        name: 'test',
        data: { test: 'data' },
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now(),
      };
      await queue.enqueue(job);

      // Now reserve
      const reserved = await queue.reserve('test', 1, runtime.now());

      expect(reserved.length).toBe(1);
      expect(reserved[0].id).toBe('3');
      expect((reserved[0] as { data: { test: string } }).data.test).toBe('data');
    });

    it('reserve stops at false (empty queue sentinel)', async () => {
      const reserved = await queue.reserve('empty', 5, runtime.now());
      expect(reserved.length).toBe(0);
    });

    it('reserve claims jobs (second call returns nothing)', async () => {
      const job = {
        id: '4',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now(),
      };
      await queue.enqueue(job);

      const reserved1 = await queue.reserve('test', 10, runtime.now());
      expect(reserved1.length).toBe(1);

      const reserved2 = await queue.reserve('test', 10, runtime.now());
      expect(reserved2.length).toBe(0);
    });

    it('ack removes job from processing', async () => {
      const job = {
        id: '5',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now(),
      };
      await queue.enqueue(job);
      const reserved = await queue.reserve('test', 1, runtime.now());

      await queue.ack('test', '5', reserved[0].claimToken);
      // Acked job should no longer appear on reserve
      const afterAck = await queue.reserve('test', 10, runtime.now());
      expect(afterAck.length).toBe(0);
    });

    it('requeue routes through the delay levels and acknowledges the original', async () => {
      const job = {
        id: '6',
        name: 'test',
        data: { foo: 'bar' },
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now(),
      };
      await queue.enqueue(job);
      const reserved = await queue.reserve('test', 1, runtime.now());
      expect(reserved.length).toBe(1);

      const newAvailableAtMs = runtime.now() + 10000;
      await queue.requeue('test', '6', newAvailableAtMs, 1, reserved[0].claimToken);

      // Find the publish call to the delay queue
      const [target, key] = [
        'test.queue.delay.6',
        [...'1100100'.padStart(28, '0'), 'test'].join('.'),
      ];
      const publishCalls = fakeClient.publisher.calls.filter(
        (c) => c.method === 'publish' && c.args[0] === target,
      );
      expect(publishCalls.length).toBe(1);

      const publishCall = publishCalls[0];
      const routingKey = publishCall.args[1];
      const content = publishCall.args[2] as Buffer;
      const options = publishCall.args[3];

      // Assert delay routing key
      expect(routingKey).toBe(key);

      // Assert content is a Buffer
      expect(Buffer.isBuffer(content)).toBe(true);

      expect(options).not.toHaveProperty('expiration');

      // Assert payload has updated attempts and availableAtMs
      const decoded = JSON.parse(content.toString('utf8'));
      expect(decoded.attempts).toBe(1);
      expect(decoded.availableAtMs).toBe(newAvailableAtMs);
      expect(decoded.data.foo).toBe('bar');

      // Assert the original message was acked
      const ackCalls = channel.calls.filter((c) => c.method === 'ack');
      expect(ackCalls.length).toBe(1);
    });

    it('deadLetter publishes to dead queue', async () => {
      const job = {
        id: '7',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now(),
      };
      await queue.enqueue(job);
      const reserved = await queue.reserve('test', 1, runtime.now());
      expect(reserved.length).toBe(1);

      await queue.deadLetter('test', '7', runtime.now(), reserved[0].claimToken);

      const deadBuffer = channel.getReadyBuffer('test.queue.test.dead');
      expect(deadBuffer.length).toBe(1);
    });

    it('declares durable job queues and a quorum delay level with its dead-letter exchange', async () => {
      // Connect the adapter and enqueue a job to trigger queue assertion
      const fakeClient2 = createFakeAmqpConnection();
      const queue2 = new RabbitMqQueue(runtime, { client: fakeClient2, prefix: 'test.queue' });
      await queue2.connect();

      // Enqueue a delayed job to trigger queue assertion
      await queue2.enqueue({
        id: 'dlx-test',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now() + 5000,
      });

      // Find all assertQueue calls
      const assertQueueCalls = fakeClient2.calls.filter((c) => c.method === 'assertQueue');

      // Find the delay queue assert
      const delayQueueCall = assertQueueCalls.find((c) => c.args[0] === 'test.queue.delay.0');
      expect(delayQueueCall).toBeDefined();

      expect(delayQueueCall!.args[1]).toMatchObject({
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-message-ttl': 100,
          'x-dead-letter-exchange': 'test.queue.delay.deliver',
        },
      });

      // Find the ready queue assert
      const readyQueueCall = assertQueueCalls.find((c) => c.args[0] === 'test.queue.test.ready');
      expect(readyQueueCall).toBeDefined();
      const readyOptions = readyQueueCall!.args[1] as { durable: boolean };
      expect(readyOptions.durable).toBe(true);
      // Ready queue should NOT have DLX keys
      expect((readyOptions as Record<string, unknown>).deadLetterExchange).toBeUndefined();
      expect((readyOptions as Record<string, unknown>).deadLetterRoutingKey).toBeUndefined();

      // Find the dead queue assert
      const deadQueueCall = assertQueueCalls.find((c) => c.args[0] === 'test.queue.test.dead');
      expect(deadQueueCall).toBeDefined();
      const deadOptions = deadQueueCall!.args[1] as { durable: boolean };
      expect(deadOptions.durable).toBe(true);
      // Dead queue should NOT have DLX keys
      expect((deadOptions as Record<string, unknown>).deadLetterExchange).toBeUndefined();
      expect((deadOptions as Record<string, unknown>).deadLetterRoutingKey).toBeUndefined();
    });
  });

  describe('recurring jobs', () => {
    let runtime: FakeRuntimeServices;
    let fakeClient: ReturnType<typeof createFakeAmqpConnection>;
    let queue: RabbitMqQueue;

    beforeEach(async () => {
      runtime = new FakeRuntimeServices();
      fakeClient = createFakeAmqpConnection();
      queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();
    });

    it('storeRecurring stores the job', async () => {
      const rec = {
        id: 'rec-1',
        name: 'daily-task',
        data: { type: 'cleanup' },
        cron: '0 0 * * *',
        nextRunAtMs: runtime.now() + 3600000,
      };

      await queue.storeRecurring(rec);

      const due = await queue.fetchRecurringDue(runtime.now() + 7200000);
      expect(due.length).toBe(1);
      expect(due[0].id).toBe('rec-1');
    });

    it('fetchRecurringDue filters by nextRunAtMs', async () => {
      const rec1 = {
        id: 'rec-1',
        name: 'task-1',
        data: {},
        cron: '0 * * * *',
        nextRunAtMs: runtime.now(),
      };
      const rec2 = {
        id: 'rec-2',
        name: 'task-2',
        data: {},
        cron: '0 * * * *',
        nextRunAtMs: runtime.now() + 100000,
      };

      await queue.storeRecurring(rec1);
      await queue.storeRecurring(rec2);

      const due = await queue.fetchRecurringDue(runtime.now() + 50000);
      expect(due.length).toBe(1);
      expect(due[0].id).toBe('rec-1');
    });

    it('advanceRecurring updates nextRunAtMs', async () => {
      const rec = {
        id: 'rec-3',
        name: 'task-3',
        data: {},
        cron: '0 * * * *',
        nextRunAtMs: runtime.now(),
      };

      await queue.storeRecurring(rec);
      await queue.advanceRecurring('rec-3', runtime.now() + 3600000);

      const due = await queue.fetchRecurringDue(runtime.now() + 1000);
      expect(due.length).toBe(0);
    });
  });

  describe('prefix option', () => {
    it('uses custom prefix for queue names', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, {
        client: fakeClient,
        prefix: 'custom.prefix',
      });
      await queue.connect();

      const job = {
        id: '1',
        name: 'myjob',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now(),
      };
      await queue.enqueue(job);

      const channel = await (
        fakeClient as unknown as { createChannel(): Promise<FakeAmqpQueueChannel> }
      ).createChannel();
      const readyBuffer = channel.getReadyBuffer('custom.prefix.myjob.ready');
      expect(readyBuffer.length).toBe(1);
    });
  });

  describe('guarded real-import test', () => {
    it('enters loadAmqplib when no client injected and URL is invalid', async () => {
      const runtime = new FakeRuntimeServices();
      // No client injected, invalid URL
      const queue = new RabbitMqQueue(runtime, { url: 'amqp://localhost:9999' });

      // This should reject because the port is not listening
      // which means it attempted the real connection (loadAmqplib path)
      await expect(queue.connect()).rejects.toThrow();
    });
  });

  describe('throws when not connected', () => {
    it('enqueue throws when not connected', async () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);

      const job = {
        id: '1',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: runtime.now(),
      };

      await expect(queue.enqueue(job)).rejects.toMatchObject({
        name: 'BackendUnavailableError',
        cause: { message: expect.stringContaining('not connected') },
      });
    });

    it('reserve throws when not connected', async () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);

      await expect(queue.reserve('test', 1, runtime.now())).rejects.toThrow('not connected');
    });
  });

  describe('error paths and edge cases', () => {
    it('requeue rejects when job not in processing', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();

      // Try to requeue a job that was never reserved
      await expect(queue.requeue('test', 'nonexistent', runtime.now(), 1)).rejects.toThrow(
        'claim is stale',
      );
    });

    it('deadLetter rejects when job not in processing', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();

      // Try to deadLetter a job that was never reserved
      await expect(queue.deadLetter('test', 'nonexistent', runtime.now())).rejects.toThrow(
        'claim is stale',
      );
    });

    it('advanceRecurring returns early when recurring job not found', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();

      // Try to advance a recurring job that doesn't exist
      await expect(queue.advanceRecurring('nonexistent', runtime.now())).resolves.toBeUndefined();
    });

    it('disconnect with injected client clears channel and connection state', async () => {
      const runtime = new FakeRuntimeServices();
      const fakeClient = createFakeAmqpConnection();
      const queue = new RabbitMqQueue(runtime, { client: fakeClient });
      await queue.connect();

      await queue.disconnect();

      // After disconnect, isReady should be false
      expect(queue.isReady()).toBe(false);
    });
  });

  describe('throws when not connected (additional methods)', () => {
    it('ack throws when not connected', async () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);

      await expect(queue.ack('test', '1')).rejects.toThrow('RabbitMqQueue is not connected');
    });

    it('storeRecurring throws when not connected', async () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);

      await expect(
        queue.storeRecurring({
          id: 'r1',
          name: 'test',
          data: {},
          cron: '* * * * *',
          nextRunAtMs: runtime.now(),
        }),
      ).rejects.toThrow('RabbitMqQueue is not connected');
    });

    it('fetchRecurringDue throws when not connected', async () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);

      await expect(queue.fetchRecurringDue(runtime.now())).rejects.toThrow(
        'RabbitMqQueue is not connected',
      );
    });

    it('advanceRecurring throws when not connected', async () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);

      await expect(queue.advanceRecurring('r1', runtime.now())).rejects.toThrow(
        'RabbitMqQueue is not connected',
      );
    });

    it('requeue throws when not connected', async () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);

      await expect(queue.requeue('test', '1', runtime.now(), 1)).rejects.toThrow(
        'RabbitMqQueue is not connected',
      );
    });

    it('deadLetter throws when not connected', async () => {
      const runtime = new FakeRuntimeServices();
      const queue = new RabbitMqQueue(runtime);

      await expect(queue.deadLetter('test', '1', runtime.now())).rejects.toThrow(
        'RabbitMqQueue is not connected',
      );
    });
  });
});
