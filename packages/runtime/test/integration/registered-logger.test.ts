import { createApplication } from '@setu-ts/kernel';
import type { HttpAdapterOptions } from '../../src/index.ts';
import { RuntimePlugin, NodeHttpAdapter } from '../../src/index.ts';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';

containsLoggerFailure(
  'adapter reporting preserves the response',
  async (logger) => {
    let captured: HttpAdapterOptions | undefined;
    const app = createApplication({
      plugins: [
        RuntimePlugin({
          httpAdapters: {
            node: (options) => {
              captured = options;
              return new NodeHttpAdapter(undefined, undefined, options);
            },
          },
        }),
        registeredLogger(logger),
      ],
    });
    app.router.get('/line', (ctx) => {
      captured?.reportError?.({ level: 'warn', msg: 'adapter warning', detail: 1 });
      captured?.reportError?.({ level: 'error', msg: 'adapter error', detail: 2 });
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
  'adapter warning',
);
