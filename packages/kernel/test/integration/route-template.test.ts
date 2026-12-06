import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** Creates the fake runtime required to start a kernel application. */
function runtimePlugin(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
    },
  };
}

describe('matched route template', () => {
  it('sets the group-prefixed template before route middleware and after global next()', async () => {
    const observations: (string | undefined)[] = [];
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.middleware.add(async (ctx, next) => {
      observations.push(ctx.route);
      await next();
      observations.push(ctx.route);
    });
    app.router.group('/users', (router) => {
      router.get('/:id', {
        middleware: [
          async (ctx, next) => {
            observations.push(ctx.route);
            await next();
          },
        ],
        handler: (ctx) => ctx.response.text(ctx.route ?? 'missing'),
      });
    });
    await app.start();

    try {
      const response = await app.inject({ method: 'GET', url: '/users/42?x=secret' });
      expect(response.body).toBe('/users/:id');
      expect(observations).toEqual([undefined, '/users/:id', '/users/:id']);
      expect(observations.join(' ')).not.toContain('42');
      expect(observations.join(' ')).not.toContain('secret');
    } finally {
      await app.stop();
    }
  });

  it('leaves route undefined for a 404', async () => {
    let afterNext: string | undefined = 'not-set';
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.middleware.add(async (ctx, next) => {
      await next();
      afterNext = ctx.route;
    });
    await app.start();

    try {
      const response = await app.inject({ method: 'GET', url: '/missing' });
      expect(response.statusCode).toBe(404);
      expect(afterNext).toBeUndefined();
    } finally {
      await app.stop();
    }
  });
});
