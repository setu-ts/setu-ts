/** Log methods that reject, and the means to see a rejection nobody handled. */
import process from 'node:process';

/**
 * A log method that is async and rejects, with the lines it was given.
 *
 * A plain function on purpose: a `vi.fn()` subscribes to the promise it
 * returns, which marks the rejection handled and hides the defect.
 */
export function rejectingLog() {
  const lines: string[] = [];
  const write = (message: string): Promise<void> => {
    lines.push(message);
    return Promise.reject(new Error('sink closed'));
  };
  return { lines, write };
}

/** Runs `work` and returns the rejections nothing handled meanwhile. */
export async function unhandledDuring(work: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    await work();
    // Node reports one after the microtasks of the turn it happened in.
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off('unhandledRejection', record);
  }
  return unhandled;
}
