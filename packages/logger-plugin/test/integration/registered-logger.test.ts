import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { createRequestLoggerMiddleware } from '../../src/index.ts';

containsLoggerFailure(
  'a request log preserves the response',
  async (logger) => {
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    app.middleware.add(createRequestLoggerMiddleware());
    app.router.get('/line', (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'request completed',
);
