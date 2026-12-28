/**
 * Option values through a kernel application. A value outside what an option
 * takes stops the application from being composed, and an accepted value
 * reaches the pool, where `/health` reports it.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HealthPlugin } from '@setu-ts/health-plugin';
import type { HealthReport, IWorkerPool } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

import { WorkerPoolPlugin, WorkerPoolService, WorkerQueueFullError } from '../../src/index.ts';
import type { WorkerPoolPluginOptions } from '../../src/index.ts';
import { createFakeRuntime, FakeHost, FakeTimers } from '../fixtures/fakes.ts';

const SPEC = 'file:///tasks/resize.ts';

/** Composes an application with the worker pool and detailed health. */
function compose(options: WorkerPoolPluginOptions): IKernelApplication {
  return createApplication({
    plugins: [RuntimePlugin(), HealthPlugin({ details: true }), WorkerPoolPlugin(options)],
  });
}

/** The `worker-pool` indicator's data, as `GET /health` reports it. */
async function poolHealth(app: IKernelApplication): Promise<Readonly<Record<string, unknown>>> {
  const response = await app.inject({ method: 'GET', url: '/health' });
  expect(response.statusCode).toBe(200);
  const data = response.json<HealthReport>().checks['worker-pool']?.data;
  if (data === undefined) throw new Error('the worker-pool indicator reported no data');
  return data;
}

/**
 * Drives one module through a warm-up task and three more, and returns what
 * `/health` reports while the last two wait for the pool's single worker.
 */
async function threeTasksOnOneWorker(
  app: IKernelApplication,
  host: FakeHost,
): Promise<Readonly<Record<string, unknown>>> {
  const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
  const warmUp = pool.run(SPEC, 0).catch(() => undefined);
  host.handles[0].emitReady();
  host.handles[0].replyOk('warm');
  await warmUp;
  const tasks = [1, 2, 3].map((n) => pool.run(SPEC, n).catch(() => undefined));
  const health = await poolHealth(app);
  expect(host.handles).toHaveLength(1);
  for (const reply of ['one', 'two', 'three']) host.handles[0].replyOk(reply);
  await Promise.all(tasks);
  return health;
}

const ONE_BUSY_WORKER_TWO_WAITING = { workers: 1, busy: 1, queued: 2 };

describe('WorkerPoolPlugin options in a kernel application', () => {
  it('defaultPoolSize outside a whole number of at least 1 or Infinity stops the composition', () => {
    for (const [value, error] of [
      [0, RangeError],
      [-1, RangeError],
      [1.5, RangeError],
      [NaN, RangeError],
      ['4', TypeError],
      [null, TypeError],
    ] as const) {
      const build = (): IKernelApplication =>
        compose({
          host: new FakeHost(8),
          defaultPoolSize: value,
        } as unknown as WorkerPoolPluginOptions);
      expect(build, String(value)).toThrow(error);
      expect(build).toThrow(
        "worker-pool-plugin: 'defaultPoolSize' must be a whole number at least 1 (or Infinity)",
      );
    }
  });

  it('defaultPoolSize reaches the pool: one worker for three tasks on an eight-thread host', async () => {
    const host = new FakeHost(8);
    const app = compose({ host, defaultPoolSize: 1 });
    await app.start();
    try {
      expect(await threeTasksOnOneWorker(app, host)).toMatchObject({
        pools: [ONE_BUSY_WORKER_TWO_WAITING],
        budget: { maxWorkers: 8, workers: 1 },
      });
    } finally {
      await app.stop();
    }
  });

  it('pools[x].size outside a whole number of at least 1 or Infinity stops the composition', () => {
    for (const [value, error] of [
      [0, RangeError],
      [-1, RangeError],
      [1.5, RangeError],
      [NaN, RangeError],
      ['2', TypeError],
      [null, TypeError],
    ] as const) {
      const build = (): IKernelApplication =>
        compose({
          host: new FakeHost(8),
          pools: { [SPEC]: { size: value } },
        } as unknown as WorkerPoolPluginOptions);
      expect(build, String(value)).toThrow(error);
      expect(build).toThrow(
        `worker-pool-plugin: 'pools["${SPEC}"].size' must be a whole number at least 1 (or Infinity)`,
      );
    }
  });

  it('pools[x].size reaches that pool: one worker for three tasks on an eight-thread host', async () => {
    const host = new FakeHost(8);
    const app = compose({ host, pools: { [SPEC]: { size: 1 } } });
    await app.start();
    try {
      expect(await threeTasksOnOneWorker(app, host)).toMatchObject({
        pools: [ONE_BUSY_WORKER_TWO_WAITING],
        budget: { maxWorkers: 8, workers: 1 },
      });
    } finally {
      await app.stop();
    }
  });

  it('maxQueue outside a whole number of at least 0 or Infinity stops the composition', () => {
    for (const [value, error] of [
      [-1, RangeError],
      [1.5, RangeError],
      [NaN, RangeError],
      ['1024', TypeError],
      [null, TypeError],
    ] as const) {
      const build = (): IKernelApplication =>
        compose({ host: new FakeHost(8), maxQueue: value } as unknown as WorkerPoolPluginOptions);
      expect(build, String(value)).toThrow(error);
      expect(build).toThrow(
        "worker-pool-plugin: 'maxQueue' must be a whole number at least 0 (or Infinity)",
      );
    }
  });

  it('maxQueue reaches the pool: a second waiting task is refused with the configured bound', async () => {
    const host = new FakeHost(8);
    const app = compose({ host, defaultPoolSize: 1, maxQueue: 1 });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const running = pool.run(SPEC, 1);
      host.handles[0].emitReady();
      const queued = pool.run(SPEC, 2);
      const refused = pool.run(SPEC, 3);
      await expect(refused).rejects.toBeInstanceOf(WorkerQueueFullError);
      await expect(refused).rejects.toMatchObject({ limit: 1 });
      expect(await poolHealth(app)).toMatchObject({
        pools: [{ workers: 1, busy: 1, queued: 1 }],
      });
      host.handles[0].replyOk('first');
      await expect(running).resolves.toBe('first');
      host.handles[0].replyOk('second');
      await expect(queued).resolves.toBe('second');
    } finally {
      await app.stop();
    }
  });

  it('a null pools entry means no overrides on a host that cannot report exits', async () => {
    // Registration walks the pools to warn about disabled timeouts. The entry
    // must not stop the start, and the module must run on the plugin defaults.
    const host = new FakeHost(8);
    const options = {
      host,
      defaultPoolSize: 1,
      pools: { [SPEC]: null },
    } as unknown as WorkerPoolPluginOptions;
    const app = compose(options);
    await app.start();
    try {
      expect(await threeTasksOnOneWorker(app, host)).toMatchObject({
        pools: [ONE_BUSY_WORKER_TWO_WAITING],
      });
    } finally {
      await app.stop();
    }
  });

  it('control: without a pools entry the same application starts and runs the same way', async () => {
    const host = new FakeHost(8);
    const app = compose({ host, defaultPoolSize: 1 });
    await app.start();
    try {
      expect(await threeTasksOnOneWorker(app, host)).toMatchObject({
        pools: [ONE_BUSY_WORKER_TWO_WAITING],
      });
    } finally {
      await app.stop();
    }
  });

  it('maxWorkers: Infinity stays legal: the application starts and reports no bound', async () => {
    const app = compose({ host: new FakeHost(2), maxWorkers: Infinity });
    await app.start();
    try {
      expect((await poolHealth(app))['budget']).toEqual({ maxWorkers: null, workers: 0 });
    } finally {
      await app.stop();
    }
  });

  it('control: maxWorkers: 2 is reported as the bound', async () => {
    const app = compose({ host: new FakeHost(2), maxWorkers: 2 });
    await app.start();
    try {
      expect((await poolHealth(app))['budget']).toEqual({ maxWorkers: 2, workers: 0 });
    } finally {
      await app.stop();
    }
  });
});

describe('WorkerPoolService reads each checked option once and uses the checked value', () => {
  it('reads defaultPoolSize, maxQueue and both pool overrides once', async () => {
    const reads: Record<string, number> = {};
    /** Counts a read of `name` and answers `first` the first time, `later` after. */
    const answer = (name: string, first: number, later: number): number => {
      reads[name] = (reads[name] ?? 0) + 1;
      return reads[name] === 1 ? first : later;
    };
    const host = new FakeHost(8);
    const service = new WorkerPoolService(
      {
        host,
        get defaultPoolSize(): number {
          return answer('defaultPoolSize', 1, NaN);
        },
        get maxQueue(): number {
          return answer('maxQueue', 1, NaN);
        },
        pools: {
          [SPEC]: {
            get size(): number {
              return answer('size', 1, NaN);
            },
            get maxQueue(): number {
              return answer('pool maxQueue', 1, NaN);
            },
          },
        },
      },
      createFakeRuntime(new FakeTimers()),
    );
    const once = { defaultPoolSize: 1, maxQueue: 1, size: 1, 'pool maxQueue': 1 };
    expect(reads).toEqual(once);
    const running = service.run(SPEC, 1);
    host.handles[0].emitReady();
    const queued = service.run(SPEC, 2);
    await expect(service.run(SPEC, 3)).rejects.toMatchObject({ limit: 1 });
    expect(host.handles).toHaveLength(1);
    expect(reads).toEqual(once);
    host.handles[0].replyOk('first');
    await expect(running).resolves.toBe('first');
    host.handles[0].replyOk('second');
    await expect(queued).resolves.toBe('second');
    await service.shutdown();
  });
});
