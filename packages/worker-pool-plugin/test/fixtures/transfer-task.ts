/**
 * E2E fixture task for D10 (M149): sums the bytes of a transferred input
 * buffer and returns a transferred output buffer via `transferable()`.
 * Imports the worker helper via the runtime package's `./worker` subpath,
 * exactly as an application would (the same resolution the test-time module
 * hook gives the other fixtures).
 */
import { defineWorkerTask, transferable } from '@setu-ts/runtime/worker';
import type { TransferableResult } from '@setu-ts/runtime/worker';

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
  // The wrapper's buffers move back to the caller with the reply; the caller
  // receives the plain `{ sum, output }`, never the wrapper.
  return transferable({ sum, output: output.buffer }, [output.buffer]);
});
