import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { createUploadMiddleware } from '../../src/index.ts';

containsLoggerFailure(
  'a malformed multipart body preserves the refusal',
  async (logger) => {
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    app.middleware.add(
      (ctx, next) => {
        ctx.request.formData = () => Promise.reject(new Error('multipart parse failed'));
        return next();
      },
      { priority: 0 },
    );
    app.middleware.add(createUploadMiddleware());
    app.router.post('/line', (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      const response = await app.fetch(
        new Request('http://example.test/line', {
          method: 'POST',
          headers: { 'content-type': 'multipart/form-data; boundary=example' },
          body: 'invalid multipart',
        }),
      );
      return [response.status, await response.text()];
    } finally {
      await app.stop();
    }
  },
  'Failed to parse multipart body',
);
