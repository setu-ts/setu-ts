/**
 * Scheduler drain through a kernel application — `app.stop()` waits for the
 * fires still running while requests are served, and only then closes the
 * service. Another plugin's `onClose` does not run until the drain finishes.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ILogger, IPlugin, IPluginContext, IScheduler } from '@setu-ts/common';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '../../src/plugin/scheduler-plugin.ts';
import { MemoryLock } from '../../src/lock/memory-lock.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

interface Harness {
  readonly app: ReturnType<typeof createApplication>;
  readonly runtime: FakeRuntime;
  readonly lock: MemoryLock;
  readonly warn: ReturnType<typeof vi.fn>;
  readonly closed: string[];
}

function buildApp(options: {
  drainTimeoutMs?: number;
  handler: () => void | Promise<void>;
}): Harness {
  const runtime = new FakeRuntime();
  const lock = new MemoryLock(runtime);
  const warn = vi.fn();
  const logger = {
    level: 'debug',
    fatal: vi.fn(),
    error: vi.fn(),
    warn,
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    child: () => logger,
  } as unknown as ILogger;
  const closed: string[] = [];

  const loggerPlugin: IPlugin = {
    name: 'recording-logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    priority: PLUGIN_PRIORITY.HIGH,
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
  const observer: IPlugin = {
    name: 'observer',
    version: '0.0.0',
    register(ctx: IPluginContext): void {
      ctx.lifecycle.onClose(() => {
        closed.push('observer');
      });
    },
  };

  const app = createApplication({
    plugins: [
      RuntimePlugin({ platform: 'node', adapters: { node: () => runtime } }),
      loggerPlugin,
      SchedulerPlugin({
        ...(options.drainTimeoutMs !== undefined ? { drainTimeoutMs: options.drainTimeoutMs } : {}),
        distributedLock: { lock },
        jobs: [{ trigger: 'every', name: 'job', intervalMs: 100, handler: options.handler }],
      }),
      observer,
    ],
  });
  return { app, runtime, lock, warn, closed };
}

describe('scheduler drain through a kernel app', () => {
  it('stop() waits for the blocked job; another plugin onClose runs only after it', async () => {
    const gate = deferred();
    let calls = 0;
    const { app, runtime, lock, closed } = buildApp({
      drainTimeoutMs: 5000,
      handler: () => {
        calls++;
        return gate.promise;
      },
    });
    await app.start();
    const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    const due = await scheduler.getNextRun('job');
    await runtime.advanceTo(due);
    expect(calls).toBe(1);

    let stopResolved = false;
    const stop = app.stop().then(() => {
      stopResolved = true;
    });
    await runtime.advanceTo(due);
    expect(stopResolved).toBe(false);
    expect(closed).toEqual([]);

    gate.resolve();
    await stop;
    expect(stopResolved).toBe(true);
    expect(closed).toEqual(['observer']);
    // The job's lock was released: a second holder acquires it at once.
    expect(await lock.acquire('scheduler:run:job', 1000)).not.toBeNull();
  });

  it('past the bound the stop goes on with one warning naming the job', async () => {
    const gate = deferred();
    const { app, runtime, warn, closed } = buildApp({
      drainTimeoutMs: 50,
      handler: () => gate.promise,
    });
    await app.start();
    const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    const due = await scheduler.getNextRun('job');
    await runtime.advanceTo(due);
    const stop = app.stop();
    await runtime.advanceTo(due + 50);
    await stop;
    expect(closed).toEqual(['observer']);
    expect(warn).toHaveBeenCalledWith('scheduler drain timed out', {
      jobs: ['job'],
      drainTimeoutMs: 50,
    });
    const drainWarnings = warn.mock.calls.filter(
      ([message]) => message === 'scheduler drain timed out',
    );
    expect(drainWarnings).toHaveLength(1);
    gate.resolve();
    await runtime.advanceTo(due + 50);
  });

  it('closes after the first hook deadline when a running job is still blocked', async () => {
    const gate = deferred();
    const { app, runtime, warn } = buildApp({
      drainTimeoutMs: 5000,
      handler: () => gate.promise,
    });
    await app.start({ hookTimeoutMs: 50 });
    const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    const due = await scheduler.getNextRun('job');
    await runtime.advanceTo(due);
    let finished = false;
    const stopping = app
      .stop()
      .catch(() => undefined)
      .then(() => {
        finished = true;
      });
    try {
      await runtime.advanceTo(due + 50);
      expect(finished).toBe(true);
      expect(
        warn.mock.calls.filter(([message]) => message === 'Shutdown hook timed out'),
      ).toHaveLength(1);
    } finally {
      gate.resolve();
      await runtime.advanceTo(due + 100);
      await stopping;
    }
  });

  it('a bound of 0 does not wait for the blocked job', async () => {
    const gate = deferred();
    let calls = 0;
    const { app, runtime, closed } = buildApp({
      drainTimeoutMs: 0,
      handler: () => {
        calls++;
        return gate.promise;
      },
    });
    await app.start();
    const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    const due = await scheduler.getNextRun('job');
    await runtime.advanceTo(due);
    expect(calls).toBe(1);
    await app.stop();
    expect(closed).toEqual(['observer']);
    gate.resolve();
    await runtime.advanceTo(due);
  });

  it('a stop with no running job takes no extra time', async () => {
    const { app, runtime, closed } = buildApp({
      drainTimeoutMs: 5000,
      handler: () => {},
    });
    await app.start();
    // The job is armed but never fired: the clock stays before its due time.
    await app.stop();
    expect(closed).toEqual(['observer']);
    expect(runtime.getPendingTimerCount()).toBe(0);
  });
});
