import { describe, expect, it, vi } from 'vitest';
import { QueueService } from '../../src/services/queue-service.ts';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';

describe('Queue per-name polling', () => {
  it('drains reserve tasks even when adapter disconnect rejects', async () => {
    const runtime = new FakeRuntimeServices(0);
    const adapter = new MemoryQueue();
    const pending = Promise.withResolvers<readonly StoredJob[]>();
    vi.spyOn(adapter, 'reserve').mockReturnValue(pending.promise);
    const failure = new Error('disconnect failed');
    vi.spyOn(adapter, 'disconnect').mockRejectedValue(failure);
    const service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
    service.process('slow', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    let settled = false;
    const stopped = service.disconnect().catch((error: unknown) => {
      settled = true;
      return error;
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(settled).toBe(false);
    pending.resolve([]);
    expect(await stopped).toBe(failure);
  });
  it.each(['memory', 'redis'] as const)(
    'does not serialize names, fences late work and drains tasks on %s',
    async (kind) => {
      const runtime = new FakeRuntimeServices(0);
      const adapter =
        kind === 'memory' ? new MemoryQueue() : new RedisQueue({ client: new FakeRedisClient() });
      const pending = Promise.withResolvers<readonly StoredJob[]>();
      const reserve = vi
        .spyOn(adapter, 'reserve')
        .mockImplementation((name) => (name === 'slow' ? pending.promise : Promise.resolve([])));
      const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
      const service = new QueueService(adapter, runtime, { pollIntervalMs: 100, logger });
      const processor = vi.fn();
      service.process('slow', processor);
      service.process('fast', processor);
      await service.connect();
      await runtime.advanceMs(300);
      expect(reserve.mock.calls.filter(([name]) => name === 'slow')).toHaveLength(1);
      expect(reserve.mock.calls.filter(([name]) => name === 'fast')).toHaveLength(3);
      let stopped = false;
      const stop = service.disconnect().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);
      pending.resolve([
        { id: 'late', name: 'slow', data: {}, attempts: 1, maxAttempts: 3, availableAtMs: 0 },
      ]);
      await stop;
      expect(processor).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    },
  );
  it('reports a reserve rejected at the stop once, and finishes', async () => {
    const runtime = new FakeRuntimeServices(0);
    const adapter = new MemoryQueue();
    const pending = Promise.withResolvers<readonly StoredJob[]>();
    vi.spyOn(adapter, 'reserve').mockReturnValue(pending.promise);
    const warn = vi.fn();
    const service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      logger: { error: vi.fn(), warn },
    });
    service.process('slow', vi.fn());
    await service.connect();
    await runtime.advanceMs(100);
    const stopped = service.disconnect();
    pending.reject(new Error('aborted'));
    await stopped;
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('a handler that ignores its signal, beside concurrency 2', () => {
  it('starts its retry while it still runs, and keeps its slot taken until it ends', async () => {
    const runtime = new FakeRuntimeServices(0);
    const adapter = new MemoryQueue();
    const service = new QueueService(adapter, runtime, {
      pollIntervalMs: 100,
      retryDelayMs: 1,
    });
    // The handler never settles on its own: neither the deadline abort nor
    // anything else stops it. Every attempt's promise is kept for the test.
    const pending: PromiseWithResolvers<void>[] = [];
    const processor = vi.fn(() => {
      const held = Promise.withResolvers<void>();
      pending.push(held);
      return held.promise;
    });
    service.process('work', processor, { concurrency: 2, timeoutMs: 500 });
    await service.connect();
    await service.add('work', {});
    // The first attempt starts and runs past its deadline.
    await runtime.advanceMs(200);
    expect(pending).toHaveLength(1);
    // At the deadline the attempt settles as failed, and the retry starts on
    // the free slot while the first handler still runs.
    await runtime.advanceMs(700);
    expect(processor).toHaveBeenCalledTimes(2);
    expect(pending).toHaveLength(2);

    // Both slots of the name are taken now: another job of the same name
    // waits until the first handler ends.
    await service.add('work', {});
    await runtime.advanceMs(200);
    expect(processor).toHaveBeenCalledTimes(2);

    // The first handler ends: its slot frees, and the waiting job starts
    // beside the handler that is still running there.
    pending[0]?.resolve();
    await runtime.advanceMs(200);
    expect(processor).toHaveBeenCalledTimes(3);
    expect(pending).toHaveLength(3);
    for (const held of pending) held.resolve();
    await service.disconnect();
  });
});
