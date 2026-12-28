import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { cacheApiMiddleware } from '../../src/index.ts';
import { FakeCacheApi } from '../fakes.ts';

containsLoggerFailure(
  'a cache lookup failure preserves the response',
  async (logger) => {
    const cache = new FakeCacheApi();
    cache.match = () => Promise.reject(new Error('cache unavailable'));
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    app.router.get('/line', {
      middleware: [cacheApiMiddleware({ cache, ttlSeconds: 60 })],
      handler: (ctx) => ctx.response.text('ok'),
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'edge cache',
);
