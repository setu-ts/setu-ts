/**
 * Real-worker e2e fixture: sums the bytes of a transferred input buffer and
 * returns a transferred output buffer via `transferable()` — the output half
 * of D10 (M149). Imports the worker helper through the package's own source,
 * exactly as `echo-task.ts` does, so the Deno lane exercises the same
 * `define-worker-task.ts` re-export applications use.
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
  // The wrapper's buffers move back to the host with the reply; the host
  // receives the plain `{ sum, output }` above, never the wrapper.
  return transferable({ sum, output: output.buffer }, [output.buffer]);
});
