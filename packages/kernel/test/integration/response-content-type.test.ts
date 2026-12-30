import { describe, expect, it } from 'vitest';
import { errorHandler } from '@setu-ts/exceptions';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createApplication } from '@setu-ts/kernel';

describe('application-set content type through inject()', () => {
  it('keeps an application content type, and an error writes its own', async () => {
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.middleware.add(errorHandler({ logErrors: false }));
    app.router.get('/hal', (ctx) =>
      ctx.response.header('content-type', 'application/hal+json').json({}),
    );
    app.router.get('/csv', (ctx) => ctx.response.header('Content-Type', 'text/csv').text('a'));
    app.router.get('/boom', (ctx) => {
      ctx.response.header('content-type', 'text/csv');
      throw new Error('handler failed');
    });
    await app.start();
    try {
      const hal = await app.inject({ method: 'GET', url: '/hal' });
      expect(hal.headers.get('content-type')).toBe('application/hal+json');
      const csv = await app.inject({ method: 'GET', url: '/csv' });
      expect(csv.headers.get('content-type')).toBe('text/csv');
      const boom = await app.inject({ method: 'GET', url: '/boom' });
      expect(boom.statusCode).toBe(500);
      expect(boom.headers.get('content-type')).toBe('application/json; charset=utf-8');
    } finally {
      await app.stop();
    }
  });
});
