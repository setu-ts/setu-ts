import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { CAPABILITIES, fromNodeRedis, JobTimeoutError } from '@setu-ts/common';
import type { ILogger, IPlugin, IScheduler, ScheduledJob } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { createNodeRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin, SchedulerShutdownError } from '../../src/index.ts';
import { SchedulerService } from '../../src/services/scheduler-service.ts';
import { MemoryLock } from '../../src/lock/memory-lock.ts';
import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';

it('recognizes shutdown rejection from Node timers and does not report a failed job', async () => {
  const runtime = createNodeRuntimeServices();
  const error = vi.fn();
  const warn = vi.fn();
  const logger = { error, warn } as unknown as ILogger;
  const service = new SchedulerService(runtime, new MemoryLock(runtime), {
    drainTimeoutMs: 100,
    logger,
  });
  await service.connect();
  const started = Promise.withResolvers<AbortSignal>();
  const handler = vi.fn(async ({ signal }: ScheduledJob) => {
    started.resolve(signal);
    await sleep(3000, undefined, { signal });
  });
  try {
    await service.delay('job', 0, handler, { retry: { limit: 2, delayMs: 0, backoff: 'fixed' } });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    const signal = await started.promise;
    const at = runtime.hrtime();
    await service.drain();
    expect(runtime.hrtime() - at).toBeGreaterThanOrEqual(35);
    expect(signal.reason).toBeInstanceOf(SchedulerShutdownError);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await service.disconnect();
  }
});

it('reads a logger that is installed in onInit and forwards a declared timeout', async () => {
  const warn = vi.fn();
  const error = vi.fn();
  const logger = { warn, error } as unknown as ILogger;
  const lateLogger: IPlugin = {
    name: 'late-logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx) {
      ctx.lifecycle.onInit(() => ctx.services.register(CAPABILITIES.LOGGER, logger));
    },
  };
  const handler = vi.fn(async ({ signal }: ScheduledJob) => {
    await sleep(500, undefined, { signal });
  });
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      lateLogger,
      SchedulerPlugin({
        jobs: [{ trigger: 'delay', name: 'declared', delayMs: 30, timeoutMs: 15, handler }],
      }),
    ],
  });
  try {
    await app.start();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("Job 'declared': handler ended after its time limit"),
    );
    expect(handler.mock.calls[0]![0].signal.reason).toBeInstanceOf(JobTimeoutError);
    expect(error).toHaveBeenCalledWith("Job 'declared' failed permanently", {
      error: expect.stringContaining('declared'),
    });
    const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    await expect(scheduler.getNextRun('declared')).rejects.toThrow('No scheduled job');
  } finally {
    await app.stop();
  }
});

it('writes the Redis close warning to the logger registered in onInit', async () => {
  const warn = vi.fn();
  const logger = { warn } as unknown as ILogger;
  const raw = nodeRedisFake();
  raw.close.mockRejectedValueOnce(new Error('Could not close connection'));
  const client = fromNodeRedis(() => raw);
  const lateLogger: IPlugin = {
    name: 'late-logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx) {
      ctx.lifecycle.onInit(() => ctx.services.register(CAPABILITIES.LOGGER, logger));
    },
  };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      lateLogger,
      SchedulerPlugin({
        distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'signal-test:', client },
      }),
    ],
  });
  await app.start();
  try {
    const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    const ran = vi.fn();
    await scheduler.delay('open-client', 0, ran);
    await vi.waitFor(() => expect(ran).toHaveBeenCalledTimes(1));
  } finally {
    await app.stop();
  }
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'scheduler-plugin: Redis lock client did not close gracefully',
  );
});
