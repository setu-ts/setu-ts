/**
 * Node worker host — implements {@linkcode IWorkerHost} over
 * `node:worker_threads`.
 *
 * Uses static `node:` imports (supported by Deno, Node, and Bun) behind an
 * injectable {@linkcode NodeWorkerModules} seam so tests can exercise every
 * wrapper without spawning real threads.
 *
 * @module
 */

import type { IWorkerHandle, IWorkerHost, WorkerSpawnOptions } from '@setu-ts/common';
import { Worker as NodeThreadWorker } from 'node:worker_threads';
import { availableParallelism as osAvailableParallelism } from 'node:os';
import process from 'node:process';

/**
 * Minimal shape of a `node:worker_threads` `Worker` as used by this host.
 */
export interface NodeWorkerLike {
  /**
   * Posts a structured-clonable message to the worker. `transferList` moves
   * the listed buffers to the worker instead of copying them; the sender's
   * copies are detached afterwards (the parameter is since 0.14.0).
   */
  postMessage(value: unknown, transferList?: readonly ArrayBuffer[]): void;
  /**
   * Registers an event listener (`'message'` payloads arrive unwrapped;
   * `'exit'` receives the numeric exit code).
   */
  on(event: 'message' | 'error' | 'exit', listener: (arg: unknown) => void): unknown;
  /** Terminates the worker; resolves with the exit code. */
  terminate(): Promise<number>;
}

/**
 * The Node built-ins this host needs. Inject fakes to test without real
 * threads.
 */
export interface NodeWorkerModules {
  /** The `worker_threads.Worker` constructor. */
  readonly Worker: new (
    specifier: string | URL,
    options?: { readonly resourceLimits: { readonly maxOldGenerationSizeMb: number } },
  ) => NodeWorkerLike;
  /** `os.availableParallelism`. */
  readonly availableParallelism: () => number;
}

/** Default modules backed by the static `node:` imports. */
const defaultNodeWorkerModules: NodeWorkerModules = {
  Worker: NodeThreadWorker as unknown as NodeWorkerModules['Worker'],
  availableParallelism: osAvailableParallelism,
};

/**
 * Whether Node was started with a heap size of its own. Node then gives every
 * worker that size and ignores the worker's limit.
 *
 * @param args - The flags Node was started with
 * @param nodeOptions - The `NODE_OPTIONS` variable
 * @returns `true` when one of them sets the heap size
 */
export function hasHeapSizeFlag(
  args: readonly string[] = process.execArgv,
  nodeOptions: string = process.env.NODE_OPTIONS ?? '',
): boolean {
  // V8 also takes one dash.
  return /(?:^|[\s"])--?max[-_](?:old[-_]space|heap)[-_]size/.test(
    [...args, nodeOptions].join(' '),
  );
}

/**
 * Creates an {@linkcode IWorkerHost} backed by `node:worker_threads`.
 *
 * `file:` specifiers are passed to the `Worker` constructor as `URL`
 * instances (Node rejects `file:` URLs given as strings); other specifiers
 * pass through as paths.
 *
 * @param mods - Injected Node modules (defaults to real `node:` built-ins)
 * @returns A worker host
 * @since 0.1.0
 */
export function createNodeWorkerHost(
  mods: NodeWorkerModules = defaultNodeWorkerModules,
): IWorkerHost {
  return {
    spawn(specifier: string, options?: WorkerSpawnOptions): IWorkerHandle {
      const target = specifier.startsWith('file:') ? new URL(specifier) : specifier;
      const maxMemoryMb = options?.maxMemoryMb;
      const worker =
        maxMemoryMb === undefined
          ? new mods.Worker(target)
          : new mods.Worker(target, { resourceLimits: { maxOldGenerationSizeMb: maxMemoryMb } });
      return {
        postMessage: (message: unknown, transfer?: readonly ArrayBuffer[]): void => {
          // One argument when there is no transfer list: with no transfer the
          // post must stay the exact one-argument call it was before the
          // parameter existed, so a runtime that reads a present-but-empty
          // second argument cannot change behaviour for existing callers.
          if (transfer === undefined) {
            worker.postMessage(message);
          } else {
            worker.postMessage(message, transfer);
          }
        },
        onMessage: (listener: (message: unknown) => void) => {
          worker.on('message', listener);
        },
        onError: (listener: (error: Error) => void) => {
          worker.on('error', (arg: unknown) => {
            listener(arg instanceof Error ? arg : new Error(String(arg)));
          });
        },
        // `node:worker_threads` emits `'exit'` whenever the thread ends,
        // including a clean `process.exit()` inside the worker, which raises no
        // `'error'` and would otherwise be invisible to the host.
        onExit: (listener: (code: number | null) => void) => {
          worker.on('exit', (arg: unknown) => {
            listener(typeof arg === 'number' ? arg : null);
          });
        },
        terminate: () => worker.terminate().then(() => undefined),
      };
    },
    availableParallelism(): number {
      return mods.availableParallelism();
    },
    reportsExit(): boolean {
      return true;
    },
    limitsMemory(): boolean {
      return !hasHeapSizeFlag();
    },
  };
}
