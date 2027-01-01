/**
 * Unit tests for the WorkerPoolPlugin factory: metadata, service
 * registration, health indicator, and onClose shutdown — driven with the
 * fake plugin context.
 */
import { describe, expect, it } from 'vitest';

import type { ICounter, IMetricsService, IWorkerPool, MetricOptions } from '@setu-ts/common';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';

import { WorkerPoolPlugin } from '../../src/index.ts';
import {
  REASON_LABEL,
  TASK_MODULE_LABEL,
  WORKER_POOL_METRICS,
} from '../../src/metrics/metric-names.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import type { LoggedMessage } from '../fixtures/fake-context.ts';
import { createFakeRuntime, FakeHost, FakeTimers } from '../fixtures/fakes.ts';
import { RecordingMetrics } from '../fixtures/metrics-fakes.ts';
import manifest from '../../deno.json' with { type: 'json' };

describe('WorkerPoolPlugin — metadata', () => {
  it('refuses NaN when constructed, before register is possible', () => {
    expect(() => WorkerPoolPlugin({ maxWorkers: NaN })).toThrow(RangeError);
  });

  it('reports Infinity as null and totals the workers across modules', async () => {
    const host = new FakeHost();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    WorkerPoolPlugin({ maxWorkers: Infinity }).register(fake.ctx);
    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    const first = pool.run('a', 1).catch(() => undefined);
    const second = pool.run('b', 2).catch(() => undefined);
    const result = await fake.healthIndicators.get('worker-pool')?.();
    expect(result?.data?.budget).toEqual({ maxWorkers: null, workers: 2 });
    await pool.shutdown();
    await Promise.all([first, second]);
  });
  it('should declare name, version, provides, and priority', () => {
    const plugin = WorkerPoolPlugin();
    expect(plugin.name).toBe('worker-pool-plugin');
    expect(plugin.version).toBe(manifest.version);
    expect(plugin.provides).toEqual([CAPABILITIES.WORKER_POOL]);
    expect(plugin.priority).toBe(PLUGIN_PRIORITY.NORMAL);
  });

  it('should declare metrics as an optional dependency, which is what orders it', () => {
    const plugin = WorkerPoolPlugin();
    // Not cosmetic: the resolver turns an optional token whose provider EXISTS
    // into a real dependency edge, so this is what guarantees MetricsPlugin's
    // register() runs first and the instruments exist before any pool pushes.
    expect(plugin.optionalDependencies).toEqual(['logger', CAPABILITIES.METRICS]);
  });
});

describe('WorkerPoolPlugin — register', () => {
  it('should register the service under CAPABILITIES.WORKER_POOL', () => {
    const host = new FakeHost();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    WorkerPoolPlugin({ host }).register(fake.ctx);
    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    expect(pool).toBeDefined();
    expect(typeof pool.run).toBe('function');
  });

  it('reports the host that the service uses', async () => {
    const host = new FakeHost();
    const runtime = createFakeRuntime(new FakeTimers(), host);
    const fake = createFakeContext({ ...runtime, workers: undefined } as unknown as typeof runtime);
    let reads = 0;
    const plugin = WorkerPoolPlugin({
      get host() {
        reads += 1;
        return host;
      },
    });
    expect(reads).toBe(0);
    plugin.register(fake.ctx);
    expect(reads).toBe(1);
    const result = await fake.healthIndicators.get('worker-pool')?.();
    expect(result?.data?.available).toBe(true);
  });

  it('should report an available, up health indicator with pool stats', async () => {
    const host = new FakeHost();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    WorkerPoolPlugin().register(fake.ctx);

    const indicator = fake.healthIndicators.get('worker-pool');
    expect(indicator).toBeDefined();
    const result = await indicator?.();
    expect(result?.status).toBe('up');
    // No `reason` key when the pool IS available: the explanation exists only
    // to say why `available` is false, so an available pool carries none.
    expect(result?.data).toEqual({
      available: true,
      exitDetection: false,
      pools: [],
      budget: { maxWorkers: 2, workers: 0 },
    });

    // Stats appear once a pool exists.
    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    void pool.run('file:///t.ts', 1).catch(() => undefined);
    const after = await indicator?.();
    expect((after?.data as { pools: unknown[] }).pools).toHaveLength(1);
  });

  // The health payload leaves the process, so it carries the task label and
  // never the specifier, which is normally a `file:` URL naming the machine's
  // directories and its user.
  it('should publish pools by task label, never by task-module path', async () => {
    const host = new FakeHost();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    WorkerPoolPlugin().register(fake.ctx);
    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    const spec = 'file:///home/someone/projects/mohor/src/tasks/resize-image.ts';
    void pool.run(spec, 1).catch(() => undefined);

    const data = (await fake.healthIndicators.get('worker-pool')?.())?.data as {
      pools: Record<string, unknown>[];
    };
    expect(data.pools[0]).toEqual({
      task: 'resize-image',
      workers: 1,
      busy: 0,
      queued: 1,
      completed: 0,
      failed: 0,
    });
    expect(JSON.stringify(data)).not.toContain('file:');
    expect(JSON.stringify(data)).not.toContain('/home/');
    // The in-process stats keep the specifier: it is the key `run()` takes.
    expect(pool.stats()[0]?.taskModule).toBe(spec);
  });

  it('should warn once when two task modules derive the same label', async () => {
    const host = new FakeHost(4);
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    WorkerPoolPlugin().register(fake.ctx);
    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    void pool.run('file:///app/a/resize.ts', 1).catch(() => undefined);
    void pool.run('file:///app/b/resize.ts', 1).catch(() => undefined);
    void pool.run('file:///app/b/resize.ts', 2).catch(() => undefined);

    const warnings = fake.logged.filter((entry) => entry.message.includes('share a file name'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.metadata).toEqual({
      taskModule: 'file:///app/b/resize.ts',
      label: 'resize_2',
    });
    const data = (await fake.healthIndicators.get('worker-pool')?.())?.data as {
      pools: { task: string }[];
    };
    expect(data.pools.map((entry) => entry.task)).toEqual(['resize', 'resize_2']);
  });

  it('should refuse a malformed or duplicated explicit label at construction', () => {
    expect(() => WorkerPoolPlugin({ pools: { 'file:///a.ts': { label: 'has space' } } })).toThrow(
      RangeError,
    );
    expect(() =>
      WorkerPoolPlugin({
        pools: { 'file:///a.ts': { label: 'same' }, 'file:///b.ts': { label: 'same' } },
      }),
    ).toThrow(/already the label of pools\["file:\/\/\/a.ts"\]/);
  });

  it('reports up with available false on a runtime without workers', async () => {
    // Availability stays in data; determineStatusCode withdraws non-up replicas.
    const fake = createFakeContext(createFakeRuntime(new FakeTimers()));
    WorkerPoolPlugin().register(fake.ctx);
    const result = await fake.healthIndicators.get('worker-pool')?.();
    expect(result?.status).toBe('up');
    expect(result?.data).toEqual({
      budget: { maxWorkers: 0, workers: 0 },
      available: false,
      exitDetection: false,
      pools: [],
      reason:
        'this runtime provides no worker host, so every run() rejects with WorkerPoolUnavailableError',
    });
  });

  it('should shut the service down via the onClose handler', async () => {
    const host = new FakeHost();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    WorkerPoolPlugin({ host }).register(fake.ctx);

    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    const pending = pool.run('file:///t.ts', 1);
    host.handles[0].emitReady();

    expect(fake.onCloseHandlers).toHaveLength(1);
    await fake.onCloseHandlers[0]();
    expect(host.handles[0].terminated).toBe(true);
    await expect(pending).rejects.toThrow('shut down');
  });
});

describe('WorkerPoolPlugin — optional metrics wiring', () => {
  it('should create the instruments when the metrics capability is registered', () => {
    const host = new FakeHost();
    const metrics = new RecordingMetrics();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    fake.registered.set(CAPABILITIES.METRICS, metrics);

    WorkerPoolPlugin({ host }).register(fake.ctx);

    // Eagerly, at register() — before any task has run.
    expect([...metrics.metrics.keys()]).toHaveLength(6);
  });

  it('should touch no metrics at all when the capability is absent', async () => {
    const host = new FakeHost();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    expect(fake.ctx.services.has(CAPABILITIES.METRICS)).toBe(false);

    WorkerPoolPlugin({ host }).register(fake.ctx);
    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;

    // A full lifecycle with no collector must behave exactly as M45's did.
    const promise = pool.run('file:///t.ts', 1);
    host.handles[0].emitReady();
    host.handles[0].replyOk('done');
    await expect(promise).resolves.toBe('done');
    expect(pool.stats()[0]).toMatchObject({ completed: 1, failed: 0 });
  });

  it('should push a pool run through to the instruments once wired', async () => {
    const host = new FakeHost();
    const metrics = new RecordingMetrics();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    fake.registered.set(CAPABILITIES.METRICS, metrics);
    WorkerPoolPlugin({ host }).register(fake.ctx);

    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    const promise = pool.run('file:///t.ts', 1);
    host.handles[0].emitReady();
    host.handles[0].replyOk('done');
    await expect(promise).resolves.toBe('done');

    expect(
      metrics.require(WORKER_POOL_METRICS.COMPLETED).valueFor({ [TASK_MODULE_LABEL]: 't' }),
    ).toBe(1);
  });

  it('should report a failed instrument write through ctx.logger', async () => {
    const host = new FakeHost();
    const base = new RecordingMetrics();
    // Delegated explicitly rather than spread: `RecordingMetrics` is a class,
    // so `{ ...base }` would copy its fields and DROP every prototype method.
    const metrics: IMetricsService = {
      counter: (name: string, options?: MetricOptions): ICounter => {
        const real = base.counter(name, options);
        if (name !== WORKER_POOL_METRICS.COMPLETED) {
          return real;
        }
        const boom = (): never => {
          throw new Error('metrics backend down');
        };
        return { name, type: 'counter', help: name, inc: boom, observe: boom };
      },
      gauge: (name, options) => base.gauge(name, options),
      histogram: (name, options) => base.histogram(name, options),
      summary: (name, options) => base.summary(name, options),
      get: (name) => base.get(name),
    };

    const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
    fake.registered.set(CAPABILITIES.METRICS, metrics);
    WorkerPoolPlugin({ host }).register(fake.ctx);

    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    const promise = pool.run('file:///t.ts', 1);
    host.handles[0].emitReady();
    host.handles[0].replyOk('done');

    // The task is unaffected; the failure surfaces on the logger instead.
    await expect(promise).resolves.toBe('done');
    expect(fake.logged).toHaveLength(1);
    expect(fake.logged[0].message).toContain('metrics write failed');
    expect(fake.logged[0].metadata).toEqual({ error: 'metrics backend down' });
  });

  it('should report a rejection when the runtime provides no worker host', async () => {
    const metrics = new RecordingMetrics();
    const fake = createFakeContext(createFakeRuntime(new FakeTimers()));
    fake.registered.set(CAPABILITIES.METRICS, metrics);
    WorkerPoolPlugin().register(fake.ctx);

    const pool = fake.registered.get(CAPABILITIES.WORKER_POOL) as IWorkerPool;
    await expect(pool.run('file:///t.ts', 1)).rejects.toThrow();

    // No pool exists on a thread-less runtime, so this counter is the only
    // signal that work was attempted at all.
    expect(
      metrics.require(WORKER_POOL_METRICS.REJECTED).valueFor({
        [TASK_MODULE_LABEL]: 't',
        [REASON_LABEL]: 'unavailable',
      }),
    ).toBe(1);
  });
});

describe('WorkerPoolPlugin — the undetectable-death warning (X8-7)', () => {
  /** Registers the plugin and returns what it logged. */
  async function register(
    options: Parameters<typeof WorkerPoolPlugin>[0],
  ): Promise<LoggedMessage[]> {
    const timers = new FakeTimers();
    const { ctx, logged } = createFakeContext(createFakeRuntime(timers));
    await WorkerPoolPlugin(options).register!(ctx);
    return logged;
  }

  /** Reads the pools named by the warning, or `undefined` when none was sent. */
  function warnedPools(logged: LoggedMessage[]): unknown {
    return logged.find((entry) => entry.message.includes('cannot report a worker exit'))?.metadata
      ?.pools;
  }

  it('should warn for the plugin-wide default on a host that cannot report exits', async () => {
    // Deno's shape: the host spawns workers but its runtime emits nothing when
    // one ends itself, so `0` removes the only backstop.
    const logged = await register({ host: new FakeHost(2, undefined, false), taskTimeoutMs: 0 });

    expect(warnedPools(logged)).toEqual(['*']);
  });

  it('should name a per-pool override even when the default is non-zero', async () => {
    // A per-pool `0` matters on its own, and a coarser "the default is fine"
    // check would miss it entirely.
    const logged = await register({
      host: new FakeHost(2, undefined, false),
      taskTimeoutMs: 30_000,
      pools: { 'file:///tasks/long.ts': { taskTimeoutMs: 0 } },
    });

    expect(warnedPools(logged)).toEqual(['file:///tasks/long.ts']);
  });

  it('should name BOTH the default and a per-pool override', async () => {
    const logged = await register({
      host: new FakeHost(2, undefined, false),
      taskTimeoutMs: 0,
      pools: { 'file:///tasks/long.ts': { taskTimeoutMs: 0 } },
    });

    expect(warnedPools(logged)).toEqual(['*', 'file:///tasks/long.ts']);
  });

  it('should stay silent on a host that CAN report exits', async () => {
    // Node and Bun settle the task from the exit signal, so `0` is safe there
    // and a warning would be noise.
    const logged = await register({ host: new FakeHost(2, undefined, true), taskTimeoutMs: 0 });

    expect(warnedPools(logged)).toBeUndefined();
  });

  it('should warn that an untimed task can hold a slot under a finite maxWorkers', async () => {
    const logged = await register({
      host: new FakeHost(2, undefined, true),
      taskTimeoutMs: 0,
      maxWorkers: 3,
    });
    const warning = logged.find((entry) => entry.message.includes('under a finite maxWorkers'));
    expect(warning?.metadata).toEqual({ pools: ['*'], maxWorkers: 3 });
  });

  it('should not send the untimed-task warning with maxWorkers: Infinity', async () => {
    const logged = await register({
      host: new FakeHost(2, undefined, true),
      taskTimeoutMs: 0,
      maxWorkers: Infinity,
    });
    expect(logged.some((entry) => entry.message.includes('under a finite maxWorkers'))).toBe(false);
  });

  it('should not send the untimed-task warning when no worker host exists', async () => {
    const timers = new FakeTimers();
    const { ctx, logged } = createFakeContext(createFakeRuntime(timers));
    await WorkerPoolPlugin({ taskTimeoutMs: 0, maxWorkers: 2 }).register!(ctx);
    expect(logged.some((entry) => entry.message.includes('under a finite maxWorkers'))).toBe(false);
  });

  it('should stay silent when a timeout is configured', async () => {
    const logged = await register({
      host: new FakeHost(2, undefined, false),
      taskTimeoutMs: 5_000,
    });

    expect(warnedPools(logged)).toBeUndefined();
  });

  it('should stay silent when no pool disables its timeout', async () => {
    const logged = await register({
      host: new FakeHost(2, undefined, false),
      pools: { 'file:///tasks/long.ts': { taskTimeoutMs: 1_000 } },
    });

    expect(warnedPools(logged)).toBeUndefined();
  });

  it('should stay silent when there is no worker host at all', async () => {
    // Cloudflare Workers: `run()` already throws, so no worker can be leaked
    // and the warning would name a hazard that cannot occur.
    const timers = new FakeTimers();
    const { ctx, logged } = createFakeContext(createFakeRuntime(timers));
    await WorkerPoolPlugin({ taskTimeoutMs: 0 }).register!(ctx);

    expect(warnedPools(logged)).toBeUndefined();
  });
});

describe('WorkerPoolPlugin — a memory limit the runtime cannot apply', () => {
  const cases = [
    {
      name: 'a host without a limit',
      options: { maxMemoryMb: 64 },
      limits: undefined,
      warned: true,
    },
    {
      name: 'a pool entry',
      options: { pools: { 'file:///tasks/a.ts': { maxMemoryMb: 64 } } },
      limits: false,
      warned: true,
    },
    { name: 'a host that applies it', options: { maxMemoryMb: 64 }, limits: true, warned: false },
    { name: 'no limit configured', options: {}, limits: undefined, warned: false },
  ] as const;
  for (const { name, options, limits, warned } of cases) {
    it(`${warned ? 'warns once' : 'is silent'}: ${name}`, async () => {
      const host = Object.assign(
        new FakeHost(),
        limits === undefined ? {} : { limitsMemory: () => limits },
      );
      const fake = createFakeContext(createFakeRuntime(new FakeTimers(), host));
      await WorkerPoolPlugin(options).register(fake.ctx);
      const warnings = fake.logged.filter(({ message }) => message.includes('maxMemoryMb'));
      expect(warnings).toHaveLength(warned ? 1 : 0);
    });
  }

  it('is silent without a worker host', async () => {
    const fake = createFakeContext(createFakeRuntime(new FakeTimers()));
    await WorkerPoolPlugin({ maxMemoryMb: 64 }).register(fake.ctx);
    expect(fake.logged).toEqual([]);
  });
});
