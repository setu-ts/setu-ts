/**
 * Public option types for the WorkerPoolPlugin.
 *
 * @module
 */

import type { IWorkerHost } from '@setu-ts/common';

/**
 * Per-task-module pool overrides, keyed by task-module specifier in
 * {@linkcode WorkerPoolPluginOptions.pools}. A `null` entry means "no
 * overrides".
 *
 * @since 0.1.0
 */
export interface TaskPoolOptions {
  /**
   * Workers in this pool; overrides `defaultPoolSize`. A whole number of at
   * least 1, or `Infinity`; anything else throws at construction.
   */
  readonly size?: number;
  /**
   * Pending-queue bound for this pool; overrides the plugin `maxQueue`. A
   * whole number of at least 0, or `Infinity`; anything else throws at
   * construction.
   */
  readonly maxQueue?: number;
  /**
   * Task timeout in milliseconds for this pool; overrides the plugin
   * `taskTimeoutMs`. `0` disables the timeout. Must be `0` or a positive
   * integer no greater than 2 147 483 647; anything else throws `RangeError`
   * at construction.
   */
  readonly taskTimeoutMs?: number;
  /**
   * Memory limit of each worker in this pool, in megabytes; overrides the
   * plugin `maxMemoryMb`. A whole number of at least 16; anything else throws
   * at construction.
   * @since 0.15.0
   */
  readonly maxMemoryMb?: number;
  /**
   * The name this pool goes by outside the process: the `task_module` label on
   * `/metrics` and `task` in the `/health` payload. Defaults to the module's
   * file name without its extension (`resize-image` for
   * `file:///…/tasks/resize-image.ts`), so neither output carries a path. Set
   * it when two task modules share a file name; otherwise the second one used
   * gets a `_2` suffix and a warning. Must be 1–64 characters of letters,
   * digits, `_`, `.` or `-`, and unique across pools; anything else throws
   * `RangeError` at construction.
   * @since 0.13.0
   */
  readonly label?: string;
}

/**
 * Options for {@linkcode WorkerPoolPlugin}.
 *
 * @since 0.1.0
 */
export interface WorkerPoolPluginOptions {
  /**
   * Total live worker slots across all modules. Defaults to the largest of
   * available parallelism, defaultPoolSize, and the sum of explicit pool sizes.
   * Infinity disables the cap; otherwise a positive safe integer is required.
   * @since 0.9.0
   */
  readonly maxWorkers?: number;
  /**
   * How long a spawned worker may take to signal ready before it is
   * terminated, its slot returned to the shared budget, and the oldest waiting
   * task for that module rejected with `WorkerTaskError`. Applies even when
   * `taskTimeoutMs` is `0`. Defaults to 10 000; must be a positive integer no
   * greater than 2 147 483 647 (the largest delay a runtime timer honours —
   * a larger one would fire immediately). There is no way to disable it.
   * @since 0.9.0
   */
  readonly startupTimeoutMs?: number;
  /**
   * Default workers per pool. Defaults to the host's
   * `availableParallelism()`. A whole number of at least 1, or `Infinity`;
   * anything else throws at construction.
   */
  readonly defaultPoolSize?: number;
  /**
   * How many tasks may wait for a worker, per pool. Defaults to 1024. A task
   * that an idle, starting or startable worker will take does not count, so
   * with `0` a task runs when a worker is free and is refused otherwise. A
   * whole number of at least 0, or `Infinity`; anything else throws at
   * construction.
   */
  readonly maxQueue?: number;
  /**
   * Default task timeout in milliseconds. Defaults to 30 000; `0` disables.
   * A worker whose task times out is terminated and replaced. Must be `0` or
   * a positive integer no greater than 2 147 483 647 (the largest delay a
   * runtime timer honours); `NaN`, negative, fractional and larger values
   * throw `RangeError` at construction instead of silently disabling the
   * timeout or firing it at once.
   */
  readonly taskTimeoutMs?: number;
  /**
   * Memory limit of each worker, in megabytes; no limit by default. It covers
   * the worker's JavaScript heap, not the bytes of buffers. A worker that
   * needs more ends, its task rejects with `WorkerTaskError` and the pool
   * replaces it. Applied on Node, unless Node was started with a heap size
   * flag such as `--max-old-space-size`; Deno and Bun have no such limit. The
   * plugin warns at start when it is not applied. One very large allocation can still end the
   * whole process, so this is no protection against untrusted input. A whole
   * number of at least 16; anything else throws at construction.
   * @since 0.15.0
   */
  readonly maxMemoryMb?: number;
  /**
   * Per-task-module overrides, keyed by the specifier passed to `run()`. A
   * plain object whose keys are non-empty text; anything else throws at
   * construction. Only its own enumerable keys are entries, so a key
   * inherited through a prototype is not one.
   */
  readonly pools?: Readonly<Record<string, TaskPoolOptions>>;
  /**
   * Injected worker host, taking precedence over the runtime's
   * `IRuntimeServices.workers`. Intended for tests and custom transports.
   */
  readonly host?: IWorkerHost;
}
