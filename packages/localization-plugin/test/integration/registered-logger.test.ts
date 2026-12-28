import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { replaceTenant } from '@setu-ts/common';
import { localeMiddleware } from '../../src/index.ts';

containsLoggerFailure(
  'an invalid tenant locale preserves the default locale',
  async (logger) => {
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    app.middleware.add(
      (ctx, next) => {
        replaceTenant(ctx.request, { id: 'one' });
        return next();
      },
      { priority: 0 },
    );
    app.middleware.add(
      localeMiddleware({ supportedLocales: ['en'], tenantLocale: () => 42 as unknown as string }),
    );
    app.router.get('/line', (ctx) => ctx.response.text(ctx.request.locale ?? 'missing'));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body, response.headers.get('content-language')];
    } finally {
      await app.stop();
    }
  },
  "'tenantLocale'",
);
