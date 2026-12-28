import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { cacheMiddleware, CachePlugin } from '../../src/index.ts';

containsLoggerFailure(
  'an invalid cache callback answer preserves the response',
  async (logger) => {
    const app = createApplication({
      plugins: [RuntimePlugin(), registeredLogger(logger), CachePlugin()],
    });
    app.middleware.add(cacheMiddleware({ bypass: () => 42 as unknown as boolean }));
    app.router.get('/line', (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'bypass',
);
