/**
 * Worker pool contracts — running CPU-bound tasks on real threads, plus the
 * host↔worker message protocol shared by the runtime's worker-side helper and
 * the WorkerPoolPlugin's host-side pool.
 *
 * The protocol lives here (not in either package) because the runtime package
 * wires the worker side and the worker-pool plugin wires the host side, and
 * plugins never import other plugins (AI_GUIDELINES §3.3) — `common` is the
 * only shared home.
 *
 * @module
 */

import { describeValueKind } from '../checks.ts';

/**
 * Options for one {@linkcode IWorkerPool.run} call.
 *
 * @since 0.1.0
 */
export interface WorkerRunOptions {
  /**
   * Per-call task timeout in milliseconds, overriding the pool's configured
   * timeout. `0` disables the timeout for this call. The framework's pool
   * rejects the call with `RangeError` unless the value is `0` or a positive
   * integer no greater than 2 147 483 647, the largest delay a runtime timer
   * honours.
   */
  readonly timeoutMs?: number;
  /**
   * Cancels this call. In `@setu-ts/worker-pool-plugin`'s pool, an
   * already-aborted signal rejects with `signal.reason` without queuing work.
   * A queued call is withdrawn; a running call's worker is terminated and
   * replaced, as on a timeout. Both reject with `signal.reason` unchanged.
   * The framework's pool counts cancellation as `aborted` in the rejected-tasks
   * metric, without incrementing completed or failed counts, and rejects the
   * call with `TypeError` unless the value is `undefined` or an `AbortSignal`
   * of this realm.
   *
   * @since 0.14.0
   */
  readonly signal?: AbortSignal;
  /**
   * Buffers moved when the task is posted. Include each buffer in the task
   * input so the worker can access it. On a built-in worker host, a successful
   * post detaches listed buffers even when the input omits them. On an open pool
   * with a worker host, a duplicate or detached buffer rejects with
   * `RangeError` before queueing.
   *
   * @since 0.14.0
   */
  readonly transfer?: readonly ArrayBuffer[];
}

/** `ArrayBuffer.prototype.detached`'s getter, when the runtime has one. */
const DETACHED_GETTER: (() => unknown) | undefined = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'detached',
)?.get;

/**
 * The one transfer-list rule (M149 I8): an array of `ArrayBuffer`s only, each
 * buffer listed once, none already detached. Both sides of the worker protocol
 * call it — `WorkerRunOptions.transfer` on the host side (label `transfer`)
 * and the runtime's `transferable()` on the worker side (label
 * `transferable() buffers`) — so the two cannot drift apart.
 *
 * @param list - The list as the caller gave it. A JavaScript caller can pass
 * anything, so this takes `unknown` and checks.
 * @param label - Names the list in every error message, e.g. `transfer`
 * @returns A COPY of the validated list: callers post the copy, so a later
 * mutation of the caller's array cannot change what is transferred.
 * @throws {RangeError} When `list` is not an array, holds an entry that is not
 * an `ArrayBuffer` (a `SharedArrayBuffer` included — it is shared, never
 * moved), lists the same buffer twice, or lists an already-detached buffer. A
 * zero-length buffer that is NOT detached is a valid transfer and is accepted.
 * @example
 * ```typescript
 * import { assertTransferList } from '@setu-ts/common';
 *
 * // Throws RangeError: transfer[1] must be an ArrayBuffer; received a string
 * assertTransferList([new ArrayBuffer(4), 'nope'], 'transfer');
 * ```
 * @since 0.14.0
 */
export function assertTransferList(list: unknown, label: string): readonly ArrayBuffer[] {
  if (!Array.isArray(list)) {
    throw new RangeError(
      `${label} must be an array of ArrayBuffer; received ${describeValueKind(list)}`,
    );
  }
  const seen = new Set<ArrayBuffer>();
  const validated: ArrayBuffer[] = [];
  for (let index = 0; index < list.length; index++) {
    const buffer: unknown = list[index];
    if (!(buffer instanceof ArrayBuffer)) {
      throw new RangeError(
        `${label}[${index}] must be an ArrayBuffer; received ${describeValueKind(buffer)}`,
      );
    }
    if (seen.has(buffer)) {
      throw new RangeError(
        `${label}[${index}] duplicates an earlier entry; a buffer may be listed only once`,
      );
    }
    seen.add(buffer);
    // The `detached` getter (typed by the es2024 lib; Node, Deno and Bun all
    // implement it) is the only proof of detachment: on a runtime that lacks
    // it the read is `undefined`, which means "not proven detached" and the
    // buffer is accepted. A detached buffer always reports
    // `byteLength === 0`, so the property alone carries the whole check.
    // A forged (`Object.setPrototypeOf`) or proxied buffer passes
    // `instanceof`. The prototype's own getter is called directly, so an own
    // `detached` property or a proxy trap cannot answer for it: the getter
    // throws `TypeError` on anything without the internal slot, which is
    // still "not an ArrayBuffer" and gets the documented `RangeError`.
    let detached: unknown;
    try {
      detached =
        DETACHED_GETTER === undefined ? undefined : Reflect.apply(DETACHED_GETTER, buffer, []);
    } catch {
      throw new RangeError(`${label}[${index}] must be an ArrayBuffer`);
    }
    if (detached === true) {
      throw new RangeError(`${label}[${index}] is already detached`);
    }
    validated.push(buffer);
  }
  return validated;
}

/**
 * A snapshot of one task-module pool's state, returned by
 * {@linkcode IWorkerPool.stats}.
 *
 * @since 0.1.0
 */
export interface TaskPoolStats {
  /** The task-module specifier this pool executes. */
  readonly taskModule: string;
  /** Workers currently alive in the pool. */
  readonly workers: number;
  /** Workers currently executing a task. */
  readonly busy: number;
  /** Tasks waiting in the pool's queue. */
  readonly queued: number;
  /** Tasks completed successfully since the pool was created. */
  readonly completed: number;
  /** Tasks failed (error, crash, or timeout) since the pool was created. */
  readonly failed: number;
}

/**
 * A pool of worker threads executing task modules off the event loop.
 *
 * A task module is an ES module owned by the application that registers its
 * handler via `defineWorkerTask` (from `@setu-ts/runtime/worker`).
 * Tasks are addressed by module specifier — never by closure, because
 * functions cannot cross a thread boundary. Inputs and outputs travel by
 * structured clone.
 *
 * @example
 * ```typescript
 * const pool = ctx.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
 * const thumb = await pool.run<Uint8Array, Uint8Array>(
 *   new URL('./tasks/resize-image.ts', import.meta.url).href,
 *   imageBytes,
 * );
 * ```
 * @since 0.1.0
 */
export interface IWorkerPool {
  /**
   * Runs a task on a pool worker for the given task module, creating the
   * pool lazily on first use.
   *
   * @param taskModule - Module specifier of a task module that calls
   * `defineWorkerTask`
   * @param input - Structured-clonable task input
   * @param options - Per-call options
   * @returns The task's structured-clonable output
   * @throws `WorkerPoolUnavailableError` when the runtime has no worker
   * support (e.g. Cloudflare Workers)
   * @throws `WorkerTaskError` when the task handler throws or the worker
   * crashes
   * @throws `WorkerTaskTimeoutError` when the task exceeds its timeout
   * (uncaught in a request: `504`)
   * @throws `WorkerQueueFullError` when no worker can take the task and the
   * pool's pending queue is at its bound (uncaught in a request: `503`)
   */
  run<TInput, TOutput>(
    taskModule: string,
    input: TInput,
    options?: WorkerRunOptions,
  ): Promise<TOutput>;
  /**
   * Returns a snapshot of every pool created so far.
   *
   * @returns One {@linkcode TaskPoolStats} per task module
   */
  stats(): readonly TaskPoolStats[];
  /**
   * Terminates every worker in every pool and rejects pending tasks. Called
   * by the plugin's `onClose` hook; safe to call more than once.
   */
  shutdown(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Host ↔ worker message protocol
// ---------------------------------------------------------------------------

/**
 * Serialized shape of an error crossing the thread boundary in a
 * {@linkcode WorkerTaskReply}.
 *
 * @since 0.1.0
 */
export interface WorkerErrorShape {
  /** The remote error's `name`. */
  readonly name: string;
  /** The remote error's `message`. */
  readonly message: string;
  /** The remote error's `stack`, when available. */
  readonly stack?: string;
  /**
   * The remote error's `code`, when it is text or a number.
   * @since 0.15.0
   */
  readonly code?: string | number;
  /**
   * The remote error's `cause`, when that is an `Error`; a longer chain is cut.
   * @since 0.15.0
   */
  readonly cause?: WorkerErrorShape;
}

/**
 * Posted once by the worker side (`defineWorkerTask`) after its message
 * handler is wired; the pool dispatches tasks only to ready workers.
 *
 * The `__hewp` marker (Setu-TS Worker Protocol) distinguishes
 * protocol envelopes from unrelated messages, which both sides ignore.
 *
 * @since 0.1.0
 */
export interface WorkerReadySignal {
  /** Protocol marker. */
  readonly __hewp: 1;
  /** Discriminant. */
  readonly kind: 'ready';
}

/**
 * A task dispatch posted by the pool to a worker.
 *
 * @since 0.1.0
 */
export interface WorkerTaskRequest {
  /** Protocol marker. */
  readonly __hewp: 1;
  /** Discriminant. */
  readonly kind: 'task';
  /** Correlation id, unique per pool. */
  readonly id: number;
  /** Structured-clonable task input. */
  readonly input: unknown;
}

/**
 * A task outcome posted by the worker back to the pool.
 *
 * @since 0.1.0
 */
export interface WorkerTaskReply {
  /** Protocol marker. */
  readonly __hewp: 1;
  /** Discriminant. */
  readonly kind: 'reply';
  /** Correlation id echoed from the request. */
  readonly id: number;
  /** Whether the task handler returned normally. */
  readonly ok: boolean;
  /** The handler's return value when `ok` is `true`. */
  readonly result?: unknown;
  /** The serialized error when `ok` is `false`. */
  readonly error?: WorkerErrorShape;
}

function isEnvelope(message: unknown): message is { __hewp: 1; kind: string } {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { __hewp?: unknown }).__hewp === 1 &&
    typeof (message as { kind?: unknown }).kind === 'string'
  );
}

/**
 * Narrows an incoming message to a {@linkcode WorkerReadySignal}.
 *
 * @param message - Any message received from a worker
 * @returns Whether the message is a ready signal
 * @since 0.1.0
 */
export function isWorkerReadySignal(message: unknown): message is WorkerReadySignal {
  return isEnvelope(message) && message.kind === 'ready';
}

/**
 * Narrows an incoming message to a {@linkcode WorkerTaskRequest}.
 *
 * @param message - Any message received inside a worker
 * @returns Whether the message is a task request
 * @since 0.1.0
 */
export function isWorkerTaskRequest(message: unknown): message is WorkerTaskRequest {
  return (
    isEnvelope(message) &&
    message.kind === 'task' &&
    typeof (message as { id?: unknown }).id === 'number'
  );
}

/**
 * Narrows an incoming message to a {@linkcode WorkerTaskReply}.
 *
 * @param message - Any message received from a worker
 * @returns Whether the message is a task reply
 * @since 0.1.0
 */
export function isWorkerTaskReply(message: unknown): message is WorkerTaskReply {
  return (
    isEnvelope(message) &&
    message.kind === 'reply' &&
    typeof (message as { id?: unknown }).id === 'number' &&
    typeof (message as { ok?: unknown }).ok === 'boolean'
  );
}
