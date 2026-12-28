import { expect } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin, createNodeRuntimeServices } from '@setu-ts/runtime';
import { getSession, MemorySessionStore, SessionPlugin } from '../../src/index.ts';
import {
  containsLoggerFailure,
  registeredLogger,
} from '../../../../test/fixtures/registered-logger.ts';

containsLoggerFailure(
  'session cache warnings preserve the response',
  async (logger) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        registeredLogger(logger),
        SessionPlugin({
          secret: 'a-test-secret-that-is-at-least-32-bytes-long',
        }),
      ],
    });
    app.router.get('/seed', (ctx) => {
      getSession(ctx).set('name', 'value');
      return ctx.response.text('seeded');
    });
    app.router.get('/line', (ctx) => {
      const name = getSession(ctx).get('name');
      ctx.response.header('cache-control', 'public, max-age=60');
      return ctx.response.text(String(name));
    });
    await app.start();
    try {
      const seed = await app.inject({ method: 'GET', url: '/seed' });
      const cookie = seed.headers.get('set-cookie')!.split(';')[0]!;
      const response = await app.inject({ method: 'GET', url: '/line', headers: { cookie } });
      return [response.statusCode, response.body, response.headers.get('cache-control')];
    } finally {
      await app.stop();
    }
  },
  'per-visitor response',
);

containsLoggerFailure(
  'sign-in form logging preserves the redirect',
  async (logger) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        registeredLogger(logger),
        SessionPlugin({
          secret: 'a-test-secret-that-is-at-least-32-bytes-long',
          csrf: { signInPage: '/sign-in' },
        }),
      ],
    });
    app.router.post('/sign-in', (ctx) => ctx.response.text('signed in'));
    await app.start();
    try {
      const response = await app.fetch(
        new Request('http://example.test/sign-in', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'sec-fetch-mode': 'navigate',
          },
          body: '_csrf=stale',
        }),
      );
      return [response.status, response.headers.get('location')];
    } finally {
      await app.stop();
    }
  },
  'sign-in form arrived',
);

containsLoggerFailure(
  'a commit past the loaded lifetime preserves the response',
  async (logger) => {
    let now = 1_000_000;
    const runtime = createNodeRuntimeServices();
    const app = createApplication({
      plugins: [
        RuntimePlugin({ adapters: { node: () => ({ ...runtime, now: () => now }) } }),
        registeredLogger(logger),
        SessionPlugin({
          secret: 'a-test-secret-that-is-at-least-32-bytes-long',
          maxAge: 1,
          store: 'memory',
        }),
      ],
    });
    app.router.get('/seed', (ctx) => {
      getSession(ctx).set('name', 'value');
      return ctx.response.text('seeded');
    });
    app.router.get('/line', (ctx) => {
      getSession(ctx).set('name', 'changed');
      now += 1000;
      return ctx.response.text('ok');
    });
    await app.start();
    try {
      const seed = await app.inject({ method: 'GET', url: '/seed' });
      const cookie = seed.headers.get('set-cookie')!.split(';')[0]!;
      const response = await app.inject({ method: 'GET', url: '/line', headers: { cookie } });
      return [response.statusCode, response.body, response.headers.get('set-cookie')];
    } finally {
      await app.stop();
    }
  },
  'session commit refused',
);

containsLoggerFailure(
  'revocation failure logging preserves the request error',
  async (logger) => {
    const store = new MemorySessionStore({
      now: () => 1_000_000,
      setInterval: () => ({}),
      clearInterval: () => {},
    });
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        registeredLogger(logger),
        SessionPlugin({
          secret: 'a-test-secret-that-is-at-least-32-bytes-long',
          store,
        }),
      ],
    });
    // Outside the session, so it sees the error the client's answer comes from.
    app.middleware.add(
      async (ctx, next) => {
        try {
          await next();
        } catch (error) {
          ctx.response.status(500).text(String(error));
        }
      },
      { priority: 1 },
    );
    app.router.get('/seed', (ctx) => {
      getSession(ctx).set('name', 'value');
      return ctx.response.text('seeded');
    });
    app.router.get('/line', (ctx) => {
      getSession(ctx).regenerate();
      store.write = () => Promise.reject(new Error('store unavailable'));
      throw new Error('request failed');
    });
    await app.start();
    try {
      const seed = await app.inject({ method: 'GET', url: '/seed' });
      const cookie = seed.headers.get('set-cookie')!.split(';')[0]!;
      const response = await app.inject({ method: 'GET', url: '/line', headers: { cookie } });
      expect(response.body).toBe('Error: request failed');
      return [response.statusCode, response.body];
    } finally {
      await app.stop();
      store.close();
    }
  },
  'Session revocation failed on an errored request',
);
