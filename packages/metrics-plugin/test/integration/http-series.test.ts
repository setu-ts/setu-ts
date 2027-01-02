/** The HTTP series of a real application: by route, and for streamed answers. */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES, withHttpStatusHint } from '@setu-ts/common';
import { MetricsPlugin } from '../../src/index.ts';
import type { MetricsPluginOptions } from '../../src/index.ts';
import type { Counter } from '../../src/metrics/counter.ts';
import type { Gauge } from '../../src/metrics/gauge.ts';
import type { Histogram } from '../../src/metrics/histogram.ts';
import type { MetricsService } from '../../src/services/metrics-service.ts';

async function start(options: MetricsPluginOptions = {}) {
  const app = createApplication({ plugins: [RuntimePlugin(), MetricsPlugin(options)] });
  app.router.get('/users/:id', (ctx) => ctx.response.json({ id: ctx.params.id }));
  app.router.get('/broken/:id', () => {
    throw new Error('broken');
  });
  app.router.get('/feed', (ctx) => {
    let part = 0;
    return ctx.response.stream(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (ctx.query.fail === '1' && part === 1) throw new Error('source broke');
          if (part++ === 3) controller.close();
          else controller.enqueue(new TextEncoder().encode('part'));
        },
      }),
    );
  });
  await app.start();
  const service = app.services.get(CAPABILITIES.METRICS) as unknown as MetricsService;
  const labels = (status: string, route: string) => ({ method: 'GET', status, route });
  return {
    app,
    labels,
    service,
    get: (path: string) => app.fetch(new Request(`http://localhost${path}`)),
    requests: service.get('http_requests_total') as Counter,
    errors: service.get('http_request_errors_total') as Counter,
    active: service.get('http_active_requests') as Gauge,
    duration: service.get('http_request_duration_seconds') as Histogram,
  };
}

describe('the HTTP series', () => {
  it("carry the route's pattern, and one value for unknown addresses", async () => {
    const { app, get, labels, requests, errors } = await start();
    try {
      for (const path of ['/users/1', '/users/2', '/broken/1', '/x/1', '/x/2']) {
        await (await get(path)).arrayBuffer();
      }
      expect(requests.getValue(labels('200', '/users/:id'))).toBe(2);
      expect(errors.getValue(labels('500', '/broken/:id'))).toBe(1);
      expect(requests.getValue(labels('404', 'unmatched'))).toBe(2);
      const page = await (await get('/metrics')).text();
      expect(page).toContain('route="/users/:id"');
      expect(page).not.toMatch(/route="\/(users\/1|x\/1)"/);
    } finally {
      await app.stop();
    }
  });

  it('leave the route out with routeLabel: false', async () => {
    const { app, get, requests } = await start({ routeLabel: false });
    try {
      await (await get('/users/1')).arrayBuffer();
      expect(requests.getValue({ method: 'GET', status: '200' })).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('measure a streamed answer until its last byte', async () => {
    const { app, get, labels, active, requests, duration } = await start();
    try {
      const answer = await get('/feed');
      expect([active.getValue(), requests.getValue(labels('200', '/feed'))]).toEqual([1, 0]);
      expect(await answer.text()).toBe('partpartpart');
      expect([active.getValue(), requests.getValue(labels('200', '/feed'))]).toEqual([0, 1]);
      expect(duration.getSum(labels('200', '/feed'))).toBeGreaterThan(0.06);
    } finally {
      await app.stop();
    }
  });

  it('count a body that breaks as an error, and one the client left as finished', async () => {
    const { app, get, labels, active, errors, requests } = await start();
    try {
      await expect((await get('/feed?fail=1')).text()).rejects.toThrow();
      expect(errors.getValue(labels('200', '/feed'))).toBe(1);
      await (await get('/feed')).body?.cancel();
      expect(errors.getValue(labels('200', '/feed'))).toBe(1);
      expect([active.getValue(), requests.getValue(labels('200', '/feed'))]).toEqual([0, 2]);
    } finally {
      await app.stop();
    }
  });

  it('do not count a body that broke through a fault of the client as an error', async () => {
    const { app, get, labels, errors, requests } = await start();
    try {
      app.router.get('/too-slow', (ctx) =>
        ctx.response.stream(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(
                withHttpStatusHint(new Error('too slow'), {
                  status: 408,
                  title: 'Request Timeout',
                  detail: 'too slow',
                }),
              );
            },
          }),
        ),
      );
      await expect((await get('/too-slow')).text()).rejects.toThrow('too slow');
      expect(requests.getValue(labels('200', '/too-slow'))).toBe(1);
      expect(errors.getValue(labels('200', '/too-slow'))).toBe(0);
    } finally {
      await app.stop();
    }
  });

  it('count a body that breaks while the client is slow to read', async () => {
    const { app, get, labels, active, errors } = await start();
    try {
      app.router.get('/stalled', (ctx) =>
        ctx.response.stream(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([97]));
              setTimeout(() => controller.error(new Error('source broke')), 20);
            },
          }),
        ),
      );
      const answer = await get('/stalled');
      expect(active.getValue()).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      // Nobody has read the body yet.
      expect(active.getValue()).toBe(0);
      expect(errors.getValue(labels('200', '/stalled'))).toBe(1);
      await expect(answer.text()).rejects.toThrow('source broke');
    } finally {
      await app.stop();
    }
  });
});
