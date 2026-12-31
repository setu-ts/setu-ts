import { afterEach, describe, expect, it, vi } from 'vitest';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { CAPABILITIES } from '@setu-ts/common';
import type { ITelemetryService } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { TelemetryPlugin } from '../../src/index.ts';
import type { OtelTracerProvider } from '../../src/index.ts';
import { createFakeInstrumentation } from '../fixtures/fake-instrumentation.ts';

afterEach(() => {
  trace.disable();
  context.disable();
});

describe('application-owned OpenTelemetry provider', () => {
  it('continues the incoming trace, activates nested spans and exports the batch at stop', async () => {
    const exporter = new InMemorySpanExporter();
    const exported = vi.spyOn(exporter, 'export');
    const provider = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': 'provider-owned' }),
      spanProcessors: [new BatchSpanProcessor({ exporter, scheduledDelayMillis: 60_000 })],
    });
    const shutdown = vi.spyOn(provider, 'shutdown');
    const manager = new AsyncLocalStorageContextManager();
    const contextManagerFactory = vi.fn(() => Promise.resolve(manager));
    const instrumentation = createFakeInstrumentation();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({
          serviceName: 'application-scope',
          serviceVersion: 'test-version',
          tracerProviderFactory: () => Promise.resolve(provider),
          contextManagerFactory,
          registerGlobal: true,
          instrumentations: { http: { instrumentation: instrumentation.instance } },
        }),
      ],
    });
    const traceId = '12345678901234567890123456789012';
    const incomingSpanId = '1234567890123456';
    app.router.get('/orders', async (ctx) => {
      const telemetry = ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY);
      expect(telemetry.serviceName).toBe('application-scope');
      const requestSpan = telemetry.activeSpanContext?.();
      return await telemetry.withSpan('lookup', (span) => {
        const active = telemetry.activeSpanContext?.();
        expect(active).toEqual(span.spanContext());
        expect(active?.traceId).toBe(traceId);
        expect(active?.spanId).not.toBe(requestSpan?.spanId);
        return Promise.resolve(ctx.response.text(active?.spanId ?? 'missing'));
      });
    });
    let nestedId: unknown;
    await app.start();
    try {
      expect(contextManagerFactory).toHaveBeenCalledOnce();
      expect(
        instrumentation.recordedCalls.find((call) => call.type === 'setTracerProvider')?.args[0],
      ).toBe(provider);
      trace.getTracer('external').startSpan('global-span').end();
      const response = await app.inject({
        method: 'GET',
        url: 'http://localhost/orders',
        headers: { traceparent: `00-${traceId}-${incomingSpanId}-01` },
      });
      expect(response.statusCode).toBe(200);
      nestedId = response.body;
      expect(exported).not.toHaveBeenCalled();
    } finally {
      await app.stop();
    }

    expect(shutdown).toHaveBeenCalledOnce();
    const spans = exported.mock.calls.flatMap(([batch]) => batch);
    const request = spans.find((span) => span.name === 'GET /orders');
    const nested = spans.find((span) => span.name === 'lookup');
    expect(spans).toHaveLength(3);
    expect(spans.find((span) => span.name === 'global-span')?.instrumentationScope.name).toBe(
      'external',
    );
    expect(request?.spanContext().traceId).toBe(traceId);
    expect(request?.parentSpanContext?.spanId).toBe(incomingSpanId);
    expect(request?.instrumentationScope).toMatchObject({
      name: 'application-scope',
      version: 'test-version',
    });
    expect(request?.resource.attributes['service.name']).toBe('provider-owned');
    expect(nested?.spanContext().spanId).toBe(nestedId);
    expect(nested?.parentSpanContext?.spanId).toBe(request?.spanContext().spanId);
  });

  it('keeps tracing usable when the global provider itself is supplied and registered', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({
          tracerProviderFactory: () => Promise.resolve(trace.getTracerProvider()),
          registerGlobal: true,
        }),
      ],
    });
    app.router.get('/orders', (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: 'http://localhost/orders' });
      expect(response.statusCode).toBe(200);
      expect(() => trace.getTracer('library').startSpan('work').end()).not.toThrow();
    } finally {
      await app.stop();
    }
  });

  it('keeps a shared provider usable when the wrapper leaves shutdown to its owner', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const shutdown = vi.spyOn(provider, 'shutdown');
    const wrapper: OtelTracerProvider = {
      getTracer: (name, version) => provider.getTracer(name, version),
      forceFlush: () => provider.forceFlush(),
      shutdown: () => Promise.resolve(),
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({ tracerProviderFactory: () => Promise.resolve(wrapper) }),
      ],
    });
    try {
      await app.start();
      await app.stop();
      expect(shutdown).not.toHaveBeenCalled();
      provider.getTracer('owner').startSpan('after-stop').end();
      await provider.forceFlush();
      expect(exporter.getFinishedSpans().map(({ name }) => name)).toEqual(['after-stop']);
    } finally {
      await provider.shutdown();
    }
  });

  it('traces and stops without optional lifecycle methods or context activation', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const contextManagerFactory = vi.fn(() =>
      Promise.resolve(new AsyncLocalStorageContextManager()),
    );
    const minimal = { getTracer: provider.getTracer.bind(provider) };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({
          contextPropagation: false,
          contextManagerFactory,
          tracerProviderFactory: () => Promise.resolve(minimal),
        }),
      ],
    });
    app.router.get('/health', (ctx) => ctx.response.text('ok'));
    try {
      await app.start();
      expect((await app.inject({ method: 'GET', url: 'http://localhost/health' })).statusCode).toBe(
        200,
      );
      await app.stop();
      expect(contextManagerFactory).not.toHaveBeenCalled();
      expect(exporter.getFinishedSpans().map(({ name }) => name)).toEqual(['GET /health']);
    } finally {
      await provider.shutdown();
    }
  });
});
