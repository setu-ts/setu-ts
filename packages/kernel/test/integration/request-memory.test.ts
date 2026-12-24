/**
 * Finished requests must be freed by V8's quick (young-generation) garbage
 * collections. An accessor created per request that closes over the request
 * keeps it alive past them, and every request then pays for the copying.
 *
 * A `WeakRef` cannot show this: quick collections never clear one. The heap
 * profiler can: it drops an allocation from its samples once a quick
 * collection frees it, and is told here to keep the ones a full collection
 * frees, so what remains is what the quick collections left behind.
 *
 * @module
 */
import { Session } from 'node:inspector/promises';
import type { HeapProfiler } from 'node:inspector';
import { describe, expect, it } from 'vitest';
import { createApplication } from '../../src/index.ts';
import { runtimePlugin } from '../fixtures/runtime-plugin.ts';

const WARM_UP = 5_000;
/**
 * Whatever was allocated since the last quick collection is still counted when
 * sampling stops: up to about 17 MB here, however many requests ran. This many
 * requests spread it to under 300 bytes each; at 20,000 it reached 740.
 */
const MEASURED = 60_000;
const CONCURRENT = 64;
/**
 * Measured on Node 24: 20 to 250 bytes a request, and 2,560 to 2,690 when the
 * request handle was an object literal with a getter.
 */
const LIMIT = 1_200;

/** Total bytes sampled at a node of the allocation tree and below it. */
function sampledBytes(node: HeapProfiler.SamplingHeapProfileNode): number {
  return node.children.reduce((total, child) => total + sampledBytes(child), node.selfSize);
}

describe('memory held by finished requests', () => {
  it('is freed by quick garbage collections', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.router.get('/plain', (ctx) => ctx.response.json({ id: 'a', name: 'item', qty: 3 }));
    await app.start();
    const serve = async (requests: number): Promise<void> => {
      for (let sent = 0; sent < requests; sent += CONCURRENT) {
        await Promise.all(
          Array.from({ length: CONCURRENT }, () => app.inject({ method: 'GET', url: '/plain' })),
        );
      }
    };
    const session = new Session();
    session.connect();
    try {
      await serve(WARM_UP);
      await session.post('HeapProfiler.startSampling', {
        samplingInterval: 4_096,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: false,
      });
      await serve(MEASURED);
      const { profile } = await session.post('HeapProfiler.stopSampling');
      const perRequest = sampledBytes(profile.head) / MEASURED;
      expect(perRequest).toBeLessThan(LIMIT);
    } finally {
      session.disconnect();
      await app.stop();
    }
  });
});
