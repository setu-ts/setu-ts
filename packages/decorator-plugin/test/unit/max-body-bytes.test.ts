/**
 * `@MaxBodyBytes(bytes)` records a route body limit; the value is checked at
 * decoration time and reaches the registered route, including through a
 * subclass that inherits the decorated method.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { RouteDefinition } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';

import { Controller, MaxBodyBytes, Post } from '../../src/index.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

describe('@MaxBodyBytes', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('sets RouteDefinition.maxBodyBytes at registration', async () => {
    @Controller('/files')
    class C {
      @Post('/upload')
      @MaxBodyBytes(10 * 1024 * 1024)
      upload(): Record<string, unknown> {
        return {};
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    expect(routes).toHaveLength(1);
    expect((routes[0]!.route as RouteDefinition).maxBodyBytes).toBe(10 * 1024 * 1024);
  });

  it('keeps the limit of the base method on a method that overrides it, unless it has its own', async () => {
    class Base {
      @Post('/kept')
      @MaxBodyBytes(10)
      kept(): Record<string, unknown> {
        return {};
      }
      @Post('/own')
      @MaxBodyBytes(10)
      own(): Record<string, unknown> {
        return {};
      }
    }
    @Controller('/files')
    class C extends Base {
      override kept(): Record<string, unknown> {
        return { kept: true };
      }
      @MaxBodyBytes(20)
      override own(): Record<string, unknown> {
        return { own: true };
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    const limits = routes.map(({ route }) => route as RouteDefinition);
    expect(limits.map((route) => route.maxBodyBytes).sort()).toEqual([10, 20]);
  });

  it('leaves maxBodyBytes absent when the decorator is not applied', async () => {
    @Controller('/files')
    class C {
      @Post('/upload')
      upload(): Record<string, unknown> {
        return {};
      }
    }
    const { ctx, routes } = createFakeContext();
    await DecoratorPlugin({ controllers: [C] }).register(ctx);
    expect(routes[0]!.route).not.toHaveProperty('maxBodyBytes');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5', null])(
    'refuses %s at decoration time',
    (value) => {
      expect(() => MaxBodyBytes(value as number)).toThrow();
    },
  );

  it('accepts a safe integer from 1', () => {
    for (const value of [1, 1024, Number.MAX_SAFE_INTEGER]) {
      expect(() => MaxBodyBytes(value)).not.toThrow();
    }
  });

  it('the value reaches the route and bounds the body over a running application', async () => {
    @Controller('/files')
    class UploadController {
      @Post('/upload')
      @MaxBodyBytes(10)
      upload(): Record<string, unknown> {
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [UploadController] })],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), { priority: 0 });
    // A global middleware reads the body before the handler, so the route's
    // limit — assigned before middleware — is what bounds that read.
    app.middleware.add(async (ctx, next) => {
      await ctx.request.bytes();
      await next();
    });
    await app.start();
    try {
      const listed = app.router
        .listRoutes()
        .find((route) => route.method === 'POST' && route.path === '/files/upload');
      expect(listed?.definition.maxBodyBytes).toBe(10);

      const at = await app.inject({ method: 'POST', url: '/files/upload', body: 'x'.repeat(10) });
      expect(at.statusCode).toBe(200);
      const over = await app.inject({
        method: 'POST',
        url: '/files/upload',
        body: 'x'.repeat(11),
      });
      expect(over.statusCode).toBe(413);
    } finally {
      await app.stop();
    }
  });

  it('a subclass that inherits the method keeps the limit', () => {
    @Controller('/files')
    class Base {
      @Post('/upload')
      @MaxBodyBytes(10 * 1024 * 1024)
      upload(): Record<string, unknown> {
        return {};
      }
    }
    class Sub extends Base {}
    const routes = metadataStore.getRoutesFor(Sub);
    expect(routes).toHaveLength(1);
    expect(routes[0]!.handler).toBe('upload');
    expect(routes[0]!.maxBodyBytes).toBe(10 * 1024 * 1024);
  });
});
