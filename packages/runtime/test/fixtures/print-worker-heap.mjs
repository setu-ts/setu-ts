// Starts one worker with a limit of 64 MB and prints what the host reports and what the worker got.
import process from 'node:process';
import { createNodeWorkerHost } from '../../src/adapters/node/node-worker-host.ts';

const host = createNodeWorkerHost();
const worker = host.spawn(new URL('./heap-limit-worker.mjs', import.meta.url).href, {
  maxMemoryMb: 64,
});
worker.onMessage((heapMb) => {
  process.stdout.write(JSON.stringify({ limitsMemory: host.limitsMemory(), heapMb }));
});
