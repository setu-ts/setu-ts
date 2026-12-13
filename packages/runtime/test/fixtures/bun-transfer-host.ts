/**
 * Bun child-process proof for D10 (M149): runs the runtime's WEB worker host
 * over a real Bun worker, moves a 1 MiB input buffer with
 * `handle.postMessage(request, transfer)`, and receives a `transferable()`
 * result back. Bun's transfer support was unverified when the milestone was
 * planned; this fixture (bundled by esbuild with `@setu-ts/*` from source and
 * run under `bun` by `test/unit/worker-transfer.test.ts`) is the proof.
 *
 * Prints exactly one JSON line. Exit is natural (0) on success; a failure
 * throws after printing, so the process exits non-zero.
 *
 * @module
 */
import type { WorkerTaskReply } from '@setu-ts/common';
import { isWorkerReadySignal, isWorkerTaskReply } from '@setu-ts/common';

import { createWebWorkerHost } from '../../src/adapters/shared/web-worker-host.ts';

const SIZE = 1024 * 1024;
const FILL = 5;
const EXPECTED_SUM = FILL * SIZE;

/** Narrows an unknown reply result to the task's declared output. */
function asResult(value: unknown): { sum: number; output: ArrayBuffer } | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const candidate = value as { sum?: unknown; output?: unknown };
  if (typeof candidate.sum !== 'number' || !(candidate.output instanceof ArrayBuffer)) {
    return null;
  }
  return { sum: candidate.sum, output: candidate.output };
}

const host = createWebWorkerHost();
const handle = host.spawn(new URL('./bun-transfer-task.mjs', import.meta.url).href);
const input = new Uint8Array(SIZE).fill(FILL).buffer;
// Captured synchronously after the post: detachment is part of the post, not
// of the reply that follows it.
let inputDetachedAtPost = false;

let record: Record<string, unknown>;
try {
  const reply = await new Promise<WorkerTaskReply>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for the worker')), 15_000);
    handle.onError((error) => {
      clearTimeout(timer);
      reject(error);
    });
    handle.onMessage((message) => {
      if (isWorkerReadySignal(message)) {
        // The transfer moves `input` to the worker as part of this post.
        handle.postMessage(
          { __hewp: 1, kind: 'task', id: 1, input: { bytes: input, fill: FILL } },
          [input],
        );
        inputDetachedAtPost = input.byteLength === 0 && input.detached === true;
        return;
      }
      if (isWorkerTaskReply(message)) {
        clearTimeout(timer);
        resolve(message);
      }
    });
  });

  if (!reply.ok) {
    throw new Error(`reply was not ok: ${JSON.stringify(reply.error ?? null)}`);
  }
  const result = asResult(reply.result);
  if (result === null) {
    throw new Error(`unexpected result shape: ${JSON.stringify(reply.result)}`);
  }
  const output = new Uint8Array(result.output);
  const outputIntact =
    result.sum === EXPECTED_SUM && output.length === SIZE && output.every((byte) => byte === FILL);
  await handle.terminate();
  record = {
    ok: inputDetachedAtPost && outputIntact,
    inputDetachedAtPost,
    outputIntact,
    sum: result.sum,
    outputLength: output.length,
  };
} catch (error) {
  await handle.terminate().catch(() => undefined);
  record = { ok: false, reason: error instanceof Error ? error.message : String(error) };
}

process.stdout.write(`${JSON.stringify(record)}\n`);
if (record['ok'] !== true) {
  throw new Error(`transfer proof failed: ${JSON.stringify(record)}`);
}
