import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { idempotent, IdempotencyPlugin } from '../../src/index.ts';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';

containsLoggerFailure(
  'middleware configuration logging preserves the refusal',
  async (logger) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        registeredLogger(logger),
        IdempotencyPlugin({ ttlMs: 100_000, leaseMs: 1000 }),
      ],
    });
    app.router.post('/line', {
      middleware: [idempotent({ ttlMs: 100 })],
      handler: (ctx) => ctx.response.text('ok'),
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'POST', url: '/line' });
      return [response.statusCode, response.json<{ title: string }>().title];
    } finally {
      await app.stop();
    }
  },
  'middleware configuration failed',
);
