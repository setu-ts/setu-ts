/**
 * One job name holds one processor: two entries of `QueuePlugin({ processors })`
 * under one name stop the start, whichever of them is a factory.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { DuplicateProcessorError } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';

describe('QueuePlugin({ processors }) declared order', () => {
  it('refuses the start when a trailing INSTANCE repeats a leading FACTORY name', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({
          adapter: 'memory',
          pollIntervalMs: 5,
          processors: [
            () => ({
              name: 'work',
              processor: (): void => {},
            }),
            {
              name: 'work',
              processor: (): void => {},
            },
          ],
        }),
      ],
    });
    await expect(app.start()).rejects.toThrow(DuplicateProcessorError);
  });

  it('refuses the start when a trailing FACTORY repeats a leading INSTANCE name', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({
          adapter: 'memory',
          pollIntervalMs: 5,
          processors: [
            {
              name: 'work',
              processor: (): void => {},
            },
            () => ({
              name: 'work',
              processor: (): void => {},
            }),
          ],
        }),
      ],
    });
    await expect(app.start()).rejects.toThrow(DuplicateProcessorError);
  });
});
