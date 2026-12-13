/**
 * Transferable result wrapper for worker task modules — the output half of
 * D10 (M149). A task returns {@linkcode transferable} instead of a bare
 * value to move buffers back to the host instead of copying them; the task
 * port detects the wrapper by its module-private symbol brand, posts the
 * unwrapped result, and lists the buffers as the post's transfer list.
 *
 * The brand is a module-private `unique symbol`, never exported and never a
 * string field: a task cannot forge a wrapper by returning an object with
 * matching field names, and a lookalike is posted as ordinary structured-clone
 * data. Validation happens here, at wrap time, so a bad list is the task's
 * own error (thrown where the task built it) rather than a post failure.
 *
 * @module
 */

import { assertTransferList } from '@setu-ts/common';

/**
 * The wrapper brand. Module-private on purpose: the only way to obtain a
 * branded value is to call {@linkcode transferable}, and a same-description
 * `Symbol()` is a different symbol, so no task can forge detection.
 */
const transferableBrand: unique symbol = Symbol('@setu-ts/runtime/worker.transferable');

/**
 * The wrapper {@linkcode transferable} returns from a task handler. The
 * framework unwraps it before posting: the host receives `value` with
 * `buffers` moved into the reply, never the wrapper itself.
 *
 * @since 0.14.0
 */
export interface TransferableResult<TOutput = unknown> {
  /** The task's result; travels by structured clone. */
  readonly value: TOutput;
  /** The buffers moved with the result; validated once, at wrap time. */
  readonly buffers: readonly ArrayBuffer[];
}

/**
 * The outcome of inspecting a task handler's return value: an ordinary value
 * to post as-is, or a {@linkcode transferable} wrapper whose buffers join the
 * post's transfer list.
 *
 * Internal to `@setu-ts/runtime` (the `worker` subpath re-exports neither
 * this type nor {@linkcode unwrapTransferable}); the subpath's entry point is
 * `define-worker-task.ts`.
 *
 * @since 0.14.0
 */
export type UnwrappedResult =
  | { readonly kind: 'plain'; readonly value: unknown }
  | {
      readonly kind: 'transferable';
      readonly value: unknown;
      readonly buffers: readonly ArrayBuffer[];
    };

/**
 * Wraps a task's return value so its buffers move to the host instead of
 * being copied. Call it from a `defineWorkerTask` handler in place of
 * returning the bare value.
 *
 * The buffer list is validated here by the one shared transfer-list rule,
 * {@linkcode assertTransferList} in `@setu-ts/common` (M149 I8) — the same
 * rule the pool applies to `WorkerRunOptions.transfer`: an array of
 * `ArrayBuffer`s only, each buffer listed once, none already detached. A
 * violation throws before the handler returns, so the task port reports it as
 * the task's error.
 *
 * The buffers stay attached until the worker posts the reply. Deno can
 * detach them even when that post throws a clone error.
 *
 * @example
 * ```typescript
 * // tasks/thumbnail.ts — runs on a worker thread
 * import { defineWorkerTask, transferable } from '@setu-ts/runtime/worker';
 * import type { TransferableResult } from '@setu-ts/runtime/worker';
 *
 * defineWorkerTask<Uint8Array, TransferableResult<{ width: number }>>(
 *   async (imageBytes) => {
 *     const thumb = await makeThumbnail(imageBytes);
 *     return transferable({ width: thumb.width }, [thumb.buffer]);
 *   },
 * );
 * ```
 *
 * @param result - The task's result; travels by structured clone
 * @param buffers - Buffers to move with the result; the list is copied, so
 * later mutation of the caller's array cannot change what is posted
 * @returns The wrapper the handler returns; the host receives `result`
 * @throws {RangeError} When `buffers` is not an array, holds an entry that
 * is not an `ArrayBuffer`, lists the same buffer twice, or lists an
 * already-detached buffer
 * @since 0.14.0
 */
export function transferable<TOutput>(
  result: TOutput,
  buffers: readonly ArrayBuffer[],
): TransferableResult<TOutput> {
  const wrapper: TransferableResult<TOutput> & Record<typeof transferableBrand, true> = {
    [transferableBrand]: true,
    value: result,
    // The shared rule validates AND copies: the list the reply posts is the
    // copy, so a later mutation of the task's own array cannot change what
    // goes out with the result.
    buffers: assertTransferList(buffers, 'transferable() buffers'),
  };
  return wrapper;
}

/** A handler's return value read as a potential wrapper (one cast, read only after the brand check). */
interface MaybeWrapper {
  readonly [transferableBrand]?: true;
  readonly value: unknown;
  readonly buffers: readonly ArrayBuffer[];
}

/**
 * Splits a task handler's return value into what to post and which buffers
 * to move. Detection is the module-private brand alone: a plain object with
 * matching field names is ordinary data.
 *
 * Internal seam for `task-port.ts`; not re-exported from any barrel or
 * subpath.
 *
 * @param value - The handler's return value
 * @returns The `plain` outcome for any value that is not a wrapper, or the
 * `transferable` outcome with the wrapper's buffers
 * @since 0.14.0
 */
export function unwrapTransferable(value: unknown): UnwrappedResult {
  if (typeof value === 'object' && value !== null) {
    const wrapped = value as MaybeWrapper;
    if (wrapped[transferableBrand] === true) {
      return { kind: 'transferable', value: wrapped.value, buffers: wrapped.buffers };
    }
  }
  return { kind: 'plain', value };
}
