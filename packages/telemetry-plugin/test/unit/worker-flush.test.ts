/**
 * Spans outlive the response where the platform may stop once it is sent:
 * driven through a real application and SDK, with a recorded `waitUntil`.
 *
 * @module
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TelemetryContext } from '@setu-ts/common';
import { CAPABILITIES, TELEMETRY_CONTEXT_OPAQUE } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { TelemetryPlugin } from '../../src/index.ts';
import type { TelemetryPluginOptions } from '../../src/index.ts';
import { requestFlushProcessor } from '../../src/tracing/request-flush-processor.ts';

const REMOTE: TelemetryContext = {
  _opaque: TELEMETRY_CONTEXT_OPAQUE,
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  traceFlags: '01',
};

describe('spans on a platform with waitUntil', () => {
  let collector: Server;
  let bodies: string[];

  beforeEach(async () => {
    bodies = [];
    collector = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        bodies.push(body);
        response.end('{}');
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  });
  afterEach(() => new Promise<void>((resolve) => collector.close(() => resolve())));

  async function start(
    waitUntil: (promise: Promise<unknown>) => void,
    options: Partial<TelemetryPluginOptions> = {},
  ) {
    const { port } = collector.address() as AddressInfo;
    const app = createApplication({
      plugins: [
        RuntimePlugin({ platform: 'cloudflare-workers', waitUntil }),
        TelemetryPlugin({
          serviceName: 'edge',
          exporter: 'otlp',
          endpoint: `http://127.0.0.1:${port}/v1/traces`,
          ...options,
        }),
      ],
    });
    app.router.get('/x', async (ctx) => {
      const telemetry = ctx.services.get(CAPABILITIES.TELEMETRY);
      await telemetry.withSpan('child', () => Promise.resolve());
      return ctx.response.text('ok');
    });
    await app.start();
    return app;
  }

  it.each(['simple', 'batch'] as const)(
    'holds the invocation until the spans of a request are out (%s)',
    async (spanProcessor) => {
      const held: Promise<unknown>[] = [];
      const app = await start((promise) => held.push(promise), { spanProcessor });
      try {
        const response = await app.inject({ method: 'GET', url: 'http://localhost/x' });
        expect(response.statusCode).toBe(200);
        expect(held.length).toBeGreaterThan(0);
        await Promise.all(held);
        // Read before the application stops, which flushes on its own.
        expect(bodies.join()).toContain('GET /x');
        expect(bodies.join()).toContain('child');
      } finally {
        await app.stop();
      }
    },
  );

  it('holds it for a delivery whose parent is remote, not for a child', async () => {
    const held: Promise<unknown>[] = [];
    const app = await start((promise) => held.push(promise), { spanProcessor: 'batch' });
    try {
      const telemetry = app.services.get(CAPABILITIES.TELEMETRY);
      await telemetry.withSpan(
        'process job',
        async () => {
          await telemetry.withSpan('child', () => Promise.resolve());
          expect(held).toHaveLength(0);
        },
        { kind: 'consumer', parentContext: REMOTE },
      );
      expect(held.length).toBeGreaterThan(0);
      await Promise.all(held);
      expect(bodies.join()).toContain('process job');
    } finally {
      await app.stop();
    }
  });

  it('answers as usual with the collector down, and nothing it hands over rejects', async () => {
    const held: Promise<unknown>[] = [];
    const app = await start((promise) => held.push(promise), {
      spanProcessor: 'batch',
      endpoint: 'http://127.0.0.1:9/v1/traces',
      batch: { exportTimeoutMillis: 50 },
    });
    try {
      const response = await app.inject({ method: 'GET', url: 'http://localhost/x' });
      expect(response.statusCode).toBe(200);
      expect(held.length).toBeGreaterThan(0);
      const flushed = await Promise.race(held.map((p) => p.then(() => 'settled')));
      expect(flushed).toBe('settled');
    } finally {
      await app.stop();
    }
  }, 30_000);

  it('answers as usual when waitUntil throws', async () => {
    const app = await start(
      () => {
        throw new Error('outside a request');
      },
      { spanProcessor: 'batch' },
    );
    try {
      const response = await app.inject({ method: 'GET', url: 'http://localhost/x' });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });
});

describe('requestFlushProcessor', () => {
  it('flushes for a sampled span without a local parent only', async () => {
    let flushes = 0;
    const processor = requestFlushProcessor(
      { forceFlush: () => (flushes++, Promise.reject(new Error('collector down'))) },
      { waitUntil: () => {} },
    );
    const span = (traceFlags: number, parentSpanContext?: { isRemote?: boolean }) => ({
      ...(parentSpanContext === undefined ? {} : { parentSpanContext }),
      spanContext: () => ({ traceFlags }),
    });
    processor.onStart();
    processor.onEnd(span(1, { isRemote: false }));
    processor.onEnd(span(1, {}));
    processor.onEnd(span(0));
    expect(flushes).toBe(0);
    processor.onEnd(span(1));
    processor.onEnd(span(1, { isRemote: true }));
    expect(flushes).toBe(2);
    await processor.forceFlush();
    await processor.shutdown();
  });
});
