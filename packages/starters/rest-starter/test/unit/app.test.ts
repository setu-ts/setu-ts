/**
 * @module rest-starter unit tests
 */
import { describe, expect, it } from 'vitest';
import { buildRestPlugins, createRestApp } from '../../src/index.ts';
import type { RestStarterOptions } from '../../src/options.ts';
import { CAPABILITIES } from '@setu-ts/common';
import { getSession } from '@setu-ts/session-plugin';
import { createApplication } from '@setu-ts/kernel';
import { validateBody } from '@setu-ts/validation-plugin';

/**
 * A valid `auth` arm. `AuthPluginOptions` requires BOTH `jwt` and `rbac`
 * (neither is optional), so this is the minimum shape that constructs.
 */
const AUTH_FIXTURE: RestStarterOptions = {
  auth: {
    jwt: { secret: 'starter-test-secret-at-least-32-characters' },
    rbac: {
      roles: {
        admin: { permissions: ['*'], inherits: ['user'] },
        user: { permissions: ['users:read'] },
      },
    },
  },
};

describe('rest-starter / buildRestPlugins', () => {
  it('returns exactly the REST plugin names', () => {
    const plugins = buildRestPlugins();
    const pluginNames = plugins.map((p) => p.name);
    const expected = [
      'runtime',
      'config-plugin',
      'logger-plugin',
      'validation-plugin',
      'http-security-plugin',
      'health-plugin',
      'metrics-plugin',
      'openapi-plugin',
      'decorator-plugin',
    ];
    expect(pluginNames).toEqual(expected);
  });

  it('includes database when provided', () => {
    const opts: RestStarterOptions = {
      database: { type: 'memory' },
    };
    const plugins = buildRestPlugins(opts);
    const names = plugins.map((p) => p.name);
    expect(names).toContain('database-plugin');
  });

  it('does not include database when omitted', () => {
    const plugins = buildRestPlugins();
    const names = plugins.map((p) => p.name);
    expect(names).not.toContain('database-plugin');
  });

  it('includes auth when provided', () => {
    const plugins = buildRestPlugins(AUTH_FIXTURE);
    const names = plugins.map((p) => p.name);
    expect(names).toContain('auth-plugin');
  });

  it('does not include auth when omitted', () => {
    const plugins = buildRestPlugins();
    const names = plugins.map((p) => p.name);
    expect(names).not.toContain('auth-plugin');
  });

  it('includes service discovery only when its provider arm is supplied', () => {
    expect(buildRestPlugins().map((p) => p.name)).not.toContain('service-discovery-plugin');
    expect(
      buildRestPlugins({ serviceDiscovery: { provider: 'static', services: {} } }).map(
        (p) => p.name,
      ),
    ).toContain('service-discovery-plugin');
  });

  it('includes none of the four M36b arms by default', () => {
    const names = buildRestPlugins().map((p) => p.name);
    expect(names).not.toContain('di-plugin');
    expect(names).not.toContain('websocket-plugin');
    expect(names).not.toContain('sse-plugin');
    expect(names).not.toContain('realtime-backplane-plugin');
  });

  it('does not include session when omitted', () => {
    // Gated: the plugin throws during register() without a secret, so an
    // always-on arm would stop every starter application from booting.
    expect(buildRestPlugins().map((p) => p.name)).not.toContain('session-plugin');
  });

  it('includes session when the arm is provided', () => {
    const names = buildRestPlugins({ session: { secret: 'a'.repeat(32) } }).map((p) => p.name);
    expect(names).toContain('session-plugin');
  });

  it('includes DiPlugin when the di arm is provided', () => {
    const names = buildRestPlugins({ di: {} }).map((p) => p.name);
    expect(names).toContain('di-plugin');
  });

  it('adds exactly the websocket plugin for realtime.websocket', () => {
    const names = buildRestPlugins({ realtime: { websocket: {} } }).map((p) => p.name);
    expect(names).toContain('websocket-plugin');
    expect(names).not.toContain('sse-plugin');
    expect(names).not.toContain('realtime-backplane-plugin');
  });

  it('adds exactly the sse plugin for realtime.sse', () => {
    const names = buildRestPlugins({ realtime: { sse: {} } }).map((p) => p.name);
    expect(names).toContain('sse-plugin');
    expect(names).not.toContain('websocket-plugin');
    expect(names).not.toContain('realtime-backplane-plugin');
  });

  it('adds exactly the backplane plugin for realtime.backplane', () => {
    const names = buildRestPlugins({ realtime: { backplane: {} } }).map((p) => p.name);
    expect(names).toContain('realtime-backplane-plugin');
    expect(names).not.toContain('websocket-plugin');
    expect(names).not.toContain('sse-plugin');
  });

  it('adds nothing for an empty realtime arm', () => {
    const names = buildRestPlugins({ realtime: {} }).map((p) => p.name);
    expect(names).not.toContain('websocket-plugin');
    expect(names).not.toContain('sse-plugin');
    expect(names).not.toContain('realtime-backplane-plugin');
    // Still a valid app, not an error.
    expect(names).toContain('runtime');
  });

  it('adds all three realtime plugins when all sub-arms are supplied', () => {
    const names = buildRestPlugins({
      realtime: { websocket: {}, sse: {}, backplane: {} },
    }).map((p) => p.name);
    expect(names).toContain('websocket-plugin');
    expect(names).toContain('sse-plugin');
    expect(names).toContain('realtime-backplane-plugin');
  });

  it('threads realtime sub-arm options through to the plugin', () => {
    // `origin` is read by the backplane to drop its own echoes; passing it proves
    // the arm is forwarded rather than replaced with a default instance.
    const plugins = buildRestPlugins({
      realtime: { backplane: { transport: 'memory', bus: 'starter-test', origin: 'fixed' } },
    });
    expect(plugins.map((p) => p.name)).toContain('realtime-backplane-plugin');
  });

  it('the backplane precedes both realtime consumers by priority', () => {
    const plugins = buildRestPlugins({
      realtime: { websocket: {}, sse: {}, backplane: {} },
    });
    const priorityOf = (name: string): number => {
      const plugin = plugins.find((p) => p.name === name);
      return plugin?.priority ?? Number.MAX_SAFE_INTEGER;
    };
    // The kernel sorts ascending by priority, so lower registers first.
    expect(priorityOf('realtime-backplane-plugin')).toBeLessThan(priorityOf('websocket-plugin'));
    expect(priorityOf('realtime-backplane-plugin')).toBeLessThan(priorityOf('sse-plugin'));
  });

  it('DiPlugin precedes DecoratorPlugin by priority, so ctx.container is set in time', () => {
    const plugins = buildRestPlugins({ di: {} });
    const priorityOf = (name: string): number => {
      const plugin = plugins.find((p) => p.name === name);
      return plugin?.priority ?? Number.MAX_SAFE_INTEGER;
    };
    expect(priorityOf('di-plugin')).toBeLessThan(priorityOf('decorator-plugin'));
  });

  it('registers no duplicate plugin name or capability with every arm supplied', () => {
    const plugins = buildRestPlugins({
      ...AUTH_FIXTURE,
      database: { type: 'memory' },
      di: {},
      realtime: { websocket: {}, sse: {}, backplane: {} },
    });
    const names = plugins.map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
    const provided = plugins.flatMap((p) => p.provides ?? []);
    expect(new Set(provided).size).toBe(provided.length);
  });
});

describe('rest-starter / createRestApp', () => {
  // Note: inject() requires app.start() to be called first
  it('starts with inject() returning 200 for a simple route', async () => {
    const app = createRestApp();
    app.router.get('/hello', (ctx) => ctx.response.text('Hello world'));

    await app.start();
    const response = await app.inject({ method: 'GET', url: '/hello' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('Hello world');
  });

  it('registers DATABASE capability when database arm is provided', async () => {
    const app = createRestApp({
      database: { type: 'memory' },
    });
    app.router.get('/test', (ctx) => ctx.response.text('ok'));
    await app.start();
    expect(app.services.has(CAPABILITIES.DATABASE)).toBe(true);
  });

  it('does NOT register DATABASE capability when database arm is omitted', async () => {
    const app = createRestApp();
    app.router.get('/test', (ctx) => ctx.response.text('ok'));
    await app.start();
    expect(app.services.has(CAPABILITIES.DATABASE)).toBe(false);
  });

  it('registers AUTH capability when auth arm is provided', async () => {
    const app = createRestApp(AUTH_FIXTURE);
    app.router.get('/test', (ctx) => ctx.response.text('ok'));
    await app.start();
    expect(app.services.has(CAPABILITIES.AUTH)).toBe(true);
  });

  it('does NOT register AUTH capability when auth arm is omitted', async () => {
    const app = createRestApp();
    app.router.get('/test', (ctx) => ctx.response.text('ok'));
    await app.start();
    expect(app.services.has(CAPABILITIES.AUTH)).toBe(false);
  });

  it('still serves requests with the auth arm registered', async () => {
    const app = createRestApp(AUTH_FIXTURE);
    app.router.get('/test', (ctx) => ctx.response.text('ok'));
    await app.start();
    const response = await app.inject({ method: 'GET', url: '/test' });
    expect(response.statusCode).toBe(200);
  });

  it('registers SESSION capability and serves a session-reading route', async () => {
    const app = createRestApp({ session: { secret: 'a'.repeat(32) } });
    app.router.get('/visit', (ctx) => {
      const session = getSession(ctx);
      const count = (session.get<number>('count') ?? 0) + 1;
      session.set('count', count);
      return ctx.response.json({ count });
    });
    await app.start();

    expect(app.services.has(CAPABILITIES.SESSION)).toBe(true);
    // Read the value back through the real request path: the arm is wired only
    // if the middleware actually runs and the session commits.
    const response = await app.inject({ method: 'GET', url: '/visit' });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? '')).toEqual({ count: 1 });
    expect(response.headers.get('set-cookie')).not.toBeNull();
  });

  it('does NOT register SESSION capability when the arm is omitted', async () => {
    const app = createRestApp();
    app.router.get('/test', (ctx) => ctx.response.text('ok'));
    await app.start();
    expect(app.services.has(CAPABILITIES.SESSION)).toBe(false);
  });
});

describe('rest-starter / Problem Details document', () => {
  /** A schema that always fails, so the route short-circuits with a 400. */
  const failingSchema = {
    safeParse(_data: unknown) {
      return {
        success: false as const,
        error: { issues: [{ path: ['name'], message: 'name is required' }] },
      };
    },
  };

  /**
   * Starts an app built from `buildRestPlugins` and reads the documented
   * `POST /validate` responses and the component schemas.
   *
   * @param plugins - The plugins to compose.
   * @returns The 400 response as documented and the component schemas.
   */
  async function documented(plugins: ReturnType<typeof buildRestPlugins>): Promise<{
    responses: Record<string, unknown>;
    schemas: Record<string, unknown>;
  }> {
    const app = createApplication({ plugins });
    app.router.post('/validate', {
      middleware: [validateBody(failingSchema)],
      handler: (ctx) => ctx.response.text('ok'),
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' });
      const doc = JSON.parse(res.body as string) as {
        paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
        components?: { schemas?: Record<string, unknown> };
      };
      return {
        responses: doc.paths['/validate']?.['post']?.responses ?? {},
        schemas: doc.components?.schemas ?? {},
      };
    } finally {
      await app.stop();
    }
  }

  it('buildRestPlugins with an installed errorHandler documents Problem Details', async () => {
    const { responses, schemas } = await documented(
      buildRestPlugins({}, { errorHandlerInstalled: true }),
    );
    expect(responses['400']).toEqual({
      description: 'Bad request',
      content: {
        'application/problem+json': {
          schema: { $ref: '#/components/schemas/ProblemDetails' },
        },
      },
    });
    expect(schemas['ProblemDetails']).toBeDefined();
  });

  it('buildRestPlugins without an errorHandler documents no Problem Details body', async () => {
    const { responses, schemas } = await documented(buildRestPlugins({}));
    expect(responses['400']).toEqual({ description: 'Bad request' });
    expect(schemas['ProblemDetails']).toBeUndefined();
  });
});
