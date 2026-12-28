import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';
import { CAPABILITIES } from '@setu-ts/common';
import { EventsPlugin } from '../../src/index.ts';

containsLoggerFailure(
  'a subscriber failure preserves publication',
  async (logger) => {
    const app = createApplication({
      plugins: [RuntimePlugin(), registeredLogger(logger), EventsPlugin()],
    });
    app.router.get('/line', async (ctx) => {
      const bus = ctx.services.get(CAPABILITIES.EVENTS);
      const unsubscribe = bus.subscribe('example', () => {
        throw new Error('subscriber failed');
      });
      try {
        await bus.publish({ type: 'example', id: 'one', occurredOn: new Date(0), data: {} });
      } finally {
        unsubscribe();
      }
      return ctx.response.text('ok');
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'Event handler failed',
);
