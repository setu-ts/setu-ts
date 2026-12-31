/**
 * Runs a task that needs more than `maxMemoryMb`, then another one, and prints what
 * both gave with the most memory the process held.
 */
import { createRuntimeServices } from '@setu-ts/runtime';
import { WorkerPoolService, WorkerTaskError } from '../../src/index.ts';

const url = (name: string): string => new URL(name, import.meta.url).href;
const service = new WorkerPoolService({ maxWorkers: 1, maxMemoryMb: 32 }, createRuntimeServices());
let peak = 0;
const timer = setInterval(() => {
  peak = Math.max(peak, process.memoryUsage().rss);
}, 5);
const error: unknown = await service
  .run(url('failure-task.ts'), 'memory')
  .catch((caught: unknown) => caught);
clearInterval(timer);
await service.run(url('echo-task.ts'), { n: 1 });
await service.shutdown();
process.stdout.write(
  JSON.stringify({
    remoteCode: error instanceof WorkerTaskError ? error.remoteCode : String(error),
    next: 'answered',
    peakMb: Math.round(peak / 1e6),
  }),
);
