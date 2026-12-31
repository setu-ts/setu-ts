/**
 * Internal worker-side channel plumbing for `defineWorkerTask`. NOT exported
 * from any barrel or subpath — unit tests import it via relative path.
 *
 * Channel detection is web-first and this ordering is load-bearing: Deno
 * implements `node:worker_threads` on top of web workers, so inside a Deno
 * web worker BOTH channels can appear — the pool listens on the web channel,
 * so the web channel must win. Node workers have no global `postMessage` and
 * fall through to `parentPort`.
 *
 * @module
 */

import type { WorkerErrorShape, WorkerReadySignal, WorkerTaskReply } from '@setu-ts/common';
import { isWorkerTaskRequest } from '@setu-ts/common';
import { parentPort } from 'node:worker_threads';
import { unwrapTransferable } from './transferable.ts';

/**
 * The message channel a task module talks over, normalized across web worker
 * globals and `node:worker_threads` `parentPort`.
 */
export interface TaskPort {
  /**
   * Posts a structured-clonable message to the host. `transfer` moves the
   * listed buffers to the host instead of copying them (the parameter is
   * since 0.14.0); when it is absent the post is the one-argument call, on
   * both channels — a runtime that treats a present second argument
   * differently would otherwise change behaviour for every existing caller.
   */
  postMessage(message: unknown, transfer?: readonly ArrayBuffer[]): void;
  /** Registers the listener for messages from the host. */
  onMessage(listener: (message: unknown) => void): void;
}

/** Shape of the globals probed for the web-worker channel. */
export interface WebScopeCandidate {
  postMessage?: unknown;
  onmessage?: unknown;
}

/** Shape of `parentPort` as this module uses it. */
export interface NodePortLike {
  /**
   * `transferList` moves the listed buffers to the host instead of copying
   * them (the parameter is since 0.14.0).
   */
  postMessage(value: unknown, transferList?: readonly ArrayBuffer[]): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
}

/**
 * `parentPort` as {@link NodePortLike}. Under Node's types it already is one;
 * under Deno's, `MessagePort.postMessage` carries the DOM overloads
 * (`transfer: Transferable[]` required in one, an options bag in the other),
 * which no single `transferList?` parameter matches, so JSR's publish-time
 * type check refuses the plain assignment. The call shape at run time is
 * Node's in both cases.
 */
const NODE_PARENT_PORT = parentPort as NodePortLike | null;

/**
 * Resolves the channel to the host: the web dedicated-worker global scope
 * when it exposes `postMessage` (Deno/Bun), otherwise `parentPort` (Node).
 *
 * @param scope - Candidate global scope (defaults to `globalThis`)
 * @param nodePort - Candidate node port (defaults to the real `parentPort`)
 * @returns The normalized port
 * @throws {Error} When neither channel exists (not inside a worker)
 */
export function resolveTaskPort(
  scope: WebScopeCandidate = globalThis as WebScopeCandidate,
  nodePort: NodePortLike | null = NODE_PARENT_PORT,
): TaskPort {
  if (typeof scope.postMessage === 'function') {
    const web = scope as {
      postMessage(message: unknown, options?: { readonly transfer?: readonly ArrayBuffer[] }): void;
      onmessage: ((event: { data: unknown }) => void) | null;
    };
    return {
      postMessage: (message: unknown, transfer?: readonly ArrayBuffer[]): void => {
        // The web `Worker` option form; Deno and Bun both accept it (the
        // Deno-lane round-trip and the Bun child-process proof run it). With
        // no transfer list the post stays the one-argument call.
        if (transfer === undefined) {
          web.postMessage(message);
        } else {
          web.postMessage(message, { transfer });
        }
      },
      onMessage: (listener: (message: unknown) => void) => {
        web.onmessage = (event) => listener(event.data);
      },
    };
  }
  if (nodePort !== null) {
    return {
      postMessage: (message: unknown, transfer?: readonly ArrayBuffer[]): void => {
        if (transfer === undefined) {
          nodePort.postMessage(message);
        } else {
          nodePort.postMessage(message, transfer);
        }
      },
      onMessage: (listener: (message: unknown) => void) => {
        nodePort.on('message', listener);
      },
    };
  }
  throw new Error(
    'defineWorkerTask() must be called inside a worker (no worker message channel found)',
  );
}

/** How many errors of a `cause` chain are sent, the thrown one included. */
const MAX_ERROR_CHAIN = 5;

/** Reads a part of an error, or nothing when its getter throws. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** Serializes a thrown value to the protocol's error shape. */
function toErrorShape(err: unknown, remaining = MAX_ERROR_CHAIN): WorkerErrorShape {
  if (err instanceof Error) {
    const code = attempt(() => (err as { readonly code?: unknown }).code);
    // The bound also ends a chain that comes back to itself.
    const cause =
      remaining > 1
        ? attempt(() => {
            const inner = err.cause;
            return inner instanceof Error ? toErrorShape(inner, remaining - 1) : undefined;
          })
        : undefined;
    const stack = attempt(() => err.stack);
    return {
      name: attempt(() => err.name) ?? 'Error',
      message: attempt(() => err.message) ?? '',
      ...(stack !== undefined ? { stack } : {}),
      ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
      ...(cause !== undefined ? { cause } : {}),
    };
  }
  return { name: 'Error', message: attempt(() => String(err)) ?? 'A value without text' };
}

/**
 * Wires a task handler onto a port: replies to task requests, ignores
 * non-protocol messages, and posts the ready signal.
 *
 * A handler that returns a `transferable()` wrapper (from
 * `@setu-ts/runtime/worker`) gets its reply posted with the wrapper's
 * buffers as the transfer list, and the host receives the unwrapped result;
 * every other value is posted as before, one argument. A `transferable()`
 * refusal (an invalid buffer list) throws inside the handler and is reported
 * as the task's error like any other handler throw.
 *
 * A reply that CANNOT be posted — a result that cannot be cloned, or a listed
 * buffer the task detached after `transferable()` — is also reported as the
 * task's error (M149 I8): the post's throw is caught and an `ok: false` reply
 * carrying the post error's name and message is posted for the same id, with
 * no transfer list. Left uncaught, the throw escaped this async handler, the
 * caller got a generic crash, and the worker was replaced. If the error reply
 * itself cannot be posted, that second throw escapes as before.
 *
 * @param fn - The task handler
 * @param port - The channel to the host
 */
export function wireWorkerTask<TInput, TOutput>(
  fn: (input: TInput) => TOutput | Promise<TOutput>,
  port: TaskPort,
): void {
  port.onMessage((message: unknown) => {
    if (!isWorkerTaskRequest(message)) {
      return;
    }
    void (async () => {
      let reply: WorkerTaskReply;
      let transfer: readonly ArrayBuffer[] | undefined;
      try {
        // The pool posts what the caller passed to run<TInput, …>; the cast
        // re-attaches the type erased by structured clone.
        const result = await fn(message.input as TInput);
        const outcome = unwrapTransferable(result);
        // Both outcome kinds post the same envelope; only a wrapper adds the
        // transfer list. `unwrapTransferable` is internal and has exactly two
        // producers, so the condition is the whole dispatch.
        transfer = outcome.kind === 'transferable' ? outcome.buffers : undefined;
        reply = { __hewp: 1, kind: 'reply', id: message.id, ok: true, result: outcome.value };
      } catch (err) {
        reply = { __hewp: 1, kind: 'reply', id: message.id, ok: false, error: toErrorShape(err) };
      }
      try {
        port.postMessage(reply, transfer);
      } catch (postError) {
        // Deno may detach buffers during a post that throws a clone error.
        // The error reply carries only the serialized error and no transfer list.
        port.postMessage({
          __hewp: 1,
          kind: 'reply',
          id: message.id,
          ok: false,
          error: toErrorShape(postError),
        });
      }
    })();
  });
  const ready: WorkerReadySignal = { __hewp: 1, kind: 'ready' };
  port.postMessage(ready);
}
