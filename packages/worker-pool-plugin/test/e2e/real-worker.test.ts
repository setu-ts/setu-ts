/**
 * E2E: the whole stack on REAL worker threads — kernel app + RuntimePlugin
 * (real Deno worker host) + WorkerPoolPlugin, running fixture task modules
 * that register via `defineWorkerTask`.
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { IWorkerPool } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

import { MetricsPlugin } from '@setu-ts/metrics-plugin';

import {
  WorkerPoolPlugin,
  WorkerPoolService,
  WorkerTaskError,
  WorkerTaskTimeoutError,
} from '../../src/index.ts';
import { setUnsettledErrorReporter } from '../../src/services/worker-pool-service.ts';
import { createRuntimeServices } from '@setu-ts/runtime';
import { WORKER_POOL_METRICS } from '../../src/metrics/metric-names.ts';

const echoTaskUrl = new URL('../fixtures/echo-task.ts', import.meta.url).href;
const errorTaskUrl = new URL('../fixtures/error-task.ts', import.meta.url).href;
const noHandlerTaskUrl = new URL('../fixtures/no-handler-task.ts', import.meta.url).href;
const importThrowsTaskUrl = new URL('../fixtures/import-throws-task.ts', import.meta.url).href;
const lateThrowTaskUrl = new URL('../fixtures/late-throw-task.ts', import.meta.url).href;
const failureTaskUrl = new URL('../fixtures/failure-task.ts', import.meta.url).href;
const transferTaskUrl = new URL('../fixtures/transfer-task.ts', import.meta.url).href;
const uncloneableTaskUrl = new URL('../fixtures/uncloneable-task.ts', import.meta.url).href;

describe('WorkerPoolPlugin — e2e on real worker threads', () => {
  it('aborts a running real task by terminating its worker, then serves the module again', async () => {
    const base = createRuntimeServices();
    const exits: Promise<number | null>[] = [];
    const runtime = {
      ...base,
      workers: {
        ...base.workers!,
        spawn(specifier: string) {
          const handle = base.workers!.spawn(specifier);
          expect(handle.onExit).toBeTypeOf('function');
          exits.push(new Promise((resolve) => handle.onExit!(resolve)));
          return handle;
        },
      },
    };
    const service = new WorkerPoolService({ maxWorkers: 1, taskTimeoutMs: 0 }, runtime);
    const taskUrl = new URL('../fixtures/wait-task.ts', import.meta.url).href;
    const flags = new Int32Array(new SharedArrayBuffer(12));
    const controller = new AbortController();
    const reason = { message: 'caller withdrew task' };
    const WAIT_MS = 1_500;
    try {
      const result = service.run(
        taskUrl,
        { state: flags.buffer as SharedArrayBuffer, waitMs: WAIT_MS },
        { signal: controller.signal },
      );
      const assertion = expect(result).rejects.toBe(reason);
      const startedAt = runtime.hrtime();
      while (Atomics.load(flags, 0) === 0 && runtime.hrtime() - startedAt < 5_000) {
        await new Promise<void>((resolve) => runtime.setTimeout(resolve, 10));
      }
      expect(Atomics.load(flags, 0)).toBe(1);
      controller.abort(reason);
      await assertion;
      // A worker left running would finish its wait and set flag 2.
      expect(exits).toHaveLength(1);
      await exits[0];
      expect(Atomics.load(flags, 2)).toBe(0);
      expect(service.stats()[0]).toMatchObject({ completed: 0, failed: 0, busy: 0 });
      await expect(
        service.run(taskUrl, { state: new SharedArrayBuffer(12), waitMs: 0 }, { timeoutMs: 5_000 }),
      ).resolves.toBe('done');
      expect(service.stats()[0]).toMatchObject({ completed: 1, failed: 0 });
    } finally {
      await service.shutdown();
    }
  }, 15_000);

  it('completes two modules under one slot and shares SAB writes with the caller', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), WorkerPoolPlugin({ maxWorkers: 1 })],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const fillTaskUrl = new URL('../fixtures/fill-task.ts', import.meta.url).href;
      const buf = new SharedArrayBuffer(64);
      const first = pool.run(echoTaskUrl, { n: 21 });
      const second = pool.run(fillTaskUrl, { buf });
      expect(pool.stats().reduce((sum, stats) => sum + stats.workers, 0)).toBe(1);
      await expect(first).resolves.toEqual({ doubled: 42, from: 'worker' });
      await expect(second).resolves.toBe(64);
      expect(new Uint8Array(buf).every((byte) => byte === 42)).toBe(true);
      const copied = new ArrayBuffer(64);
      await expect(pool.run(fillTaskUrl, { buf: copied })).resolves.toBe(64);
      expect(new Uint8Array(copied).every((byte) => byte === 0)).toBe(true);
    } finally {
      await app.stop();
    }
  });
  it('should run a task on a real thread and return its output', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), WorkerPoolPlugin()],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const result = await pool.run<{ n: number }, { doubled: number; from: string }>(echoTaskUrl, {
        n: 21,
      });
      expect(result).toEqual({ doubled: 42, from: 'worker' });
      expect(pool.stats()[0]).toMatchObject({ taskModule: echoTaskUrl, completed: 1 });
    } finally {
      await app.stop();
    }
  });

  it('moves a 1 MiB input buffer to a real worker and receives a transferred result intact', async () => {
    // D10 end to end on real threads: the input rides the request's transfer
    // list (detached in the caller at dispatch — F9: "still live while
    // queued, gone after"), and the task's `transferable()` output rides the
    // reply's transfer list back.
    const SIZE = 1024 * 1024;
    const FILL = 9;
    const app = createApplication({
      plugins: [RuntimePlugin(), WorkerPoolPlugin({ maxWorkers: 1 })],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const input = new Uint8Array(SIZE).fill(FILL).buffer;
      const result = await pool.run<
        { bytes: ArrayBuffer; fill: number },
        { sum: number; output: ArrayBuffer }
      >(transferTaskUrl, { bytes: input, fill: FILL }, { transfer: [input] });

      // The caller's buffer is detached once `run` dispatched the call.
      expect(input.byteLength).toBe(0);
      expect(input.detached).toBe(true);

      // The transferred result arrived intact: the worker summed the moved
      // bytes and moved a same-size output buffer back.
      expect(result.sum).toBe(FILL * SIZE);
      const output = new Uint8Array(result.output);
      expect(output).toHaveLength(SIZE);
      expect(output.every((byte) => byte === FILL)).toBe(true);
      expect(pool.stats()[0]).toMatchObject({ completed: 1 });
    } finally {
      await app.stop();
    }
  });

  it('reports a reply that cannot be posted as the task error and keeps the worker alive', async () => {
    // I8 on real threads (Node): the task returns a result holding a
    // function, so the worker's reply post throws DataCloneError inside the
    // worker. The caller must receive THAT as the task's error while the
    // SAME worker serves the next call. Before the fix the throw escaped the
    // worker's handler: the caller got a generic crash and the worker was
    // replaced.
    const app = createApplication({
      plugins: [RuntimePlugin(), WorkerPoolPlugin({ maxWorkers: 1 })],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const poisoned = pool.run(uncloneableTaskUrl, { mode: 'poison' });
      await expect(poisoned).rejects.toBeInstanceOf(WorkerTaskError);
      await expect(poisoned).rejects.toMatchObject({ remoteName: 'DataCloneError' });
      await expect(poisoned).rejects.toThrow('could not be cloned');

      // The worker survived the refused reply and serves the next call.
      await expect(pool.run(uncloneableTaskUrl, { mode: 'good' })).resolves.toEqual({
        n: 'good',
      });
      expect(pool.stats()[0]).toMatchObject({ completed: 1, failed: 1 });
    } finally {
      await app.stop();
    }
  });

  it('should complete concurrent tasks on a size-2 pool', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), WorkerPoolPlugin({ pools: { [echoTaskUrl]: { size: 2 } } })],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const [a, b] = await Promise.all([
        pool.run<{ n: number }, { doubled: number }>(echoTaskUrl, { n: 1 }),
        pool.run<{ n: number }, { doubled: number }>(echoTaskUrl, { n: 2 }),
      ]);
      expect(a.doubled).toBe(2);
      expect(b.doubled).toBe(4);
      expect(pool.stats()[0].completed).toBe(2);
    } finally {
      await app.stop();
    }
  });

  it('should surface a remote handler throw as WorkerTaskError', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), WorkerPoolPlugin()],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const failing = pool.run(errorTaskUrl, null);
      await expect(failing).rejects.toBeInstanceOf(WorkerTaskError);
      await expect(failing).rejects.toMatchObject({
        remoteName: 'RangeError',
        message: `Worker task failed (${errorTaskUrl}): RangeError: worker says no`,
      });
    } finally {
      await app.stop();
    }
  });

  it('keeps the code and the cause of a task error', async () => {
    const service = new WorkerPoolService({ maxWorkers: 1 }, createRuntimeServices());
    try {
      const error = await service.run(failureTaskUrl, 'code').catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(WorkerTaskError);
      expect(error).toMatchObject({
        remoteCode: 'E_REPORT',
        cause: { name: 'TypeError', message: 'no template', code: 'ENOENT' },
      });
    } finally {
      await service.shutdown();
    }
  });

  it('ends only the worker that needs more than maxMemoryMb', async () => {
    // A process of its own: the suite's heap size flag makes Node ignore the limit.
    const { NODE_OPTIONS: _flags, ...env } = process.env;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--no-warnings',
        '--import',
        new URL('../../../../scripts/lib/source-register.ts', import.meta.url).href,
        '--import',
        pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href,
        fileURLToPath(new URL('../fixtures/memory-limit-process.ts', import.meta.url)),
      ],
      { env, timeout: 30_000 },
    );
    const { peakMb, ...result } = JSON.parse(stdout) as { peakMb: number };
    expect(result).toEqual({ remoteCode: 'ERR_WORKER_OUT_OF_MEMORY', next: 'answered' });
    expect(peakMb).toBeLessThan(1000);
  });

  it('should time out (not hang) a real module that never registers a handler', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), WorkerPoolPlugin({ taskTimeoutMs: 300, maxWorkers: 1 })],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const stuck = pool.run(noHandlerTaskUrl, { n: 1 });
      await expect(stuck).rejects.toBeInstanceOf(WorkerTaskTimeoutError);
      await expect(stuck).rejects.toMatchObject({ timeoutMs: 300 });
      expect(pool.stats()[0]).toMatchObject({ workers: 0, queued: 0 });
      await expect(pool.run(echoTaskUrl, { n: 21 }, { timeoutMs: 2000 })).resolves.toEqual({
        doubled: 42,
        from: 'worker',
      });
    } finally {
      await app.stop();
    }
  });

  it('survives a task module that throws at import, and keeps serving others', async () => {
    // Before the runtime host cancelled the worker error event, Deno re-raised
    // it in the parent as `Unhandled error in child worker` and this test
    // process died before reaching the second assertion.
    const app = createApplication({
      plugins: [RuntimePlugin(), WorkerPoolPlugin({ maxWorkers: 1, taskTimeoutMs: 3_000 })],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const broken = pool.run(importThrowsTaskUrl, {});
      await expect(broken).rejects.toBeInstanceOf(WorkerTaskError);
      await expect(broken).rejects.toThrow('fixture-import-failure');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await expect(pool.run(echoTaskUrl, { n: 2 })).resolves.toEqual({
        doubled: 4,
        from: 'worker',
      });
    } finally {
      await app.stop();
    }
  });

  it("returns a never-ready worker's slot by startup deadline even with task timeouts off", async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        // 2 s, not less: a HEALTHY worker shares this deadline, and a real Deno
        // worker under a loaded full suite measured >300 ms to start.
        WorkerPoolPlugin({ maxWorkers: 1, taskTimeoutMs: 0, startupTimeoutMs: 2_000 }),
      ],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      const stuck = pool.run(noHandlerTaskUrl, {});
      const other = pool.run(echoTaskUrl, { n: 5 });
      await expect(stuck).rejects.toBeInstanceOf(WorkerTaskError);
      await expect(stuck).rejects.toMatchObject({ remoteName: 'WorkerStartupTimeout' });
      await expect(other).resolves.toEqual({ doubled: 10, from: 'worker' });
    } finally {
      await app.stop();
    }
  });

  it('reports a real idle worker that crashes after answering its task', async () => {
    const reported: string[] = [];
    const service = new WorkerPoolService({}, createRuntimeServices());
    setUnsettledErrorReporter(service, (taskModule, error) => {
      reported.push(`${taskModule === lateThrowTaskUrl}:${error.message}`);
    });
    try {
      await expect(service.run(lateThrowTaskUrl, 7)).resolves.toBe(7);
      for (let i = 0; i < 50 && reported.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(reported).toHaveLength(1);
      expect(reported[0]).toContain('true:');
      expect(reported[0]).toContain('fixture-idle-crash');
      expect(service.stats()[0]).toMatchObject({ workers: 0, failed: 0 });
    } finally {
      await service.shutdown();
    }
  });

  it('should render metrics for work done on a real thread', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), MetricsPlugin(), WorkerPoolPlugin({ taskTimeoutMs: 2000 })],
    });
    await app.start();
    try {
      const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
      await pool.run(echoTaskUrl, { n: 1 });
      await expect(pool.run(errorTaskUrl, { n: 1 })).rejects.toBeInstanceOf(WorkerTaskError);

      // The one place the instruments are driven by a genuine thread rather
      // than a fake host: real spawn, real structured clone, real reply.
      const response = await app.inject({ method: 'GET', url: '/metrics' });
      const body = response.body as string;
      expect(body).toContain(`${WORKER_POOL_METRICS.COMPLETED}{task_module="echo-task"} 1`);
      expect(body).toContain(
        `${WORKER_POOL_METRICS.FAILED}{reason="handler",task_module="error-task"} 1`,
      );
      expect(body).toContain(`${WORKER_POOL_METRICS.WORKERS}{task_module="echo-task"} 1`);
      // The specifiers are real `file:` URLs naming this checkout; none reaches the scrape.
      expect(body).not.toContain('file:');
      expect(body).not.toContain(new URL('.', import.meta.url).pathname);
    } finally {
      await app.stop();
    }
  });
});
