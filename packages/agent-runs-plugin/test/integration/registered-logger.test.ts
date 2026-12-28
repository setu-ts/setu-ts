import { expect } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin, createNodeRuntimeServices } from '@setu-ts/runtime';
import {
  DatabasePlugin,
  createDatabaseAgentRunStore,
  createDatabaseIdempotencyStore,
} from '@setu-ts/database-plugin';
import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import { AgentRunsPlugin } from '../../src/index.ts';
import { definition } from '../fixtures/harness.ts';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';

containsLoggerFailure(
  'sweep failure logging preserves application operation',
  async (logger) => {
    let tick: (() => void) | undefined;
    const runtime = createNodeRuntimeServices();
    const app = createApplication({
      plugins: [
        RuntimePlugin({
          adapters: {
            node: () => ({
              ...runtime,
              setInterval: (callback) => {
                tick = callback;
                return {};
              },
              clearInterval: () => {},
            }),
          },
        }),
        registeredLogger(logger),
        DatabasePlugin({ type: 'memory' }),
        IdempotencyPlugin({
          transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } },
        }),
        AgentRunsPlugin({
          definitions: [definition()],
          store: (services) => {
            const store = createDatabaseAgentRunStore()(services);
            store.expired = () => Promise.reject(new Error('store unavailable'));
            return store;
          },
        }),
      ],
    });
    app.router.get('/line', (ctx) => {
      tick?.();
      return ctx.response.text('ok');
    });
    await app.start();
    try {
      expect(tick).toBeTypeOf('function');
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'Agent run sweep failed.',
);
