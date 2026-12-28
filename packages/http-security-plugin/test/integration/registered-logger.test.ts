import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { corsMiddleware } from '../../src/index.ts';

containsLoggerFailure(
  'an invalid origin callback answer preserves the response',
  async (logger) => {
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    app.middleware.add(corsMiddleware({ origin: () => 42 as unknown as string }));
    app.router.get('/line', (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/line',
        headers: { origin: 'https://example.test' },
      });
      return [
        response.statusCode,
        response.body,
        response.headers.get('access-control-allow-origin'),
      ];
    } finally {
      await app.stop();
    }
  },
  'cors.origin',
);
