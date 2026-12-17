/**
 * Unit tests for MetricsPlugin.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { MetricsPlugin } from '../../src/plugin/metrics-plugin.ts';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin } from '@setu-ts/common';

/**
 * Fake service registry for testing.
 */
class FakeServiceRegistry {
  #services = new Map<string, unknown>();
  #mockAll = new Map<string, unknown[]>();

  register<T>(token: string, service: T): void {
    this.#services.set(token, service);
  }

  get<T>(token: string): T | undefined {
    return this.#services.get(token) as T | undefined;
  }

  getAll<T>(token: string): T[] {
    const mock = this.#mockAll.get(token);
    if (mock) {
      return mock as T[];
    }
    return [];
  }

  setMockAll<T>(token: string, items: T[]): void {
    this.#mockAll.set(token, items as unknown[]);
  }

  has(token: string): boolean {
    return this.#services.has(token);
  }

  unregister(token: string): void {
    this.#services.delete(token);
  }
}

/**
 * Fake plugin context for testing.
 */
function createFakeContext() {
  const services = new FakeServiceRegistry();
  const middleware: Array<{ fn: unknown; priority: number }> = [];
  const routes: Array<{ method: string; path: string; handler?: unknown }> = [];
  const lifecycleHooks: { onInit?: (() => void)[]; onClose?: (() => void)[] } = {
    onInit: [],
    onClose: [],
  };

  return {
    services,
    middleware: {
      add: (fn: unknown, options?: { priority?: number }) => {
        middleware.push({ fn, priority: options?.priority ?? 500 });
      },
    },
    router: {
      get: (path: string, handler: unknown) => {
        routes.push({ method: 'GET', path, handler });
      },
    },
    lifecycle: {
      onInit: (fn: () => void) => {
        lifecycleHooks.onInit?.push(fn);
      },
      onClose: (fn: () => void) => {
        lifecycleHooks.onClose?.push(fn);
      },
    },
    metrics: {
      register: (_name: string, _config: unknown) => {
        // No-op for testing
      },
    },
    health: {
      register: (_name: string, _indicator: unknown) => {
        // No-op for testing
      },
    },
    runtime: {
      platform: () => 'deno' as const,
      version: () => '2.0.0',
      hostname: () => 'test',
      uuid: () => 'test-uuid',
      randomBytes: (n: number) => new Uint8Array(n),
      subtle: {} as SubtleCrypto,
      now: () => Date.now(),
      hrtime: () => Date.now(),
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
      clearTimeout: (h: number) => clearTimeout(h as unknown as number),
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms) as unknown as number,
      clearInterval: (h: number) => clearInterval(h as unknown as number),
      env: {},
      exit: () => {
        throw new Error('exit called');
      },
    },
    logger: undefined,
    middlewareList: middleware,
    routeList: routes,
    lifecycleHooks,
  };
}

describe('MetricsPlugin', () => {
  it('factory returns IPlugin', () => {
    const plugin = MetricsPlugin();

    expect(typeof plugin).toEqual('object');
    expect(typeof plugin.name).toEqual('string');
    expect(typeof plugin.provides).toEqual('object');
  });

  it('name is metrics-plugin', () => {
    const plugin = MetricsPlugin();

    expect(plugin.name).toEqual('metrics-plugin');
  });

  it('provides metrics capability', () => {
    const plugin = MetricsPlugin();

    expect(plugin.provides?.includes(CAPABILITIES.METRICS)).toEqual(true);
  });

  it('priority is 100', () => {
    const plugin = MetricsPlugin();

    expect(plugin.priority).toEqual(100);
  });

  it('register places service under metrics token', async () => {
    const plugin = MetricsPlugin();
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    // The service should be registered
    expect(ctx.services.has(CAPABILITIES.METRICS)).toEqual(true);
  });

  it('default endpoint is /metrics', async () => {
    const plugin = MetricsPlugin();
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    const metricsRoute = ctx.routeList.find((r) => r.path === '/metrics');
    expect(metricsRoute !== undefined).toEqual(true);
  });

  it('custom endpoint is used', async () => {
    const plugin = MetricsPlugin({ endpoint: '/custom-metrics' });
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    const customRoute = ctx.routeList.find((r) => r.path === '/custom-metrics');
    expect(customRoute !== undefined).toEqual(true);
  });

  it('middleware registered at priority 20', async () => {
    const plugin = MetricsPlugin({ defaultMetrics: true, httpMetrics: true });
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    const metricsMiddleware = ctx.middlewareList.find((m) => m.priority === 20);
    expect(metricsMiddleware !== undefined).toEqual(true);
  });

  it('onInit hook drains METRIC_REGISTRATION', async () => {
    const plugin = MetricsPlugin();
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    // Trigger onInit hooks
    for (const hook of ctx.lifecycleHooks.onInit ?? []) {
      hook();
    }

    // The service should be registered
    expect(ctx.services.has(CAPABILITIES.METRICS)).toEqual(true);
  });

  it('route handler executes and returns metrics', async () => {
    const plugin = MetricsPlugin();
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    // Find the metrics route handler
    const metricsRoute = ctx.routeList.find((r) => r.path === '/metrics');
    expect(metricsRoute !== undefined).toEqual(true);
    expect(metricsRoute?.handler !== undefined).toEqual(true);

    // Create a fake context whose response builder records header + status +
    // body, mirroring the kernel's `text()` which sets a default text/plain
    // content-type that the handler must override afterwards.
    const headers = new Map<string, string>();
    let statusCode = 0;
    let bodyText = '';
    const fakeHandlerContext = {
      request: { headers: new Headers() },
      response: {
        header: (key: string, value: string) => {
          headers.set(key.toLowerCase(), value);
          return fakeHandlerContext.response;
        },
        status: (code: number) => {
          statusCode = code;
          return fakeHandlerContext.response;
        },
        text: (body: string) => {
          bodyText = body;
          // Kernel behavior: text() sets its own content-type.
          headers.set('content-type', 'text/plain; charset=utf-8');
          return { __handlerResult: true } as const;
        },
      },
    };

    // Invoke the handler
    const handler = metricsRoute?.handler as (ctx: unknown) => unknown;
    await handler(fakeHandlerContext);

    expect(statusCode).toEqual(200);
    expect(typeof bodyText).toEqual('string');
    // The Prometheus version parameter must survive text()'s clobber.
    expect(headers.get('content-type')).toEqual('text/plain; version=0.0.4; charset=utf-8');
  });

  it('registers the OTLP export with only an endpoint, reading the runtime clock per export', async () => {
    const receiver = (await import('node:http')).createServer((_request, response) => {
      response.writeHead(200);
      response.end(Buffer.alloc(0));
    });
    const lifecycleHooks: { onShutdown: (() => Promise<void>)[] } = { onShutdown: [] };
    let nowCalls = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        receiver.once('error', reject);
        receiver.listen(0, '127.0.0.1', resolve);
      });
      const receiverPort = (receiver.address() as { port: number }).port;
      const ctx = {
        services: new FakeServiceRegistry(),
        middleware: { add: () => {} },
        router: { get: () => {} },
        lifecycle: {
          onInit: () => {},
          onShutdown: (fn: () => Promise<void>) => lifecycleHooks.onShutdown.push(fn),
        },
        runtime: {
          platform: () => 'node' as const,
          version: () => '22.0.0',
          hostname: () => 'test',
          uuid: () => 'test-uuid',
          randomBytes: (n: number) => new Uint8Array(n),
          subtle: {} as SubtleCrypto,
          now: () => {
            nowCalls++;
            return Date.now();
          },
          hrtime: () => Date.now(),
          setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
          clearTimeout: (h: number) => clearTimeout(h as unknown as number),
          setInterval: (fn: () => void, ms: number) => setInterval(fn, ms) as unknown as number,
          clearInterval: (h: number) => clearInterval(h as unknown as number),
          env: {},
        },
        logger: undefined,
      };
      const plugin = MetricsPlugin({
        defaultMetrics: false,
        export: { otlp: { endpoint: `http://127.0.0.1:${receiverPort}/v1/metrics` } },
      });
      await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);
      const service = ctx.services.get<import('@setu-ts/common').IMetricsService>(
        CAPABILITIES.METRICS,
      )!;
      service
        .counter('otlp_clock_total', { help: 'clock probe', labels: [] as readonly string[] })
        .inc();
      // The final export on shutdown reads the runtime clock again: a value
      // captured once at registration would leave the call count unchanged.
      const callsBeforeExport = nowCalls;
      await lifecycleHooks.onShutdown.shift()!();
      expect(nowCalls).toBeGreaterThan(callsBeforeExport);
    } finally {
      try {
        await lifecycleHooks.onShutdown.shift()?.();
      } finally {
        await new Promise<void>((resolve) => receiver.close(() => resolve()));
      }
    }
  });

  it('exemplars resolve the registered telemetry capability on the first observation', async () => {
    const services = new FakeServiceRegistry();
    const active: { current: { traceId: string; spanId: string; traceFlags: string } | undefined } =
      {
        current: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: '01' },
      };
    services.register(CAPABILITIES.TELEMETRY, {
      withSpan: <T>(_n: string, fn: (s: never) => Promise<T>): Promise<T> => fn(undefined as never),
      activeSpanContext: () => active.current,
    });
    const lifecycleHooks: { onInit: (() => void)[] } = { onInit: [] };
    const ctx = {
      services,
      middleware: { add: () => {} },
      router: { get: () => {} },
      lifecycle: {
        onInit: (fn: () => void) => lifecycleHooks.onInit.push(fn),
        onShutdown: () => {},
      },
      runtime: {
        platform: () => 'node' as const,
        version: () => '22.0.0',
        hostname: () => 'test',
        uuid: () => 'test-uuid',
        randomBytes: (n: number) => new Uint8Array(n),
        subtle: {} as SubtleCrypto,
        now: () => Date.now(),
        hrtime: () => Date.now(),
        setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
        clearTimeout: (h: number) => clearTimeout(h as unknown as number),
        setInterval: (fn: () => void, ms: number) => setInterval(fn, ms) as unknown as number,
        clearInterval: (h: number) => clearInterval(h as unknown as number),
      },
      logger: undefined,
    };
    const plugin = MetricsPlugin({ defaultMetrics: false, httpMetrics: false, exemplars: true });
    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);
    for (const hook of lifecycleHooks.onInit) hook();
    const service = services.get<import('@setu-ts/common').IMetricsService>(CAPABILITIES.METRICS)!;
    service.counter('work_total', { help: 'work', labels: [] as readonly string[] }).inc(2);
    const rendered = (service as unknown as { renderOpenMetrics(): string }).renderOpenMetrics();
    expect(rendered).toContain('trace_id=');
  });

  it('refuses an export.otlp option naming an empty endpoint at construction', () => {
    expect(() => MetricsPlugin({ export: { otlp: { endpoint: '' } } })).toThrowError(
      /export\.otlp\.endpoint/,
    );
  });

  it.each([NaN, Infinity, -Infinity, 0, -1, 0.5, 1.5, 2_147_483_648, Number.MAX_SAFE_INTEGER + 1])(
    'refuses an invalid OTLP export interval of %s at construction',
    (intervalMs) => {
      const construct = () =>
        MetricsPlugin({
          export: { otlp: { endpoint: 'http://localhost:4318/v1/metrics', intervalMs } },
        });
      expect(construct).toThrow(RangeError);
      expect(construct).toThrow(/export\.otlp\.intervalMs/);
    },
  );

  it.each([1, 60_000, 2_147_483_647])(
    'accepts an OTLP export interval of %s at construction',
    (intervalMs) => {
      expect(() =>
        MetricsPlugin({
          export: { otlp: { endpoint: 'http://localhost:4318/v1/metrics', intervalMs } },
        }),
      ).not.toThrow();
    },
  );

  it('registers the OTLP export and shuts it down on the lifecycle hook', async () => {
    // A real local receiver: the final export on shutdown must complete, not
    // dial a port that refuses it.
    const http = await import('node:http');
    const received: Buffer[] = [];
    const receiver = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(Buffer.concat(chunks));
        response.writeHead(200, { 'content-type': 'application/x-protobuf' });
        response.end(Buffer.alloc(0));
      });
    });
    const services = new FakeServiceRegistry();
    const lifecycleHooks: { onInit: (() => void)[]; onShutdown: (() => Promise<void>)[] } = {
      onInit: [],
      onShutdown: [],
    };
    try {
      await new Promise<void>((resolve, reject) => {
        receiver.once('error', reject);
        receiver.listen(0, '127.0.0.1', resolve);
      });
      const receiverPort = (receiver.address() as { port: number }).port;
      const ctx = {
        services,
        middleware: { add: () => {} },
        router: { get: () => {} },
        lifecycle: {
          onInit: (fn: () => void) => lifecycleHooks.onInit.push(fn),
          onShutdown: (fn: () => Promise<void>) => lifecycleHooks.onShutdown.push(fn),
        },
        runtime: {
          platform: () => 'node' as const,
          version: () => '22.0.0',
          hostname: () => 'test',
          uuid: () => 'test-uuid',
          randomBytes: (n: number) => new Uint8Array(n),
          subtle: {} as SubtleCrypto,
          now: () => Date.now(),
          hrtime: () => Date.now(),
          setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
          clearTimeout: (h: number) => clearTimeout(h as unknown as number),
          setInterval: (fn: () => void, ms: number) => setInterval(fn, ms) as unknown as number,
          clearInterval: (h: number) => clearInterval(h as unknown as number),
        },
        logger: undefined,
      };
      const plugin = MetricsPlugin({
        defaultMetrics: false,
        export: {
          otlp: {
            endpoint: `http://127.0.0.1:${receiverPort}/v1/metrics`,
            headers: { authorization: 'Bearer probe' },
            intervalMs: 60000,
            serviceName: 'probe-otlp',
          },
        },
      });
      // The OTLP peers load lazily here: the built-in provider is constructed,
      // the producer carries the registry, and the shutdown hook is captured.
      await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);
      expect(lifecycleHooks.onShutdown).toHaveLength(1);
      // The reader's shutdown runs the final collect + export to the receiver,
      // then stops the interval — the plugin's onShutdown is that final export.
      await lifecycleHooks.onShutdown.shift()!();
      expect(received.length).toBeGreaterThanOrEqual(1);
    } finally {
      try {
        await lifecycleHooks.onShutdown.shift()?.();
      } finally {
        await new Promise<void>((resolve) => receiver.close(() => resolve()));
      }
    }
  });

  it('onInit hook with METRIC_REGISTRATION contributions executes registration loop', async () => {
    const plugin = MetricsPlugin();
    const ctx = createFakeContext();

    // Mock getAll to return METRIC_REGISTRATION contributions
    const mockRegistrations = [
      { name: 'test_counter', config: { type: 'counter' as const, help: 'Test counter' } },
      { name: 'test_gauge', config: { type: 'gauge' as const, help: 'Test gauge' } },
    ];
    (ctx.services as FakeServiceRegistry).setMockAll(
      CAPABILITIES.METRIC_REGISTRATION,
      mockRegistrations,
    );

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    // Trigger onInit hooks - this will execute the registration loop
    for (const hook of ctx.lifecycleHooks.onInit ?? []) {
      hook();
    }

    // The service should be registered
    expect(ctx.services.has(CAPABILITIES.METRICS)).toEqual(true);
  });

  it('onInit hook materializes custom metrics from options', async () => {
    const plugin = MetricsPlugin({
      customMetrics: [
        { type: 'counter' as const, name: 'custom_counter', help: 'A custom counter' },
      ],
    });
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    // Trigger onInit hooks
    for (const hook of ctx.lifecycleHooks.onInit ?? []) {
      hook();
    }

    // The service should be registered
    expect(ctx.services.has(CAPABILITIES.METRICS)).toEqual(true);
  });

  it('httpMetrics disabled skips middleware', async () => {
    const plugin = MetricsPlugin({ defaultMetrics: true, httpMetrics: false });
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    // No middleware should be registered at priority 20
    const metricsMiddleware = ctx.middlewareList.find((m) => m.priority === 20);
    expect(metricsMiddleware).toEqual(undefined);
  });

  it('defaultMetrics disabled skips collectors + middleware but keeps the scrape route', async () => {
    const plugin = MetricsPlugin({ defaultMetrics: false });
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    // No metrics middleware registered.
    const metricsMiddleware = ctx.middlewareList.find((m) => m.priority === 20);
    expect(metricsMiddleware).toEqual(undefined);

    // The scrape route is registered independently of defaultMetrics.
    const metricsRoute = ctx.routeList.find((r) => r.path === '/metrics');
    expect(metricsRoute !== undefined).toEqual(true);
  });

  it('customQuantiles option is accepted', async () => {
    const plugin = MetricsPlugin({
      defaultBuckets: [1, 5, 10],
      defaultQuantiles: [0.25, 0.5, 0.75],
    });
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    expect(ctx.services.has(CAPABILITIES.METRICS)).toEqual(true);
  });

  it('all options disabled still registers route', async () => {
    const plugin = MetricsPlugin({
      defaultMetrics: false,
      httpMetrics: false,
      customMetrics: [],
    });
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    // Route should still be registered
    const metricsRoute = ctx.routeList.find((r) => r.path === '/metrics');
    expect(metricsRoute !== undefined).toEqual(true);

    // No middleware should be registered
    const metricsMiddleware = ctx.middlewareList.find((m) => m.priority === 20);
    expect(metricsMiddleware).toEqual(undefined);
  });

  it('defaultBuckets option is accepted', async () => {
    const plugin = MetricsPlugin({
      defaultBuckets: [0.1, 0.5, 1, 5],
    });
    const ctx = createFakeContext();

    await plugin.register(ctx as unknown as Parameters<IPlugin['register']>[0]);

    expect(ctx.services.has(CAPABILITIES.METRICS)).toEqual(true);
  });
});
