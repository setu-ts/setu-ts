/**
 * Capability tokens as pipeline middleware (D14): the function registered
 * under a token runs in the route's chain, resolved ONCE PER APPLICATION at
 * `onInit` — so two applications sharing one controller class each use their
 * own registered value — and an unregistered token or a non-function value
 * refuses the start with a `TypeError` naming the token, the class and the
 * method. Function and class entries keep their pre-token behaviour.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  CapabilityToken,
  Constructor,
  HandlerResult,
  IPlugin,
  IPluginContext,
  IMiddleware,
  IRequestContext,
  MiddlewareFunction,
  NextFunction,
} from '@setu-ts/common';
import { createCapabilityToken, securityMetadataOf, withSecurityMetadata } from '@setu-ts/common';
import { DiPlugin } from '@setu-ts/di-plugin';
import { createApplication } from '@setu-ts/kernel';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';

import {
  Controller,
  DecoratorPlugin,
  Get,
  metadataStore,
  UseGuards,
  UseMiddleware,
} from '../../src/index.ts';

/** Registers one value under one token, in the kernel registry. */
function tokenPlugin(name: string, token: CapabilityToken, value: object): IPlugin {
  return {
    name,
    version: '0.0.0',
    provides: [token],
    register(ctx: IPluginContext): void {
      ctx.services.register(token, value);
    },
  };
}

describe('capability-token middleware', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('uses the registered function once per request, with state held across requests', async () => {
    const token = createCapabilityToken('acme.counter');
    let calls = 0;
    const counter: MiddlewareFunction = (_ctx, next) => {
      calls += 1;
      return next();
    };

    @Controller('/count')
    class CountController {
      @Get('/')
      @UseMiddleware(token)
      list(): { readonly calls: number } {
        return { calls };
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('counter-provider', token, counter),
        DecoratorPlugin({ controllers: [CountController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const first = await app.inject({ method: 'GET', url: 'http://localhost/count' });
      expect(first.statusCode).toBe(200);
      // The handler sees the closure's state: the middleware ran once for
      // THIS request, and the closure is shared across requests.
      expect(JSON.parse(first.body as string)).toEqual({ calls: 1 });

      const second = await app.inject({ method: 'GET', url: 'http://localhost/count' });
      expect(second.statusCode).toBe(200);
      expect(JSON.parse(second.body as string)).toEqual({ calls: 2 });
      expect(calls).toBe(2);
    } finally {
      await app.stop();
    }
  });

  it('resolves per application: two apps sharing one class each use their own value', async () => {
    const token = createCapabilityToken('acme.app-state');
    let aCalls = 0;
    let bCalls = 0;
    const valueA: MiddlewareFunction = (_ctx, next) => {
      aCalls += 1;
      return next();
    };
    const valueB: MiddlewareFunction = (_ctx, next) => {
      bCalls += 1;
      return next();
    };

    @Controller('/state')
    class SharedController {
      @Get('/')
      @UseMiddleware(token)
      list(): { readonly ok: boolean } {
        return { ok: true };
      }
    }

    const appA = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('state-provider-a', token, valueA),
        DecoratorPlugin({ controllers: [SharedController as unknown as Constructor] }),
      ],
    });
    const appB = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('state-provider-b', token, valueB),
        DecoratorPlugin({ controllers: [SharedController as unknown as Constructor] }),
      ],
    });
    await appA.start();
    try {
      // B starts inside A's cleanup scope: a rejected `appB.start()` must not
      // leave A running, and each app stops in its own `finally` so a
      // rejecting `appB.stop()` cannot skip `appA.stop()`.
      await appB.start();
      try {
        await appA.inject({ method: 'GET', url: 'http://localhost/state' });
        expect(aCalls).toBe(1);
        expect(bCalls).toBe(0);

        await appB.inject({ method: 'GET', url: 'http://localhost/state' });
        expect(aCalls).toBe(1);
        expect(bCalls).toBe(1);

        await appA.inject({ method: 'GET', url: 'http://localhost/state' });
        expect(aCalls).toBe(2);
        expect(bCalls).toBe(1);
      } finally {
        await appB.stop();
      }
    } finally {
      await appA.stop();
    }
  });

  it('refuses the start when the token has no provider, naming token, class and method', async () => {
    const token = createCapabilityToken('acme.missing');

    @Controller('/missing')
    class MissingController {
      @Get('/')
      @UseMiddleware(token)
      list(): number[] {
        return [];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DecoratorPlugin({ controllers: [MissingController as unknown as Constructor] }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    } finally {
      await app.stop();
    }
    expect(error).toBeInstanceOf(TypeError);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain('acme.missing');
    expect(message).toContain('MissingController.list');
  });

  it('refuses the start when the token resolves to a non-function', async () => {
    const token = createCapabilityToken('acme.not-a-function');

    @Controller('/bad')
    class BadController {
      @Get('/')
      @UseMiddleware(token)
      list(): number[] {
        return [];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('bad-provider', token, { not: 'a function' }),
        DecoratorPlugin({ controllers: [BadController as unknown as Constructor] }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    } finally {
      await app.stop();
    }
    expect(error).toBeInstanceOf(TypeError);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain('acme.not-a-function');
    expect(message).toContain('BadController.list');
    expect(message).toContain('not a function');
  });

  it('refuses the start when the token resolves to an IMiddleware class', async () => {
    const token = createCapabilityToken('acme.class-guard');
    class Guard implements IMiddleware {
      handle(
        _ctx: IRequestContext,
        next: NextFunction,
      ): void | HandlerResult | Promise<void | HandlerResult> {
        return next();
      }
    }

    @Controller('/classy')
    class ClassyController {
      @Get('/')
      @UseMiddleware(token)
      list(): number[] {
        return [];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('class-provider', token, Guard),
        DecoratorPlugin({ controllers: [ClassyController as unknown as Constructor] }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    } finally {
      await app.stop();
    }
    expect(error).toBeInstanceOf(TypeError);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain('acme.class-guard');
    expect(message).toContain('ClassyController.list');
    expect(message).toContain('register a middleware function');
  });

  it('refuses the start when the token resolves to a plain class', async () => {
    const token = createCapabilityToken('acme.plain-class');
    class NotAMiddleware {
      run(): void {}
    }

    @Controller('/plain')
    class PlainController {
      @Get('/')
      @UseMiddleware(token)
      list(): number[] {
        return [];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('plain-provider', token, NotAMiddleware),
        DecoratorPlugin({ controllers: [PlainController as unknown as Constructor] }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    } finally {
      await app.stop();
    }
    expect(error).toBeInstanceOf(TypeError);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain('acme.plain-class');
    expect(message).toContain('PlainController.list');
    expect(message).toContain('register a middleware function');
  });

  it('accepts and runs a method-shorthand function whose name starts with "class"', async () => {
    const token = createCapabilityToken('acme.method-entry');
    let runs = 0;
    const methods = {
      classifyTenant(
        _ctx: IRequestContext,
        next: NextFunction,
      ): void | HandlerResult | Promise<void | HandlerResult> {
        runs += 1;
        return next();
      },
    };

    @Controller('/methods')
    class MethodController {
      @Get('/')
      @UseMiddleware(token)
      list(): number[] {
        return [];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('method-provider', token, methods.classifyTenant),
        DecoratorPlugin({ controllers: [MethodController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: 'http://localhost/methods' });
      expect(res.statusCode).toBe(200);
      // The method entry was ACCEPTED (the old source-text check refused it at
      // the start) and ran once for the request.
      expect(runs).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it("carries the resolved function's brands onto the wrapper the route holds", async () => {
    const token = createCapabilityToken('acme.branded-guard');
    const branded = withSecurityMetadata(async (_ctx, next) => await next(), {
      authenticated: true,
    });

    @Controller('/branded')
    class BrandedController {
      @Get('/')
      @UseMiddleware(token)
      list(): number[] {
        return [];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('branded-provider', token, branded),
        DecoratorPlugin({ controllers: [BrandedController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const route = app.router.listRoutes().find((candidate) => candidate.path === '/branded');
      // The route holds the slot's wrapper, and the wrapper carries the brand
      // the registered function had: the readers that run at `onBootstrap`
      // see what a directly-attached function would carry.
      const middleware = route?.definition.middleware ?? [];
      expect(middleware.some((fn) => securityMetadataOf(fn)?.authenticated === true)).toBe(true);
      const res = await app.inject({ method: 'GET', url: 'http://localhost/branded' });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it('the OpenAPI document derives the security requirement and 401 from a token-resolved guard', async () => {
    const token = createCapabilityToken('acme.openapi-guard');
    const branded = withSecurityMetadata(async (_ctx, next) => await next(), {
      authenticated: true,
    });

    @Controller('/documented')
    class DocumentedController {
      @Get('/restricted')
      @UseGuards(token)
      restricted(): { readonly secret: boolean } {
        return { secret: true };
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        tokenPlugin('openapi-provider', token, branded),
        OpenApiPlugin({
          title: 'Token API',
          version: '1.0.0',
          securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
          deriveSecurity: { scheme: 'bearerAuth' },
        }),
        DecoratorPlugin({ controllers: [DocumentedController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const response = await app.inject({
        method: 'GET',
        url: 'http://localhost/openapi.json',
      });
      const spec = (await response.json()) as {
        paths: Record<string, Record<string, Record<string, unknown>>>;
      };
      expect(spec.paths['/documented/restricted']?.get?.security).toEqual([{ bearerAuth: [] }]);
      // The derived 401: the document names the response the brand promises.
      expect(spec.paths['/documented/restricted']?.get?.responses).toHaveProperty('401');
    } finally {
      await app.stop();
    }
  });

  it('regression: a function guard entry runs unchanged and can short-circuit', async () => {
    let handlerRuns = 0;
    const refusing: MiddlewareFunction = (ctx: IRequestContext): HandlerResult => {
      ctx.response.status(401).json({ error: 'unauthorized' });
      return { __handlerResult: true } as HandlerResult;
    };

    @Controller('/guarded')
    class GuardedController {
      @Get('/')
      @UseGuards(refusing)
      list(): number[] {
        handlerRuns += 1;
        return [];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DecoratorPlugin({ controllers: [GuardedController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: 'http://localhost/guarded' });
      expect(res.statusCode).toBe(401);
      expect(handlerRuns).toBe(0);
    } finally {
      await app.stop();
    }
  });

  it('regression: a class entry is still constructed per request', async () => {
    let instances = 0;
    class CountingGuard implements IMiddleware {
      constructor() {
        instances += 1;
      }
      handle(
        _ctx: IRequestContext,
        next: NextFunction,
      ): void | HandlerResult | Promise<void | HandlerResult> {
        return next();
      }
    }

    @Controller('/counted')
    class CountedController {
      @Get('/')
      @UseGuards(CountingGuard)
      list(): number[] {
        return [];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DecoratorPlugin({ controllers: [CountedController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const first = await app.inject({ method: 'GET', url: 'http://localhost/counted' });
      const second = await app.inject({ method: 'GET', url: 'http://localhost/counted' });
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      // One fresh instance per request — the class form is never a singleton.
      expect(instances).toBe(2);
    } finally {
      await app.stop();
    }
  });

  it('retries a container-backed token whose provider graph completes after onInit', async () => {
    // Slot resolution runs at onInit, in registration order — BEFORE a later
    // plugin's onInit that finishes wiring the container. A container-backed
    // token whose graph does not compile YET used to refuse the start here;
    // unresolved slots now retry after the container closes, the same
    // deferral the decorated-capability checks apply.
    const token = createCapabilityToken('acme.late-graph');
    let calls = 0;
    const guarded: MiddlewareFunction = (_ctx: IRequestContext, next: NextFunction) => {
      calls += 1;
      return next();
    };

    @Controller('/late-graph')
    class LateGraphController {
      @Get('/')
      @UseGuards(token)
      list(): { readonly ok: boolean } {
        return { ok: true };
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        {
          name: 'late-graph-provider',
          version: '0.0.0',
          register(ctx: IPluginContext): void {
            // The guard's dependency is not registered yet: its graph does
            // not compile at onInit, and only does after the wiring below.
            ctx.container!.register(token, {
              useFactory: (_dep: unknown) => guarded,
              inject: ['late-graph-dep'],
            });
          },
        },
        DecoratorPlugin({ controllers: [LateGraphController as unknown as Constructor] }),
        {
          name: 'late-graph-wiring',
          version: '0.0.0',
          dependencies: ['decorator-plugin'],
          register(ctx: IPluginContext): void {
            // onInit hooks run in registration order: this runs AFTER the
            // decorator plugin's slot resolution, before the close that
            // DiPlugin queues in bootstrap.
            ctx.lifecycle.onInit(() => {
              ctx.container!.register('late-graph-dep', { useValue: 'dep' });
            });
          },
        },
      ],
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: 'http://localhost/late-graph' });
      expect(response.statusCode).toBe(200);
      // The retried slot resolved before serving: the guard ran.
      expect(calls).toBe(1);
    } finally {
      await app.stop();
    }
  });
});
