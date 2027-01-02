/**
 * The diagnostics record of a request answered while its handler was still
 * running carries the status that was SERVED, not whatever the handler wrote
 * into the builder later. A middleware that does not wait for a slow handler
 * answers first; the record is written long after, so the kernel reads the
 * status once, when the request settles.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { createApplication } from '../../src/application/application.ts';
import { runtimePlugin } from '../fixtures/runtime-plugin.ts';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Served {
  readonly status: number;
  readonly outcome: string | undefined;
}

describe('the diagnostics record of an early answer', () => {
  it('carries the answered 500 when the handler writes 200 later', async () => {
    const runtime = runtimePlugin();
    const app = createApplication({ plugins: [runtime], diagnostics: {} });
    app.middleware.add((ctx, next) => {
      void next();
      ctx.response.status(500).text('answered early');
    });
    app.router.get('/late', async (ctx) => {
      await wait(5);
      return ctx.response.status(200).text('written late');
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/late' });
      expect(response.statusCode).toBe(500);
      await wait(20);
      const record = app
        .diagnostics!.read(0)
        .events.find((event) => event.kind === 'request' && event.stage === 'request');
      expect(record?.statusCode).toBe(500);
      expect(record?.outcome).toBe('ok');
    } finally {
      await app.stop();
    }
  });

  it('carries the answered 500 when the handler redirects later', async () => {
    const runtime = runtimePlugin();
    const app = createApplication({ plugins: [runtime], diagnostics: {} });
    app.middleware.add((ctx, next) => {
      void next();
      ctx.response.status(500).text('answered early');
    });
    app.router.get('/late', async (ctx) => {
      await wait(5);
      return ctx.response.redirect('/elsewhere');
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/late' });
      expect(response.statusCode).toBe(500);
      await wait(20);
      const record = app
        .diagnostics!.read(0)
        .events.find((event) => event.kind === 'request' && event.stage === 'request');
      expect(record?.statusCode).toBe(500);
    } finally {
      await app.stop();
    }
  });

  it('carries the answered 429 when the handler writes 200 later', async () => {
    const runtime = runtimePlugin();
    const app = createApplication({ plugins: [runtime], diagnostics: {} });
    app.middleware.add((ctx, next) => {
      void next();
      ctx.response.status(429).text('answered early');
    });
    app.router.get('/late', async (ctx) => {
      await wait(5);
      return ctx.response.status(200).text('written late');
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/late' });
      expect(response.statusCode).toBe(429);
      await wait(20);
      const record = app
        .diagnostics!.read(0)
        .events.find((event) => event.kind === 'request' && event.stage === 'request');
      expect(record?.statusCode).toBe(429);
    } finally {
      await app.stop();
    }
  });

  it('records an ordinary answer as it always did', async () => {
    const runtime = runtimePlugin();
    const app = createApplication({ plugins: [runtime], diagnostics: {} });
    app.router.get('/now', (ctx) => ctx.response.status(201).text('now'));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/now' });
      expect(response.statusCode).toBe(201);
      const record = app
        .diagnostics!.read(0)
        .events.find((event) => event.kind === 'request' && event.stage === 'request');
      expect(record?.statusCode).toBe(201);
      expect(record?.outcome).toBe('ok');
    } finally {
      await app.stop();
    }
  });

  it('marks an answered 429 ok without a late handler too', async () => {
    const runtime = runtimePlugin();
    const app = createApplication({ plugins: [runtime], diagnostics: {} });
    app.middleware.add((ctx) => {
      ctx.response.status(429).text('refused');
    });
    app.router.get('/late', (ctx) => ctx.response.status(200).text('never reached'));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/late' });
      expect(response.statusCode).toBe(429);
      const record = app
        .diagnostics!.read(0)
        .events.find((event) => event.kind === 'request' && event.stage === 'request');
      const served: Served = { status: record?.statusCode ?? -1, outcome: record?.outcome };
      expect(served).toEqual({ status: 429, outcome: 'ok' });
    } finally {
      await app.stop();
    }
  });
});
