/**
 * Worker pool error classes exported for consumer `instanceof` handling.
 *
 * @module
 */

import type { WorkerErrorShape } from '@setu-ts/common';
import { withHttpStatusHint } from '@setu-ts/common';

/**
 * Thrown by `run()` when the runtime provides no worker support (no
 * `IRuntimeServices.workers` and no injected host) — e.g. Cloudflare Workers.
 *
 * @since 0.1.0
 */
export class WorkerPoolUnavailableError extends Error {
  constructor(message = 'Worker threads are not available on this runtime') {
    super(message);
    this.name = 'WorkerPoolUnavailableError';
  }
}

/**
 * Thrown by `run()` when the task handler threw on the worker, or when the
 * worker crashed while the task was in flight. Carries the remote error's
 * serialized shape; its `cause`, when the remote error had one, is an `Error`
 * rebuilt from what the worker sent.
 *
 * @since 0.1.0
 */
export class WorkerTaskError extends Error {
  /** The task-module specifier the failing task belonged to. */
  readonly taskModule: string;
  /** The remote error's `name`. */
  readonly remoteName: string;
  /** The remote error's `stack`, when the worker provided one. */
  readonly remoteStack?: string;
  /**
   * The remote error's `code`, such as `ENOENT`, when it had one.
   *
   * @since 0.15.0
   */
  readonly remoteCode?: string | number;

  constructor(taskModule: string, remote: WorkerErrorShape) {
    super(
      `Worker task failed (${taskModule}): ${remote.name}: ${remote.message}`,
      remote.cause === undefined ? undefined : { cause: rebuildError(remote.cause) },
    );
    this.name = 'WorkerTaskError';
    this.taskModule = taskModule;
    this.remoteName = remote.name;
    if (remote.stack !== undefined) {
      this.remoteStack = remote.stack;
    }
    if (remote.code !== undefined) {
      this.remoteCode = remote.code;
    }
  }
}

/** Rebuilds the `cause` chain a worker sent, so that loggers print it. */
function rebuildError(shape: WorkerErrorShape): Error {
  const error = new Error(
    shape.message,
    shape.cause === undefined ? undefined : { cause: rebuildError(shape.cause) },
  );
  error.name = shape.name;
  if (shape.stack !== undefined) error.stack = shape.stack;
  return shape.code === undefined ? error : Object.assign(error, { code: shape.code });
}

/**
 * Thrown by `run()` when a task exceeds its timeout. The worker running the
 * task is terminated and replaced — in-flight JavaScript cannot be cancelled.
 * Uncaught in a request, it answers `504`.
 *
 * @since 0.1.0
 */
export class WorkerTaskTimeoutError extends Error {
  /** The task-module specifier the timed-out task belonged to. */
  readonly taskModule: string;
  /** The timeout that elapsed, in milliseconds. */
  readonly timeoutMs: number;

  constructor(taskModule: string, timeoutMs: number) {
    super(`Worker task timed out after ${timeoutMs}ms (${taskModule})`);
    this.name = 'WorkerTaskTimeoutError';
    this.taskModule = taskModule;
    this.timeoutMs = timeoutMs;
    withHttpStatusHint(this, {
      status: 504,
      title: 'Gateway Timeout',
      detail: 'A background task did not finish within its time limit.',
    });
  }
}

/**
 * Thrown by `run()` when the pool's pending queue is at its bound, shedding
 * the task instead of growing memory without limit. Uncaught in a request, it
 * answers `503`, so the client can try again.
 *
 * @since 0.1.0
 */
export class WorkerQueueFullError extends Error {
  /** The task-module specifier whose pool queue is full. */
  readonly taskModule: string;
  /** The configured queue bound. */
  readonly limit: number;

  constructor(taskModule: string, limit: number) {
    super(`Worker pool queue is full (${limit} pending) for ${taskModule}`);
    this.name = 'WorkerQueueFullError';
    this.taskModule = taskModule;
    this.limit = limit;
    withHttpStatusHint(this, {
      status: 503,
      title: 'Service Unavailable',
      detail: 'The server is busy; the task was not started.',
    });
  }
}

/**
 * Thrown into a task's promise when its worker's THREAD ENDED while the task
 * was in flight — a clean self-termination (`process.exit()` inside the worker,
 * or `self.close()` on runtimes that report it) as much as an abrupt one.
 *
 * Distinct from {@linkcode WorkerTaskError}, which carries an error the worker
 * managed to report: a thread that simply stops raises nothing, so before the
 * pool observed exits the only thing that ever settled such a task was the task
 * timeout — and `taskTimeoutMs: 0` disabled it, leaving the caller's promise
 * pending and the pool slot claimed forever (X8-7).
 *
 * Only raised on runtimes whose worker host reports an exit; where it does not
 * (see `IWorkerHost.reportsExit`), the timeout remains the only backstop.
 *
 * @since 0.3.0
 */
export class WorkerExitError extends Error {
  /** The task-module specifier the abandoned task belonged to. */
  readonly taskModule: string;
  /** The exit code the runtime reported, or `null` when it reported none. */
  readonly code: number | null;

  constructor(taskModule: string, code: number | null) {
    super(
      `Worker thread for ${taskModule} exited while its task was in flight ` +
        `(code ${code === null ? 'unknown' : code})`,
    );
    this.name = 'WorkerExitError';
    this.taskModule = taskModule;
    this.code = code;
  }
}
