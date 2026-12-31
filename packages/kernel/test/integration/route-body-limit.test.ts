/**
 * A route's `maxBodyBytes` replaces the application's body limit for that route.
 *
 * The kernel matches once, before hooks and global middleware, and assigns the
 * matched route's limit to `request.routeMaxBodyBytes`. These tests drive the
 * kernel's own request classes (`inject()` and `dispatch()`), which bound their
 * reads by that member; the served-request bound lives in the runtime package.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, installRequestIdentityGuard, RouteRegistrationError } from '@setu-ts/common';
import type {
  HandlerResult,
  IGrpcService,
  IPlugin,
  IPluginContext,
  IPrincipal,
  IRequest,
  IRequestContext,
  ITenant,
} from '@setu-ts/common';
import { errorHandler } from '@setu-ts/exceptions';

import { createApplication } from '../../src/application/application.ts';
import type { ApplicationOptions } from '../../src/index.ts';
import { Router } from '../../src/router/router.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import type { FakeHttpAdapter } from '../fixtures/fake-runtime.ts';

/** The fake runtime + adapter every application here needs. */
function runtimePlugin(): { plugin: IPlugin; adapter: FakeHttpAdapter } {
  const fake = createFakeRuntime();
  return {
    adapter: fake.adapter,
    plugin: {
      name: 'fake-runtime',
      version: '1.0.0',
      provides: [CAPABILITIES.RUNTIME, CAPABILITIES.HTTP_ADAPTER],
      register(ctx: IPluginContext): void {
        ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
        ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
      },
    },
  };
}

/** A handler that reads the body and reports the route limit it was bounded by. */
async function echoLimit(ctx: IRequestContext): Promise<HandlerResult> {
  const bytes = await ctx.request.bytes();
  return ctx.response.json({ limit: ctx.request.routeMaxBodyBytes, n: bytes.byteLength });
}

/** Boots an application with the error responder and the given setup. */
async function boot(
  setup: (ctx: IPluginContext) => void,
  versioning?: ApplicationOptions['versioning'],
) {
  const { plugin } = runtimePlugin();
  const routes: IPlugin = {
    name: 'routes',
    version: '1.0.0',
    register: setup,
  };
  const app = createApplication({
    ...(versioning === undefined ? {} : { versioning }),
    plugins: [plugin, routes],
  });
  app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), { priority: 0 });
  await app.start();
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('registration', () => {
  const handler = (ctx: IRequestContext): HandlerResult => ctx.response.text('ok');

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5', null])(
    'refuses maxBodyBytes %s with the router’s own error',
    (value) => {
      expect(() => new Router().post('/x', { handler, maxBodyBytes: value as number })).toThrow(
        RouteRegistrationError,
      );
    },
  );

  it('refuses a present-but-undefined limit, and accepts a safe integer from 1', () => {
    expect(() =>
      new Router().post('/x', { handler, maxBodyBytes: undefined as unknown as number }),
    ).toThrow(RouteRegistrationError);
    for (const value of [1, 1024, Number.MAX_SAFE_INTEGER]) {
      expect(() => new Router().post('/x', { handler, maxBodyBytes: value })).not.toThrow();
    }
  });
});

describe('route selection', () => {
  it('a parameter route carries its own limit', async () => {
    const app = await boot((ctx) => {
      ctx.router.post('/users/:id', { maxBodyBytes: 50, handler: echoLimit });
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/users/7',
        body: 'x'.repeat(50),
      });
      expect(res.statusCode).toBe(200);
      expect(await res.json()).toEqual({ limit: 50, n: 50 });
      const over = await app.inject({ method: 'POST', url: '/users/7', body: 'x'.repeat(51) });
      expect(over.statusCode).toBe(413);
    } finally {
      await app.stop();
    }
  });

  it('a route group carries its limit', async () => {
    const app = await boot((ctx) => {
      ctx.router.group('/api', (router) => {
        router.post('/items', { maxBodyBytes: 30, handler: echoLimit });
      });
    });
    try {
      const res = await app.inject({ method: 'POST', url: '/api/items', body: 'x'.repeat(30) });
      expect(res.statusCode).toBe(200);
      expect(await res.json()).toEqual({ limit: 30, n: 30 });
      const over = await app.inject({ method: 'POST', url: '/api/items', body: 'x'.repeat(31) });
      expect(over.statusCode).toBe(413);
    } finally {
      await app.stop();
    }
  });

  it('a static path beside a parameter path keeps each own limit', async () => {
    const app = await boot((ctx) => {
      ctx.router.post('/files/static', { maxBodyBytes: 20, handler: echoLimit });
      ctx.router.post('/files/:name', { maxBodyBytes: 40, handler: echoLimit });
    });
    try {
      const staticRes = await app.inject({
        method: 'POST',
        url: '/files/static',
        body: 'x'.repeat(20),
      });
      expect(await staticRes.json()).toEqual({ limit: 20, n: 20 });
      const paramRes = await app.inject({
        method: 'POST',
        url: '/files/other',
        body: 'x'.repeat(40),
      });
      expect(await paramRes.json()).toEqual({ limit: 40, n: 40 });
      // The static route's tighter bound still refuses a body the param route allows.
      const over = await app.inject({
        method: 'POST',
        url: '/files/static',
        body: 'x'.repeat(21),
      });
      expect(over.statusCode).toBe(413);
    } finally {
      await app.stop();
    }
  });

  it('HEAD on a GET route sees that route’s limit', async () => {
    const app = await boot((ctx) => {
      ctx.router.get('/page', { maxBodyBytes: 60, handler: echoLimit });
    });
    try {
      const res = await app.inject({ method: 'HEAD', url: '/page' });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it('versions by path each keep their own limit', async () => {
    const app = await boot((ctx) => {
      ctx.router.post('/items', { version: 'v1', maxBodyBytes: 20, handler: echoLimit });
      ctx.router.post('/items', { version: 'v2', maxBodyBytes: 80, handler: echoLimit });
    });
    try {
      const v1 = await app.inject({ method: 'POST', url: '/v1/items', body: 'x'.repeat(20) });
      expect(await v1.json()).toEqual({ limit: 20, n: 20 });
      const v2 = await app.inject({ method: 'POST', url: '/v2/items', body: 'x'.repeat(80) });
      expect(await v2.json()).toEqual({ limit: 80, n: 80 });
      const over = await app.inject({ method: 'POST', url: '/v1/items', body: 'x'.repeat(21) });
      expect(over.statusCode).toBe(413);
    } finally {
      await app.stop();
    }
  });

  it('versions by header each keep their own limit', async () => {
    const app = await boot(
      (ctx) => {
        ctx.router.post('/items', { version: '1', maxBodyBytes: 20, handler: echoLimit });
        ctx.router.post('/items', { version: '2', maxBodyBytes: 80, handler: echoLimit });
      },
      { strategy: 'header', header: 'X-API-Version', defaultVersion: '1' },
    );
    try {
      const v1 = await app.inject({ method: 'POST', url: '/items', body: 'x'.repeat(20) });
      expect(await v1.json()).toEqual({ limit: 20, n: 20 });
      const v2 = await app.inject({
        method: 'POST',
        url: '/items',
        headers: { 'x-api-version': '2' },
        body: 'x'.repeat(80),
      });
      expect(await v2.json()).toEqual({ limit: 80, n: 80 });
    } finally {
      await app.stop();
    }
  });

  it('versions by media type each keep their own limit', async () => {
    const app = await boot(
      (ctx) => {
        ctx.router.post('/items', { version: '1', maxBodyBytes: 20, handler: echoLimit });
        ctx.router.post('/items', { version: '2', maxBodyBytes: 80, handler: echoLimit });
      },
      { strategy: 'media-type', parameter: 'v', defaultVersion: '1' },
    );
    try {
      const v1 = await app.inject({ method: 'POST', url: '/items', body: 'x'.repeat(20) });
      expect(await v1.json()).toEqual({ limit: 20, n: 20 });
      const v2 = await app.inject({
        method: 'POST',
        url: '/items',
        headers: { accept: 'application/json;v=2' },
        body: 'x'.repeat(80),
      });
      expect(await v2.json()).toEqual({ limit: 80, n: 80 });
    } finally {
      await app.stop();
    }
  });
});

describe('no match', () => {
  it('answers 404 and leaves the application’s limit (no route limit) in place', async () => {
    const seen: (number | undefined)[] = [];
    const app = await boot((ctx) => {
      ctx.router.post('/known', { maxBodyBytes: 10, handler: echoLimit });
      ctx.middleware.add(async (c, next) => {
        seen.push(c.request.routeMaxBodyBytes);
        await next();
      });
    });
    try {
      const res = await app.inject({ method: 'POST', url: '/missing', body: 'x'.repeat(5) });
      expect(res.statusCode).toBe(404);
      expect(seen).toEqual([undefined]);
    } finally {
      await app.stop();
    }
  });
});

describe('a middleware changes the version between the two matches', () => {
  /** Boots two header versions and a middleware that flips the version header. */
  function flipApp(first: number, second: number) {
    return boot(
      (ctx) => {
        ctx.router.post('/items', { version: '1', maxBodyBytes: first, handler: echoLimit });
        ctx.router.post('/items', { version: '2', maxBodyBytes: second, handler: echoLimit });
        ctx.middleware.add(async (c, next) => {
          c.request.headers.set('x-api-version', '2');
          await next();
        });
      },
      { strategy: 'header', header: 'X-API-Version', defaultVersion: '1' },
    );
  }

  /** Posts `size` bytes to the application by either in-process way. */
  async function statusOf(
    app: Awaited<ReturnType<typeof boot>>,
    via: 'inject' | 'dispatch',
    size: number,
  ): Promise<number> {
    const body = 'x'.repeat(size);
    if (via === 'inject') {
      return (await app.inject({ method: 'POST', url: '/items', body })).statusCode;
    }
    const request = new Request('http://localhost/items', { method: 'POST', body });
    return (await app.dispatch!(request)).status;
  }

  it.each(['inject', 'dispatch'] as const)(
    'lowering the limit refuses a body the first match allowed (%s)',
    async (via) => {
      const app = await flipApp(100, 10);
      try {
        // First match v1 (100); middleware flips to v2 (10). 50 bytes is over 10.
        expect(await statusOf(app, via, 50)).toBe(413);
        expect(await statusOf(app, via, 10)).toBe(200);
      } finally {
        await app.stop();
      }
    },
  );

  it.each(['inject', 'dispatch'] as const)(
    'raising the limit still cannot widen the first match’s bound (%s)',
    async (via) => {
      const app = await flipApp(10, 100);
      try {
        // First match v1 (10); middleware flips to v2 (100). The bound stays 10.
        expect(await statusOf(app, via, 50)).toBe(413);
        expect(await statusOf(app, via, 10)).toBe(200);
      } finally {
        await app.stop();
      }
    },
  );
});

describe('a middleware reads the body, then changes the version', () => {
  it.each(['bytes', 'text', 'json', 'formData', 'bodyStream'] as const)(
    '%s in the handler answers alike for an injected and a dispatched request',
    async (reader) => {
      const handler = async (c: IRequestContext): Promise<HandlerResult> => {
        if (reader === 'bodyStream') await new Response(c.request.bodyStream!()).arrayBuffer();
        else await c.request[reader]!();
        return c.response.status(200).send();
      };
      const app = await boot(
        (ctx) => {
          ctx.router.post('/items', { version: '1', maxBodyBytes: 100, handler });
          ctx.router.post('/items', { version: '2', maxBodyBytes: 10, handler });
          ctx.middleware.add(async (c, next) => {
            await c.request.bytes();
            c.request.headers.set('x-api-version', '2');
            await next();
          });
        },
        { strategy: 'header', header: 'X-API-Version', defaultVersion: '1' },
      );
      const body = reader === 'json' ? `"${'x'.repeat(48)}"` : `a=${'x'.repeat(48)}`;
      const headers = {
        'content-type':
          reader === 'json' ? 'application/json' : 'application/x-www-form-urlencoded',
      };
      try {
        const injected = await app.inject({ method: 'POST', url: '/items', headers, body });
        const dispatched = await app.dispatch!(
          new Request('http://localhost/items', { method: 'POST', headers, body }),
        );
        const expected = reader === 'bodyStream' ? 413 : 200;
        expect([injected.statusCode, dispatched.status]).toEqual([expected, expected]);
      } finally {
        await app.stop();
      }
    },
  );
});

describe('a Node Buffer passed to inject', () => {
  it('is copied, so a handler that changes the body leaves it alone', async () => {
    const app = await boot((ctx) => {
      ctx.router.post('/items', async (c) => {
        (await c.request.bytes()).fill(9);
        return c.response.status(200).send();
      });
    });
    const body = Buffer.from([1, 2, 3]);
    try {
      await app.inject({ method: 'POST', url: '/items', body });
      expect([...body]).toEqual([1, 2, 3]);
    } finally {
      await app.stop();
    }
  });
});

describe('hooks and global middleware see the route limit', () => {
  it('a global middleware that reads the body is bounded by the route', async () => {
    let handlerRan = false;
    const app = await boot((ctx) => {
      ctx.router.post('/x', {
        maxBodyBytes: 10,
        handler: (c) => {
          handlerRan = true;
          return c.response.json({ ok: true });
        },
      });
      ctx.middleware.add(async (c, next) => {
        await c.request.bytes();
        await next();
      });
    });
    try {
      const over = await app.inject({ method: 'POST', url: '/x', body: 'x'.repeat(11) });
      expect(over.statusCode).toBe(413);
      expect(handlerRan).toBe(false);
      const under = await app.inject({ method: 'POST', url: '/x', body: 'x'.repeat(10) });
      expect(under.statusCode).toBe(200);
      expect(handlerRan).toBe(true);
    } finally {
      await app.stop();
    }
  });

  it('a request hook that reads the body is bounded by the route', async () => {
    const { plugin } = runtimePlugin();
    const app = createApplication({
      plugins: [
        plugin,
        {
          name: 'routes',
          version: '1.0.0',
          register(ctx: IPluginContext) {
            ctx.router.post('/x', { maxBodyBytes: 10, handler: echoLimit });
            ctx.lifecycle.onRequest(async (c) => {
              await c.request.bytes();
            });
          },
        },
      ],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), { priority: 0 });
    await app.start();
    try {
      const over = await app.inject({ method: 'POST', url: '/x', body: 'x'.repeat(11) });
      expect(over.statusCode).toBe(413);
      const under = await app.inject({ method: 'POST', url: '/x', body: 'x'.repeat(10) });
      expect(under.statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });
});

describe('inject() and dispatch() bound reads like the served request', () => {
  it.each(['bytes', 'text', 'json', 'formData', 'bodyStream'] as const)(
    '%s() refuses one byte over the route limit and serves at it',
    async (reader) => {
      const app = await boot((ctx) => {
        ctx.router.post('/x', {
          maxBodyBytes: 8,
          handler: async (c): Promise<HandlerResult> => {
            switch (reader) {
              case 'bytes':
                return c.response.json({ n: (await c.request.bytes()).byteLength });
              case 'text':
                return c.response.json({ n: (await c.request.text()).length });
              case 'json':
                return c.response.json({ got: await c.request.json() });
              case 'formData': {
                const form = await c.request.formData!();
                return c.response.json({ a: form.get('a') });
              }
              case 'bodyStream': {
                const stream = c.request.bodyStream!();
                let n = 0;
                const r = stream.getReader();
                for (;;) {
                  const { done, value } = await r.read();
                  if (done) break;
                  n += value.byteLength;
                }
                return c.response.json({ n });
              }
            }
          },
        });
      });
      const bodyFor = (n: number): string =>
        reader === 'json'
          ? `"${'x'.repeat(n - 2)}"`
          : reader === 'formData'
            ? `a=${'x'.repeat(n - 2)}`
            : 'x'.repeat(n);
      const headers =
        reader === 'formData' ? { 'content-type': 'application/x-www-form-urlencoded' } : {};
      try {
        const at = await app.inject({ method: 'POST', url: '/x', headers, body: bodyFor(8) });
        expect(at.statusCode).toBe(200);
        const over = await app.inject({ method: 'POST', url: '/x', headers, body: bodyFor(9) });
        expect(over.statusCode).toBe(413);

        const dispatchAt = await app.dispatch!(
          new Request('http://localhost/x', { method: 'POST', headers, body: bodyFor(8) }),
        );
        expect(dispatchAt.status).toBe(200);
        const dispatchOver = await app.dispatch!(
          new Request('http://localhost/x', { method: 'POST', headers, body: bodyFor(9) }),
        );
        expect(dispatchOver.status).toBe(413);
      } finally {
        await app.stop();
      }
    },
  );

  it('an explicit bodyStream({ maxBytes }) wins over the route limit', async () => {
    const app = await boot((ctx) => {
      ctx.router.post('/x', {
        maxBodyBytes: 4,
        handler: async (c): Promise<HandlerResult> => {
          const stream = c.request.bodyStream!({ maxBytes: 100 });
          let n = 0;
          const r = stream.getReader();
          for (;;) {
            const { done, value } = await r.read();
            if (done) break;
            n += value.byteLength;
          }
          return c.response.json({ n });
        },
      });
    });
    try {
      const res = await app.inject({ method: 'POST', url: '/x', body: 'x'.repeat(50) });
      expect(res.statusCode).toBe(200);
      expect(await res.json()).toEqual({ n: 50 });
    } finally {
      await app.stop();
    }
  });
});

describe('router match count', () => {
  it('an application with no bounded route matches exactly once per request', async () => {
    const spy = vi.spyOn(Router.prototype, 'match');
    const app = await boot((ctx) => {
      ctx.router.post('/x', { handler: echoLimit });
    });
    try {
      await app.inject({ method: 'POST', url: '/x', body: 'x'.repeat(5) });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      await app.stop();
    }
  });

  it('a bounded route still matches exactly once when nothing changed', async () => {
    const spy = vi.spyOn(Router.prototype, 'match');
    const app = await boot((ctx) => {
      ctx.router.post('/x', { maxBodyBytes: 100, handler: echoLimit });
    });
    try {
      await app.inject({ method: 'POST', url: '/x', body: 'x'.repeat(5) });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      await app.stop();
    }
  });
});

describe('a frozen hand-made request', () => {
  /** A hand-made request whose class carries the identity guard, so it can be frozen. */
  class HandMadeRequest implements IRequest {
    readonly method = 'POST' as const;
    readonly url = 'http://localhost/limited';
    readonly headers = new Headers();
    declare readonly user?: IPrincipal;
    declare readonly tenant?: ITenant;
    declare readonly locale?: string;
    constructor() {
      installRequestIdentityGuard(HandMadeRequest.prototype);
    }
    get path(): string {
      return '/limited';
    }
    json<T>(): Promise<T> {
      return Promise.resolve({} as T);
    }
    text(): Promise<string> {
      return Promise.resolve('');
    }
    bytes(): Promise<Uint8Array> {
      return Promise.resolve(new Uint8Array(0));
    }
  }

  it('does not fail when the kernel assigns the route limit', async () => {
    const { plugin, adapter } = runtimePlugin();
    const app = createApplication({
      plugins: [
        plugin,
        {
          name: 'routes',
          version: '1.0.0',
          register(ctx: IPluginContext) {
            ctx.router.post('/limited', {
              maxBodyBytes: 10,
              handler: (c) => c.response.json({ ok: true }),
            });
          },
        },
      ],
    });
    await app.start();
    try {
      const handler = adapter.handler;
      expect(handler).not.toBeNull();
      const frozen = Object.freeze(new HandMadeRequest());
      const response = await handler!(frozen);
      expect(response.snapshot().status).toBe(200);
    } finally {
      await app.stop();
    }
  });
});

describe('a request the gRPC service answers', () => {
  /** Answers claimed calls with the byte count it could read, or the refusal's name. */
  function grpc(claims: IGrpcService['claims'], available = true): IPlugin {
    const service = {
      available,
      addService: () => undefined,
      ...(claims === undefined ? {} : { claims }),
      handleRequest: async (request: Request) => {
        const body = await request.arrayBuffer().catch((error: Error) => error.name);
        return new Response(typeof body === 'string' ? body : String(body.byteLength));
      },
    } as unknown as IGrpcService;
    return {
      name: 'fake-grpc',
      version: '1.0.0',
      provides: [CAPABILITIES.GRPC],
      register: (ctx) => ctx.services.register(CAPABILITIES.GRPC, service),
    };
  }

  /** The limit a global middleware sees on a POST the wildcard route matches. */
  async function seenLimit(service: IPlugin): Promise<{ limit: unknown }> {
    const { plugin, adapter } = runtimePlugin();
    const seen: { limit: unknown } = { limit: 'middleware did not run' };
    const app = createApplication({
      plugins: [
        plugin,
        service,
        {
          name: 'routes',
          version: '1.0.0',
          register(ctx: IPluginContext) {
            ctx.middleware.add((c, next) => {
              seen.limit = c.request.routeMaxBodyBytes;
              return next();
            });
            ctx.router.post('/*', { maxBodyBytes: 4, handler: echoLimit });
          },
        },
      ],
    });
    await app.start();
    try {
      const raw = new Request('http://localhost/pkg.Svc/Call', { method: 'POST', body: 'ab' });
      await adapter.handler!(
        Object.assign(
          {
            method: 'POST',
            url: raw.url,
            path: '/pkg.Svc/Call',
            headers: raw.headers,
            query: new URLSearchParams(),
            raw,
            bytes: () => Promise.resolve(new Uint8Array(2)),
          } as unknown as IRequest,
          {},
        ),
      );
      return seen;
    } finally {
      await app.stop();
    }
  }

  it('does not get the limit of the HTTP route that matches its path', async () => {
    expect((await seenLimit(grpc(() => true))).limit).toBeUndefined();
  });

  it.each([
    ['does not claim it', grpc(() => false)],
    ['is not available', grpc(() => true, false)],
    ['has no claims method', grpc(undefined)],
  ])('gets the route limit when the service %s', async (_label, service) => {
    expect((await seenLimit(service)).limit).toBe(4);
  });
});

describe('what a refusal and the route list say', () => {
  it('names the route as the source of the bound, by either reader', async () => {
    const failures: string[] = [];
    const app = await boot((ctx) => {
      for (const read of ['bytes', 'stream'] as const) {
        ctx.router.post(`/${read}`, {
          maxBodyBytes: 2,
          handler: async (c) => {
            try {
              if (read === 'bytes') await c.request.bytes();
              else await new Response(c.request.bodyStream!()).arrayBuffer();
            } catch (error) {
              failures.push((error as Error).message);
            }
            return c.response.text('done');
          },
        });
      }
    });
    try {
      for (const read of ['bytes', 'stream']) {
        await app.inject({ method: 'POST', url: `/${read}`, body: 'four' });
        await app.dispatch!(
          new Request(`http://localhost/${read}`, { method: 'POST', body: 'four' }),
        );
      }
      expect(failures).toHaveLength(4);
      for (const message of failures) expect(message).toContain("the route's maxBodyBytes");
    } finally {
      await app.stop();
    }
  });

  it('lists the limit of a route object that declares it on its prototype', () => {
    class Definition {
      get maxBodyBytes(): number {
        return 7;
      }
      get middleware(): [] {
        return [];
      }
      handler(ctx: IRequestContext): HandlerResult {
        return ctx.response.text('ok');
      }
    }
    const router = new Router();
    router.post('/x', new Definition());
    expect(router.listRoutes()[0]!.definition.maxBodyBytes).toBe(7);
  });
});
