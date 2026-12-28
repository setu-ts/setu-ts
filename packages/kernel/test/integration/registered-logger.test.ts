import { createStaticFileRoute, respondWithError } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin, createNodeRuntimeServices } from '@setu-ts/runtime';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';

containsLoggerFailure(
  'a context log preserves the response',
  async (logger) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        registeredLogger(logger),
        {
          name: 'line',
          version: '1',
          register(plugin) {
            plugin.router.get('/line', (ctx) => {
              plugin.logger?.warn('context line');
              return ctx.response.text('ok');
            });
          },
        },
      ],
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'context line',
);

containsLoggerFailure(
  'status reporting preserves the error response',
  async (logger) => {
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    app.middleware.add((ctx) => {
      respondWithError(ctx, { status: 101, title: 'Invalid status' });
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/line' });
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
    }
  },
  'unserveable status',
);

containsLoggerFailure(
  'static file reporting preserves failure and recovery responses',
  async (logger) => {
    let failed = true;
    const fs = createNodeRuntimeServices().fs!;
    const app = createApplication({ plugins: [RuntimePlugin(), registeredLogger(logger)] });
    const route = createStaticFileRoute({
      fs: {
        ...fs,
        readFile: () =>
          failed
            ? Promise.reject(Object.assign(new Error('file unavailable'), { code: 'EIO' }))
            : Promise.resolve(new Uint8Array([65])),
      },
      create: (guarded) => async (ctx) => {
        const bytes = await guarded.readFile('/file');
        return ctx.response.send(bytes);
      },
      missing: (ctx) => ctx.response.status(503).text('unavailable'),
      notFound: (ctx) => ctx.response.status(404).text('missing'),
      malformed: (ctx) => ctx.response.status(400).text('malformed'),
    });
    app.router.get('/line', route);
    await app.start();
    try {
      const first = await app.inject({ method: 'GET', url: '/line' });
      failed = false;
      const second = await app.inject({ method: 'GET', url: '/line' });
      return [first.statusCode, first.body, second.statusCode, second.body];
    } finally {
      await app.stop();
    }
  },
  'Static file serving',
);
