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
import { createCapabilityToken } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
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
function tokenPlugin(name: string, token: CapabilityToken, value: unknown): IPlugin {
  return {
    name,
    version: '0.0.0',
    provides: [token],
    register(ctx: IPluginContext): void {
      ctx.services.register(token, value as never);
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
      await appA.stop();
      await appB.stop();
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
    }
    expect(error).toBeInstanceOf(TypeError);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain('acme.not-a-function');
    expect(message).toContain('BadController.list');
    expect(message).toContain('not a function');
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
});
