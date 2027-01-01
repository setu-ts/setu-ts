/**
 * What Node does with a worker's memory limit, in a process of its own: the
 * test runner may itself have been started with a heap size flag.
 */
import { execFile } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../fixtures/print-worker-heap.mjs', import.meta.url));

async function workerHeap(args: string[], nodeOptions: string) {
  const { stdout } = await promisify(execFile)(process.execPath, [...args, script], {
    env: { ...process.env, NODE_OPTIONS: nodeOptions },
  });
  return JSON.parse(stdout) as { limitsMemory: boolean; heapMb: number };
}

describe('the memory limit of a real worker', () => {
  it('is applied and reported', async () => {
    const { limitsMemory, heapMb } = await workerHeap([], '');
    expect(limitsMemory).toBe(true);
    expect(heapMb).toBeLessThan(1000);
  });

  it.each([
    [['--max-old-space-size=2048'], ''],
    [['-max_heap_size=2048'], ''],
    [[], '--max-old-space-size=2048'],
  ])('is not applied, and reported so, with %j and NODE_OPTIONS "%s"', async (args, options) => {
    const { limitsMemory, heapMb } = await workerHeap(args, options);
    expect(limitsMemory).toBe(false);
    expect(heapMb).toBeGreaterThan(1000);
  });
});
