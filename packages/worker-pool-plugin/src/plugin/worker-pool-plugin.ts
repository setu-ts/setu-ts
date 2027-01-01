/**
 * WorkerPoolPlugin — registers a `WorkerPoolService` under
 * `CAPABILITIES.WORKER_POOL`.
 *
 * @module
 * @since 0.1.0
 */

import type {
  HealthCheckResult,
  IMetricsService,
  IPlugin,
  IPluginContext,
  IWorkerHost,
  IWorkerPool,
} from '@setu-ts/common';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { WorkerPoolPluginOptions } from '../interfaces/index.ts';
import {
  budgetLimitOf,
  settingsOf,
  labelledStatsOf,
  setLabelCollisionReporter,
  setUnsettledErrorReporter,
  WorkerPoolService,
} from '../services/worker-pool-service.ts';
import type { SizingSnapshot } from '../services/sizing.ts';
import { validateSizingOptions } from '../services/sizing.ts';
import { WorkerPoolCollector } from '../metrics/worker-pool-collector.ts';
import { VERSION } from '../version.ts';

/** Plugin name. */
const PLUGIN_NAME = 'worker-pool-plugin';

/**
 * Creates the WorkerPoolPlugin.
 *
 * Registers an `IWorkerPool` under `CAPABILITIES.WORKER_POOL`. Single
 * instance only (duplicate registration throws at startup via the resolver).
 * On runtimes without worker threads (Cloudflare Workers) the plugin still
 * registers; `run()` then throws `WorkerPoolUnavailableError`.
 *
 * @example
 * ```typescript
 * import { WorkerPoolPlugin } from '@setu-ts/worker-pool-plugin';
 *
 * app.register(WorkerPoolPlugin({ taskTimeoutMs: 10_000 }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {RangeError} When `maxWorkers` is neither `Infinity` nor a positive
 *   safe integer; when `startupTimeoutMs` or a task timeout is not `0` or a
 *   positive integer no greater than 2 147 483 647 (`startupTimeoutMs` never
 *   `0`); when a pool `label` is malformed or shared by two pools; or when
 *   `defaultPoolSize` or a pool `size` is not a whole number of at least 1, a
 *   `maxMemoryMb` is not one of at least 16, or a `maxQueue` is not one of at
 *   least 0
 * @throws {TypeError} When `options` or a pool entry is not an object, `pools`
 *   is not a plain object with text keys, or
 *   `defaultPoolSize`, a `maxQueue`, a `maxMemoryMb` or a pool `size` is not a
 *   number
 * @since 0.1.0
 */
export function WorkerPoolPlugin(options?: WorkerPoolPluginOptions): IPlugin {
  // Refused here, before any application exists. The service reads the options
  // when it is constructed, and `register()` reports what the service took.
  validateSizingOptions(options);
  return {
    name: PLUGIN_NAME,
    version: VERSION,
    // `CAPABILITIES.METRICS` is optional: absent it nothing changes. Declaring
    // it here is what ORDERS MetricsPlugin's register() before this one when
    // it is present — the resolver turns an optional token whose provider
    // exists into a real dependency edge, so the instruments provably exist
    // before any pool can push to them.
    optionalDependencies: ['logger', CAPABILITIES.METRICS],
    provides: [CAPABILITIES.WORKER_POOL],
    priority: PLUGIN_PRIORITY.NORMAL,

    register(ctx: IPluginContext): void {
      const collector = ctx.services.has(CAPABILITIES.METRICS)
        ? new WorkerPoolCollector(
            ctx.services.get<IMetricsService>(CAPABILITIES.METRICS),
            // Read through `ctx` at CALL time, never captured here: a logger
            // registered after this plugin would otherwise be missed for the
            // life of the application (the M52b `waitUntil` lesson).
            (error: Error): void => {
              ctx.logger?.warn('worker-pool metrics write failed', {
                error: error.message,
              });
            },
          )
        : undefined;
      const service = new WorkerPoolService(options, ctx.runtime, collector);
      // A worker error that settles no task (an idle worker crashing) rejects
      // nothing, so it is reported here or nowhere. `ctx.logger` is read at
      // call time, never captured (the M52b lesson).
      setUnsettledErrorReporter(service, (taskModule, error) => {
        ctx.logger?.warn(
          'worker-pool: a worker failed with no task to settle; it was removed and is replaced ' +
            'on demand',
          { taskModule, error: error.message },
        );
      });
      setLabelCollisionReporter(service, (taskModule, label) => {
        ctx.logger?.warn(
          'worker-pool: two task modules share a file name; this one is labelled ' +
            `'${label}' on /metrics and /health. Set pools[<specifier>].label to name it.`,
          { taskModule, label },
        );
      });
      ctx.services.register<IWorkerPool>(CAPABILITIES.WORKER_POOL, service);

      const { host, sizing } = settingsOf(service);
      const available = host !== undefined;
      // Whether a dead worker is observable at all on this runtime. Reported so
      // an operator can see it without reading the source: where it is false,
      // a worker that ends itself is settled ONLY by the task timeout (X8-7).
      const exitDetection = host?.reportsExit?.() ?? false;

      warnIfDeathUndetectable(ctx, sizing, exitDetection, available);
      warnIfUntimedTasksCanHoldBudget(ctx, sizing, budgetLimitOf(service), available);

      warnIfMemoryUnlimited(ctx, sizing, host);

      // Workers deliberately has no thread host. Keep availability in data:
      // determineStatusCode withdraws every non-up replica from /ready.
      // This optional capability must not withdraw a serving Workers app.
      //
      // The pool counters stay DATA, not policy: `TaskPoolStats.failed` is
      // cumulative, so any status derived from it would need a threshold this
      // plugin cannot choose for an application (the M45b/M90b rule that
      // saturation is published, never judged).
      ctx.health.register('worker-pool', (): Promise<HealthCheckResult> => {
        // Labelled, never the specifier: a `file:` URL names the machine's
        // directories and the user, and this payload leaves the process.
        const pools = labelledStatsOf(service);
        const limit = budgetLimitOf(service);
        return Promise.resolve({
          status: 'up',
          data: {
            available,
            exitDetection,
            pools,
            budget: {
              maxWorkers: limit === Infinity ? null : limit,
              workers: pools.reduce((sum, pool) => sum + pool.workers, 0),
            },
            ...(available ? {} : { reason: WORKERS_UNSUPPORTED_REASON }),
          },
        });
      });

      ctx.lifecycle.onClose(async () => {
        await service.shutdown();
      });
    },
  };
}

/**
 * Reported beside `available: false` so the payload says why, rather than
 * leaving an operator to infer it from a boolean.
 */
const WORKERS_UNSUPPORTED_REASON =
  'this runtime provides no worker host, so every run() rejects with WorkerPoolUnavailableError';

/**
 * Warns ONCE, at registration, when this application has configured a pool with
 * no task timeout on a runtime that cannot report a worker's exit.
 *
 * That pairing is the X8-7 wedge: `taskTimeoutMs: 0` is documented as disabling
 * the per-task time budget, but where no exit signal exists it also disables the
 * only thing that ever settles a task whose worker is gone — so one
 * self-terminating worker holds its slot forever, and on a `size: 1` pool every
 * later task on that module queues behind it.
 *
 * A warning rather than a throw: `0` is released, documented behaviour and a
 * legitimate choice for long CPU-bound work, so refusing it would remove a
 * capability to fix an observability gap. Paired with the health payload's
 * `exitDetection`, it makes a silent permanent wedge into two signals an
 * operator already watches.
 *
 * @param ctx - The plugin context supplying the logger
 * @param sizing - The validated configuration
 * @param exitDetection - Whether the resolved host reports worker exits
 * @param available - Whether a worker host exists at all
 */
function warnIfDeathUndetectable(
  ctx: IPluginContext,
  sizing: SizingSnapshot,
  exitDetection: boolean,
  available: boolean,
): void {
  // Nothing to warn about with no host: `run()` already throws
  // WorkerPoolUnavailableError, so no worker can be leaked.
  if (exitDetection || !available) {
    return;
  }
  const disabled = collectDisabledTimeoutPools(sizing);
  if (disabled.length === 0) {
    return;
  }
  ctx.logger?.warn(
    'worker-pool: taskTimeoutMs is 0 on a runtime that cannot report a worker exit — ' +
      'a worker that ends itself will never settle its task and its pool slot leaks',
    { pools: disabled, runtime: ctx.runtime.platform() },
  );
}

/**
 * Warns ONCE, at registration, when a pool runs with no task timeout under a
 * finite shared budget.
 *
 * The budget keeps a bound on live workers, and a task that never settles keeps
 * its worker — so once every slot is held by such tasks, every other task
 * module waits (until its own timeout, or forever) until the process restarts.
 * That is the price of the bound, not something the pool can reclaim: killing
 * a task the application said may run indefinitely would be worse. Workers that
 * never START are handled separately by `startupTimeoutMs`. The remedy is a
 * task timeout, or `maxWorkers: Infinity` to opt out of the shared bound.
 *
 * @param ctx - The plugin context supplying the logger
 * @param sizing - The validated configuration
 * @param maxWorkers - The resolved shared bound
 * @param available - Whether a worker host exists at all
 */
function warnIfUntimedTasksCanHoldBudget(
  ctx: IPluginContext,
  sizing: SizingSnapshot,
  maxWorkers: number,
  available: boolean,
): void {
  if (!available || maxWorkers === Infinity) {
    return;
  }
  const untimed = collectDisabledTimeoutPools(sizing);
  if (untimed.length === 0) {
    return;
  }
  ctx.logger?.warn(
    'worker-pool: taskTimeoutMs is 0 under a finite maxWorkers — a task that never settles ' +
      'keeps its worker slot, and once every slot is held other task modules wait until restart ' +
      '(a per-call run() timeoutMs of 0 does the same and is not detectable here)',
    { pools: untimed, maxWorkers },
  );
}

/**
 * Warns once, at registration, when a memory limit is configured on a runtime
 * that cannot apply it. Not a refusal: one configuration serves every runtime.
 *
 * @param ctx - The plugin context supplying the logger
 * @param sizing - The validated configuration
 * @param host - The resolved worker host; without one no worker ever runs
 */
function warnIfMemoryUnlimited(
  ctx: IPluginContext,
  sizing: SizingSnapshot,
  host: IWorkerHost | undefined,
): void {
  const limited =
    sizing.maxMemoryMb !== undefined ||
    [...sizing.pools.values()].some((pool) => pool.maxMemoryMb !== undefined);
  if (host === undefined || !limited || host.limitsMemory?.() === true) return;
  ctx.logger?.warn(
    'worker-pool: maxMemoryMb has no effect, because this runtime cannot limit the memory of a ' +
      'worker, or Node was started with a heap size flag such as --max-old-space-size',
    { runtime: ctx.runtime.platform() },
  );
}

/**
 * Names the pools this configuration leaves with no task timeout: `'*'` for the
 * plugin-wide default, plus any task module whose override sets it to `0`.
 *
 * A per-pool override of `0` matters even when the default is non-zero, and a
 * default of `0` matters for every module with no override — so both are
 * reported rather than only the coarser of the two.
 *
 * @param sizing - The validated configuration
 * @returns The pool identifiers with the timeout disabled
 */
function collectDisabledTimeoutPools(sizing: SizingSnapshot): readonly string[] {
  const disabled: string[] = [];
  if (sizing.taskTimeoutMs === 0) {
    disabled.push('*');
  }
  for (const [specifier, pool] of sizing.pools) {
    if (pool.taskTimeoutMs === 0) {
      disabled.push(specifier);
    }
  }
  return disabled;
}
