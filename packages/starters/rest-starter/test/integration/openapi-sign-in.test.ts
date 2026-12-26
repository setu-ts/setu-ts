/** Boots the starter with guarded, public, and unmarked routes. @module */
import { expect, it } from 'vitest';
import { publicRoute, requireAuth } from '@setu-ts/auth-plugin';
import { createRestApp } from '../../src/index.ts';

it('documents bearer sign-in on guarded routes only', async () => {
  const app = createRestApp({
    auth: { jwt: { secret: 'x'.repeat(40) } },
    session: { secret: 's'.repeat(40) },
  });
  app.router.get('/guarded', {
    middleware: [requireAuth()],
    handler: (ctx) => ctx.response.json({}),
  });
  app.router.get('/public', {
    middleware: [publicRoute()],
    handler: (ctx) => ctx.response.json({}),
  });
  app.router.get('/unmarked', (ctx) => ctx.response.json({}));

  await app.start();
  try {
    const response = await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' });
    expect(response.statusCode).toBe(200);
    const document = response.json<{
      paths: Record<string, { get: { security?: unknown } }>;
      components: { securitySchemes: Record<string, unknown> };
    }>();
    expect(document.paths['/guarded']!.get.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths['/public']!.get.security).toEqual([]);
    expect(Object.hasOwn(document.paths['/unmarked']!.get, 'security')).toBe(false);
    expect(document.components.securitySchemes['bearerAuth']).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  } finally {
    await app.stop();
  }
});
