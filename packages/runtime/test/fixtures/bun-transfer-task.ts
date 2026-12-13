/**
 * Bun transfer-proof worker module (M149 D10): the same task as
 * `transfer-task.ts`, run under `bun` by the child-process proof in
 * `test/unit/worker-transfer.test.ts`. esbuild bundles this file (with
 * `@setu-ts/*` taken from source) into a `.mjs` the Bun web worker loads.
 */
import { defineWorkerTask, transferable } from '../../src/worker/define-worker-task.ts';
import type { TransferableResult } from '../../src/worker/define-worker-task.ts';

defineWorkerTask<
  { bytes: ArrayBuffer; fill: number },
  TransferableResult<{ sum: number; output: ArrayBuffer }>
>((input) => {
  const bytes = new Uint8Array(input.bytes);
  let sum = 0;
  for (const byte of bytes) {
    sum += byte;
  }
  const output = new Uint8Array(bytes.length);
  output.fill(input.fill);
  return transferable({ sum, output: output.buffer }, [output.buffer]);
});
