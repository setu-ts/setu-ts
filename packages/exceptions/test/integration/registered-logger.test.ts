import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { errorHandler } from '../../src/index.ts';

containsLoggerFailure(
  'an error response is preserved',
  async (logger) => {
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    app.middleware.add(errorHandler(), { priority: 0 });
    app.router.get('/line', () => {
      throw new Error('route failed');
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.json<{ title: string }>().title];
    } finally {
      await app.stop();
    }
  },
  'route failed',
);
