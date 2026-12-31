import { getHeapStatistics } from 'node:v8';
import { parentPort } from 'node:worker_threads';

parentPort.postMessage(Math.round(getHeapStatistics().heap_size_limit / 1024 / 1024));
