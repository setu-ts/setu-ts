import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  describeError,
} from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';
import { CloudflareUnsupportedError, WorkersQueue } from '../../../cloudflare-plugin/src/index.ts';
import { RecurringNotSupportedError } from '../../src/index.ts';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { SqsQueue } from '../../src/adapters/sqs-queue.ts';
import {
  DUE_SCHEDULES_SCRIPT,
  READ_SCHEDULE_SCRIPT,
  STORE_SCHEDULE_SCRIPT,
} from '../../src/adapters/redis-queue-scripts.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { createFakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeEvalRedisClient, FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { active, batch, everyMinute, row } from '../fixtures/recurring.ts';
import type { IRecurringBatch } from '../../src/adapters/queue-adapter.ts';

describe('recurring schedule methods across stores', () => {
  it.each(['memory', 'redis', 'rabbitmq', 'sqs', 'workers'] as const)(
    '%s uses its schedule capability',
    async (kind) => {
      const runtime = new FakeRuntimeServices(0);
      let service: QueueService | undefined;
      let queue: IQueue;
      if (kind === 'workers') {
        queue = new WorkersQueue({ send: vi.fn(), sendBatch: vi.fn() }, runtime);
      } else {
        const adapter = {
          memory: () => new MemoryQueue(),
          redis: () => new RedisQueue({ client: new FakeEvalRedisClient() }),
          rabbitmq: () => new RabbitMqQueue(runtime, { client: createFakeAmqpConnection() }),
          sqs: () => new SqsQueue(runtime, { queues: {} }),
        }[kind]();
        service = new QueueService(adapter, runtime);
        queue = service;
      }
      if (kind === 'memory' || kind === 'redis') {
        await service!.connect();
        try {
          await queue.addRecurring('nightly', { private: true }, { cron: everyMinute });
          await expect(queue.listRecurring()).resolves.toEqual([
            { id: 'nightly', name: 'nightly', cron: everyMinute, nextRunAt: new Date(60_000) },
          ]);
          await expect(queue.removeRecurring('nightly')).resolves.toBe(true);
          await expect(queue.removeRecurring('nightly')).resolves.toBe(false);
          await expect(queue.listRecurring()).resolves.toEqual([]);
        } finally {
          await service!.disconnect();
        }
      } else {
        const error = kind === 'workers' ? CloudflareUnsupportedError : RecurringNotSupportedError;
        for (const result of [
          () => queue.addRecurring('nightly', {}, { cron: everyMinute }),
          () => queue.removeRecurring('nightly'),
          () => queue.listRecurring(),
        ]) {
          await expect(result()).rejects.toBeInstanceOf(error);
          if (kind !== 'workers') {
            await expect(result()).rejects.toThrow(
              /(?:RabbitMqQueue|SqsQueue).*scheduler plugin.*queue\.add\(\).*distributed lock/,
            );
          }
        }
      }
    },
  );
});

describe.each(['memory', 'redis', 'redis commands'] as const)('%s recurring schedules', (kind) => {
  async function setup() {
    const runtime = new FakeRuntimeServices(0);
    const client = kind === 'redis' ? new FakeEvalRedisClient() : new FakeRedisClient();
    const adapter = kind === 'memory' ? new MemoryQueue() : new RedisQueue({ client });
    const service = new QueueService(adapter, runtime, {
      defaultMaxAttempts: 5,
      pollIntervalMs: 100,
    });
    await service.connect();
    return { runtime, client, adapter, service };
  }

  it('keeps the next time on same-cron replacement and uses the new name and data', async () => {
    const { runtime, client, adapter, service } = await setup();
    try {
      const id = '__proto__';
      await service.addRecurring('first', { old: true }, { id, cron: everyMinute });
      const original = await service.listRecurring();
      client.serverNowMs = 120_000;
      const wallClock = vi.spyOn(runtime, 'now').mockReturnValue(120_000);
      // The schedule is overdue, but re-registering still keeps its score.
      await service.addRecurring('second', { new: true }, { id, cron: everyMinute });
      wallClock.mockRestore();
      expect(await service.listRecurring()).toEqual([{ ...original[0], name: 'second' }]);
      const now = 60_000;
      if (adapter instanceof MemoryQueue) {
        await runtime.advanceMs(now);
      } else {
        await runtime.advanceMs(100);
      }
      await vi.waitFor(
        async () => {
          const counts = await adapter.depths?.('second');
          expect(counts?.ready).toBe(1);
        },
        { timeout: 1_000 },
      );
      const taken = await adapter.reserve('second', 3, Math.max(now, client.serverNowMs));
      expect(taken).toMatchObject([{ data: { new: true }, maxAttempts: 5 }]);
      expect(await adapter.reserve('first', 3, now)).toEqual([]);
      await expect(service.removeRecurring(id)).resolves.toBe(true);
      expect(await adapter.depths?.('second')).toMatchObject({ processing: 1 });
    } finally {
      await service.disconnect();
    }
  });

  it('recomputes on a cron change and lists ids in order without data', async () => {
    const { service } = await setup();
    try {
      await service.addRecurring('job', {}, { id: 'z', cron: everyMinute });
      await service.addRecurring('job', 1, { id: 'constructor', cron: everyMinute });
      await service.addRecurring('job', 2, { id: 'z', cron: '0 * * * *' });
      await expect(service.listRecurring()).resolves.toEqual([
        { id: 'constructor', name: 'job', cron: everyMinute, nextRunAt: new Date(60_000) },
        { id: 'z', name: 'job', cron: '0 * * * *', nextRunAt: new Date(3_600_000) },
      ]);
    } finally {
      await service.disconnect();
    }
  });

  it('refuses an implicit id with different stored JSON or cron until removed', async () => {
    const { service } = await setup();
    try {
      await service.addRecurring('job', { a: 1, unused: undefined }, { cron: everyMinute });
      await service.addRecurring('job', { a: 1 }, { cron: everyMinute });
      await expect(service.addRecurring('job', { a: 2 }, { cron: everyMinute })).rejects.toThrow(
        /job "job" with another cron or other data.*its own id.*removeRecurring/,
      );
      await expect(service.addRecurring('job', { a: 1 }, { cron: '0 * * * *' })).rejects.toThrow(
        /job "job" with another cron or other data.*its own id.*removeRecurring/,
      );
      await expect(service.listRecurring()).resolves.toHaveLength(1);
      await service.removeRecurring('job');
      await service.addRecurring('job', { a: 2 }, { cron: '0 * * * *' });
      await expect(service.listRecurring()).resolves.toMatchObject([
        { id: 'job', cron: '0 * * * *' },
      ]);
    } finally {
      await service.disconnect();
    }
  });

  it('uses the job-name check for ids and stores nothing when the data cannot be written', async () => {
    const { service } = await setup();
    try {
      for (const id of ['', ' ', 'a\u0085b', 5 as never]) {
        await expect(
          service.addRecurring('job', null, { id, cron: everyMinute }),
        ).rejects.toMatchObject({
          name: 'TypeError',
          message: expect.stringContaining("'options.id' must be a job name"),
        });
        await expect(service.removeRecurring(id)).rejects.toThrow(TypeError);
      }
      const badBody = {
        get data(): never {
          throw new Error('from the data');
        },
      };
      await expect(service.addRecurring('job', badBody, { cron: everyMinute })).rejects.toThrow(
        'from the data',
      );
      await expect(service.addRecurring('job', undefined, { cron: everyMinute })).rejects.toThrow(
        'received undefined',
      );
      await expect(service.listRecurring()).resolves.toEqual([]);
    } finally {
      await service.disconnect();
    }
  });
});

describe('recurring tick state', () => {
  it('runs one slow tick, reports its start and end once, and disconnects cleanly', async () => {
    const runtime = new FakeRuntimeServices(0);
    const adapter = new MemoryQueue();
    const warn = vi.fn();
    const info = vi.fn();
    const pending = Promise.withResolvers<IRecurringBatch>();
    const read = vi.spyOn(adapter, 'fetchRecurringDue').mockReturnValueOnce(pending.promise);
    const service = new QueueService(adapter, runtime, {
      logger: { warn, info, error: vi.fn() },
      pollIntervalMs: 100,
    });
    await service.connect();
    try {
      await runtime.advanceMs(120_100);
      expect(read).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'queue recurring tick is slow',
        expect.anything(),
      );
      pending.resolve(batch());
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledExactlyOnceWith('queue recurring slow tick ended', {
          failures: 1,
        }),
      );
      await runtime.advanceMs(100);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await service.disconnect();
    }
    expect(runtime.timerCount).toBe(0);
  });

  it('reports both slow-tick state changes when the logger has no info', async () => {
    const runtime = new FakeRuntimeServices(0);
    const adapter = new MemoryQueue();
    const error = vi.fn();
    const pending = Promise.withResolvers<IRecurringBatch>();
    vi.spyOn(adapter, 'fetchRecurringDue').mockReturnValueOnce(pending.promise);
    const service = new QueueService(adapter, runtime, { logger: { error }, pollIntervalMs: 100 });
    await service.connect();
    try {
      await runtime.advanceMs(60_200);
      pending.resolve(batch());
      await vi.waitFor(() => {
        expect(error.mock.calls.map(([message]) => message)).toEqual([
          'queue recurring tick is slow',
          'queue recurring slow tick ended',
        ]);
      });
    } finally {
      await service.disconnect();
    }
  });

  it('drains a running due check, refusing delivery after intake stops', async () => {
    const runtime = new FakeRuntimeServices(0);
    const adapter = new MemoryQueue();
    const pending = Promise.withResolvers<IRecurringBatch>();
    const due = vi.spyOn(adapter, 'fetchRecurringDue').mockReturnValueOnce(pending.promise);
    const fire = vi.spyOn(adapter, 'fireRecurring');
    const service = new QueueService(adapter, runtime, {
      drainTimeoutMs: 300,
      pollIntervalMs: 100,
    });
    await service.connect();
    try {
      await runtime.advanceMs(100);
      const drained = vi.fn();
      const drain = service.drain().then(drained);
      await runtime.advanceMs(100);
      expect(drained).not.toHaveBeenCalled();
      expect(due).toHaveBeenCalledTimes(1);
      pending.resolve(batch(row()));
      await drain;
      expect(drained).toHaveBeenCalledTimes(1);
      expect(fire).not.toHaveBeenCalled();
    } finally {
      await service.disconnect();
    }
  });

  it('runs the new connection while an old due reply is held and ignores that late reply', async () => {
    const runtime = new FakeRuntimeServices(0);
    const adapter = new MemoryQueue();
    const pending = Promise.withResolvers<IRecurringBatch>();
    const due = vi.spyOn(adapter, 'fetchRecurringDue').mockReturnValueOnce(pending.promise);
    const fire = vi.spyOn(adapter, 'fireRecurring');
    const service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
    await service.connect();
    await runtime.advanceMs(100);
    await service.disconnect();
    await service.connect();
    try {
      await runtime.advanceMs(100);
      expect(due).toHaveBeenCalledTimes(2);
      pending.resolve(batch(row()));
      await runtime.advanceMs(100);
      expect(due).toHaveBeenCalledTimes(3);
      expect(fire).not.toHaveBeenCalled();
    } finally {
      await service.disconnect();
    }
  });

  it('removes an implicit schedule whose registration was still being stored', async () => {
    const runtime = new FakeRuntimeServices(0);
    const adapter = new MemoryQueue();
    const service = new QueueService(adapter, runtime);
    await service.connect();
    try {
      const pending = Promise.withResolvers<void>();
      const store = adapter.storeRecurring.bind(adapter);
      vi.spyOn(adapter, 'storeRecurring').mockImplementationOnce(async (...args) => {
        await pending.promise;
        await store(...args);
      });
      const add = service.addRecurring('job', 1, { cron: everyMinute });
      const remove = service.removeRecurring('job');
      pending.resolve();
      await add;
      await expect(remove).resolves.toBe(true);
      await expect(service.listRecurring()).resolves.toEqual([]);
      await expect(service.addRecurring('job', 2, { cron: everyMinute })).resolves.toBeUndefined();
    } finally {
      await service.disconnect();
    }
  });

  it('does not write a schedule after its Redis clock read outlives the connection', async () => {
    const client = new FakeEvalRedisClient();
    const adapter = new RedisQueue({ client });
    await adapter.connect();
    const pending = Promise.withResolvers<unknown>();
    const evaluate = client.eval.bind(client);
    const run = vi
      .spyOn(client, 'eval')
      .mockImplementation((script, count, ...args) =>
        script === READ_SCHEDULE_SCRIPT ? pending.promise : evaluate(script, count, ...args),
      );
    const schedule = row();
    const storing = adapter.storeRecurring(schedule.id, everyMinute, schedule.raw!, 0, 'first');
    const changed = expect(storing).rejects.toThrow('RedisQueue recurring connection changed');
    await adapter.disconnect();
    await adapter.connect();
    try {
      pending.resolve([0, null]);
      await changed;
      expect(run.mock.calls.some(([script]) => script === STORE_SCHEDULE_SCRIPT)).toBe(false);
      await expect(adapter.listRecurring()).resolves.toEqual([]);
    } finally {
      await adapter.disconnect();
    }
  });

  it('keeps the class and the text of a driver error, but not its command arguments', async () => {
    const client = new FakeEvalRedisClient();
    const store = new RedisQueue({ client });
    await store.connect();
    try {
      const scripted = vi.spyOn(client, 'eval');
      const driver = (message: string, code?: string) =>
        Object.assign(new Error(message), {
          command: { name: 'eval', args: ['stored data'] },
          ...(code === undefined ? {} : { code }),
        });
      scripted.mockRejectedValueOnce(driver('connect ECONNREFUSED', 'ECONNREFUSED'));
      const rejected = await store.listRecurring().catch((error: unknown) => error);
      expect(rejected).toBeInstanceOf(BackendUnavailableError);
      expect(describeError(rejected)).toContain('connect ECONNREFUSED');
      expect(inspect(rejected, { depth: 9 })).not.toContain('stored data');
      scripted.mockRejectedValueOnce(driver('NOPERM no permissions to access a key'));
      const refused = await store.listRecurring().catch((error: unknown) => error);
      expect(describeError(refused)).toContain('NOPERM no permissions to access a key');
      expect(inspect(refused, { depth: 9 })).not.toContain('stored data');
      scripted.mockRejectedValueOnce(new Error('Command timed out'));
      await expect(store.listRecurring()).rejects.toBeInstanceOf(BackendOutcomeUnknownError);
    } finally {
      await store.disconnect();
    }
  });

  it('connects while the check for unread schedules is refused, and runs the schedules', async () => {
    const client = new FakeEvalRedisClient();
    const reportWarning = vi.fn();
    const store = new RedisQueue({ client, reportWarning });
    const count = vi.spyOn(client, 'zcard').mockRejectedValue(new Error('NOPERM'));
    await store.connect();
    try {
      expect(count).not.toHaveBeenCalled();
      await client.zadd('queue:recurring:due', 1, 'old');
      const schedule = row();
      await store.storeRecurring(schedule.id, everyMinute, schedule.raw!, 0, 'first');
      client.serverNowMs += 60_000;

      const batch = await store.fetchRecurringDue(0, () => 'unused', active);
      expect(batch.due.map(({ id }) => id)).toEqual([schedule.id]);
      expect(reportWarning).not.toHaveBeenCalled();
      count.mockRestore();
      await store.fetchRecurringDue(0, () => 'unused', active);
      await store.fetchRecurringDue(0, () => 'unused', active);
      expect(reportWarning).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^RedisQueue: queue:recurring:due holds 1 recurring .*addRecurring/),
      );
    } finally {
      await store.disconnect();
    }
  });

  it('keeps the processor timeout and queue attempt budget when firing a due job', async () => {
    const runtime = new FakeRuntimeServices(0);
    const client = new FakeEvalRedisClient();
    const adapter = new RedisQueue({ client });
    const fire = vi.spyOn(adapter, 'fireRecurring');
    const service = new QueueService(adapter, runtime, {
      defaultMaxAttempts: 7,
      pollIntervalMs: 100,
    });
    await service.connect();
    try {
      service.process('job', () => {}, { timeoutMs: 37 });
      await service.addRecurring('job', { repeated: true }, { cron: everyMinute });
      client.serverNowMs = 60_000;
      await runtime.advanceMs(100);
      await vi.waitFor(() => {
        expect(fire).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: 'job' }),
          {
            nextRunAtMs: 120_000,
            job: expect.objectContaining({
              name: 'job',
              timeoutMs: 37,
              maxAttempts: 7,
              data: { repeated: true },
            }),
          },
          expect.any(Function),
        );
      });
    } finally {
      await service.disconnect();
    }
  });

  it('a failed epoch read forgets nothing and a later read restores the missing schedule', async () => {
    const client = new FakeEvalRedisClient();
    const adapter = new RedisQueue({ client });
    await adapter.connect();
    try {
      const scheduled = row('retained');
      await adapter.storeRecurring(scheduled.id, everyMinute, scheduled.raw!, 0, 'epoch-one');
      await client.del('queue:schedules', 'queue:schedules.due', 'queue:schedules.epoch');
      const evaluate = client.eval.bind(client);
      vi.spyOn(client, 'eval').mockImplementation((script, keys, ...args) =>
        script === DUE_SCHEDULES_SCRIPT
          ? Promise.reject(new Error('private reply'))
          : evaluate(script, keys, ...args),
      );
      await expect(adapter.fetchRecurringDue(0, () => 'epoch-two', active)).rejects.toThrow(
        'RedisQueue recurring schedule command failed',
      );
      vi.mocked(client.eval).mockRestore();
      await adapter.fetchRecurringDue(0, () => 'epoch-two', active);
      await expect(adapter.listRecurring()).resolves.toMatchObject([{ id: scheduled.id }]);
    } finally {
      await adapter.disconnect();
    }
  });
});
