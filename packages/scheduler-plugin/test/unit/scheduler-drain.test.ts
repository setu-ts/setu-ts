/**
 * SchedulerService.drain — stopping intake and waiting for running fires.
 *
 * From the moment drain() is called no fire starts (armed timer, re-arm,
 * resume, or a job registered during the drain); waiting retries are
 * cancelled; a handler already running continues to its end with its lock
 * release included. The drain waits for the running fires or its bound,
 * warns once past the bound, never rejects, and shares one promise across
 * repeated calls until the next connect().
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ILogger } from '@setu-ts/common';
import {
  attachSchedulerCollector,
  SchedulerService,
} from '../../src/services/scheduler-service.ts';
import { SchedulerObservationCollector } from '../../src/diagnostics/scheduler-observations.ts';
import { MemoryLock } from '../../src/lock/memory-lock.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function recordingLogger(): ILogger & { warn: ReturnType<typeof vi.fn> } {
  const logger = {
    level: 'debug',
    fatal: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    child: () => logger,
  } as unknown as ILogger & { warn: ReturnType<typeof vi.fn> };
  return logger;
}

describe('SchedulerService drain', () => {
  const services: SchedulerService[] = [];
  afterEach(async () => {
    for (const service of services.splice(0)) await service.disconnect();
  });

  async function setup(options?: { drainTimeoutMs?: number; logger?: ILogger }) {
    const runtime = new FakeRuntime();
    const lock = new MemoryLock(runtime);
    const service = new SchedulerService(runtime, lock, {
      ...(options?.drainTimeoutMs !== undefined ? { drainTimeoutMs: options.drainTimeoutMs } : {}),
      ...(options?.logger !== undefined ? { logger: options.logger } : {}),
    });
    services.push(service);
    await service.connect();
    return { service, runtime, lock };
  }

  it('waits for a running fire, its lock release included, before resolving', async () => {
    const { service, runtime, lock } = await setup({ drainTimeoutMs: 5000 });
    const gate = deferred();
    const handler = vi.fn(() => gate.promise);
    await service.every('job', 100, handler);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    expect(handler).toHaveBeenCalledTimes(1);

    let drained = false;
    const draining = service.drain().then(() => {
      drained = true;
    });
    await runtime.advanceTo(due);
    expect(drained).toBe(false);

    gate.resolve();
    await draining;
    expect(drained).toBe(true);
    // The overlap mutex was released: a second holder acquires it at once.
    expect(await lock.acquire('scheduler:run:job', 1000)).not.toBeNull();
    expect(runtime.getPendingTimerCount()).toBe(0);
  });

  it('records a handler that succeeds during the drain as a successful fire', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    const collector = new SchedulerObservationCollector(
      'scheduler',
      new Map([['job', 'job']]),
      () => runtime.now(),
      () => runtime.hrtime(),
    );
    const settled = vi.spyOn(collector, 'fireSettled');
    attachSchedulerCollector(service, collector);
    const gate = deferred();
    await service.every('job', 100, () => gate.promise);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    const draining = service.drain();
    gate.resolve();
    await draining;
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'dispatched',
      true,
      expect.any(Number),
    );
  });

  it.each(['the slot', 'the job lock'])(
    'gives the slot back when the drain begins while %s is being claimed',
    async (step) => {
      const { service, runtime, lock } = await setup({ drainTimeoutMs: 5000 });
      const handler = vi.fn();
      await service.every('job', 100, handler);
      const due = await service.getNextRun('job');
      const slotKey = `scheduler:slot:${String(due)}:job`;
      const gate = deferred();
      const acquire = lock.acquire.bind(lock);
      vi.spyOn(lock, 'acquire').mockImplementation(async (key, ttlMs) => {
        const token = await acquire(key, ttlMs);
        if (key === (step === 'the slot' ? slotKey : 'scheduler:run:job')) await gate.promise;
        return token;
      });
      await runtime.advanceTo(due);
      const draining = service.drain();
      gate.resolve();
      await draining;
      expect(handler).not.toHaveBeenCalled();
      // Another replica can still claim this fire, and run it.
      expect(await acquire(slotKey, 1000)).not.toBeNull();
      expect(await acquire('scheduler:run:job', 1000)).not.toBeNull();
    },
  );

  it('keeps the slot of a fire whose handler ran', async () => {
    const { service, runtime, lock } = await setup({ drainTimeoutMs: 5000 });
    await service.every('job', 100, () => {
      void service.drain();
      throw new Error('failed');
    });
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    await service.drain();
    expect(await lock.acquire(`scheduler:slot:${String(due)}:job`, 1000)).toBeNull();
  });

  it('shares one promise across repeated calls', async () => {
    const { service } = await setup({ drainTimeoutMs: 5000 });
    const first = service.drain();
    expect(service.drain()).toBe(first);
    await first;
    expect(service.drain()).toBe(first);
  });

  it('an armed timer due during the drain starts nothing', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    const handler = vi.fn();
    await service.every('job', 100, handler);
    const due = await service.getNextRun('job');
    const draining = service.drain();
    await runtime.advanceTo(due + 500);
    await draining;
    expect(handler).not.toHaveBeenCalled();
  });

  it('a fire that settles during the drain does not re-arm', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    const gate = deferred();
    let calls = 0;
    await service.every('job', 100, () => {
      calls++;
      return gate.promise;
    });
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    const draining = service.drain();
    gate.resolve();
    await draining;
    await runtime.advanceTo(due + 1000);
    expect(calls).toBe(1);
    expect(runtime.getPendingTimerCount()).toBe(0);
  });

  it('a resume during the drain arms nothing', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    const handler = vi.fn();
    await service.every('job', 100, handler);
    await service.pause('job');
    const draining = service.drain();
    await service.resume('job');
    await runtime.advanceTo(runtime.now() + 1000);
    await draining;
    expect(handler).not.toHaveBeenCalled();
  });

  it('jobs registered during the drain never fire in this process', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    const every = vi.fn();
    const once = vi.fn();
    const cron = vi.fn();
    const draining = service.drain();
    await service.every('late-every', 100, every);
    await service.delay('late-once', 50, once);
    await service.cron('late-cron', '* * * * *', cron);
    await runtime.advanceTo(runtime.now() + 120_000);
    await draining;
    expect(every).not.toHaveBeenCalled();
    expect(once).not.toHaveBeenCalled();
    expect(cron).not.toHaveBeenCalled();
  });

  it('a retry waiting out its backoff ends at once when the drain begins', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    const attempts: number[] = [];
    await service.every(
      'job',
      100,
      (job) => {
        attempts.push(job.attempts);
        throw new Error('retryable');
      },
      { retry: { limit: 3, delayMs: 1000, backoff: 'fixed' } },
    );
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    expect(attempts).toEqual([1]);
    // The backoff would not elapse without a clock advance; the drain cancels
    // it, so the fire settles and the drain resolves at the current instant.
    const draining = service.drain();
    await runtime.advanceTo(due);
    await draining;
    expect(attempts).toEqual([1]);
  });

  it('a fire waiting for its lock when the drain begins does not run its handler', async () => {
    const { service, runtime, lock } = await setup({ drainTimeoutMs: 5000 });
    const gate = deferred();
    const acquire = lock.acquire.bind(lock);
    vi.spyOn(lock, 'acquire').mockImplementation(async (key, ttl) => {
      if (key === 'scheduler:run:job') await gate.promise;
      return acquire(key, ttl);
    });
    const handler = vi.fn();
    await service.every('job', 100, handler);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    const draining = service.drain();
    gate.resolve();
    await draining;
    expect(handler).not.toHaveBeenCalled();
  });

  it('past the bound warns once with the running job names and resolves', async () => {
    const logger = recordingLogger();
    const { service, runtime } = await setup({ drainTimeoutMs: 50, logger });
    const gate = deferred();
    await service.every('job', 100, () => gate.promise);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    const draining = service.drain();
    await runtime.advanceTo(due + 50);
    await draining;
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('scheduler drain timed out', {
      jobs: ['job'],
      drainTimeoutMs: 50,
    });
    gate.resolve();
    await runtime.advanceTo(due + 50);
  });

  it('a job that never settles cannot hold the drain past the bound', async () => {
    const logger = recordingLogger();
    const { service, runtime } = await setup({ drainTimeoutMs: 50, logger });
    await service.every('stuck', 100, () => new Promise<void>(() => {}));
    const due = await service.getNextRun('stuck');
    await runtime.advanceTo(due);
    const draining = service.drain();
    await runtime.advanceTo(due + 50);
    await expect(draining).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith('scheduler drain timed out', {
      jobs: ['stuck'],
      drainTimeoutMs: 50,
    });
  });

  it('a bound of 0 does not wait for a running fire', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 0 });
    const gate = deferred();
    const handler = vi.fn(() => gate.promise);
    await service.every('job', 100, handler);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    await expect(service.drain()).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
    gate.resolve();
    await runtime.advanceTo(due);
  });

  it('a drain with no running job resolves without a clock advance', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    const handler = vi.fn();
    await service.every('job', 100, handler);
    await expect(service.drain()).resolves.toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    expect(runtime.getPendingTimerCount()).toBe(0);
  });

  it('remove() still works after a drain', async () => {
    const { service } = await setup({ drainTimeoutMs: 5000 });
    await service.every('job', 100, () => {});
    await service.drain();
    await service.remove('job');
    await expect(service.getNextRun('job')).rejects.toThrow('No scheduled job');
  });

  it('disconnect() does not wait for a running fire by itself', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    const gate = deferred();
    const handler = vi.fn(() => gate.promise);
    await service.every('job', 100, handler);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    await expect(service.disconnect()).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
    gate.resolve();
    await runtime.advanceTo(due);
  });

  it('a connect() after a drain waits again for what runs from then on', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 5000 });
    await service.drain();
    await service.connect();
    const gate = deferred();
    await service.every('job', 100, () => gate.promise);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    let drained = false;
    const draining = service.drain().then(() => {
      drained = true;
    });
    await runtime.advanceTo(due);
    expect(drained).toBe(false);
    gate.resolve();
    await draining;
    expect(drained).toBe(true);
  });

  it('still resolves past the bound when the logger throws', async () => {
    const logger = recordingLogger();
    logger.warn.mockImplementation(() => {
      throw new Error('logger broke');
    });
    const { service, runtime } = await setup({ drainTimeoutMs: 50, logger });
    const gate = deferred();
    await service.every('job', 100, () => gate.promise);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    const draining = service.drain();
    await runtime.advanceTo(due + 50);
    await expect(draining).resolves.toBeUndefined();
    gate.resolve();
    await runtime.advanceTo(due + 50);
  });

  it('still resolves past the bound with no logger attached', async () => {
    const { service, runtime } = await setup({ drainTimeoutMs: 50 });
    const gate = deferred();
    await service.every('job', 100, () => gate.promise);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    const draining = service.drain();
    await runtime.advanceTo(due + 50);
    await expect(draining).resolves.toBeUndefined();
    gate.resolve();
    await runtime.advanceTo(due + 50);
  });
});
