import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import ts from 'typescript';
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

const retry = { limit: 2, delayMs: 0, backoff: 'fixed' } as const;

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

  it('names keyPrefix when the Redis lock options omit it', () => {
    const file = ts.sys.resolvePath('packages/scheduler-plugin/test/unit/lock-diagnostic.ts');
    const input = `
      import type { SchedulerPluginOptions } from '../../src/interfaces/index.ts';
      declare function configure(options: SchedulerPluginOptions): void;
      configure({ distributedLock: { storage: 'redis' } });
      configure({ distributedLock: { storage: 'redis', keyPrefix: 'app:' } });
    `;
    const options: ts.CompilerOptions = {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      exactOptionalPropertyTypes: true,
      strict: true,
      noLib: true,
      types: [],
    };
    const host = ts.createCompilerHost(options);
    const readSource = host.getSourceFile.bind(host);
    host.getSourceFile = (name, languageVersion, ...rest) =>
      name === file
        ? ts.createSourceFile(name, input, languageVersion, true)
        : readSource(name, languageVersion, ...rest);
    const program = ts.createProgram([file], options, host);
    const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(file)!);
    expect(diagnostics).toHaveLength(1);
    expect(ts.flattenDiagnosticMessageText(diagnostics[0]!.messageText, '\n')).toContain(
      "Property 'keyPrefix' is missing",
    );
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

  it.each([1, 3])('runs the last delay after %s replacements during a claim', async (count) => {
    const { service, runtime, lock } = await setup();
    const answer = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const take = lock.acquire.bind(lock);
    const acquire = vi.spyOn(lock, 'acquire').mockImplementationOnce(async (key, ttl) => {
      const token = await take(key, ttl);
      await answer.promise;
      return token;
    });
    const give = lock.release.bind(lock);
    const release = vi.spyOn(lock, 'release').mockImplementationOnce(async (key, token) => {
      await released.promise;
      await give(key, token);
    });
    const handlers = Array.from({ length: count + 1 }, () => vi.fn());
    const calls = [service.delay('once', 0, handlers[0]!)];
    try {
      await runtime.advanceTo(runtime.now());
      for (const handler of handlers.slice(1)) {
        await service.remove('once');
        calls.push(service.delay('once', 0, handler));
        await runtime.advanceTo(runtime.now());
      }
      expect(acquire).toHaveBeenCalledTimes(1);
      answer.resolve();
      await runtime.advanceTo(runtime.now());
      expect(release).toHaveBeenCalledWith(
        'scheduler:once:once',
        await acquire.mock.results[0]!.value,
      );
      expect(acquire).toHaveBeenCalledTimes(1);
      released.resolve();
      await Promise.all(calls);
      await runtime.advanceTo(runtime.now());
      for (const handler of handlers.slice(0, -1)) expect(handler).not.toHaveBeenCalled();
      expect(handlers.at(-1)).toHaveBeenCalledTimes(1);
    } finally {
      answer.resolve();
      released.resolve();
      await Promise.all(calls);
      await service.disconnect();
    }
  });

  it('waits for a renewal across pause and resume after a lock outage', async () => {
    const { service, runtime, lock } = await setup(500);
    const renewal = Promise.withResolvers<void>();
    const take = lock.acquire.bind(lock);
    const acquire = vi.spyOn(lock, 'acquire').mockImplementation(async (key, ttl) => {
      if (key === 'scheduler:run:once' && runtime.hrtime() === 0) throw new Error('Unavailable');
      const token = await take(key, ttl);
      if (key === 'scheduler:once:once' && runtime.hrtime() === 1000) await renewal.promise;
      return token;
    });
    const handler = vi.fn();
    await service.delay('once', 0, handler);
    await runtime.advanceTo(runtime.now() + 1000);
    await service.pause('once');
    const resuming = service.resume('once');
    try {
      await runtime.advanceTo(runtime.now());
      expect(acquire.mock.calls.filter(([key]) => key === 'scheduler:once:once')).toHaveLength(2);
      renewal.resolve();
      await resuming;
      await runtime.advanceTo(runtime.now());
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      renewal.resolve();
      await resuming;
      await service.disconnect();
    }
  });

  it.each(['remove', 'success'] as const)(
    'takes no new slot for a delay that a %s is ending',
    async (ending) => {
      const { service, runtime, lock } = await setup();
      const released = Promise.withResolvers<void>();
      const give = lock.release.bind(lock);
      const release = vi.spyOn(lock, 'release').mockImplementation(async (key, token) => {
        if (key === 'scheduler:once:once') await released.promise;
        await give(key, token);
      });
      const finish = Promise.withResolvers<void>();
      const handler = vi.fn(() => finish.promise);
      await service.delay('once', ending === 'remove' ? 100 : 0, handler);
      let removing: Promise<void> | undefined;
      if (ending === 'remove') {
        await service.pause('once');
        removing = service.remove('once');
      } else {
        await runtime.advanceTo(runtime.now());
        await service.pause('once');
        finish.resolve();
        await vi.waitFor(() =>
          expect(release.mock.calls.map(([key]) => key)).toContain('scheduler:once:once'),
        );
      }
      const resuming = service.resume('once');
      await runtime.advanceTo(runtime.now());
      released.resolve();
      await removing;
      await resuming;
      await vi.waitFor(() => expect(service.getNextRun('once')).rejects.toThrow('No scheduled'));
      const next = vi.fn();
      await service.delay('once', 0, next);
      await runtime.advanceTo(runtime.now());
      expect(next).toHaveBeenCalledTimes(1);
      await service.disconnect();
    },
  );

  it('resumes a delay whose paused fire could not renew its slot', async () => {
    const { service, runtime, lock } = await setup(500);
    const refuse = Promise.withResolvers<void>();
    const take = lock.acquire.bind(lock);
    vi.spyOn(lock, 'acquire').mockImplementation((key, ttl) =>
      key === 'scheduler:run:once' && runtime.hrtime() === 0
        ? Promise.reject(new Error('Unavailable'))
        : take(key, ttl),
    );
    const release = vi.spyOn(lock, 'release').mockImplementationOnce(async () => {
      await refuse.promise;
      throw new Error('raw fault');
    });
    const handler = vi.fn();
    await service.delay('once', 0, handler);
    await runtime.advanceTo(runtime.now() + 1000);
    expect(release).toHaveBeenCalledTimes(1);
    await service.pause('once');
    const resuming = service.resume('once');
    refuse.resolve();
    await expect(resuming).resolves.toBeUndefined();
    await runtime.advanceTo(runtime.now() + 1000);
    expect(handler).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it('a queued delay respects the slot another replica acquired', async () => {
    const { service, runtime, lock } = await setup();
    const replica = new SchedulerService(runtime, lock);
    const answer = Promise.withResolvers<void>();
    const acquire = vi.spyOn(lock, 'acquire').mockImplementationOnce(async () => {
      await answer.promise;
      throw new Error('No reply');
    });
    await replica.connect();
    const obsolete = expect(service.delay('once', 0, () => {})).rejects.toThrow(
      'could not claim fire slot',
    );
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    await service.remove('once');
    const replacement = vi.fn();
    const owner = vi.fn();
    const registering = service.delay('once', 100, replacement);
    try {
      await runtime.advanceTo(runtime.now());
      expect(acquire).toHaveBeenCalledTimes(1);
      await replica.delay('once', 100, owner);
      answer.resolve();
      await obsolete;
      await registering;
      await runtime.advanceTo(runtime.now() + 100);
      expect(owner).toHaveBeenCalledTimes(1);
      expect(replacement).not.toHaveBeenCalled();
    } finally {
      answer.resolve();
      await obsolete;
      await registering;
      await replica.disconnect();
      await service.disconnect();
    }
  });

  it('stops without waiting for an unanswered claim or sending its queued replacement', async () => {
    const runtime = new FakeRuntime();
    const lock = new MemoryLock(runtime);
    const acquire = vi.spyOn(lock, 'acquire').mockImplementationOnce(() => new Promise(() => {}));
    const service = new SchedulerService(runtime, lock, { acquireTimeoutMs: 50 });
    await service.connect();
    const obsolete = expect(service.delay('once', 10, () => {})).rejects.toThrow(
      'could not claim fire slot',
    );
    await runtime.advanceTo(runtime.now());
    await service.remove('once');
    const registering = service.delay('once', 10, () => {});
    await runtime.advanceTo(runtime.now());
    await service.drain();
    await service.disconnect();
    expect(runtime.hrtime()).toBe(0);
    await runtime.advanceTo(runtime.now() + 50);
    await obsolete;
    await registering;
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(runtime.getPendingTimerCount()).toBe(0);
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

  it('reports the armed wall time after forward and backward steps', async () => {
    const { runtime, service } = await setup();
    const seen: number[] = [];
    await service.every('tick', 30_000, () => {
      seen.push(runtime.now());
    });
    for (const [index, step] of [12_000, -8000].entries()) {
      runtime.setTime(runtime.now() + step);
      const predicted = await service.getNextRun('tick');
      await runtime.advanceTo(predicted - 1);
      expect(seen).toHaveLength(index);
      await runtime.advanceTo(predicted);
      expect(seen.at(-1)).toBe(predicted);
    }
    await service.disconnect();
  });

  it.each([
    [30_000, -20_000],
    [30_000, -40_000],
    [30_000, -50_000],
    [1000, 400],
    [1000, -400],
    [1000, -1000],
  ])('reports the next run of an every(%s) that ran before a %s ms step', async (every, step) => {
    const { runtime, service } = await setup();
    const seen: number[] = [];
    await service.every('tick', every, () => {
      seen.push(runtime.now());
    });
    await runtime.advanceTo(await service.getNextRun('tick'));
    expect(seen).toHaveLength(1);
    runtime.setTime(runtime.now() + step);
    const predicted = await service.getNextRun('tick');
    await runtime.advanceTo(predicted - 1);
    expect(seen).toHaveLength(1);
    await runtime.advanceTo(predicted);
    expect(seen.at(-1)).toBe(predicted);
    await service.disconnect();
  });

  it('releases the slot of a delay whose claim outlived a disconnect', async () => {
    const answer = Promise.withResolvers<string>();
    const release = vi.fn(() => Promise.resolve());
    const acquire = vi.fn(() => answer.promise);
    const service = new SchedulerService(new FakeRuntime(), { acquire, release });
    await service.connect();
    const adding = service.delay('once', 60_000, () => {});
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    await service.pause('once');
    await service.disconnect();
    await service.connect();
    answer.resolve('token');
    await adding;
    expect(release).not.toHaveBeenCalled();
    await service.disconnect();
    expect(release).toHaveBeenCalledExactlyOnceWith('scheduler:once:once', 'token');
  });

  it.each([
    ['forward', 1000, 700],
    ['back', 60_000, -10_000],
    ['far back', 60_000, -20_000],
  ])('reports during a run after a step %s when the job runs next', async (_title, every, step) => {
    const { runtime, service } = await setup();
    const runs: number[] = [];
    let predicted = 0;
    const done = Promise.withResolvers<void>();
    await service.every('tick', every, async () => {
      runs.push(runtime.now());
      if (runs.length > 1) return;
      predicted = await service.getNextRun('tick');
      done.resolve();
    });
    const first = await service.getNextRun('tick');
    await runtime.advanceTo(first - 500);
    runtime.setTime(runtime.now() + step);
    await runtime.advanceTo(first + step);
    await done.promise;
    expect(predicted).toBeGreaterThan(runtime.now());
    await runtime.advanceTo(predicted - 1);
    expect(runs).toHaveLength(1);
    await runtime.advanceTo(predicted);
    expect(runs).toHaveLength(2);
    await service.disconnect();
  });

  it('does not arm a removed delay again when its interrupted run ends', async () => {
    const { service, runtime, lock } = await setup();
    const releasing = Promise.withResolvers<void>();
    const release = lock.release.bind(lock);
    vi.spyOn(lock, 'release').mockImplementation(async (key, token) => {
      if (key === 'scheduler:once:once') await releasing.promise;
      return release(key, token);
    });
    const running = Promise.withResolvers<void>();
    const handler = vi.fn(() => running.promise);
    await service.delay('once', 0, handler, {
      retry: { limit: 2, delayMs: 1000, backoff: 'fixed' },
    });
    await runtime.advanceTo(runtime.now());
    expect(handler).toHaveBeenCalledTimes(1);
    await service.pause('once');
    await service.resume('once');
    const removing = service.remove('once');
    const timers = vi.spyOn(runtime, 'setTimeout');
    running.reject(new Error('interrupted'));
    await runtime.advanceTo(runtime.now() + 1000);
    expect(timers.mock.calls.filter(([, delay]) => delay <= 1)).toEqual([]);
    expect(handler).toHaveBeenCalledTimes(1);
    releasing.resolve();
    await removing;
    await service.disconnect();
  });

  it('cancels the timer of a delay whose claim was not sent before a disconnect', async () => {
    const { service, runtime } = await setup();
    const handler = vi.fn();
    const adding = service.delay('once', 1000, handler);
    const stopped = service.disconnect();
    // Reconnected once the claim was given up, before the timer is armed.
    await Promise.resolve();
    await service.connect();
    await Promise.all([adding, stopped]);
    const clear = vi.spyOn(runtime, 'clearTimeout');
    await service.disconnect();
    expect(clear).toHaveBeenCalledTimes(1);
    await runtime.advanceTo(runtime.now() + 2000);
    expect(handler).not.toHaveBeenCalled();
  });

  it('reports the grid time a shared early fire waits for', async () => {
    const runtime = new FakeRuntime();
    const memory = new MemoryLock(runtime);
    const shared = {
      acquire: memory.acquire.bind(memory),
      release: memory.release.bind(memory),
    };
    const service = new SchedulerService(runtime, shared, { ttlMs: 30_000 });
    await service.connect();
    const seen: number[] = [];
    await service.every('tick', 120_000, () => {
      seen.push(runtime.now());
    });
    const grid = await service.getNextRun('tick');
    expect(grid % 120_000).toBe(0);
    await runtime.advanceTo(grid - 1000);
    runtime.setTime(grid - 41_000);
    expect(await service.getNextRun('tick')).toBe(grid);
    await runtime.advanceTo(grid);
    expect(seen).toEqual([grid]);
    await service.disconnect();
  });

  it('reports whole grid times when the monotonic clock has fractions', async () => {
    const { runtime, service } = await setup();
    const hrtime = runtime.hrtime.bind(runtime);
    vi.spyOn(runtime, 'hrtime').mockImplementation(() => hrtime() + 0.3);
    await service.every('tick', 60_000, () => {});
    vi.mocked(runtime.hrtime).mockImplementation(() => hrtime() + 0.7);
    expect((await service.getNextRun('tick')) % 60_000).toBe(0);
    runtime.setTime(runtime.now() + 12_000);
    expect(Number.isInteger(await service.getNextRun('tick'))).toBe(true);
    await service.disconnect();
  });

  it('realigns after one duplicate occurrence under alternating timer jitter', async () => {
    const { runtime, service } = await setup();
    const handler = vi.fn();
    await service.every('tick', 100, handler);
    runtime.setTime(runtime.now() - 51);
    for (let tick = 0; tick < 20; tick++) {
      const next = runtime.getNextTimerDelay();
      expect(next).not.toBeNull();
      await runtime.advance(next! + (tick % 2 === 0 ? 2 : 0));
      expect(handler).toHaveBeenCalledTimes(tick === 0 ? 1 : tick);
    }
    await service.disconnect();
  });

  it('shares grid occurrences after clock steps without claiming or observing an early slot', async () => {
    const interval = 120_000;
    const ttlMs = 30_000;
    for (const step of [-40_000, -15_000, -10_000, 10_000, 80_000]) {
      const a = new FakeRuntime();
      const b = new FakeRuntime();
      const grid = Math.ceil(b.now() / interval) * interval + interval;
      const start = grid - 100_000;
      b.setTime(start);
      a.setTime(start - step);
      const backing = new MemoryLock(b);
      const collector = new SchedulerObservationCollector(
        'scheduler',
        new Map([['tick', 'tick']]),
        () => a.now(),
        () => a.hrtime(),
      );
      const observed = vi.spyOn(collector, 'fireBegin');
      const claims: Array<{ occurrence: number; at: number }> = [];
      const shared = {
        acquire: (key: string, ttl: number) => {
          if (key.startsWith('scheduler:slot:'))
            claims.push({ occurrence: Number(key.split(':')[2]), at: b.now() });
          return backing.acquire(key, ttl);
        },
        release: backing.release.bind(backing),
      };
      const replicaA = new SchedulerService(a, shared, { ttlMs });
      const replicaB = new SchedulerService(b, shared, { ttlMs });
      const occurrences: number[] = [];
      await replicaA.connect();
      await replicaB.connect();
      attachSchedulerCollector(replicaA, collector);
      await replicaA.every('tick', interval, () => {
        occurrences.push(Math.round(a.now() / interval) * interval);
      });
      await replicaB.every('tick', interval, () => {
        occurrences.push(Math.round(b.now() / interval) * interval);
      });
      a.setTime(start);
      for (let tick = start + 1000; tick <= grid + 2 * interval + ttlMs; tick += 1000) {
        await b.advanceTo(tick);
        await a.advanceTo(tick);
        if (tick === grid - ttlMs / 2) expect(observed, `Step ${step}`).not.toHaveBeenCalled();
      }
      expect(occurrences, `Step ${step}`).toEqual([grid, grid + interval, grid + 2 * interval]);
      expect(claims.every(({ occurrence, at }) => occurrence - at < ttlMs / 2)).toBe(true);
      await replicaA.disconnect();
      await replicaB.disconnect();
    }
  });

  it('waits for the cron wall time after a backwards step and keeps retry backoff elapsed', async () => {
    const { runtime, service } = await setup();
    const cron = vi.fn();
    await service.cron('cron', '* * * * *', cron);
    const due = await service.getNextRun('cron');
    const retrying = vi.fn((job: ScheduledJob) => {
      if (job.attempts === 1) throw new Error('retry');
    });
    await service.delay('retry', 0, retrying, { retry: { ...retry, delayMs: 1000 } });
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
