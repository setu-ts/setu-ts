/**
 * Exemplar integration: through a REAL kernel application — a route
 * observed inside an active (fake-activated) span records its exemplar, and
 * `/metrics` serves the OpenMetrics 1.0.0 exposition when `Accept` prefers it
 * and the unchanged 0.0.4 text otherwise, with `Vary: Accept`.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import type { ISpan, ITelemetryService } from '@setu-ts/common';
import { CAPABILITIES, TELEMETRY_SPAN_KEY } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { MetricsPlugin } from '../../src/index.ts';

const SAMPLED = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: '01' };
const UNSAMPLED = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: '00' };

/**
 * A telemetry service whose active span context the test controls. This is the
 * read the metrics plugin resolves lazily on the first observation; no real
 * OTel provider is needed to prove the join.
 */
function fakeTelemetry(active: {
  current: typeof SAMPLED | typeof UNSAMPLED | undefined;
}): ITelemetryService {
  const span: ISpan = {
    setAttribute: () => span,
    setAttributes: () => span,
    setStatus: () => {},
    recordException: () => {},
    end: () => {},
    spanContext: () => SAMPLED,
  };
  return {
    withSpan: <T>(_name: string, fn: (s: ISpan) => Promise<T>): Promise<T> => fn(span),
    activeSpanContext: () => active.current,
  } as unknown as ITelemetryService;
}

const OPENMETRICS_ACCEPT = 'application/openmetrics-text; version=1.0.0';

describe('exemplars integration', () => {
  it('a route observed under a sampled span records its exemplar, served over OpenMetrics', async () => {
    const active: { current: typeof SAMPLED | typeof UNSAMPLED | undefined } = {
      current: SAMPLED,
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin({ exemplars: true, httpMetrics: false }),
        {
          name: 'fake-telemetry',
          version: '1.0.0',
          register(ctx) {
            ctx.services.register<ITelemetryService>(CAPABILITIES.TELEMETRY, fakeTelemetry(active));
          },
        },
        {
          name: 'observe',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/work', (c) => {
              const service = c.services.get(CAPABILITIES.METRICS);
              service
                .counter('work_total', { help: 'work done', labels: [] as readonly string[] })
                .inc(2);
              return c.response.status(200).text('done');
            });
          },
        },
      ],
    });
    await app.start();

    const res = await app.inject({
      method: 'GET',
      url: 'http://localhost/work',
      headers: { accept: OPENMETRICS_ACCEPT },
    });
    expect(res.statusCode).toBe(200);

    const metrics = await app.inject({
      method: 'GET',
      url: 'http://localhost/metrics',
      headers: { accept: OPENMETRICS_ACCEPT },
    });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.headers.get('content-type')).toBe(
      'application/openmetrics-text; version=1.0.0; charset=utf-8',
    );
    expect(metrics.headers.get('vary')).toBe('Accept');
    const body = metrics.body ?? '';
    expect(body).toContain('# TYPE work counter');
    expect(body).toContain(
      'work_total 2 # {trace_id="' + 'a'.repeat(32) + '",span_id="' + 'b'.repeat(16) + '"} 2',
    );
    expect(body.endsWith('# EOF\n')).toBe(true);

    await app.stop();
  });

  it('no exemplar without the telemetry capability, and 0.0.4 stays the default', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin({ exemplars: true, httpMetrics: false }),
        {
          name: 'observe',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/work', (c) => {
              const service = c.services.get(CAPABILITIES.METRICS);
              service
                .counter('work_total', { help: 'work done', labels: [] as readonly string[] })
                .inc(2);
              return c.response.status(200).text('done');
            });
          },
        },
      ],
    });
    await app.start();

    await app.inject({ method: 'GET', url: 'http://localhost/work' });
    const metrics = await app.inject({ method: 'GET', url: 'http://localhost/metrics' });
    // No Accept preference: the 0.0.4 text, unchanged, with Vary: Accept.
    expect(metrics.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(metrics.headers.get('vary')).toBe('Accept');
    expect(metrics.body).toContain('# TYPE work_total counter');
    expect(metrics.body).toContain('work_total 2');
    expect(metrics.body).not.toContain('trace_id');
    expect(metrics.body).not.toContain('# EOF');

    await app.stop();
  });

  it('an unsampled active span records no exemplar', async () => {
    const active: { current: typeof SAMPLED | typeof UNSAMPLED | undefined } = {
      current: UNSAMPLED,
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin({ exemplars: true, httpMetrics: false }),
        {
          name: 'fake-telemetry',
          version: '1.0.0',
          register(ctx) {
            ctx.services.register<ITelemetryService>(CAPABILITIES.TELEMETRY, fakeTelemetry(active));
          },
        },
        {
          name: 'observe',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/work', (c) => {
              const service = c.services.get(CAPABILITIES.METRICS);
              service
                .counter('work_total', { help: 'work done', labels: [] as readonly string[] })
                .inc(2);
              return c.response.status(200).text('done');
            });
          },
        },
      ],
    });
    await app.start();

    await app.inject({ method: 'GET', url: 'http://localhost/work' });
    const metrics = await app.inject({
      method: 'GET',
      url: 'http://localhost/metrics',
      headers: { accept: OPENMETRICS_ACCEPT },
    });
    expect(metrics.body ?? '').toContain('# TYPE work counter');
    expect(metrics.body).toContain('work_total 2\n');
    expect(metrics.body).not.toContain('trace_id');

    await app.stop();
  });
});

describe('exemplars — two spans, two observations, two distinct exemplars', () => {
  it('the second observation under a second span replaces the exemplar with the new ids', async () => {
    const active: { current: typeof SAMPLED | undefined } = { current: SAMPLED };
    const second = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: '01' };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin({ exemplars: true, httpMetrics: false }),
        {
          name: 'fake-telemetry',
          version: '1.0.0',
          register(ctx) {
            ctx.services.register(CAPABILITIES.TELEMETRY, {
              withSpan: <T>(_name: string, fn: (s: never) => Promise<T>): Promise<T> =>
                fn(undefined as never),
              activeSpanContext: () => active.current,
            });
          },
        },
        {
          name: 'observe',
          version: '1.0.0',
          register(ctx) {
            ctx.router.get('/work/:n', (c) => {
              const n = Number(c.params.n);
              if (n === 2) active.current = second;
              const service = c.services.get(CAPABILITIES.METRICS);
              service
                .counter(`work${n}_total`, { help: 'work', labels: [] as readonly string[] })
                .inc(n);
              return c.response.status(200).text('done');
            });
          },
        },
      ],
    });
    await app.start();

    const one = await app.inject({ method: 'GET', url: 'http://localhost/work/1' });
    expect(one.statusCode).toBe(200);
    const afterOne = await app.inject({
      method: 'GET',
      url: 'http://localhost/metrics',
      headers: { accept: OPENMETRICS_ACCEPT },
    });
    expect(afterOne.body ?? '').toContain(
      `work1_total 1 # {trace_id="${'a'.repeat(32)}",span_id="${'b'.repeat(16)}"} 1`,
    );

    // The second observation runs under the SECOND span; the exemplar moves.
    const two = await app.inject({ method: 'GET', url: 'http://localhost/work/2' });
    expect(two.statusCode).toBe(200);
    const afterTwo = await app.inject({
      method: 'GET',
      url: 'http://localhost/metrics',
      headers: { accept: OPENMETRICS_ACCEPT },
    });
    expect(afterTwo.body ?? '').toContain(
      `work2_total 2 # {trace_id="${'c'.repeat(32)}",span_id="${'d'.repeat(16)}"} 2`,
    );

    await app.stop();
  });
});

describe('exemplars — the built-in HTTP metrics', () => {
  // The telemetry middleware runs inside the collector, so its span has ended
  // when the collector records and nothing is active any more.
  async function scrape(
    sampled: boolean,
    path: string,
  ): Promise<{ body: string; traceId: string }> {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin({ exemplars: true }),
        {
          name: 'fake-telemetry',
          version: '1.0.0',
          register(ctx) {
            const span = {
              spanContext: () => (sampled ? SAMPLED : UNSAMPLED),
            } as unknown as ISpan;
            ctx.middleware.add(
              async (c, next) => {
                c.state.set(TELEMETRY_SPAN_KEY, span);
                await next();
              },
              { priority: 30, name: 'telemetry-middleware' },
            );
            ctx.services.register<ITelemetryService>(
              CAPABILITIES.TELEMETRY,
              fakeTelemetry({ current: undefined }),
            );
          },
        },
      ],
    });
    app.router.get('/ok', (c) => c.response.text('done'));
    app.router.get('/fault', () => {
      throw new Error('fault');
    });
    await app.start();
    try {
      await app.inject({ method: 'GET', url: `http://localhost${path}` });
      const metrics = await app.inject({
        method: 'GET',
        url: 'http://localhost/metrics',
        headers: { accept: OPENMETRICS_ACCEPT },
      });
      return { body: metrics.body ?? '', traceId: SAMPLED.traceId };
    } finally {
      await app.stop();
    }
  }

  it('carry the trace of an answered request', async () => {
    const { body, traceId } = await scrape(true, '/ok');
    expect(body).toMatch(
      new RegExp(`http_requests_total\\{[^}]*status="200"[^}]*\\} 1 # \\{trace_id="${traceId}"`),
    );
    expect(body).toMatch(
      new RegExp(`http_request_duration_seconds_bucket\\{[^}]*\\} 1 # \\{trace_id="${traceId}"`),
    );
  });

  it('carry the trace of a request that threw', async () => {
    const { body, traceId } = await scrape(true, '/fault');
    expect(body).toMatch(
      new RegExp(`http_request_errors_total\\{[^}]*\\} 1 # \\{trace_id="${traceId}"`),
    );
  });

  it('carry none for an unsampled request', async () => {
    const { body } = await scrape(false, '/ok');
    expect(body).toContain('http_requests_total{');
    expect(body).not.toContain('trace_id');
  });
});
