/**
 * The names a route's guards require are checked when the application starts: a strategy
 * nothing configured refuses the start, an unknown role or permission is warned about once.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  ILogger,
  IPlugin,
  IPluginContext,
  MiddlewareFunction,
  RouteHandler,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  AuthPlugin,
  AuthPluginConfigurationError,
  requireAllPermissions,
  requireAnyRole,
  requireAuth,
  requirePermission,
  requireRole,
} from '../../src/index.ts';

const SECRET = 'names-at-start-secret-at-least-32-chars';

/** A plugin that registers a logger collecting what it is told at `warn`. */
function loggerPlugin(
  sink: string[],
  warn: ILogger['warn'] = (message) => {
    sink.push(message);
  },
): IPlugin {
  const silent = (): void => {};
  const logger = {
    level: 'warn' as const,
    fatal: silent,
    error: silent,
    warn,
    info: silent,
    debug: silent,
    trace: silent,
    child: () => logger,
  };
  return {
    name: 'test-logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx: IPluginContext) {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

let started: IKernelApplication | undefined;

afterEach(async () => {
  await started?.stop().catch(() => {});
  started = undefined;
});

/** A handler that answers an empty object: the scans never run a route. */
const handler: RouteHandler = (ctx) => ctx.response.json({});

/** A middleware that carries no security brand. */
const passthrough: MiddlewareFunction = async (_ctx, next) => {
  await next();
};

/** Starts the application, answering the rejection instead of throwing. */
function start(app: IKernelApplication): Promise<unknown> {
  return app.start().then(
    () => {
      started = app;
      return undefined;
    },
    (caught: unknown) => caught,
  );
}

/** The message of what `start()` rejected with, after checking it is an error. */
function messageOf(error: unknown): string {
  expect(error).toBeInstanceOf(Error);
  return error instanceof Error ? error.message : String(error);
}

describe('names a route requires, checked at start', () => {
  describe('strategies', () => {
    it('refuse the start when a route accepts one nothing configured, naming route, name and known names', async () => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({
            jwt: { secret: SECRET },
            apiKey: { validate: () => Promise.resolve(null) },
          }),
        ],
      });
      app.router.get('/saml-only', {
        middleware: [requireAuth({ strategies: ['saml'] })],
        handler,
      });
      const error = await start(app);
      expect(error).toBeInstanceOf(AuthPluginConfigurationError);
      const message = messageOf(error);
      expect(message).toContain("route GET /saml-only requires a strategy named 'saml'");
      expect(message).toContain('configured strategies: jwt, api-key');
      expect(message).toContain('auth-plugin');
    });

    it('lists every route and every unknown name in the one refusal', async () => {
      const app = createApplication({
        plugins: [RuntimePlugin(), AuthPlugin({ jwt: { secret: SECRET } })],
      });
      app.router.get('/one', {
        middleware: [requireAuth({ strategies: ['saml', 'oidc'] })],
        handler,
      });
      app.router.post('/two', {
        middleware: [
          requireAuth({ strategies: ['jwt'] }),
          requireAuth({ strategies: ['passkey'] }),
        ],
        handler,
      });
      const message = messageOf(await start(app));
      expect(message).toContain("route GET /one requires a strategy named 'saml', 'oidc'");
      expect(message).toContain("route POST /two requires a strategy named 'passkey'");
      expect(message).not.toContain("named 'jwt'");
    });

    it('are not refused once every route names a configured strategy', async () => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({
            jwt: { secret: SECRET },
            apiKey: { validate: () => Promise.resolve(null) },
            strategies: [{ name: 'passkey', authenticate: () => Promise.resolve(null) }],
          }),
        ],
      });
      app.router.get('/any', {
        middleware: [requireAuth({ strategies: ['jwt', 'api-key', 'passkey'] })],
        handler,
      });
      expect(await start(app)).toBeUndefined();
    });

    it('are not checked while another service is registered under the authentication capability', async () => {
      // Another plugin replaced the service, so the strategies it authenticates with are
      // not these names.
      const replacement: IPlugin = {
        name: 'other-auth',
        version: '1.0.0',
        dependencies: [CAPABILITIES.AUTH],
        register(ctx: IPluginContext) {
          ctx.services.register(
            CAPABILITIES.AUTH,
            {
              authenticate: () => Promise.resolve(null),
              verifyCredentials: () => Promise.resolve(null),
            },
            { override: true },
          );
        },
      };
      const app = createApplication({
        plugins: [RuntimePlugin(), AuthPlugin({ jwt: { secret: SECRET } }), replacement],
      });
      app.router.get('/whatever', {
        middleware: [requireAuth({ strategies: ['not-configured'] })],
        handler,
      });
      expect(await start(app)).toBeUndefined();
    });
  });

  describe('an inherited role that is not configured', () => {
    it('refuses registration, naming both roles and every problem in one error', async () => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({
            jwt: { secret: SECRET },
            rbac: {
              roles: {
                viewer: {},
                editor: { inherits: ['ghost'] },
                admin: { inherits: ['phantom', 'viewer'] },
              },
            },
          }),
        ],
      });
      const error = await start(app);
      expect(error).toBeInstanceOf(AuthPluginConfigurationError);
      const message = messageOf(error);
      expect(message).toContain("rbac role 'editor' inherits 'ghost'");
      expect(message).toContain("rbac role 'admin' inherits 'phantom'");
      expect(message).not.toContain("'viewer'");
    });

    it('refuses `constructor` and `toString`, which a plain object only inherits', async () => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({
            jwt: { secret: SECRET },
            rbac: { roles: { admin: { inherits: ['toString'] } } },
          }),
        ],
      });
      const message = messageOf(await start(app));
      expect(message).toContain("rbac role 'admin' inherits 'toString'");
    });

    it('accepts a configured parent, whatever it is called', async () => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({
            jwt: { secret: SECRET },
            rbac: {
              roles: {
                toString: { permissions: ['x'] },
                constructor: { permissions: ['y'] },
                admin: { inherits: ['toString', 'constructor'] },
              },
            },
          }),
        ],
      });
      expect(await start(app)).toBeUndefined();
    });
  });

  describe('roles and permissions nothing defines', () => {
    /** Starts an application with `roles` and the given route registrations. */
    function build(
      roles: NonNullable<Parameters<typeof AuthPlugin>[0]['rbac']>['roles'],
      sink: string[],
    ) {
      return createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({ jwt: { secret: SECRET }, rbac: { roles } }),
          loggerPlugin(sink),
        ],
      });
    }

    it('are reported in ONE warning for the whole application, one route per name', async () => {
      const sink: string[] = [];
      const app = build({ admin: {} }, sink);
      app.router.get('/first', { middleware: [requireRole('ghost')], handler });
      app.router.post('/second', { middleware: [requireRole('ghost')], handler });
      app.router.get('/third', { middleware: [requirePermission('widgets:edit')], handler });
      expect(await start(app)).toBeUndefined();
      const lines = sink.filter((line) => line.includes('auth-plugin'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("role 'ghost' (route GET /first)");
      expect(lines[0]).toContain("permission 'widgets:edit' (route GET /third)");
      // The second route naming the known-unknown role adds nothing.
      expect(lines[0]).not.toContain('/second');
    });

    it('stay a warning: the routes are served and refused as before', async () => {
      const sink: string[] = [];
      const app = build({ admin: {} }, sink);
      app.router.get('/ghostly', { middleware: [requireRole('ghost')], handler });
      expect(await start(app)).toBeUndefined();
      expect(sink).toHaveLength(1);
      const response = await app.inject({ method: 'GET', url: 'http://localhost/ghostly' });
      expect(response.statusCode).toBe(401);
    });

    it('are not reported when every name is configured', async () => {
      const sink: string[] = [];
      const app = build({ admin: { permissions: ['users:read'] }, viewer: {} }, sink);
      app.router.get('/a', { middleware: [requireRole('admin')], handler });
      app.router.get('/b', { middleware: [requireAnyRole(['viewer', 'admin'])], handler });
      app.router.get('/c', { middleware: [requirePermission('users:read')], handler });
      app.router.get('/d', { middleware: [requireAllPermissions(['users:read'])], handler });
      app.router.get('/e', { middleware: [requireAuth({ strategies: ['jwt'] })], handler });
      expect(await start(app)).toBeUndefined();
      expect(sink).toEqual([]);
    });

    it('treat every permission as granted once a role grants the wildcard, but no role', async () => {
      const sink: string[] = [];
      const app = build({ admin: { permissions: ['*'] }, viewer: {} }, sink);
      app.router.get('/any-permission', {
        middleware: [requireAllPermissions(['users:delete', 'anything:else'])],
        handler,
      });
      expect(await start(app)).toBeUndefined();
      expect(sink).toEqual([]);

      const other: string[] = [];
      const withGhost = build({ admin: { permissions: ['*'] } }, other);
      withGhost.router.get('/ghost-role', { middleware: [requireRole('ghost')], handler });
      expect(await start(withGhost)).toBeUndefined();
      expect(other).toHaveLength(1);
      expect(other[0]).toContain("role 'ghost' (route GET /ghost-role)");
    });

    it('are not reported without rbac', async () => {
      const sink: string[] = [];
      const app = createApplication({
        plugins: [RuntimePlugin(), AuthPlugin({ jwt: { secret: SECRET } }), loggerPlugin(sink)],
      });
      app.router.get('/a', { middleware: [requireRole('ghost')], handler });
      app.router.get('/b', { middleware: [requirePermission('nothing')], handler });
      expect(await start(app)).toBeUndefined();
      expect(sink).toEqual([]);
    });

    it('are not checked while another service is registered under the authorization capability', async () => {
      const sink: string[] = [];
      const replacement: IPlugin = {
        name: 'other-authorization',
        version: '1.0.0',
        dependencies: [CAPABILITIES.AUTHORIZATION],
        register(ctx: IPluginContext) {
          ctx.services.register(
            CAPABILITIES.AUTHORIZATION,
            {
              hasRole: () => false,
              hasPermission: () => false,
              hasAnyRole: () => false,
              hasAllPermissions: () => false,
            },
            { override: true },
          );
        },
      };
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({ jwt: { secret: SECRET }, rbac: { roles: { admin: {} } } }),
          replacement,
          loggerPlugin(sink),
        ],
      });
      app.router.get('/a', { middleware: [requireRole('ghost')], handler });
      expect(await start(app)).toBeUndefined();
      expect(sink).toEqual([]);
    });

    it('treat `constructor` and `toString` as undefined unless they are configured roles', async () => {
      const sink: string[] = [];
      const app = build({ admin: {} }, sink);
      app.router.get('/a', { middleware: [requireRole('constructor')], handler });
      app.router.get('/b', { middleware: [requireAnyRole(['toString'])], handler });
      expect(await start(app)).toBeUndefined();
      expect(sink).toHaveLength(1);
      expect(sink[0]).toContain("role 'constructor' (route GET /a)");
      expect(sink[0]).toContain("role 'toString' (route GET /b)");

      const configured: string[] = [];
      const named = build(
        { admin: {}, constructor: {}, toString: { permissions: ['valueOf'] } },
        configured,
      );
      named.router.get('/c', {
        middleware: [requireRole('constructor'), requireAnyRole(['toString'])],
        handler,
      });
      named.router.get('/d', { middleware: [requirePermission('valueOf')], handler });
      await started?.stop();
      started = undefined;
      expect(await start(named)).toBeUndefined();
      expect(configured).toEqual([]);
    });

    it('are read from a route group too, and middleware without a brand is passed over', async () => {
      const sink: string[] = [];
      const app = build({ admin: {} }, sink);
      app.router.get('/grouped', {
        middleware: [passthrough],
        middlewareGroups: {
          // The first group member carries no security brand at all.
          groups: { staff: [passthrough, requireRole('ghost')] },
          select: () => ['staff'],
        },
        handler,
      });
      expect(await start(app)).toBeUndefined();
      expect(sink).toHaveLength(1);
      expect(sink[0]).toContain("role 'ghost' (route GET /grouped)");
    });

    it('do not stop the start when the logger fails or is missing', async () => {
      // A logger whose `warn` throws.
      const throwing = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({ jwt: { secret: SECRET }, rbac: { roles: { admin: {} } } }),
          loggerPlugin([], () => {
            throw new Error('sink closed');
          }),
        ],
      });
      throwing.router.get('/a', { middleware: [requireRole('ghost')], handler });
      expect(await start(throwing)).toBeUndefined();
      await started?.stop();
      started = undefined;

      // No logger at all.
      const bare = createApplication({
        plugins: [
          RuntimePlugin(),
          AuthPlugin({ jwt: { secret: SECRET }, rbac: { roles: { admin: {} } } }),
        ],
      });
      bare.router.get('/a', { middleware: [requireRole('ghost')], handler });
      expect(await start(bare)).toBeUndefined();
    });
  });
});
