/**
 * The `onWarning` channel (M143l §3.6 "Warning channel", §3.16): the plugin
 * wires the registered `CAPABILITIES.LOGGER` service's `warn` into the
 * generator; a warning fires at most once per distinct message per service
 * instance; an unset `onWarning` (a standalone `OpenApiGenerator` user) never
 * throws when a warning would fire.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { CAPABILITIES } from '@setu-ts/common';
import type { IApplication, ILogger, IPluginContext, RouteInfo } from '@setu-ts/common';
import { OpenApiPlugin } from '../../src/plugin/openapi-plugin.ts';
import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';
import type { OpenApiService } from '../../src/services/openapi-service.ts';
import type { IOpenApiService } from '../../src/interfaces/openapi-service.ts';

/**
 * A minimal Router mock, mirroring `openapi-plugin.test.ts`.
 */
class Router {
  readonly routes: Array<{ method: string; path: string; handler: unknown }> = [];

  get(path: string, handler: unknown): void {
    this.routes.push({ method: 'GET', path, handler });
  }

  post(path: string, handler: unknown): void {
    this.routes.push({ method: 'POST', path, handler });
  }

  put(path: string, handler: unknown): void {
    this.routes.push({ method: 'PUT', path, handler });
  }

  patch(path: string, handler: unknown): void {
    this.routes.push({ method: 'PATCH', path, handler });
  }

  delete(path: string, handler: unknown): void {
    this.routes.push({ method: 'DELETE', path, handler });
  }

  head(path: string, handler: unknown): void {
    this.routes.push({ method: 'HEAD', path, handler });
  }

  options(path: string, handler: unknown): void {
    this.routes.push({ method: 'OPTIONS', path, handler });
  }

  match(method: string, path: string): unknown | null {
    const route = this.routes.find((r) => r.method === method && r.path === path);
    return route?.handler ?? null;
  }

  listRoutes(): readonly RouteInfo[] {
    return this.routes.map((r) => ({
      method: r.method as RouteInfo['method'],
      path: r.path,
      definition:
        typeof r.handler === 'function'
          ? { handler: r.handler as RouteInfo['definition']['handler'] }
          : (r.handler as RouteInfo['definition']),
    }));
  }
}

function buildContext(): {
  ctx: IPluginContext;
  router: Router;
  services: Map<unknown, unknown>;
} {
  const router = new Router();
  const services = new Map<unknown, unknown>();
  const serviceRegistry = {
    register: (token: unknown, value: unknown): void => {
      services.set(token, value);
    },
    registerFactory: (): void => {},
    get: (token: unknown): unknown => services.get(token),
    getAll: (): unknown[] => [],
    has: (token: unknown): boolean => services.has(token),
    unregister: (token: unknown): void => {
      services.delete(token);
    },
  };
  const ctx = {
    services: serviceRegistry,
    middleware: { add: (): void => {} },
    router,
    environment: { validate: (): void => {} },
    health: { register: (): void => {} },
    metrics: { register: (): void => {} },
    lifecycle: {
      onInit: (): void => {},
      onBootstrap: (): void => {},
      onStopping: (): void => {},
      onShutdown: (): void => {},
    },
    runtime: {
      now: () => 0,
      hrtime: () => 0,
      platform: () => 'node',
      version: () => '18.0.0',
      hostname: () => 'localhost',
      uuid: () => 'test-uuid',
      randomBytes: () => new Uint8Array(32),
      subtle: {} as Crypto['subtle'],
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      env: {},
      exit: (() => {
        throw new Error('exit called');
      }) as () => never,
      fs: {
        readFile: () => Promise.resolve(new Uint8Array([1, 2, 3])),
      } as unknown as IPluginContext['runtime']['fs'],
    },
    app: {
      router,
      services: serviceRegistry,
      middleware: { add: (): void => {} },
      register: (): void => {},
      start: async (): Promise<void> => {},
      stop: async (): Promise<void> => {},
    } as unknown as IApplication,
  } as unknown as IPluginContext;
  return { ctx, router, services };
}

describe('the onWarning channel (§3.6, §3.16)', () => {
  it('wires the registered logger warn, firing once per message per service instance', async () => {
    const warnings: string[] = [];
    const fakeLogger = {
      warn: (message: string): void => {
        warnings.push(message);
      },
    } as unknown as ILogger;
    const { ctx, router, services } = buildContext();
    services.set(CAPABILITIES.LOGGER, fakeLogger);

    await OpenApiPlugin({ swagger: false }).register(ctx);
    // A reserved header (Authorization) is the warning trigger; the count and
    // emit passes both see it, so dedup must collapse to one call.
    router.post('/warn', {
      handler: () => undefined,
      schema: { headers: z.object({ Authorization: z.string() }) },
    });

    const service = services.get(CAPABILITIES.OPENAPI) as IOpenApiService;
    service.getSpec();
    service.getSpec(); // Cached — no rebuild, no second warning.

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('/warn');
  });

  it('fires at most once per message per SERVICE instance, across an addSchema rebuild and several documents', async () => {
    const warnings: string[] = [];
    const { ctx, router } = buildContext();
    // A user-supplied onWarning is honoured and deduplicated at the service
    // level: each build makes a fresh generator (and a fresh per-generator
    // dedup), so only the service-level dedup keeps an addSchema rebuild and
    // the named documents from repeating the message.
    await OpenApiPlugin({
      swagger: false,
      onWarning: (message: string): void => {
        warnings.push(message);
      },
      documents: {
        v1: { prefixes: ['/api/v1'] },
        v2: { prefixes: ['/api/v2'] },
      },
    }).register(ctx);
    router.post('/api/v1/warn', {
      handler: () => undefined,
      schema: { headers: z.object({ Authorization: z.string() }) },
    });

    const service = ctx.services.get(CAPABILITIES.OPENAPI) as OpenApiService;
    service.getSpec(); // First build: one warning.
    service.addSchema('x', z.object({ id: z.string() }));
    service.getSpec(); // Rebuild: the same message must NOT repeat.
    service.getDocument('v1'); // A document build: still no repeat.
    service.getDocument('v2');

    expect(warnings.filter((message) => message.includes('/warn'))).toHaveLength(1);
  });

  it('wires the logger warn only when no user-supplied onWarning is given', async () => {
    const logged: string[] = [];
    const warned: string[] = [];
    const fakeLogger = {
      warn: (message: string): void => {
        logged.push(message);
      },
    } as unknown as ILogger;
    const { ctx, router, services } = buildContext();
    services.set(CAPABILITIES.LOGGER, fakeLogger);
    // A user-supplied onWarning wins; the logger's warn is not wired.
    await OpenApiPlugin({
      swagger: false,
      onWarning: (message: string): void => {
        warned.push(message);
      },
    }).register(ctx);
    router.post('/warn', {
      handler: () => undefined,
      schema: { headers: z.object({ Authorization: z.string() }) },
    });
    (services.get(CAPABILITIES.OPENAPI) as IOpenApiService).getSpec();
    expect(warned).toHaveLength(1);
    expect(logged).toHaveLength(0);
  });

  it('does not throw when onWarning is unset and a warning would fire', () => {
    const generator = new OpenApiGenerator({ title: 'T', version: '1' });
    const route: RouteInfo = {
      method: 'POST',
      path: '/no-logger',
      definition: {
        handler: () => {
          throw new Error('not used');
        },
        schema: { headers: z.object({ Authorization: z.string(), 'x-keep': z.string() }) },
      },
    };
    expect(() => generator.generate([route])).not.toThrow();
    const op = (
      generator.generate([route]).paths['/no-logger'] as unknown as
        | {
            post?: { parameters?: readonly { name: string }[] };
          }
        | undefined
    )?.post;
    // The reserved header is dropped, the non-reserved one is kept, and no
    // warning callback exists to throw on.
    expect(op?.parameters?.some((p) => p.name === 'Authorization')).toBe(false);
    expect(op?.parameters?.some((p) => p.name === 'x-keep')).toBe(true);
  });
});
