import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { OpenApiPlugin } from '../../src/index.ts';

containsLoggerFailure(
  'document warnings preserve the generated response',
  async (logger) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        registeredLogger(logger),
        OpenApiPlugin({ swagger: false, documents: { one: { prefixes: ['/one'] } } }),
      ],
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/openapi/one.json' });
      return [response.statusCode, response.json<{ paths: unknown }>().paths];
    } finally {
      await app.stop();
    }
  },
  'one',
);
