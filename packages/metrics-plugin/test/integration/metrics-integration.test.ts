/**
 * Integration tests for the metrics plugin — driven through a REAL kernel
 * application (`createApplication` + `app.inject`), so the middleware runs
 * inside the kernel's actual onion pipeline and error path. A fake plugin
 * context cannot prove the collector survives a thrown request or that it
 * sits outside a short-circuiting middleware — both are properties of the
 * real pipeline (§3.6 / C5).
 *
 * @module
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';

import type {
  IHistogram,
  ILogger,
  IPlugin,
  IPluginContext,
  IRequestContext,
} from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { MetricsPlugin } from '../../src/index.ts';
import type { IMetricsService } from '@setu-ts/common';
import type { Counter } from '../../src/metrics/counter.ts';
import type { Gauge } from '../../src/metrics/gauge.ts';

/** Resolves the concrete service so tests can read metric values back. */
function metricsOf(app: ReturnType<typeof createApplication>): IMetricsService {
  return app.services.get(CAPABILITIES.METRICS);
}

describe('Metrics integration (through the real kernel pipeline)', () => {
  it('registers a resolvable IMetricsService under the metrics token', async () => {
    const app = createApplication({ plugins: [RuntimePlugin(), MetricsPlugin()] });
    await app.start();

    expect(app.services.has(CAPABILITIES.METRICS)).toBe(true);
    const service = metricsOf(app);
    expect(typeof service.counter).toBe('function');

    await app.stop();
  });

  it('GET /metrics returns Prometheus 0.0.4 text with the exposition body', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin(),
        {
          name: 'seed-metric',
          version: '1.0.0',
          register(ctx: IPluginContext): void {
            ctx.lifecycle.onInit(() => {
              const service = ctx.services.get(CAPABILITIES.METRICS);
              service.counter('users_total', { help: 'Total users' }).inc(3);
            });
          },
        },
      ],
    });
    await app.start();

    const res = await app.inject({ method: 'GET', url: 'http://localhost/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(res.body).toContain('# TYPE users_total counter');
    expect(res.body).toContain('users_total 3');

    await app.stop();
  });

  it('a successful request is counted and leaves the active gauge at 0', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin(),
        {
          name: 'work-route',
          version: '1.0.0',
          register(ctx: IPluginContext): void {
            ctx.router.get('/work', (c: IRequestContext) =>
              c.response.status(200).json({ ok: true }),
            );
          },
        },
      ],
    });
    await app.start();

    const res = await app.inject({ method: 'GET', url: 'http://localhost/work' });
    expect(res.statusCode).toBe(200);

    const service = metricsOf(app);
    const requests = service.get('http_requests_total') as Counter;
    const active = service.get('http_active_requests') as Gauge;
    expect(requests.getValue({ method: 'GET', status: '200', route: '/work' })).toBe(1);
    expect(active.getValue()).toBe(0);

    await app.stop();
  });

  it('a thrown handler yields a 500 AND leaves the active gauge at 0 (no leak)', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin(),
        {
          name: 'boom-route',
          version: '1.0.0',
          register(ctx: IPluginContext): void {
            ctx.router.get('/boom', (): never => {
              throw new Error('handler blew up');
            });
          },
        },
      ],
    });
    await app.start();

    const res = await app.inject({ method: 'GET', url: 'http://localhost/boom' });
    expect(res.statusCode).toBe(500);

    const service = metricsOf(app);
    const active = service.get('http_active_requests') as Gauge;
    const errors = service.get('http_request_errors_total') as Counter;
    const requests = service.get('http_requests_total') as Counter;

    // The blocker: the gauge must not be stuck at 1 after a thrown request.
    // (Read via the service rather than a /metrics scrape — a scrape is itself
    // an in-flight request, so the rendered gauge would legitimately read 1.)
    expect(active.getValue()).toBe(0);
    expect(errors.getValue({ method: 'GET', status: '500', route: '/boom' })).toBe(1);
    expect(requests.getValue({ method: 'GET', status: '500', route: '/boom' })).toBe(1);

    await app.stop();
  });

  it('counts a request short-circuited by an outer middleware — proving metrics is outermost', async () => {
    // A middleware at priority 300 responds 401 WITHOUT calling next(). Because
    // MetricsMiddleware registers at 20 (outermost), it still wraps this stage
    // and records the request. At the ARCHITECTURE table's mistaken 700 the
    // request would never reach metrics and this assertion would fail.
    let handlerCalls = 0;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin(),
        {
          name: 'guard-route',
          version: '1.0.0',
          register(ctx: IPluginContext): void {
            ctx.middleware.add(
              (c: IRequestContext) => c.response.status(401).json({ error: 'unauthorized' }),
              { priority: 300, name: 'fake-auth' },
            );
            ctx.router.get('/guarded', (c: IRequestContext) => {
              handlerCalls++;
              return c.response.status(200).json({ ok: true });
            });
          },
        },
      ],
    });
    await app.start();

    const res = await app.inject({ method: 'GET', url: 'http://localhost/guarded' });

    // Short-circuit: the 401 stands and the route handler never ran.
    expect(res.statusCode).toBe(401);
    expect(handlerCalls).toBe(0);

    // Placement: the request was still counted by the outer metrics middleware.
    // It never reached a route.
    const requests = metricsOf(app).get('http_requests_total') as Counter;
    expect(requests.getValue({ method: 'GET', status: '401', route: 'unmatched' })).toBe(1);

    await app.stop();
  });

  it('defaultBuckets governs the built-in HTTP duration histogram', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), MetricsPlugin({ defaultBuckets: [0.1, 0.2, 0.3] })],
    });
    await app.start();

    const duration = metricsOf(app).get('http_request_duration_seconds') as IHistogram;
    expect(duration.buckets).toContain(0.1);
    expect(duration.buckets).toContain(0.3);
    expect(duration.buckets).not.toContain(10);

    await app.stop();
  });

  it('custom metrics from options are materialized at onInit', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin({
          customMetrics: [{ name: 'custom_counter', type: 'counter', help: 'Custom counter' }],
        }),
      ],
    });
    await app.start();

    const metric = metricsOf(app).get('custom_counter');
    expect(metric).toBeDefined();
    expect(metric?.type).toBe('counter');

    await app.stop();
  });
});

describe('the service name of the OTLP export', () => {
  /** Starts an application that exports to a local collector, and reads the name it got. */
  async function exportedName(plugins: (endpoint: string) => IPlugin[]): Promise<string[]> {
    const bodies: string[] = [];
    const collector = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        bodies.push(body);
        response.end('{}');
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const { port } = collector.address() as AddressInfo;
    const app = createApplication({
      plugins: [RuntimePlugin(), ...plugins(`http://127.0.0.1:${port}/v1/metrics`)],
    });
    try {
      await app.start();
      app.services.get(CAPABILITIES.METRICS).counter('orders_total').inc(1);
      await app.stop();
    } finally {
      await new Promise<void>((resolve) => collector.close(() => resolve()));
    }
    return bodies.map(
      (body) =>
        (
          JSON.parse(body) as {
            resourceMetrics: {
              resource: { attributes: { key: string; value: { stringValue: string } }[] };
            }[];
          }
        ).resourceMetrics[0]!.resource.attributes.find((a) => a.key === 'service.name')!.value
          .stringValue,
    );
  }

  const metrics = (endpoint: string, serviceName?: string) =>
    MetricsPlugin({
      export: { otlp: { endpoint, ...(serviceName === undefined ? {} : { serviceName }) } },
    });
  const telemetry: IPlugin = {
    name: 'telemetry',
    version: '1.0.0',
    provides: [CAPABILITIES.TELEMETRY],
    register(ctx) {
      ctx.services.register(CAPABILITIES.TELEMETRY, {
        serviceName: 'orders',
        withSpan: () => Promise.reject(new Error('unused')),
      });
    },
  };

  it("is the telemetry service's, whichever plugin is listed first", async () => {
    expect(await exportedName((endpoint) => [metrics(endpoint), telemetry])).toEqual(['orders']);
    expect(await exportedName((endpoint) => [telemetry, metrics(endpoint)])).toEqual(['orders']);
  });

  it('is the option when it is given', async () => {
    expect(await exportedName((endpoint) => [telemetry, metrics(endpoint, 'billing')])).toEqual([
      'billing',
    ]);
  });
});

describe('an OTLP collector that is down', () => {
  it("is one warning in the application's log", async () => {
    const lines: unknown[][] = [];
    const nothing = (): void => {};
    const logger = {
      debug: nothing,
      info: nothing,
      error: nothing,
      warn: (...line: unknown[]) => lines.push(line),
    } as unknown as ILogger;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          name: 'recording-logger',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register: (ctx) => {
            ctx.services.register(CAPABILITIES.LOGGER, logger);
          },
        },
        MetricsPlugin({
          export: { otlp: { endpoint: 'http://127.0.0.1:9/v1/metrics', intervalMs: 20 } },
        }),
      ],
    });
    await app.start();
    app.services.get(CAPABILITIES.METRICS).counter('orders_total').inc(1);
    await expect.poll(() => lines.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await app.stop().catch(nothing);
    expect(lines).toEqual([
      [
        expect.stringContaining('Metrics could not be exported'),
        expect.objectContaining({ endpoint: 'http://127.0.0.1:9' }),
      ],
    ]);
  }, 30_000);
});
