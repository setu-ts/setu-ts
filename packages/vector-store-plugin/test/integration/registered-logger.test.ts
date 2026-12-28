import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { IVectorStoreAdapter } from '@setu-ts/common';
import { MemoryVectorStore, VectorStorePlugin } from '../../src/index.ts';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';

containsLoggerFailure(
  'adapter connection logging preserves startup',
  async (logger) => {
    const adapter: IVectorStoreAdapter = new MemoryVectorStore();
    adapter.open = (_runtime, registered) => {
      registered?.warn('vector connection line');
      return Promise.resolve();
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        registeredLogger(logger),
        VectorStorePlugin({ adapter, collections: [{ name: 'items', dimensions: 2 }] }),
      ],
    });
    app.router.get('/line', (ctx) => ctx.response.text('ok'));
    try {
      await app.start();
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'vector connection line',
);
