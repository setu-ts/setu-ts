/**
 * Two declared processors under one job name stop the start with a
 * `DuplicateProcessorError`, and the close hook the plugin registered before
 * anything opened disconnects the store: reads refuse afterwards.
 */
import { DuplicateProcessorError } from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { describe, expect, it } from 'vitest';
import { QueuePlugin } from '../../src/index.ts';

describe('two declared processors under one job name', () => {
  it('stop the start with a DuplicateProcessorError, and the store is disconnected', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({
          adapter: 'memory',
          pollIntervalMs: 100,
          processors: [
            { name: 'work', processor: () => 'first' },
            { name: 'work', processor: () => 'second' },
          ],
        }),
      ],
    });
    await expect(app.start()).rejects.toThrow(DuplicateProcessorError);

    // The close hook ran on the failed start, so the store is disconnected:
    // the service is still reachable and refuses to read records.
    const queue = app.services.get<IQueue>('queue');
    await expect(queue.getJob('work', 'any')).rejects.toThrow(/the queue has stopped/);
  });
});
