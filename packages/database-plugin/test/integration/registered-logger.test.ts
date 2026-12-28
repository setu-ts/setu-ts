import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { DatabasePlugin } from '../../src/index.ts';

containsLoggerFailure(
  'query logging preserves the stored result',
  async (logger) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        registeredLogger(logger),
        DatabasePlugin({ type: 'memory', options: { logQueries: true } }),
      ],
    });
    app.router.get('/line', async (ctx) => {
      const repository = ctx.services
        .get(CAPABILITIES.DATABASE)
        .getRepository<{ id: string; name: string }>('Item');
      const created = await repository.create({ name: 'value' });
      const stored = await repository.findById(created.id);
      return ctx.response.json({ name: stored?.name });
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      expect(response.json()).toEqual({ name: 'value' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  '[Item] create',
);
import { expect } from 'vitest';
