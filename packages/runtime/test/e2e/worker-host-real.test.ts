/**
 * E2E: spawns a REAL Deno web worker through the runtime's worker host and
 * round-trips the shared protocol against the echo-task fixture (which wires
 * itself with `defineWorkerTask`).
 */
import { describe, expect, it } from 'vitest';

import type { WorkerTaskReply } from '@setu-ts/common';
import { isWorkerReadySignal, isWorkerTaskReply } from '@setu-ts/common';
import { createWebWorkerHost } from '../../src/adapters/shared/web-worker-host.ts';

const echoTaskUrl = new URL('../fixtures/echo-task.ts', import.meta.url).href;
const transferTaskUrl = new URL('../fixtures/transfer-task.ts', import.meta.url).href;

/** Narrows a reply result to the transfer fixture's declared output. */
function asTransferResult(value: unknown): { sum: number; output: ArrayBuffer } | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const candidate = value as { sum?: unknown; output?: unknown };
  if (typeof candidate.sum !== 'number' || !(candidate.output instanceof ArrayBuffer)) {
    return null;
  }
  return { sum: candidate.sum, output: candidate.output };
}

describe('web worker host — real worker round-trip', () => {
  it('should spawn the fixture, receive ready, and correlate a task reply', async () => {
    const host = createWebWorkerHost();
    const handle = host.spawn(echoTaskUrl);
    try {
      const reply = await new Promise<WorkerTaskReply>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('timed out waiting for worker reply')),
          10_000,
        );
        handle.onError((error) => {
          clearTimeout(timer);
          reject(error);
        });
        handle.onMessage((message) => {
          if (isWorkerReadySignal(message)) {
            handle.postMessage({ __hewp: 1, kind: 'task', id: 99, input: { n: 21 } });
            return;
          }
          if (isWorkerTaskReply(message)) {
            clearTimeout(timer);
            resolve(message);
          }
        });
      });

      expect(reply.id).toBe(99);
      expect(reply.ok).toBe(true);
      expect(reply.result).toEqual({ doubled: 42, from: 'worker' });
    } finally {
      await handle.terminate();
    }
  });

  it('should move an input buffer to a real Deno worker and receive a transferred result back', async () => {
    // D10 on the web host: the transfer rides `worker.postMessage(message,
    // { transfer })` (the option form Deno accepts — measured), and the
    // worker's `transferable()` reply rides the same form back through the
    // worker-side web channel.
    const host = createWebWorkerHost();
    const handle = host.spawn(transferTaskUrl);
    const SIZE = 256 * 1024;
    const FILL = 3;
    const input = new Uint8Array(SIZE).fill(FILL).buffer;
    let inputDetachedAtPost = false;
    try {
      const reply = await new Promise<WorkerTaskReply>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('timed out waiting for worker reply')),
          10_000,
        );
        handle.onError((error) => {
          clearTimeout(timer);
          reject(error);
        });
        handle.onMessage((message) => {
          if (isWorkerReadySignal(message)) {
            handle.postMessage(
              { __hewp: 1, kind: 'task', id: 7, input: { bytes: input, fill: FILL } },
              [input],
            );
            // Detachment is part of the post, not of the reply that follows.
            inputDetachedAtPost = input.byteLength === 0 && input.detached === true;
            return;
          }
          if (isWorkerTaskReply(message)) {
            clearTimeout(timer);
            resolve(message);
          }
        });
      });

      expect(inputDetachedAtPost).toBe(true);
      expect(reply.id).toBe(7);
      expect(reply.ok).toBe(true);
      const result = asTransferResult(reply.result);
      expect(result).not.toBeNull();
      expect(result?.sum).toBe(FILL * SIZE);
      const output = new Uint8Array(result?.output ?? new ArrayBuffer(0));
      expect(output).toHaveLength(SIZE);
      expect(output.every((byte) => byte === FILL)).toBe(true);
    } finally {
      await handle.terminate();
    }
  });
});
