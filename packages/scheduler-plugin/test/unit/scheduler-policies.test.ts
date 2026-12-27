import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { JobTimeoutError } from '@setu-ts/common';
import type { ILogger, ScheduledJob } from '@setu-ts/common';
import {
  SchedulerLockUnavailableError,
  SchedulerPlugin,
  SchedulerShutdownError,
} from '../../src/index.ts';
import type { DistributedLockOptions, SchedulerPluginOptions } from '../../src/index.ts';
import { MemoryLock } from '../../src/lock/memory-lock.ts';
import {
  SchedulerService,
  attachSchedulerCollector,
} from '../../src/services/scheduler-service.ts';
import { SchedulerObservationCollector } from '../../src/diagnostics/scheduler-observations.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';

const retry = { limit: 2, delay: 0, backoff: 'fixed' } as const;

async function setup(ttlMs = 30_000, drainTimeoutMs = 0) {
  const runtime = new FakeRuntime();
  const lock = new MemoryLock(runtime);
  const warn = vi.fn();
  const error = vi.fn();
  const logger = { warn, error, debug: vi.fn() } as unknown as ILogger;
  const service = new SchedulerService(runtime, lock, { ttlMs, drainTimeoutMs, logger });
  await service.connect();
  return { runtime, lock, service, warn, error };
}

describe('scheduler lock keys', () => {
  it.each([true, false, undefined])('requires a prefix for Redis with enabled=%s', (enabled) => {
    const options = { distributedLock: { storage: 'redis', enabled } } as SchedulerPluginOptions;
    expect(() => SchedulerPlugin(options)).toThrow(TypeError);
    expect(() => SchedulerPlugin(options)).toThrow("keyPrefix: 'my-app:'");
  });

  it('requires a Redis prefix in the type and permits an unprefixed custom lock', () => {
    expectTypeOf<{ storage: 'redis' }>().not.toExtend<DistributedLockOptions>();
    expectTypeOf<{ storage: 'redis'; keyPrefix: string }>().toExtend<DistributedLockOptions>();
    expectTypeOf<{
      storage: 'redis';
      lock: { acquire: () => Promise<null>; release: () => Promise<void> };
    }>().toExtend<DistributedLockOptions>();
  });

  it.each([undefined, 'app:'])(
    'keeps run, slot and once keys distinct with prefix %s',
    async (keyPrefix) => {
      const runtime = new FakeRuntime();
      const memory = new MemoryLock(runtime);
      const acquire = vi.spyOn(memory, 'acquire');
      const service = new SchedulerService(runtime, memory, { keyPrefix });
      await service.connect();
      const due = runtime.now() + 100;
      const names = ['x', 'x:once', `x:${due}`, `${due}:x`, 'x:slot:y'];
      for (const name of names) {
        await service.delay(name, 0, () => {});
      }
      await runtime.advanceTo(runtime.now());
      for (const name of names) {
        await service.every(name, 100, () => {});
      }
      await runtime.advanceTo(due);
      const expected = names.flatMap((name) => [
        `${keyPrefix ?? ''}scheduler:once:${name}`,
        `${keyPrefix ?? ''}scheduler:run:${name}`,
        `${keyPrefix ?? ''}scheduler:slot:${due}:${name}`,
      ]);
      expect(new Set(acquire.mock.calls.map(([key]) => key))).toEqual(new Set(expected));
      expect(new Set(expected).size).toBe(names.length * 3);
      await service.disconnect();
    },
  );
});

describe('delay claims', () => {
  it.each(['rejection', 'unusable answer'])(
    'rejects a %s, removes the name and accepts another delay',
    async (mode) => {
      const { service, runtime, lock } = await setup();
      const acquire = vi.spyOn(lock, 'acquire');
      const cause = new Error('backend failure');
      if (mode === 'rejection') acquire.mockRejectedValueOnce(cause);
      else acquire.mockResolvedValueOnce(false as never);
      const handler = vi.fn();
      const rejected = service.delay('once', 0, handler);
      await expect(rejected).rejects.toBeInstanceOf(SchedulerLockUnavailableError);
      await expect(rejected).rejects.toMatchObject({
        cause: mode === 'rejection' ? cause : expect.any(Error),
      });
      expect(runtime.getPendingTimerCount()).toBe(0);
      await service.delay('once', 0, handler);
      await runtime.advanceTo(runtime.now());
      expect(handler).toHaveBeenCalledTimes(1);
      await service.disconnect();
    },
  );

  it('releases a claim that arrives after remove and replacement', async () => {
    const { service, runtime, lock } = await setup();
    const first = Promise.withResolvers<string>();
    const acquire = vi.spyOn(lock, 'acquire').mockImplementationOnce(() => first.promise);
    const release = vi.spyOn(lock, 'release');
    const abandoned = vi.fn();
    const registering = service.delay('once', 0, abandoned);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    await service.remove('once');
    const replacement = vi.fn();
    await service.delay('once', 0, replacement);
    first.resolve('removed-token');
    await registering;
    await runtime.advanceTo(runtime.now());
    expect(release).toHaveBeenCalledWith('scheduler:once:once', 'removed-token');
    expect(abandoned).not.toHaveBeenCalled();
    expect(replacement).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it('a failed resume leaves the delay paused and the next resume claims again', async () => {
    const { service, runtime, lock } = await setup();
    const handler = vi.fn();
    await service.delay('once', 20, handler);
    await service.pause('once');
    await service.disconnect();
    await service.connect();
    vi.spyOn(lock, 'acquire').mockRejectedValueOnce(new Error('unavailable'));
    await expect(service.resume('once')).rejects.toBeInstanceOf(SchedulerLockUnavailableError);
    await expect(service.getNextRun('once')).rejects.toThrow('paused');
    await service.resume('once');
    await runtime.advanceTo(runtime.now() + 20);
    expect(handler).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it.each(['retained', 'reclaimed', 'claimed elsewhere'])(
    'waits for a busy run lock with the slot %s',
    async (mode) => {
      const { service, runtime, lock } = await setup(mode === 'retained' ? 5000 : 500);
      const take = lock.acquire.bind(lock);
      const acquire = vi.spyOn(lock, 'acquire');
      acquire.mockImplementation((key, ttl) => {
        if (key === 'scheduler:run:once' && runtime.hrtime() < 3000) return Promise.resolve(null);
        if (key === 'scheduler:once:once' && runtime.hrtime() > 0 && mode === 'claimed elsewhere')
          return Promise.resolve(null);
        return take(key, ttl);
      });
      const handler = vi.fn();
      await service.delay('once', 0, handler);
      const now = runtime.now();
      await runtime.advanceTo(now + 999);
      expect(handler).not.toHaveBeenCalled();
      await runtime.advanceTo(now + 3000);
      expect(handler).toHaveBeenCalledTimes(mode === 'claimed elsewhere' ? 0 : 1);
      expect(acquire.mock.calls.filter(([key]) => key === 'scheduler:once:once')).toHaveLength(
        mode === 'retained' ? 1 : mode === 'claimed elsewhere' ? 2 : 3,
      );
      await expect(service.getNextRun('once')).rejects.toThrow('No scheduled job');
      await service.disconnect();
    },
  );

  it('waits after an unanswered renewal and tries the claim again before starting', async () => {
    const { service, runtime, lock, warn } = await setup(500);
    const take = lock.acquire.bind(lock);
    const acquire = vi.spyOn(lock, 'acquire').mockImplementation((key, ttl) => {
      if (runtime.hrtime() === 0 && key === 'scheduler:run:once')
        return Promise.reject(new Error('run lock unavailable'));
      if (runtime.hrtime() === 1000 && key === 'scheduler:once:once')
        return Promise.reject(new Error('slot unavailable'));
      return take(key, ttl);
    });
    const handler = vi.fn();
    await service.delay('once', 0, handler);
    const start = runtime.now();
    await runtime.advanceTo(start + 2999);
    expect(handler).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith("Job 'once': could not renew fire slot", {
      error: 'slot unavailable',
    });
    await runtime.advanceTo(start + 3000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(acquire.mock.calls.filter(([key]) => key === 'scheduler:once:once')).toHaveLength(3);
    await service.disconnect();
  });

  it.each(['pause', 'remove', 'drain'] as const)(
    '%s ends the wait for the run lock',
    async (action) => {
      const { service, runtime, lock } = await setup();
      const handler = vi.fn();
      await service.delay('once', 0, handler);
      const acquire = vi.spyOn(lock, 'acquire').mockResolvedValue(null);
      await runtime.advanceTo(runtime.now());
      expect(runtime.getPendingTimerCount()).toBe(1);
      if (action === 'drain') await service.drain();
      else await service[action]('once');
      await runtime.advanceTo(runtime.now() + 30_000);
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(handler).not.toHaveBeenCalled();
      await service.disconnect();
    },
  );
});

describe('scheduler job time limits', () => {
  it.each([
    ['1', TypeError],
    [0, RangeError],
    [2_147_483_648, RangeError],
  ])('refuses timeoutMs=%s', async (timeoutMs, ErrorType) => {
    const { service } = await setup();
    await expect(
      service.delay('job', 0, () => {}, { timeoutMs: timeoutMs as number }),
    ).rejects.toBeInstanceOf(ErrorType);
    await service.disconnect();
  });

  it('clears the deadline after a handler ends in time', async () => {
    const { service, runtime } = await setup();
    const handler = vi.fn((_job: ScheduledJob) => {});
    await service.delay('job', 0, handler, { timeoutMs: 20 });
    await runtime.advanceTo(runtime.now());
    const signal = (handler.mock.calls[0]![0] as ScheduledJob).signal;
    expect(runtime.getPendingTimerCount()).toBe(0);
    await runtime.advanceTo(runtime.now() + 20);
    expect(signal.aborted).toBe(false);
    await service.disconnect();
  });

  it('records a timed-out attempt as failed and retries after it obeys the signal', async () => {
    const { service, runtime } = await setup();
    const collector = new SchedulerObservationCollector(
      'test',
      new Map([['job', 'test']]),
      () => runtime.now(),
      () => runtime.hrtime(),
    );
    attachSchedulerCollector(service, collector);
    const handler = vi.fn((job: ScheduledJob) => {
      if (job.attempts > 1) return;
      return new Promise<void>((_, reject) => {
        job.signal.addEventListener('abort', () => reject(job.signal.reason), { once: true });
      });
    });
    await service.delay('job', 0, handler, { timeoutMs: 20, retry });
    await runtime.advanceTo(runtime.now() + 20);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[0]![0].signal.reason).toBeInstanceOf(JobTimeoutError);
    expect(handler.mock.calls[1]![0].signal.aborted).toBe(false);
    expect(
      collector.snapshot().records.find((record) => record.operation === 'attempt'),
    ).toMatchObject({
      count: 2,
      succeeded: 1,
      failed: 1,
    });
    await service.disconnect();
  });

  it.each(['success', 'throw', 'never'] as const)(
    'holds the lock after the time limit when a handler ends with %s',
    async (late) => {
      const { service, runtime, lock, warn } = await setup(30_000, 10);
      const pending = Promise.withResolvers<void>();
      const handler = vi.fn((_job: ScheduledJob) => pending.promise);
      await service.every('job', 100, handler, { timeoutMs: 20 });
      const due = await service.getNextRun('job');
      await runtime.advanceTo(due + 250);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0]![0].signal.reason).toBeInstanceOf(JobTimeoutError);
      expect(await lock.acquire('scheduler:run:job', 1000)).toBeNull();
      expect(await service.getNextRun('job')).toBeGreaterThan(runtime.now());
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Job 'job': still running at its next scheduled time",
      );
      expect(await service.createHealthIndicator()()).toMatchObject({
        status: 'up',
        data: { overdue: 1 },
      });

      const draining = service.drain();
      if (late === 'success') pending.resolve();
      if (late === 'throw') pending.reject(new Error('private failure'));
      await runtime.advanceTo(runtime.now() + 10);
      await draining;
      expect(handler.mock.calls[0]![0].signal.reason).toBeInstanceOf(JobTimeoutError);
      if (late === 'never') {
        expect(await lock.acquire('scheduler:run:job', 1000)).toBeNull();
        expect(runtime.getPendingTimerCount()).toBe(0);
        pending.resolve();
        await runtime.advanceTo(runtime.now());
      } else {
        expect(warn).toHaveBeenCalledWith("Job 'job': handler ended after its time limit");
        expect(await service.createHealthIndicator()()).toMatchObject({ data: { overdue: 0 } });
      }
      await service.disconnect();
    },
  );

  it('pause and resume do not interrupt a handler or overlap a timed-out attempt; remove stops future runs', async () => {
    const { service, runtime } = await setup();
    const pending = Promise.withResolvers<void>();
    const handler = vi.fn((_job: ScheduledJob) => pending.promise);
    await service.every('job', 100, handler, { timeoutMs: 20, retry });
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due);
    await service.pause('job');
    expect(handler.mock.calls[0]![0].signal.aborted).toBe(false);
    await runtime.advanceTo(due + 20);
    expect(handler.mock.calls[0]![0].signal.reason).toBeInstanceOf(JobTimeoutError);
    await service.resume('job');
    await runtime.advanceTo(due + 500);
    expect(handler).toHaveBeenCalledTimes(1);
    await service.remove('job');
    pending.resolve();
    await runtime.advanceTo(due + 1000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(runtime.getPendingTimerCount()).toBe(0);
    await service.disconnect();
  });

  it('a delay paused over its time limit keeps its retries for the resume', async () => {
    const { service, runtime } = await setup();
    const pending = Promise.withResolvers<void>();
    const handler = vi.fn((job: ScheduledJob) => {
      return handler.mock.calls.length === 1 ? pending.promise : void job;
    });
    await service.delay('job', 10, handler, { timeoutMs: 20, retry });
    await runtime.advanceTo(runtime.now() + 30);
    await service.pause('job');
    pending.resolve();
    await runtime.advanceTo(runtime.now());
    await service.resume('job');
    await runtime.advanceTo(runtime.now() + 10);
    expect(handler).toHaveBeenCalledTimes(2);
    await service.disconnect();
  });

  it('a run lock that never answers its release does not stop the schedule', async () => {
    const { service, runtime, lock, error } = await setup();
    const release = lock.release.bind(lock);
    vi.spyOn(lock, 'release')
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementation(release);
    const handler = vi.fn();
    await service.every('job', 60_000, handler);
    const due = await service.getNextRun('job');
    await runtime.advanceTo(due + 5000);
    expect(error).toHaveBeenCalledExactlyOnceWith("Job 'job': could not release lock", {
      error: 'The lock release timed out',
    });
    await runtime.advanceTo(due + 60_000);
    expect(handler).toHaveBeenCalledTimes(2);
    await service.disconnect();
  });

  it('a running delay has no next fire and no overdue warning', async () => {
    const { service, runtime, warn } = await setup();
    const pending = Promise.withResolvers<void>();
    await service.delay('job', 0, () => pending.promise);
    await runtime.advanceTo(runtime.now() + 10_000);
    await expect(service.getNextRun('job')).rejects.toThrow('already running');
    expect(warn).not.toHaveBeenCalled();
    pending.resolve();
    await runtime.advanceTo(runtime.now());
    await service.disconnect();
  });

  it('warns once when an unlimited recurring job passes its next scheduled time', async () => {
    const { service, runtime, warn } = await setup();
    const pending = Promise.withResolvers<void>();
    await service.every('job', 100, () => pending.promise);
    await runtime.advanceTo(runtime.now() + 500);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Job 'job': still running at its next scheduled time",
    );
    pending.resolve();
    await runtime.advanceTo(runtime.now());
    await service.disconnect();
  });

  it('a zero drain bound aborts the active attempt immediately', async () => {
    const { service, runtime, warn, error } = await setup();
    const handler = vi.fn(
      (job: ScheduledJob) =>
        new Promise<void>((_, reject) => {
          job.signal.addEventListener('abort', () => reject(job.signal.reason), { once: true });
        }),
    );
    await service.delay('job', 0, handler, { retry });
    await runtime.advanceTo(runtime.now());
    await service.drain();
    expect(handler.mock.calls[0]![0].signal.reason).toBeInstanceOf(SchedulerShutdownError);
    await runtime.advanceTo(runtime.now());
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });
});

describe('scheduler data', () => {
  it('separates the caller data from each attempt and preserves undefined', async () => {
    const { service, runtime } = await setup();
    const data = { values: [1] };
    const received: number[][] = [];
    const handler = vi.fn((job: ScheduledJob<typeof data>) => {
      received.push([...job.data.values]);
      job.data.values.push(job.attempts);
      if (job.attempts === 1) throw new Error('retry');
    });
    await service.delay('job', 0, handler, { data, retry });
    data.values.push(2);
    const noData = vi.fn();
    await service.delay('empty', 0, noData);
    await runtime.advanceTo(runtime.now());
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[0]![0].data).not.toBe(handler.mock.calls[1]![0].data);
    expect(received).toEqual([[1], [1]]);
    expect(data.values).toEqual([1, 2]);
    expect(noData).toHaveBeenCalledWith(expect.objectContaining({ data: undefined }));
    await service.disconnect();
  });

  it('refuses uncopyable data with fixed text and no cause', async () => {
    const { service } = await setup();
    const data = {
      get unreadable(): never {
        throw new Error('private value');
      },
    };
    const registration = service.every('job', 10, () => {}, { data });
    await expect(registration).rejects.toBeInstanceOf(TypeError);
    await expect(registration).rejects.toMatchObject({
      message: "Job 'job': data must be structured-cloneable",
    });
    await expect(registration).rejects.not.toHaveProperty('cause');
    await service.disconnect();
  });
});

describe('scheduler clock steps', () => {
  it.each([-3_600_000, -20_000, -150, 150, 20_000, 3_600_000])(
    'keeps elapsed jobs running across a %s ms wall-clock step',
    async (step) => {
      const { service, runtime } = await setup();
      const recurring = vi.fn();
      await service.every('tick', 1000, recurring);
      await runtime.advanceTo(runtime.now() + 30_000);
      expect(recurring).toHaveBeenCalledTimes(30);
      recurring.mockClear();
      const delayed = vi.fn();
      await service.delay('once', 8000, delayed);
      runtime.setTime(runtime.now() + step);
      const start = runtime.now();
      await expect(service.getNextRun('once')).resolves.toBe(start + 8000);
      await runtime.advanceTo(start + 7999);
      expect(recurring).toHaveBeenCalledTimes(7);
      expect(delayed).not.toHaveBeenCalled();
      await runtime.advanceTo(start + 8000);
      expect(delayed).toHaveBeenCalledTimes(1);
      await runtime.advanceTo(start + 9000);
      expect(recurring).toHaveBeenCalledTimes(9);
      await service.disconnect();
    },
  );

  it('skips already claimed shared slots after a step back, then runs within the TTL', async () => {
    const runtime = new FakeRuntime();
    class SharedLock extends MemoryLock {}
    const shared = new SharedLock(runtime);
    const acquire = vi.spyOn(shared, 'acquire');
    const service = new SchedulerService(runtime, shared);
    await service.connect();
    const seen: number[] = [];
    await service.every('tick', 1000, () => {
      seen.push(runtime.now());
    });
    await runtime.advanceTo(runtime.now() + 30_000);
    runtime.setTime(runtime.now() - 20_000);
    await runtime.advanceTo(runtime.now() + 20_000);
    expect(seen).toHaveLength(30);
    await runtime.advanceTo(runtime.now() + 1000);
    expect(seen).toHaveLength(31);
    expect(new Set(seen).size).toBe(31);
    expect(acquire.mock.calls.filter(([key]) => key.startsWith('scheduler:slot:'))).toHaveLength(
      51,
    );
    await service.disconnect();
  });

  it.each([-900_000, 600_000])(
    'returns to the shared grid after a %s ms step that is longer than a claim lasts',
    async (step) => {
      const hour = 3_600_000;
      const { service, runtime } = await setup();
      const seen: number[] = [];
      await service.every('hourly', hour, () => {
        seen.push(runtime.now() % hour);
      });
      await runtime.advanceTo((await service.getNextRun('hourly')) + 60_000);
      runtime.setTime(runtime.now() + step);
      await runtime.advanceTo(runtime.now() + 4 * hour);
      expect(seen.length).toBeGreaterThanOrEqual(4);
      expect(seen.slice(2).every((phase) => phase === 0)).toBe(true);
      await service.disconnect();
    },
  );

  it('two clocks 400 ms apart share each grid occurrence', async () => {
    const first = new FakeRuntime();
    const second = new FakeRuntime();
    second.setTime(first.now() + 400);
    const memory = new MemoryLock(first);
    const shared = { acquire: memory.acquire.bind(memory), release: memory.release.bind(memory) };
    const replicas = [new SchedulerService(first, shared), new SchedulerService(second, shared)];
    const runs = vi.fn();
    for (const replica of replicas) {
      await replica.connect();
      await replica.every('tick', 1000, runs);
    }
    for (let i = 1; i <= 9; i++) {
      await second.advanceTo(second.now() + 1000);
      await first.advanceTo(first.now() + 1000);
      expect(runs).toHaveBeenCalledTimes(i);
    }
    for (const replica of replicas) await replica.disconnect();
  });

  it('keeps lock leases on elapsed time and never lets a wall-clock jump expire them', async () => {
    const { runtime, lock, service } = await setup();
    await lock.acquire('lease', 1000);
    runtime.setTime(runtime.now() + 20_000);
    expect(await lock.acquire('lease', 1000)).toBeNull();
    runtime.setTime(runtime.now() - 40_000);
    await runtime.advanceTo(runtime.now() + 1000);
    expect(await lock.acquire('lease', 1000)).not.toBeNull();
    await service.disconnect();
  });

  it('reports the next grid occurrence after now even when the wall clock moves backwards', async () => {
    const { runtime, service } = await setup();
    await service.every('tick', 1000, () => {});
    runtime.setTime(runtime.now() - 20_000);
    await expect(service.getNextRun('tick')).resolves.toBe(runtime.now() + 1000);
    await service.disconnect();
  });

  it('waits for the cron wall time after a backwards step and keeps retry backoff elapsed', async () => {
    const { runtime, service } = await setup();
    const cron = vi.fn();
    await service.cron('cron', '* * * * *', cron);
    const due = await service.getNextRun('cron');
    const retrying = vi.fn((job: ScheduledJob) => {
      if (job.attempts === 1) throw new Error('retry');
    });
    await service.delay('retry', 0, retrying, { retry: { ...retry, delay: 1000 } });
    await runtime.advanceTo(runtime.now());
    runtime.setTime(runtime.now() - 20_000);
    const stepped = runtime.now();
    await runtime.advanceTo(stepped + 999);
    expect(retrying).toHaveBeenCalledTimes(1);
    await runtime.advanceTo(stepped + 1000);
    expect(retrying).toHaveBeenCalledTimes(2);
    await runtime.advanceTo(due - 1);
    expect(cron).not.toHaveBeenCalled();
    await runtime.advanceTo(due);
    expect(cron).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });
});
