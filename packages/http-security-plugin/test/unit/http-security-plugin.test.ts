import { describe, expect, it } from 'vitest';

import type {
  IMiddlewareApi,
  IPluginContext,
  IRuntimeServices,
  MiddlewareFunction,
  HttpMethod,
} from '@setu-ts/common';
import { HttpSecurityPlugin } from '../../src/plugin/http-security-plugin.ts';
import type { CorsOptions } from '../../src/middleware/cors-middleware.ts';
import { corsMiddleware } from '../../src/middleware/cors-middleware.ts';
import { createFakeContext } from '../fixtures/fake-request-context.ts';
import manifest from '../../deno.json' with { type: 'json' };

describe('HttpSecurityPlugin', () => {
  function createFakePluginContext(): {
    ctx: IPluginContext;
    middlewareAdded: Array<{ fn: unknown; options: { priority?: number; name?: string } }>;
  } {
    const middlewareAdded: Array<{ fn: unknown; options: { priority?: number; name?: string } }> =
      [];

    const middlewareApi: IMiddlewareApi = {
      add: (fn: unknown, options?: { priority?: number; name?: string }) => {
        middlewareAdded.push({ fn, options: options ?? {} });
      },
    };

    const runtime: IRuntimeServices = {
      platform: () => 'deno' as const,
      version: () => 'test',
      hostname: () => 'localhost',
      now: () => 0,
      hrtime: () => 0,
      setTimeout: () => ({ id: 0 }),
      clearTimeout: () => {},
      setInterval: () => ({ id: 0 }),
      clearInterval: () => {},
      uuid: () => 'test-uuid',
      randomBytes: (length: number) => new Uint8Array(length),
      subtle: globalThis.crypto?.subtle,
      env: {},
      exit: () => {
        throw new Error('exit called');
      },
    };

    const ctx: IPluginContext = {
      services: {
        register: () => {},
        registerFactory: () => {},
        get: <T>(): T => runtime as T,
        getAll: () => [],
        has: () => true,
        unregister: () => false,
      },
      middleware: middlewareApi,
      router: {
        get: () => {},
        post: () => {},
        put: () => {},
        patch: () => {},
        delete: () => {},
        head: () => {},
        options: () => {},
        group: () => {},
        urlFor: () => '',
        methodFor: () => 'GET' as HttpMethod,
        prefixesVersionsInPaths: () => true,
        listRoutes: () => [],
      },
      environment: { validate: () => {} },
      health: { register: () => {} },
      metrics: { register: () => {} },
      openapi: { addSchema: () => {} },
      decorators: { register: () => {} },
      cli: { register: () => {} },
      lifecycle: {
        onRegister: () => {},
        onInit: () => {},
        onBootstrap: () => {},
        onRequest: () => {},
        onResponse: () => {},
        onError: () => {},
        onStopping: () => {},
        onShutdown: () => {},
        onClose: () => {},
      },
      runtime,
      app: {
        register: () => ctx.app,
        start: async () => {},
        stop: async () => {},
        fetch: () => Promise.resolve(new Response('mock')),
        router: {} as IPluginContext['router'],
        middleware: middlewareApi,
        services: {} as IPluginContext['services'],
      },
    };

    return { ctx, middlewareAdded };
  }

  describe('plugin identity', () => {
    it('has correct name and version', () => {
      const plugin = HttpSecurityPlugin();
      expect(plugin.name).toBe('http-security-plugin');
      expect(plugin.version).toBe(manifest.version);
    });

    it('does not provide capability tokens', () => {
      const plugin = HttpSecurityPlugin();
      expect(plugin.provides).toBeUndefined();
    });

    it('register() does not throw with empty options', () => {
      const { ctx } = createFakePluginContext();
      const plugin = HttpSecurityPlugin();
      expect(() => plugin.register(ctx)).not.toThrow();
    });
  });

  describe('default options (no config)', () => {
    it('registers only security-headers middleware', () => {
      const { ctx, middlewareAdded } = createFakePluginContext();
      const plugin = HttpSecurityPlugin();
      plugin.register(ctx);

      expect(middlewareAdded).toHaveLength(1);
      expect(middlewareAdded[0].options.name).toBe('SecurityHeadersMiddleware');
      expect(middlewareAdded[0].options.priority).toBe(10);
    });
  });

  describe('opt-in concerns', () => {
    it('registers CORS when cors option present', () => {
      const { ctx, middlewareAdded } = createFakePluginContext();
      const plugin = HttpSecurityPlugin({ cors: { origin: 'https://example.com' } });
      plugin.register(ctx);

      const corsEntry = middlewareAdded.find((m) => m.options.name === 'CorsMiddleware');
      expect(corsEntry).toBeDefined();
      expect(corsEntry!.options.priority).toBe(125);
    });

    it('registers CSRF when csrf option present', () => {
      const { ctx, middlewareAdded } = createFakePluginContext();
      const plugin = HttpSecurityPlugin({ csrf: {} });
      plugin.register(ctx);

      const csrfEntry = middlewareAdded.find((m) => m.options.name === 'CsrfMiddleware');
      expect(csrfEntry).toBeDefined();
      expect(csrfEntry!.options.priority).toBe(270);
    });

    it('registers request-size when requestSize option present', () => {
      const { ctx, middlewareAdded } = createFakePluginContext();
      const plugin = HttpSecurityPlugin({ requestSize: { maxBodySize: 500_000 } });
      plugin.register(ctx);

      const sizeEntry = middlewareAdded.find((m) => m.options.name === 'RequestSizeMiddleware');
      expect(sizeEntry).toBeDefined();
      expect(sizeEntry!.options.priority).toBe(180);
    });

    it('registers IP security when ipSecurity option present', () => {
      const { ctx, middlewareAdded } = createFakePluginContext();
      const plugin = HttpSecurityPlugin({ ipSecurity: { trustProxy: true } });
      plugin.register(ctx);

      const ipEntry = middlewareAdded.find((m) => m.options.name === 'IpSecurityMiddleware');
      expect(ipEntry).toBeDefined();
      expect(ipEntry!.options.priority).toBe(120);
    });
  });

  describe('enabled: false on present blocks', () => {
    it('CORS enabled: false still registers but middleware is pass-through', () => {
      const { ctx, middlewareAdded } = createFakePluginContext();
      const plugin = HttpSecurityPlugin({ cors: { enabled: false } });
      plugin.register(ctx);

      const corsEntry = middlewareAdded.find((m) => m.options.name === 'CorsMiddleware');
      expect(corsEntry).toBeDefined();
    });
  });

  describe('all concerns enabled', () => {
    it('registers all five middleware', () => {
      const { ctx, middlewareAdded } = createFakePluginContext();
      const plugin = HttpSecurityPlugin({
        cors: { origin: 'https://example.com' },
        csrf: {},
        requestSize: {},
        ipSecurity: {},
      });
      plugin.register(ctx);

      expect(middlewareAdded).toHaveLength(5);

      const names = middlewareAdded.map((m) => m.options.name);
      expect(names).toContain('SecurityHeadersMiddleware');
      expect(names).toContain('CorsMiddleware');
      expect(names).toContain('CsrfMiddleware');
      expect(names).toContain('RequestSizeMiddleware');
      expect(names).toContain('IpSecurityMiddleware');
    });

    it('priorities are correct', () => {
      const { ctx, middlewareAdded } = createFakePluginContext();
      const plugin = HttpSecurityPlugin({
        cors: {},
        csrf: {},
        requestSize: {},
        ipSecurity: {},
      });
      plugin.register(ctx);

      const byName = new Map(middlewareAdded.map((m) => [m.options.name, m.options.priority]));
      expect(byName.get('IpSecurityMiddleware')).toBe(120);
      expect(byName.get('RequestSizeMiddleware')).toBe(180);
      expect(byName.get('CorsMiddleware')).toBe(125);
      expect(byName.get('SecurityHeadersMiddleware')).toBe(10);
      expect(byName.get('CsrfMiddleware')).toBe(270);
    });
  });

  describe('both entry points share one implementation', () => {
    it('CORS via plugin and via standalone factory behaves identically under non-default options', async () => {
      const corsOptions: CorsOptions = {
        origin: ['https://app.example.com'],
        credentials: true,
        exposedHeaders: ['X-Request-Id'],
      };

      // Entry point 1: the middleware the plugin registers
      const { ctx: pluginCtx, middlewareAdded } = createFakePluginContext();
      HttpSecurityPlugin({ cors: corsOptions }).register(pluginCtx);
      const viaPlugin = middlewareAdded.find((m) => m.options.name === 'CorsMiddleware')!
        .fn as MiddlewareFunction;

      // Entry point 2: the standalone factory
      const viaFactory = corsMiddleware(corsOptions);

      const request = {
        method: 'GET' as const,
        headers: { Origin: 'https://app.example.com' },
      };
      const first = createFakeContext({ request });
      const second = createFakeContext({ request });

      await viaPlugin(first.ctx, () => {
        first.nextCalled.push(true);
        return Promise.resolve();
      });
      await viaFactory(second.ctx, () => {
        second.nextCalled.push(true);
        return Promise.resolve();
      });

      expect(first.nextCalled).toHaveLength(1);
      expect(second.nextCalled).toHaveLength(1);
      expect(Object.fromEntries(first.response.headers)).toEqual(
        Object.fromEntries(second.response.headers),
      );
      expect(first.response.headers.get('access-control-allow-origin')).toBe(
        'https://app.example.com',
      );
      expect(first.response.headers.get('access-control-allow-credentials')).toBe('true');
      expect(first.response.headers.get('access-control-expose-headers')).toBe('X-Request-Id');
    });
  });
});
