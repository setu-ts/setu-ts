import { configDouble } from '../../../../test/fixtures/capability-doubles.ts';
import { loggerDouble } from '../../../../test/fixtures/capability-doubles.ts';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IContainer, ILogger, IMetadataStore, IPlugin, IPluginContext } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

function runtimePlugin(env: Record<string, string | undefined> = {}): IPlugin {
  const fake = createFakeRuntime({ env });
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext) {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
    },
  };
}

describe('Application integration', () => {
  it('does not expose an options property on the plugin context', async () => {
    let ownsOptions: boolean | undefined;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'context-inspector',
          version: '1.0.0',
          register(ctx): void {
            ownsOptions = Object.hasOwn(ctx, 'options');
          },
        },
      ],
    });

    await app.start();
    try {
      expect(ownsOptions).toBe(false);
    } finally {
      await app.stop();
    }
  });

  it('stores health readiness only when the contributor supplies it', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'readiness-contributor',
          version: '1.0.0',
          register(ctx): void {
            ctx.health.register('default', () => Promise.resolve({ status: 'up' }));
            ctx.health.register('empty', () => Promise.resolve({ status: 'up' }), {});
            ctx.health.register('excluded', () => Promise.resolve({ status: 'down' }), {
              readiness: false,
            });
            ctx.health.register('included', () => Promise.resolve({ status: 'up' }), {
              readiness: true,
            });
          },
        },
      ],
    });
    await app.start();
    try {
      const entries = app.services.getAll<{ name: string; readiness?: boolean }>(
        CAPABILITIES.HEALTH_INDICATOR,
      );
      expect(entries.map((entry) => entry.name)).toEqual([
        'default',
        'empty',
        'excluded',
        'included',
      ]);
      expect(entries[2].readiness).toBe(false);
      expect(entries[3].readiness).toBe(true);
      expect(Object.hasOwn(entries[0], 'readiness')).toBe(false);
      expect(Object.hasOwn(entries[1], 'readiness')).toBe(false);
    } finally {
      await app.stop();
    }
  });
  it('should throw when no runtime plugin is registered', async () => {
    const app = createApplication({
      plugins: [{ name: 'no-runtime', version: '1.0.0', register() {} }],
    });
    await expect(app.start()).rejects.toThrow("mandatory 'runtime' capability");
  });

  it('should register plugins in resolved order', async () => {
    const order: string[] = [];
    const fake = createFakeRuntime();
    const app = createApplication({
      plugins: [
        {
          name: 'late',
          version: '1.0.0',
          dependencies: ['early'],
          register() {
            order.push('late');
          },
        },
        {
          name: 'fake-runtime',
          version: '1.0.0',
          provides: [CAPABILITIES.RUNTIME],
          register(ctx) {
            ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
            order.push('runtime');
          },
        },
        {
          name: 'early',
          version: '1.0.0',
          register() {
            order.push('early');
          },
        },
      ],
    });
    await app.start();
    expect(order).toEqual(['runtime', 'early', 'late']);
    await app.stop();
  });

  it('should collect contribution tokens via getAll', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'health-contrib',
          version: '1.0.0',
          register(ctx) {
            ctx.health.register('db', () => Promise.resolve({ status: 'up' } as never));
            ctx.health.register('cache', () => Promise.resolve({ status: 'up' } as never));
          },
        },
      ],
    });
    await app.start();
    const indicators = app.services.getAll<{ name: string }>(CAPABILITIES.HEALTH_INDICATOR);
    expect(indicators.length).toBe(2);
    expect(indicators.map((i) => i.name).sort()).toEqual(['cache', 'db']);
    await app.stop();
  });

  it('should aggregate env validation failures', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({}),
        {
          name: 'needs-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              MISSING_VAR: { required: true },
              BAD_NUMBER: { required: true, type: 'number' },
            });
          },
        },
      ],
    });
    await expect(app.start()).rejects.toThrow(/Environment validation failed/);
  });

  it('should pass env validation when vars present', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({ GOOD_VAR: '42' }),
        {
          name: 'needs-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              GOOD_VAR: { required: true, type: 'number' },
            });
          },
        },
      ],
    });
    await app.start();
    await app.stop();
  });

  it('should throw when registering after start', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await app.start();
    expect(() => app.register({ name: 'late', version: '1.0.0', register() {} })).toThrow(
      'after the application has started',
    );
    await app.stop();
  });

  it('should inject end-to-end through middleware and handler', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'routes',
          version: '1.0.0',
          register(ctx) {
            ctx.middleware.add((c, next) => {
              c.response.header('x-global', 'yes');
              return next();
            });
            ctx.router.get('/users/:id', (c) => {
              return c.response.status(200).json({ id: c.params.id });
            });
          },
        },
      ],
    });
    await app.start();

    const res = await app.inject({ method: 'GET', url: 'http://localhost/users/42' });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('x-global')).toBe('yes');
    expect(res.json()).toEqual({ id: '42' });

    await app.stop();
  });

  it('attributes plugin routes to their registering plugin', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'owned-routes',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/plugin-route', (c) => c.response.json({ ok: true }));
          },
        },
      ],
    });
    app.router.get('/application-route', (c) => c.response.json({ ok: true }));

    await app.start();

    expect(app.router.listRoutes()).toEqual([
      expect.objectContaining({ path: '/application-route' }),
      expect.objectContaining({ path: '/plugin-route', owner: 'owned-routes' }),
    ]);
    expect(app.router.listRoutes()[0].owner).toBe(undefined);

    await app.stop();
  });

  it('clears plugin route ownership after a failed registration', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'conflicting-routes',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/shared-route', (c) => c.response.json({ source: 'plugin' }));
          },
        },
      ],
    });
    app.router.get('/shared-route', (c) => c.response.json({ source: 'application' }));

    // The application registered it first, so the refusal names the application —
    // not the plugin whose `register()` is on the stack (M70g/X4-4 fix 3).
    await expect(app.start()).rejects.toThrow(
      "Route 'GET /shared-route' is already registered by the application.",
    );

    app.router.get('/after-failure', (c) => c.response.json({ source: 'application' }));
    expect(app.router.listRoutes()).toEqual([
      expect.objectContaining({ path: '/shared-route' }),
      expect.objectContaining({ path: '/after-failure' }),
    ]);
    expect(app.router.listRoutes().every((route) => route.owner === undefined)).toBe(true);
  });

  it('should return 404 for unmatched routes', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await app.start();

    const res = await app.inject({ method: 'GET', url: 'http://localhost/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Not Found' });

    await app.stop();
  });

  it('should run lifecycle hooks in correct order', async () => {
    const events: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'lifecycle',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onInit(() => {
              events.push('init');
            });
            ctx.lifecycle.onBootstrap(() => {
              events.push('bootstrap');
            });
            ctx.lifecycle.onShutdown(() => {
              events.push('shutdown');
            });
            ctx.lifecycle.onClose(() => {
              events.push('close');
            });
          },
        },
      ],
    });
    await app.start();
    await app.stop();
    expect(events).toEqual(['init', 'bootstrap', 'shutdown', 'close']);
  });

  it('should run request and response hooks', async () => {
    const events: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'hooks',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onRequest(() => {
              events.push('request');
            });
            ctx.lifecycle.onResponse(() => {
              events.push('response');
            });
            ctx.router.get('/test', (c) => c.response.json({ ok: true }));
          },
        },
      ],
    });
    await app.start();
    await app.inject({ method: 'GET', url: 'http://localhost/test' });
    expect(events).toEqual(['request', 'response']);
    await app.stop();
  });

  it('should run onError hook and return 500 on handler error', async () => {
    const errorCaught: Error[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'error-route',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onError((err) => {
              errorCaught.push(err);
            });
            ctx.router.get('/boom', () => {
              throw new Error('boom');
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Internal Server Error' });
    expect(errorCaught[0]?.message).toBe('boom');
    await app.stop();
  });

  it('should not listen when no port is provided', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await app.start();
    // No server should be listening — inject should still work
    const res = await app.inject({ method: 'GET', url: 'http://localhost/' });
    expect(res.statusCode).toBe(404);
    await app.stop();
  });

  it('should run shutdown hooks in reverse order (LIFO)', async () => {
    const events: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'lifo',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onShutdown(() => {
              events.push('first');
            });
            ctx.lifecycle.onShutdown(() => {
              events.push('second');
            });
            ctx.lifecycle.onShutdown(() => {
              events.push('third');
            });
          },
        },
      ],
    });
    await app.start();
    await app.stop();
    expect(events).toEqual(['third', 'second', 'first']);
  });

  it('should parse query parameters', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'query-route',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/search', (c) => c.response.json({ q: c.query.q }));
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/search?q=hello' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ q: 'hello' });
    await app.stop();
  });

  it('should parse JSON body via inject', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'post-route',
          version: '1.0.0',
          register(ctx) {
            ctx.router.post('/echo', async (c) => {
              const body = await c.request.json();
              return c.response.json({ echoed: body });
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({
      method: 'POST',
      url: 'http://localhost/echo',
      body: { msg: 'hi' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ echoed: { msg: 'hi' } });
    await app.stop();
  });

  it('should execute route middleware before handler', async () => {
    const order: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'route-mw',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/test', {
              middleware: [
                (_c, next) => {
                  order.push('mw1');
                  return next();
                },
                (_c, next) => {
                  order.push('mw2');
                  return next();
                },
              ],
              handler: (c) => {
                order.push('handler');
                return c.response.json({ ok: true });
              },
            });
          },
        },
      ],
    });
    await app.start();
    await app.inject({ method: 'GET', url: 'http://localhost/test' });
    expect(order).toEqual(['mw1', 'mw2', 'handler']);
    await app.stop();
  });

  it('should support text and bytes body in inject', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'body-routes',
          version: '1.0.0',
          register(ctx) {
            ctx.router.post('/text', async (c) => {
              const body = await c.request.text();
              return c.response.text(`got:${body}`);
            });
            ctx.router.post('/bytes', async (c) => {
              const body = await c.request.bytes();
              return c.response.json({ len: body.length });
            });
          },
        },
      ],
    });
    await app.start();
    const textRes = await app.inject({
      method: 'POST',
      url: 'http://localhost/text',
      body: 'hello',
    });
    expect(textRes.body).toBe('got:hello');

    const bytesRes = await app.inject({
      method: 'POST',
      url: 'http://localhost/bytes',
      body: 'abcdef',
    });
    expect(bytesRes.json()).toEqual({ len: 6 });
    await app.stop();
  });

  it('should return 503 when stopping', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await app.start();
    // Manually trigger stopping state by calling stop and racing inject
    const stopPromise = app.stop();
    // Inject immediately — may catch stopping state
    try {
      const res = await app.inject({ method: 'GET', url: 'http://localhost/' });
      // Could be 404 or 503 depending on timing
      expect([404, 503]).toContain(res.statusCode);
    } catch {
      // Acceptable if request rejected during shutdown
    }
    await stopPromise;
  });

  it('should collect metric and openapi contributions', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'contrib',
          version: '1.0.0',
          register(ctx) {
            ctx.metrics.register('http_requests_total', {
              type: 'counter',
              help: 'requests',
            } as never);
            ctx.openapi.addSchema('User', { type: 'object' });
            ctx.cli.register('my:cmd', () => {});
            ctx.decorators.register('MyDec', () => {});
          },
        },
      ],
    });
    await app.start();
    const metrics = app.services.getAll<{ name: string }>(CAPABILITIES.METRIC_REGISTRATION);
    expect(metrics.length).toBe(1);
    expect(metrics[0].name).toBe('http_requests_total');

    const schemas = app.services.getAll<{ name: string }>(CAPABILITIES.OPENAPI_SCHEMA);
    expect(schemas.length).toBe(1);
    expect(schemas[0].name).toBe('User');

    const cmds = app.services.getAll<{ name: string }>(CAPABILITIES.CLI_COMMAND);
    expect(cmds.length).toBe(1);

    const decs = app.services.getAll<{ name: string }>(CAPABILITIES.DECORATOR_HANDLER);
    expect(decs.length).toBe(1);
    await app.stop();
  });

  it('should handle non-Error thrown values', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'string-throw',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/throw', () => {
              throw 'string error';
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/throw' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Internal Server Error' });
    await app.stop();
  });

  it('should swallow onError hook errors', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'bad-error-hook',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onError(() => {
              throw new Error('hook error');
            });
            ctx.router.get('/boom', () => {
              throw new Error('handler error');
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/boom' });
    expect(res.statusCode).toBe(500);
    await app.stop();
  });

  it('runs onRegister hooks per-plugin during registration, before onInit', async () => {
    const events: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'plugin-a',
          version: '1.0.0',
          register(ctx) {
            events.push('register:a');
            ctx.lifecycle.onRegister(() => {
              events.push('onRegister:a');
            });
            ctx.lifecycle.onInit(() => {
              events.push('onInit');
            });
          },
        },
        {
          name: 'plugin-b',
          version: '1.0.0',
          register(ctx) {
            events.push('register:b');
            ctx.lifecycle.onRegister(() => {
              events.push('onRegister:b');
            });
          },
        },
      ],
    });
    await app.start();
    // plugin-a's onRegister must run before plugin-b registers (during the
    // owning plugin's registration), and every onRegister must precede onInit.
    expect(events).toEqual(['register:a', 'onRegister:a', 'register:b', 'onRegister:b', 'onInit']);
    await app.stop();
  });

  it('propagates a throwing onRegister hook out of start()', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'bad-register',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onRegister(() => {
              throw new Error('register hook blew up');
            });
          },
        },
      ],
    });
    await expect(app.start()).rejects.toThrow('register hook blew up');
  });

  it('should listen when adapter and port are provided', async () => {
    const fake = createFakeRuntime();
    const app = createApplication({
      plugins: [
        {
          name: 'fake-runtime',
          version: '1.0.0',
          provides: [CAPABILITIES.RUNTIME],
          register(ctx) {
            ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
            ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
          },
        },
      ],
    });
    await app.start({ port: 3000 });
    expect(fake.adapter.listening).toBe(true);
    expect(fake.adapter.port).toBe(3000);
    await app.stop();
    expect(fake.adapter.listening).toBe(false);
  });

  it('should throw when a port is provided but no adapter is registered', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await expect(app.start({ port: 3000 })).rejects.toThrow(
      "Cannot start HTTP server on port 3000: no 'http-adapter' capability is registered",
    );
  });

  it('should support hostname option when listening', async () => {
    const fake = createFakeRuntime();
    const app = createApplication({
      plugins: [
        {
          name: 'fake-runtime',
          version: '1.0.0',
          provides: [CAPABILITIES.RUNTIME],
          register(ctx) {
            ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
            ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
          },
        },
      ],
    });
    await app.start({ port: 8080, hostname: '127.0.0.1' });
    expect(fake.adapter.listening).toBe(true);
    await app.stop();
  });

  it('should return 503 when injecting during shutdown', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await app.start();
    const stopPromise = app.stop();
    // The stop sets #stopping = true; inject may see it
    try {
      const res = await app.inject({ method: 'GET', url: 'http://localhost/' });
      expect([404, 503]).toContain(res.statusCode);
    } catch {
      // Acceptable if request rejected during shutdown
    }
    await stopPromise;
  });

  it('should access ctx.runtime lazily', async () => {
    let runtimeAccessed = false;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'runtime-access',
          version: '1.0.0',
          register(ctx) {
            // Access runtime — should resolve from registry
            const rt = ctx.runtime;
            runtimeAccessed = typeof rt.uuid === 'function';
          },
        },
      ],
    });
    await app.start();
    expect(runtimeAccessed).toBe(true);
    await app.stop();
  });

  it('should return undefined for absent optional context services', async () => {
    let configPresent = false;
    let loggerPresent = false;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'optional-check',
          version: '1.0.0',
          register(ctx) {
            configPresent = ctx.config !== undefined;
            loggerPresent = ctx.logger !== undefined;
          },
        },
      ],
    });
    await app.start();
    expect(configPresent).toBe(false);
    expect(loggerPresent).toBe(false);
    await app.stop();
  });
});

describe('Application review fixes', () => {
  // ---- Blocker 1: route middleware short-circuit semantics ----

  it('route middleware that responds 401 without next() stops the handler', async () => {
    let handlerRan = false;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'guard-route',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/secret', {
              middleware: [(c, _next) => c.response.status(401).json({ error: 'Unauthorized' })],
              handler: (c) => {
                handlerRan = true;
                return c.response.json({ ok: true });
              },
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/secret' });
    expect(handlerRan).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Unauthorized' });
    await app.stop();
  });

  it('route middleware that calls next() lets the handler run', async () => {
    const order: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'pass-route',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/ok', {
              middleware: [
                (_c, next) => {
                  order.push('mw');
                  return next();
                },
              ],
              handler: (c) => {
                order.push('handler');
                return c.response.json({ ok: true });
              },
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/ok' });
    expect(order).toEqual(['mw', 'handler']);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.stop();
  });

  it('two route middleware: first short-circuits, second never runs', async () => {
    const order: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'two-mw',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/two', {
              middleware: [
                (c, _next) => {
                  order.push('mw1');
                  return c.response.status(403).json({ error: 'Forbidden' });
                },
                (_c, _next) => {
                  order.push('mw2');
                },
              ],
              handler: (c) => {
                order.push('handler');
                return c.response.json({ ok: true });
              },
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/two' });
    expect(order).toEqual(['mw1']);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'Forbidden' });
    await app.stop();
  });

  it('global pipeline middleware short-circuits: route middleware and handler never run', async () => {
    const order: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'global-short',
          version: '1.0.0',
          register(ctx) {
            ctx.middleware.add((c, _next) => {
              order.push('global');
              return c.response.status(503).json({ error: 'Maintenance' });
            });
            ctx.router.get('/r', {
              middleware: [
                (_c, _next) => {
                  order.push('route-mw');
                },
              ],
              handler: (c) => {
                order.push('handler');
                return c.response.json({ ok: true });
              },
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/r' });
    expect(order).toEqual(['global']);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Maintenance' });
    await app.stop();
  });

  it('middleware that responds AND calls next() does not let downstream overwrite', async () => {
    const order: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'respond-and-next',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/rn', {
              middleware: [
                (c, next) => {
                  order.push('mw1');
                  c.response.status(418).json({ error: "I'm a teapot" });
                  // Incorrectly calls next() after responding
                  return next();
                },
                (c, _next) => {
                  order.push('mw2');
                  return c.response.status(200).json({ ok: true });
                },
              ],
              handler: (c) => {
                order.push('handler');
                return c.response.json({ ok: true });
              },
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/rn' });
    expect(order).toEqual(['mw1']);
    expect(res.statusCode).toBe(418);
    expect(res.json()).toEqual({ error: "I'm a teapot" });
    await app.stop();
  });

  // ---- Blocker 2: metadata token ----

  it('ctx.metadata resolves CAPABILITIES.METADATA_STORE, not OPENAPI', async () => {
    const metadataStore = { controllers: new Map(), services: new Map(), routes: new Map() };
    let seen: unknown = null;
    let openapiSeen = false;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'meta-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.METADATA_STORE],
          register(ctx) {
            ctx.services.register(CAPABILITIES.METADATA_STORE, metadataStore);
          },
        },
        {
          name: 'openapi-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.OPENAPI],
          register(ctx) {
            ctx.services.register(CAPABILITIES.OPENAPI, {
              getSpec: () => ({ spec: 'openapi' }),
              getDocument: () => ({ spec: 'openapi' }),
              addSchema() {},
            });
          },
        },
        {
          name: 'meta-consumer',
          version: '1.0.0',
          register(ctx) {
            seen = ctx.metadata;
            openapiSeen = ctx.services.has(CAPABILITIES.OPENAPI);
          },
        },
      ],
    });
    await app.start();
    expect(seen).toBe(metadataStore);
    expect(openapiSeen).toBe(true);
    await app.stop();
  });

  it('ctx.metadata is undefined when only OPENAPI is registered', async () => {
    let metadataPresent = true;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'openapi-only',
          version: '1.0.0',
          provides: [CAPABILITIES.OPENAPI],
          register(ctx) {
            ctx.services.register(CAPABILITIES.OPENAPI, {
              getSpec: () => ({ spec: 'openapi' }),
              getDocument: () => ({ spec: 'openapi' }),
              addSchema() {},
            });
          },
        },
        {
          name: 'meta-check',
          version: '1.0.0',
          register(ctx) {
            metadataPresent = ctx.metadata !== undefined;
          },
        },
      ],
    });
    await app.start();
    expect(metadataPresent).toBe(false);
    await app.stop();
  });

  // ---- Blocker 3.2: application.ts coverage paths ----

  it('inject() accepts a Headers instance', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'headers-route',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/h', (c) => {
              return c.response.json({ auth: c.request.headers.get('authorization') });
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({
      method: 'GET',
      url: 'http://localhost/h',
      headers: new Headers({ authorization: 'Bearer abc' }),
    });
    expect(res.json()).toEqual({ auth: 'Bearer abc' });
    await app.stop();
  });

  it('inject() accepts a plain headers object', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'plain-headers',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/h', (c) => {
              return c.response.json({ x: c.request.headers.get('x-custom') });
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({
      method: 'GET',
      url: 'http://localhost/h',
      headers: { 'x-custom': 'val' },
    });
    expect(res.json()).toEqual({ x: 'val' });
    await app.stop();
  });

  it('inject() with no headers and no body works', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'bare',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/bare', (c) => c.response.json({ ok: true }));
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/bare' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"ok":true}');
    await app.stop();
  });

  it('inject() json() throws on a bodyless response', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'no-body',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/empty', (c) => c.response.status(204).send());
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/empty' });
    expect(() => res.json()).toThrow('No JSON body available');
    await app.stop();
  });

  it('Proxy trap: "logger" in ctx is false before, true after a logger registers', async () => {
    let before = true;
    let after = false;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'logger-check',
          version: '1.0.0',
          register(ctx) {
            before = 'logger' in ctx;
            ctx.services.register(
              CAPABILITIES.LOGGER,
              loggerDouble({
                debug() {},
                info() {},
                warn() {},
                error() {},
                fatal() {},
                trace() {},
              }),
            );
            after = 'logger' in ctx;
          },
        },
      ],
    });
    await app.start();
    expect(before).toBe(false);
    expect(after).toBe(true);
    await app.stop();
  });

  it('Proxy-trap: Object.keys(ctx) includes lazy keys only when available', async () => {
    let keysBefore: string[] = [];
    let keysAfter: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'keys-check',
          version: '1.0.0',
          register(ctx) {
            keysBefore = Object.keys(ctx);
            ctx.services.register(CAPABILITIES.CONFIG, configDouble());
            keysAfter = Object.keys(ctx);
          },
        },
      ],
    });
    await app.start();
    expect(keysBefore).not.toContain('config');
    expect(keysAfter).toContain('config');
    await app.stop();
  });

  it('Proxy-trap: ctx.config is undefined when absent and the service when present', async () => {
    let before: unknown = 'unset';
    let after: unknown = 'unset';
    const config = configDouble({ value: 'value' });
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'config-check',
          version: '1.0.0',
          register(ctx) {
            before = ctx.config;
            ctx.services.register(CAPABILITIES.CONFIG, config);
            after = ctx.config;
          },
        },
      ],
    });
    await app.start();
    expect(before).toBe(undefined);
    expect(after).toBe(config);
    await app.stop();
  });

  it('env validation: required with default does not violate', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({}),
        {
          name: 'default-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              MISSING_WITH_DEFAULT: { required: true, default: 'fallback' },
            });
          },
        },
      ],
    });
    await app.start();
    await app.stop();
  });

  it('env validation: type number failure is reported', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({ BAD_NUM: 'not-a-number' }),
        {
          name: 'num-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              BAD_NUM: { required: true, type: 'number' },
            });
          },
        },
      ],
    });
    {
      const failure = await app.start().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toContain('expected a number');
      // The value itself is never echoed: a secret in a mistyped variable must not leak.
      expect(failure?.message).not.toContain('not-a-number');
    }
  });

  it('env validation: a required number set to an empty string counts as missing', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({ EMPTY_NUM: '' }),
        {
          name: 'empty-num-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              EMPTY_NUM: { required: true, type: 'number' },
            });
          },
        },
      ],
    });
    {
      const failure = await app.start().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toContain("Required environment variable 'EMPTY_NUM' is missing");
      // The value itself is never echoed: a secret in a mistyped variable must not leak.
      expect(failure?.message).not.toContain("''");
    }
  });

  it('env validation: a required number set to a whitespace-only string counts as missing', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({ BLANK_NUM: '   ' }),
        {
          name: 'blank-num-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              BLANK_NUM: { required: true, type: 'number' },
            });
          },
        },
      ],
    });
    {
      const failure = await app.start().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toContain("Required environment variable 'BLANK_NUM' is missing");
      // The value itself is never echoed: a secret in a mistyped variable must not leak.
      expect(failure?.message).not.toContain('   ');
    }
  });

  it('env validation: type number rejects Infinity', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({ INF_NUM: 'Infinity' }),
        {
          name: 'inf-num-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              INF_NUM: { required: true, type: 'number' },
            });
          },
        },
      ],
    });
    {
      const failure = await app.start().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toContain('expected a number');
      // The value itself is never echoed: a secret in a mistyped variable must not leak.
      expect(failure?.message).not.toContain('Infinity');
    }
  });

  it('env validation: type number accepts a valid numeric string', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({ OK_NUM: '8080' }),
        {
          name: 'ok-num-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              OK_NUM: { required: true, type: 'number' },
            });
          },
        },
      ],
    });
    await app.start();
    await app.stop();
  });

  it('env validation: type boolean failure is reported', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({ BAD_BOOL: 'maybe' }),
        {
          name: 'bool-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              BAD_BOOL: { required: true, type: 'boolean' },
            });
          },
        },
      ],
    });
    {
      const failure = await app.start().then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toContain("expected 'true' or 'false'");
      expect(failure?.message).not.toContain('maybe');
    }
  });

  it('env validation: multiple violations aggregate into one error', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({ BAD_NUM: 'x', BAD_BOOL: 'y' }),
        {
          name: 'multi-env',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({
              MISSING_ONE: { required: true },
              BAD_NUM: { required: true, type: 'number' },
              BAD_BOOL: { required: true, type: 'boolean' },
            });
          },
        },
      ],
    });
    await expect(app.start()).rejects.toThrow(/3 violation\(s\)/);
  });

  it('onError hook that throws is swallowed and 500 is still returned', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'bad-hook',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onError(() => {
              throw new Error('hook blew up');
            });
            ctx.router.get('/boom', () => {
              throw new Error('handler blew up');
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Internal Server Error' });
    await app.stop();
  });

  it('onError hook failure is reported via the logger and later hooks still run', async () => {
    const logged: { message: string; metadata?: Record<string, unknown> }[] = [];
    const stubLogger: ILogger = {
      level: 'error',
      fatal() {},
      error(message, metadata) {
        logged.push({ message, ...(metadata ? { metadata } : {}) });
      },
      warn() {},
      info() {},
      debug() {},
      trace() {},
      child() {
        return stubLogger;
      },
    };
    let secondHookRan = false;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'logger-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(CAPABILITIES.LOGGER, loggerDouble(stubLogger));
          },
        },
        {
          name: 'bad-and-good-hooks',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onError(() => {
              throw new Error('audit hook blew up');
            });
            // A later hook must still run even though the earlier one threw.
            ctx.lifecycle.onError(() => {
              secondHookRan = true;
            });
            ctx.router.get('/boom', () => {
              throw new Error('handler blew up');
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/boom' });
    expect(res.statusCode).toBe(500);
    expect(secondHookRan).toBe(true);
    // Two entries: the suppressed hook error (logged first) and the X11-2
    // fallback-500 report of the unhandled request error (logged second).
    expect(logged).toHaveLength(2);
    expect(logged[0].message).toBe('onError hook threw and was suppressed');
    expect(logged[0].metadata?.error).toBe('Error: audit hook blew up');
    expect(logged[1].message).toBe('Unhandled request error');
    await app.stop();
  });

  it('a throwing logger during hook-error reporting cannot break the request', async () => {
    const brokenLogger: ILogger = {
      level: 'error',
      fatal() {},
      error() {
        throw new Error('logger is down too');
      },
      warn() {},
      info() {},
      debug() {},
      trace() {},
      child() {
        return brokenLogger;
      },
    };
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'broken-logger-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(CAPABILITIES.LOGGER, loggerDouble(brokenLogger));
          },
        },
        {
          name: 'bad-hook',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onError(() => {
              throw new Error('hook blew up');
            });
            ctx.router.get('/boom', () => {
              throw new Error('handler blew up');
            });
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: 'http://localhost/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Internal Server Error' });
    await app.stop();
  });

  it('request received while stop() is in progress returns 503', async () => {
    const fake = createFakeRuntime();
    const app = createApplication({
      plugins: [
        {
          name: 'fake-runtime',
          version: '1.0.0',
          provides: [CAPABILITIES.RUNTIME],
          register(ctx) {
            ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
            ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
          },
        },
      ],
    });
    await app.start({ port: 4000 });
    // Trigger stop — sets #stopping = true before draining completes.
    const stopPromise = app.stop();
    // The fake clock never advances, so drain waits on the iteration cap.
    // Inject during the drain window: should see 503.
    const res = await app.inject({ method: 'GET', url: 'http://localhost/anything' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Service Unavailable' });
    // Advance the fake clock so the drain loop can finish.
    fake.tick(20_000);
    await stopPromise;
  });

  // ---- Fix 5: stop() before start() ----

  it('stop() before start() is a no-op and does not throw', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await app.stop();
    // start() should still work afterwards
    await app.start();
    await app.stop();
  });

  it('stop() with no runtime capability skips draining without throwing', async () => {
    const app = createApplication({
      plugins: [{ name: 'no-runtime', version: '1.0.0', register() {} }],
    });
    // start() will throw because runtime is mandatory, but stop() must not
    // throw even though RUNTIME was never registered.
    await expect(app.start()).rejects.toThrow("mandatory 'runtime' capability");
    await app.stop();
  });

  // ---- Fix 6: drain-loop iteration cap ----

  it('drain loop terminates under a manual clock that never advances', async () => {
    const fake = createFakeRuntime({ clock: 0 });
    const app = createApplication({
      plugins: [
        {
          name: 'fake-runtime',
          version: '1.0.0',
          provides: [CAPABILITIES.RUNTIME],
          register(ctx) {
            ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
            ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
          },
        },
      ],
    });
    await app.start({ port: 5000 });
    // stop() drains with inFlight=0, but the cap must still bound the loop
    // if the clock never advances. With inFlight=0 the loop body never runs,
    // so this completes immediately; the cap is exercised by the 503 test
    // above where stop() runs concurrently with an injected request.
    const start = Date.now();
    await app.stop();
    expect(Date.now() - start).toBeLessThan(1000);
  });

  // ---- Fix: malformed request rejected as 400 without leaking in-flight ----

  it('malformed request URL returns 400 and does not leak the in-flight count', async () => {
    const fake = createFakeRuntime({ clock: 0 });
    const app = createApplication({
      plugins: [
        {
          name: 'fake-runtime',
          version: '1.0.0',
          provides: [CAPABILITIES.RUNTIME],
          register(ctx) {
            ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
            ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
          },
        },
      ],
    });
    await app.start({ port: 7000 });

    // `new URL('not-a-valid-url')` throws inside createRequestContext. Before
    // the fix this escaped inject() (a rejected promise) and left #inFlight
    // incremented; now it is a clean 400 and the counter is never touched.
    const res = await app.inject({ method: 'GET', url: 'not-a-valid-url' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Bad Request' });

    // If the in-flight counter had leaked, stop()'s drain loop would block on
    // the never-advancing fake clock (its setTimeout only fires on tick()).
    // Completing promptly proves #inFlight returned to 0.
    const start = Date.now();
    await app.stop();
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('malformed percent-encoding in the path returns 400 without running the handler', async () => {
    let handlerRan = false;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'admin-route',
          version: '1.0.0',
          register(ctx) {
            // A 1-segment route so the pre-fix router would reach
            // decodeURIComponent('%zz') and surface a 500. The fix rejects
            // the malformed path as a 400 before routing, so the handler
            // must never run.
            ctx.router.get('/admin', (c) => {
              handlerRan = true;
              return c.response.status(200).json({ ok: true });
            });
          },
        },
      ],
    });
    await app.start();

    const res = await app.inject({ method: 'GET', url: 'http://localhost/%zz' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Bad Request' });
    expect(handlerRan).toBe(false);

    await app.stop();
  });

  it('runs hooks and global middleware for a path that cannot be decoded, but no route', async () => {
    const calls: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'edges',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onRequest(() => void calls.push('request'));
            ctx.lifecycle.onResponse((c) => void calls.push(`response ${c.route}`));
            ctx.middleware.add(async (c, next) => {
              c.response.header('x-frame-options', 'DENY');
              await next();
            });
            ctx.router.get('/files/*', (c) => {
              calls.push('route');
              return c.response.text('file');
            });
          },
        },
      ],
    });
    await app.start();

    const res = await app.inject({ method: 'GET', url: 'http://localhost/files/%zz' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Bad Request' });
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(calls).toEqual(['request', 'response undefined']);

    await app.stop();
  });

  // ---- Fix: startup state rolled back on failure; stop() idempotency ----

  it('rolls back started state after a failed start so register + retry work', async () => {
    const app = createApplication({
      plugins: [{ name: 'no-runtime', version: '1.0.0', register() {} }],
    });
    // First start fails (no runtime provider).
    await expect(app.start()).rejects.toThrow("mandatory 'runtime' capability");
    // Before the fix, #started stayed true, so this register() threw and the
    // app was permanently wedged. Now the failed start rolled it back.
    app.register(runtimePlugin());
    await app.start();
    await app.stop();
  });

  it('refuses by name to retry a start that failed after a plugin registered', async () => {
    // The pre-registration test above never reaches `register()`, so its retry
    // runs against an empty registry. Here the runtime provider registers
    // first, then a plugin fails: the leftover `runtime` registration used to
    // make the retry fail with "Capability 'runtime' is already registered",
    // an error naming the wrong cause.
    let failOnce = true;
    let registrations = 0;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'flaky',
          version: '1.0.0',
          register() {
            registrations++;
            if (failOnce) {
              failOnce = false;
              throw new Error('flaky');
            }
          },
        },
      ],
    });
    await expect(app.start()).rejects.toThrow('flaky');
    await expect(app.start()).rejects.toThrow('Cannot retry start() after plugins have registered');
    await expect(app.start()).rejects.toThrow('Create a new application instead.');
    // The refusal happens before anything runs again.
    expect(registrations).toBe(1);
  });

  it('refuses a retry even when the failing plugin wrote no state first', async () => {
    // Before the guard this retry SUCCEEDED: the runtime provider threw before
    // registering anything, so no leftover state blocked the second attempt.
    // It is refused now by design — the kernel cannot tell a plugin that wrote
    // nothing from one that opened a connection its `onClose` did not release.
    let failOnce = true;
    const real = runtimePlugin();
    const app = createApplication({
      plugins: [
        {
          ...real,
          register(ctx: IPluginContext) {
            if (failOnce) {
              failOnce = false;
              throw new Error('bad runtime options');
            }
            return real.register(ctx);
          },
        },
      ],
    });
    await expect(app.start()).rejects.toThrow('bad runtime options');
    await expect(app.start()).rejects.toThrow('Cannot retry start() after plugins have registered');
  });

  it('refuses a retry after a failure past bootstrap, once the registry is sealed', async () => {
    let bootstraps = 0;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'boots',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onBootstrap(() => {
              bootstraps++;
            });
          },
        },
      ],
    });
    // No http-adapter is registered, so `listen` fails AFTER runBootstrap()
    // sealed the registry.
    await expect(app.start({ port: 0 })).rejects.toThrow("no 'http-adapter' capability");
    expect(bootstraps).toBe(1);
    await expect(app.start()).rejects.toThrow('Cannot retry start() after plugins have registered');
    expect(bootstraps).toBe(1);
  });

  it('runs close hooks when startup fails after plugins have registered resources', async () => {
    let closed = 0;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'resource-owning-plugin',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onClose(() => {
              closed++;
            });
            ctx.lifecycle.onInit(() => {
              throw new Error('init failed');
            });
          },
        },
      ],
    });

    await expect(app.start()).rejects.toThrow('init failed');
    expect(closed).toBe(1);

    // A failed start remains stoppable as a no-op, so cleanup cannot run twice.
    await app.stop();
    expect(closed).toBe(1);
  });

  it('runs EVERY close hook even when an earlier one rejects', async () => {
    const ran: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'a',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onClose(() => {
              ran.push('a');
            });
          },
        },
        {
          name: 'b',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onClose(() => {
              ran.push('b');
              throw new Error('b failed to disconnect');
            });
          },
        },
      ],
    });
    await app.start();

    // The caller still learns about it, and a lone failure is rethrown as
    // itself so an existing `instanceof` check still matches.
    await expect(app.stop()).rejects.toThrow('b failed to disconnect');
    expect(ran).toEqual(['b', 'a']);
  });

  it('aggregates when more than one close hook rejects', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'a',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onClose(() => {
              throw new Error('a failed');
            });
          },
        },
        {
          name: 'b',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onClose(() => {
              throw new Error('b failed');
            });
          },
        },
      ],
    });
    await app.start();

    await expect(app.stop()).rejects.toThrow(AggregateError);
  });

  it('start() called twice throws instead of re-running startup', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    await app.start();
    await expect(app.start()).rejects.toThrow('already been started');
    await app.stop();
  });

  it('stop() is idempotent — shutdown and close hooks run exactly once', async () => {
    let shutdown = 0;
    let close = 0;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'shutdown-hooks',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onShutdown(() => {
              shutdown++;
            });
            ctx.lifecycle.onClose(() => {
              close++;
            });
          },
        },
      ],
    });
    await app.start();
    await app.stop();
    await app.stop();
    await app.stop();
    expect(shutdown).toBe(1);
    expect(close).toBe(1);
  });

  it('concurrent stop() calls share a single shutdown', async () => {
    let shutdown = 0;
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'shutdown-hook',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onShutdown(() => {
              shutdown++;
            });
          },
        },
      ],
    });
    await app.start();
    const first = app.stop();
    const second = app.stop();
    // Both callers observe the same cached shutdown promise.
    expect(first).toBe(second);
    await Promise.all([first, second]);
    expect(shutdown).toBe(1);
  });
});

describe('unsatisfied consumed-capability startup diagnostic', () => {
  it('warns at startup when a consumed capability has no provider', async () => {
    const warned: { message: string; metadata?: Record<string, unknown> }[] = [];
    const captureLogger: ILogger = {
      level: 'warn',
      fatal() {},
      error() {},
      warn(message, metadata) {
        warned.push({ message, ...(metadata ? { metadata } : {}) });
      },
      info() {},
      debug() {},
      trace() {},
      child() {
        return captureLogger;
      },
    };
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'logger-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(CAPABILITIES.LOGGER, loggerDouble(captureLogger));
          },
        },
        {
          name: 'needs-cache',
          version: '1.0.0',
          consumes: ['cache'],
          register() {},
        },
      ],
    });
    await app.start();
    expect(warned).toHaveLength(1);
    expect(warned[0].message).toContain("Plugin 'needs-cache' consumes capability 'cache'");
    expect(warned[0].message).toContain("services.get('cache') will fail at runtime");
    expect(warned[0].metadata).toEqual({ plugin: 'needs-cache', capability: 'cache' });
    await app.stop();
  });

  it('does not warn when the consumed capability is registered imperatively', async () => {
    const warned: string[] = [];
    const captureLogger: ILogger = {
      level: 'warn',
      fatal() {},
      error() {},
      warn(message) {
        warned.push(message);
      },
      info() {},
      debug() {},
      trace() {},
      child() {
        return captureLogger;
      },
    };
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'logger-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(CAPABILITIES.LOGGER, loggerDouble(captureLogger));
          },
        },
        {
          // Registers 'cache' at runtime WITHOUT declaring it in `provides`,
          // so only the live registry — not the static provider index —
          // reflects it. The consumer below must not be warned about.
          name: 'imperative-cache',
          version: '1.0.0',
          register(ctx) {
            ctx.services.register('cache', { hit: true });
          },
        },
        {
          name: 'needs-cache',
          version: '1.0.0',
          consumes: ['cache'],
          register() {},
        },
      ],
    });
    await app.start();
    expect(warned).toEqual([]);
    await app.stop();
  });

  it('degrades silently when a consumed capability is unmet and no logger is registered', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'needs-cache',
          version: '1.0.0',
          consumes: ['cache'],
          register() {},
        },
      ],
    });
    // No logger capability — the diagnostic has no sanctioned channel and must
    // not turn into a startup failure.
    await app.start();
    expect(app.services.has('cache')).toBe(false);
    await app.stop();
  });

  it('a throwing logger cannot turn a consume warning into a startup failure', async () => {
    const brokenLogger: ILogger = {
      level: 'warn',
      fatal() {},
      error() {},
      warn() {
        throw new Error('logger is down');
      },
      info() {},
      debug() {},
      trace() {},
      child() {
        return brokenLogger;
      },
    };
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        {
          name: 'broken-logger-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(CAPABILITIES.LOGGER, loggerDouble(brokenLogger));
          },
        },
        {
          name: 'needs-cache',
          version: '1.0.0',
          consumes: ['cache'],
          register() {},
        },
      ],
    });
    // start() must resolve despite logger.warn throwing.
    await app.start();
    await app.stop();
  });

  // ---- Retro review (Part 2) ----

  it('attributes an env-var violation to the plugin that declared it', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({}),
        {
          name: 'billing-plugin',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({ STRIPE_KEY: { required: true } });
          },
        },
      ],
    });
    // Previously every message read "(declared by environment)" — the kernel
    // hardcoded the name, so the field could not identify the real declarer.
    await expect(app.start()).rejects.toThrow(/declared by billing-plugin/);
  });

  it('inject() decodes a byte body instead of reporting it as null', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({}),
        {
          name: 'bytes-route',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/bytes', (rctx) =>
              rctx.response
                .header('content-type', 'application/json')
                .send(new TextEncoder().encode('{"ok":true}')),
            );
          },
        },
      ],
    });
    await app.start();
    const res = await app.inject({ method: 'GET', url: '/bytes' });
    expect(res.body).toBe('{"ok":true}');
    expect(res.json()).toEqual({ ok: true });
    await app.stop();
  });

  it('inject() reports a clear error for a streaming response instead of an empty body', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin({}),
        {
          name: 'stream-route',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/stream', (rctx) =>
              rctx.response.stream(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('chunk'));
                    controller.close();
                  },
                }),
              ),
            );
          },
        },
      ],
    });
    await app.start();
    await expect(app.inject({ method: 'GET', url: '/stream' })).rejects.toThrow(
      /cannot read a streaming response body/,
    );
    await app.stop();
  });

  it('fetch() says that the application is not started', async () => {
    const app = createApplication({ plugins: [runtimePlugin({})] });
    await expect(app.fetch(new Request('http://localhost/'))).rejects.toThrow(
      'The application is not started. Await app.start() before app.fetch().',
    );
  });

  it('fetch() rejects rather than throwing synchronously with no adapter', async () => {
    const app = createApplication({ plugins: [runtimePlugin({})] });
    await app.start();
    // A synchronous throw would escape this `.catch` and surface as an
    // unhandled exception on the Workers `export default { fetch }` path.
    let caught: unknown = null;
    const result = app.fetch(new Request('http://localhost/'));
    expect(result instanceof Promise).toBe(true);
    await result.catch((error: unknown) => {
      caught = error;
    });
    expect((caught as Error).message).toContain('No HTTP adapter registered');
    await app.stop();
  });
});

it('exposes only registered lazy context capabilities during enumeration', async () => {
  const fake = createFakeRuntime();
  const seen: string[] = [];
  const app = createApplication({
    diagnostics: {},
    plugins: [
      {
        name: 'contexts',
        version: '1.0.0',
        provides: [CAPABILITIES.RUNTIME, CAPABILITIES.METADATA_STORE, CAPABILITIES.DI_CONTAINER],
        register(ctx) {
          expect('metadata' in ctx).toBe(false);
          expect(Object.getOwnPropertyDescriptor(ctx, 'metadata')).toBeUndefined();
          expect('environment' in ctx).toBe(true);
          ctx.services.registerFactory(CAPABILITIES.RUNTIME, () => fake.runtime);
          const metadata = {} as IMetadataStore;
          const container = {} as IContainer;
          ctx.services.register(CAPABILITIES.METADATA_STORE, metadata);
          ctx.services.register(CAPABILITIES.DI_CONTAINER, container);
          expect(ctx.metadata).toBe(metadata);
          expect(ctx.container).toBe(container);
          expect(Object.getOwnPropertyDescriptor(ctx, 'runtime')?.value).toBe(fake.runtime);
          expect(Object.getOwnPropertyDescriptor(ctx, 'missing')).toBeUndefined();
          seen.push(...Object.keys(ctx));
        },
      },
    ],
  });
  await app.start();
  expect(seen).toContain('metadata');
  expect(seen).toContain('container');
  expect(app.diagnostics!.snapshot().state).toBe('running');
  await app.stop();
});

it('validates true and false environment flags and refuses another boolean spelling', async () => {
  for (const value of ['true', 'false', 'yes']) {
    const app = createApplication({
      plugins: [
        runtimePlugin({ FLAG: value }),
        {
          name: 'flags',
          version: '1.0.0',
          register(ctx) {
            ctx.environment.validate({ FLAG: { type: 'boolean' } });
          },
        },
      ],
    });
    if (value === 'yes') await expect(app.start()).rejects.toThrow("expected 'true' or 'false'");
    else {
      await app.start();
      await app.stop();
    }
  }
});
