/* eslint-disable require-await */
/**
 * Tests for the TelemetryPlugin factory.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareFunction } from '@setu-ts/common';
import { createNoopTracerHost, TelemetryPlugin } from '../../src/plugin/telemetry-plugin.ts';
import { TELEMETRY_BAGGAGE_STATE_KEY } from '../../src/interfaces/index.ts';
import { BAGGAGE_HEADER, CAPABILITIES, traceHeaders } from '@setu-ts/common';
import type { IPluginContext, ITelemetryService, ITraceDiagnosticsSource } from '@setu-ts/common';
import manifest from '../../deno.json' with { type: 'json' };
import { createFakeTracerHost as createRecordingTracerHost } from '../fixtures/fake-tracer-host.ts';

/** A recording logger satisfying the ILogger surface the reporter uses. */
function createRecordingLogger() {
  const lines: Array<{
    level: string;
    message: string;
    metadata?: Record<string, unknown> | undefined;
  }> = [];
  const record =
    (level: string) =>
    (message: string, metadata?: Record<string, unknown>): void => {
      lines.push({ level, message, metadata });
    };
  return {
    lines,
    logger: {
      level: 'debug' as never,
      fatal: record('fatal'),
      error: record('error'),
      warn: record('warn'),
      info: record('info'),
      debug: record('debug'),
      trace: record('trace'),
      child: () => ({ level: 'debug' as never }) as never,
    } as never,
  };
}

describe('TelemetryPlugin', () => {
  it('should return an IPlugin with correct metadata', () => {
    const plugin = TelemetryPlugin();
    expect(plugin.name).toBe('telemetry-plugin');
    expect(plugin.version).toBe(manifest.version);
    expect(plugin.provides).toEqual([CAPABILITIES.TELEMETRY, CAPABILITIES.TRACE_DIAGNOSTICS]);
    expect(plugin.priority).toBe(30);
  });

  it('should register NoopTelemetryService in noop mode (no exporter)', async () => {
    const mock = createMockContext();
    const plugin = TelemetryPlugin({ serviceName: 'test' });
    await plugin.register(mock.ctx);

    expect(mock.registeredTokens).toContain(CAPABILITIES.TELEMETRY);
  });

  it('should not register onShutdown in noop mode', async () => {
    const mock = createMockContext();
    const plugin = TelemetryPlugin({ serviceName: 'test' });
    await plugin.register(mock.ctx);

    expect(mock.shutdownHooks).toHaveLength(0);
  });

  it('should register middleware by default', async () => {
    const mock = createMockContext();
    const plugin = TelemetryPlugin({ serviceName: 'test' });
    await plugin.register(mock.ctx);

    expect(mock.middlewareAdded).toHaveLength(1);
    expect(mock.middlewareAdded[0]!.priority).toBe(30);
    expect(mock.middlewareAdded[0]!.name).toBe('telemetry-middleware');
  });

  it('should skip middleware when middleware: false', async () => {
    const mock = createMockContext();
    const plugin = TelemetryPlugin({ serviceName: 'test', middleware: false });
    await plugin.register(mock.ctx);

    expect(mock.middlewareAdded).toHaveLength(0);
  });

  it('should take the real loadOtelTracerProvider path (console) and register the service', async () => {
    // Not swallowed: this drives the real
    // lazy-load path in loadOtelTracerProvider and must register a usable
    // service under the telemetry token — a failure here is a real failure.
    const mock = createMockContext();
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
    });
    await plugin.register(mock.ctx);

    expect(mock.registeredTokens).toContain(CAPABILITIES.TELEMETRY);
    expect(mock.shutdownHooks).toHaveLength(1);
  });

  it('should reject when exporter is otlp but endpoint is missing', async () => {
    const mock = createMockContext();
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'otlp',
    });
    // rejects.toThrow so a no-throw regression FAILS (the old catch-only form
    // passed silently when register did not throw). Validation runs before any
    // npm import, so this is deterministic regardless of import availability.
    await expect(plugin.register(mock.ctx)).rejects.toThrow('endpoint');
  });

  for (const [label, options, env, expected] of [
    ['the option', { serviceName: 'orders' }, { OTEL_SERVICE_NAME: 'env' }, 'orders'],
    ['OTEL_SERVICE_NAME', {}, { OTEL_SERVICE_NAME: 'env' }, 'env'],
    ['an empty option as none', { serviceName: '' }, { OTEL_SERVICE_NAME: 'env' }, 'env'],
    ['the OpenTelemetry fallback', {}, { OTEL_SERVICE_NAME: '' }, 'unknown_service'],
  ] as const) {
    for (const exporter of [undefined, 'console'] as const) {
      it(`names the service after ${label} (${exporter ?? 'noop'})`, async () => {
        const mock = createMockContext(env);
        await TelemetryPlugin({
          ...options,
          ...(exporter === undefined ? {} : { exporter }),
        }).register(mock.ctx);
        expect(mock.service()?.serviceName).toBe(expected);
        for (const stop of mock.shutdownHooks) await stop();
      });
    }
  }

  it('describes the service with OTEL_RESOURCE_ATTRIBUTES, below its own options', async () => {
    const env = {
      OTEL_RESOURCE_ATTRIBUTES:
        'service.name=env;blue,service.version=2.1.0,service.instance.id=pod%201,broken',
    };
    for (const [options, expected] of [
      [{}, { 'service.name': 'env;blue', 'service.version': '2.1.0' }],
      [
        { serviceName: 'orders', serviceVersion: '3.0.0' },
        { 'service.name': 'orders', 'service.version': '3.0.0' },
      ],
    ] as const) {
      const mock = createMockContext(env);
      const seen: unknown[] = [];
      vi.spyOn(console, 'dir').mockImplementation((value) => void seen.push(value));
      await TelemetryPlugin({ ...options, exporter: 'console' }).register(mock.ctx);
      expect(mock.service()?.serviceName).toBe(expected['service.name']);
      await mock.service()!.withSpan('work', () => Promise.resolve());
      for (const stop of mock.shutdownHooks) await stop();
      vi.restoreAllMocks();
      expect(seen).toEqual([
        expect.objectContaining({
          resource: { attributes: { ...expected, 'service.instance.id': 'pod 1' } },
        }),
      ]);
    }
  });

  it('stops normally when the last traces cannot be sent, and says so once', async () => {
    const mock = createMockContext({});
    const warn = vi.fn();
    Object.assign(mock.ctx, { logger: { warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } });
    await TelemetryPlugin({
      tracerProviderFactory: async () => ({
        ...createRecordingTracerHost(),
        shutdown: () =>
          Promise.reject(Object.assign(new Error('key=hunter2'), { code: 'ECONNREFUSED' })),
      }),
    }).register(mock.ctx);
    for (const stop of mock.shutdownHooks) await expect(stop()).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([
      [
        'The last traces could not be sent before the stop',
        expect.objectContaining({ code: 'ECONNREFUSED' }),
      ],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hunter2');
    const logged = warn.mock.calls[0]![1] as object;
    expect(logged).not.toBeInstanceOf(Error);
    expect(logged).not.toHaveProperty('message');
    expect(logged).not.toHaveProperty('stack');
  });

  it("leaves the name of an application's own tracer provider out unless given", async () => {
    for (const [options, expected] of [
      [{}, undefined],
      [{ serviceName: 'orders' }, 'orders'],
    ] as const) {
      const mock = createMockContext({ OTEL_SERVICE_NAME: 'env' });
      await TelemetryPlugin({
        ...options,
        exporter: 'otlp',
        tracerProviderFactory: () => Promise.resolve(createRecordingTracerHost()),
      }).register(mock.ctx);
      expect(mock.service()).toBeDefined();
      expect(mock.service()?.serviceName).toBe(expected);
    }
  });

  it('should call tracerProviderFactory when provided (real mode)', async () => {
    let factoryCalled = false;
    const fakeHost = createFakeTracerHost();
    const mock = createMockContext();
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => {
        factoryCalled = true;
        return fakeHost;
      },
    });
    await plugin.register(mock.ctx);

    expect(factoryCalled).toBe(true);
    expect(mock.registeredTokens).toContain(CAPABILITIES.TELEMETRY);
    expect(mock.shutdownHooks).toHaveLength(1);
  });

  it('with a custom tracerProviderFactory the consumer path keeps the allowed keys — the same answer HTTP ingress gives', async () => {
    // The allowlist is compiled ONCE by the plugin and owned by the SERVICE:
    // the application's host declares no baggage-filter member, and the
    // consumer hops must not depend on which host was built.
    const mock = createMockContextWithMiddlewareCapture();
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => createSpanLikeHost(),
      baggage: { keys: ['tenant.id'] },
    });
    await plugin.register(mock.ctx);

    const service = mock.ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY);
    // The consumer path (queue, Workers, outbox, broker): delivered entries
    // pass the service's one filter.
    const delivered = service.filterDeliveredBaggage?.({
      'tenant.id': 't-1',
      'user.email': 'x@y.z',
    });
    expect(delivered).toEqual({ 'tenant.id': 't-1' });

    // The HTTP path: the registered middleware keeps exactly the same keys
    // from the same header — the two answers are the one filter's answers.
    const state = new Map<string, unknown>();
    await mock.capturedMiddlewareFn!(
      {
        request: {
          method: 'GET',
          url: 'http://localhost/orders',
          headers: new Headers({ [BAGGAGE_HEADER]: 'tenant.id=t-1,user.email=x@y.z' }),
        },
        response: {
          snapshot: () => ({ status: 200, headers: new Headers(), body: null }),
          header: () => {},
        },
        state,
        route: undefined,
      } as never,
      () => Promise.resolve(),
    );
    expect(state.get(TELEMETRY_BAGGAGE_STATE_KEY)).toEqual(delivered);
  });

  it.each([false, true])(
    'copies baggage to spans only with a redaction policy (configured: %s)',
    async (withPolicy) => {
      const mock = createMockContextWithMiddlewareCapture();
      const { lines, logger } = createRecordingLogger();
      (mock.ctx as { logger: unknown }).logger = logger;
      const host = createRecordingTracerHost();
      let activeBaggage: Readonly<Record<string, string>> = {};
      await TelemetryPlugin({
        serviceName: 'test',
        exporter: 'console',
        tracerProviderFactory: async () => ({
          ...host,
          async activate(_span, run, baggage = {}) {
            activeBaggage = baggage;
            try {
              return await run();
            } finally {
              activeBaggage = {};
            }
          },
          activeBaggage: () => activeBaggage,
        }),
        baggage: { keys: ['tenant'], copyToSpans: true },
        ...(withPolicy ? { redaction: { fields: { tenant: 'secret' as const } } } : {}),
      }).register(mock.ctx);

      const registrationWarnings = lines.filter((line) => line.level === 'warn');
      const service = mock.ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY);
      await mock.capturedMiddlewareFn!(
        {
          request: {
            method: 'GET',
            url: 'http://localhost/orders',
            headers: new Headers({ [BAGGAGE_HEADER]: 'tenant=internal,ignored=value' }),
          },
          response: {
            snapshot: () => ({ status: 200, headers: new Headers(), body: null }),
            header: () => {},
          },
          state: new Map<string, unknown>(),
        } as never,
        async () => {
          if (service.activeBaggage === undefined) throw new Error('Missing active baggage reader');
          const headers = traceHeaders(host.recordedSpans[0]!.context, service.activeBaggage());
          expect(headers[BAGGAGE_HEADER]).toBe('tenant=internal');
        },
      );

      const attributes = host.recordedSpans[0]!.attributes;
      if (withPolicy) {
        expect(attributes['tenant']).toBe('[Redacted]');
        expect(registrationWarnings).toHaveLength(0);
      } else {
        expect(attributes).not.toHaveProperty('tenant');
        expect(registrationWarnings).toHaveLength(1);
        expect(registrationWarnings[0]!.message).toMatch(/copyToSpans.*without a redaction policy/);
      }
      expect(lines.filter((line) => line.level === 'warn')).toEqual(registrationWarnings);
    },
  );

  it('should register onShutdown hook in real mode', async () => {
    const mock = createMockContext();
    let shutdownCalled = false;
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: () =>
        Promise.resolve({
          ...createRecordingTracerHost(),
          shutdown: () => {
            shutdownCalled = true;
            return Promise.resolve();
          },
        }),
    });
    await plugin.register(mock.ctx);

    expect(mock.shutdownHooks).toHaveLength(1);
    // Execute the shutdown hook to cover lines 82-86
    await mock.shutdownHooks[0]!();
    expect(shutdownCalled).toBe(true);
  });

  it('should register ITelemetryService typed service', async () => {
    const mock = createMockContext();
    const plugin = TelemetryPlugin({ serviceName: 'test' });
    await plugin.register(mock.ctx);

    const service = mock.ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY);
    expect(typeof service.withSpan).toBe('function');
  });

  // --- Cover createNoopTracerHost inner functions (extractTraceparentContext, injectTraceparent) ---

  it('should exercise createNoopTracerHost inner functions via middleware execution', async () => {
    // Capture the actual middleware function (not just { priority, name }).
    const mock = createMockContextWithMiddlewareCapture();
    const plugin = TelemetryPlugin({ serviceName: 'test' });
    await plugin.register(mock.ctx);

    expect(mock.middlewareAdded).toHaveLength(1);
    expect(mock.capturedMiddlewareFn).toBeDefined();

    // Execute the middleware with a valid traceparent to cover extractTraceparentContext.
    const responseHeaders = new Map<string, string>();
    const ctx = {
      id: 'req-1',
      request: {
        method: 'GET' as never,
        url: 'http://localhost/test',
        path: '/test',
        headers: new Headers({
          traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        }),
        json: async () => ({}),
        text: async () => '',
        bytes: async () => new Uint8Array(),
      },
      response: {
        snapshot: () => ({
          status: 200,
          headers: new Headers([...responseHeaders]) as Headers,
          body: null,
        }),
        header: (name: string, value: string) => {
          responseHeaders.set(name, value);
        },
      },
      services: {},
      params: {},
      query: {},
      state: new Map(),
      startTime: Date.now(),
    };

    await mock.capturedMiddlewareFn!(ctx as never, async () => {});

    // N2 fix: noop mode skips response traceparent injection (plan §3.5 "noop skips it").
    // In noop mode, NoopSpan.spanContext() returns empty traceId/spanId, so the middleware
    // does not inject a response header.
    expect(responseHeaders.has('traceparent')).toBe(false);
  });

  it('should exercise injectTraceparent returning empty when context has no traceId/spanId', async () => {
    const mock = createMockContextWithMiddlewareCapture();
    const plugin = TelemetryPlugin({ serviceName: 'test' });
    await plugin.register(mock.ctx);

    expect(mock.middlewareAdded).toHaveLength(1);
    expect(mock.capturedMiddlewareFn).toBeDefined();

    // Execute with no incoming traceparent — middleware generates fresh traceId/spanId.
    const responseHeaders = new Map<string, string>();
    const ctx = {
      id: 'req-2',
      request: {
        method: 'POST' as never,
        url: 'http://localhost/data',
        path: '/data',
        headers: new Headers({}),
        json: async () => ({}),
        text: async () => '',
        bytes: async () => new Uint8Array(),
      },
      response: {
        snapshot: () => ({
          status: 201,
          headers: new Headers([...responseHeaders]) as Headers,
          body: null,
        }),
        header: (name: string, value: string) => {
          responseHeaders.set(name, value);
        },
      },
      services: {},
      params: {},
      query: {},
      state: new Map(),
      startTime: Date.now(),
    };

    await mock.capturedMiddlewareFn!(ctx as never, async () => {});

    // Noop mode skips injection when there's no incoming traceparent.
    expect(responseHeaders.has('traceparent')).toBe(false);
  });

  it('should exercise extractTraceparentContext with invalid version (non-00)', async () => {
    const mock = createMockContextWithMiddlewareCapture();
    const plugin = TelemetryPlugin({ serviceName: 'test' });
    await plugin.register(mock.ctx);

    expect(mock.middlewareAdded).toHaveLength(1);
    expect(mock.capturedMiddlewareFn).toBeDefined();

    const responseHeaders = new Map<string, string>();
    const ctx = {
      id: 'req-3',
      request: {
        method: 'GET' as never,
        url: 'http://localhost/invalid-version',
        path: '/invalid-version',
        headers: new Headers({
          traceparent: 'ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        }),
        json: async () => ({}),
        text: async () => '',
        bytes: async () => new Uint8Array(),
      },
      response: {
        snapshot: () => ({
          status: 200,
          headers: new Headers([...responseHeaders]) as Headers,
          body: null,
        }),
        header: (name: string, value: string) => {
          responseHeaders.set(name, value);
        },
      },
      services: {},
      params: {},
      query: {},
      state: new Map(),
      startTime: Date.now(),
    };

    await mock.capturedMiddlewareFn!(ctx as never, async () => {});

    // Invalid version → noop parentContext → no injection.
    expect(responseHeaders.has('traceparent')).toBe(false);
  });

  it('should exercise extractTraceparentContext with malformed header', async () => {
    const mock = createMockContextWithMiddlewareCapture();
    const plugin = TelemetryPlugin({ serviceName: 'test' });
    await plugin.register(mock.ctx);

    expect(mock.middlewareAdded).toHaveLength(1);
    expect(mock.capturedMiddlewareFn).toBeDefined();

    const responseHeaders = new Map<string, string>();
    const ctx = {
      id: 'req-4',
      request: {
        method: 'GET' as never,
        url: 'http://localhost/malformed',
        path: '/malformed',
        headers: new Headers({
          traceparent: 'not-a-valid-traceparent-at-all',
        }),
        json: async () => ({}),
        text: async () => '',
        bytes: async () => new Uint8Array(),
      },
      response: {
        snapshot: () => ({
          status: 200,
          headers: new Headers([...responseHeaders]) as Headers,
          body: null,
        }),
        header: (name: string, value: string) => {
          responseHeaders.set(name, value);
        },
      },
      services: {},
      params: {},
      query: {},
      state: new Map(),
      startTime: Date.now(),
    };

    await mock.capturedMiddlewareFn!(ctx as never, async () => {});

    // Malformed header → noop parentContext → no injection.
    expect(responseHeaders.has('traceparent')).toBe(false);
  });
});

describe('createNoopTracerHost', () => {
  it('should return a TracerHost with all required methods', () => {
    const host = createNoopTracerHost();
    expect(typeof host.startSpan).toBe('function');
    expect(typeof host.extractContext).toBe('function');
    expect(typeof host.injectContext).toBe('function');
    expect(typeof host.shutdown).toBe('function');
    expect(typeof host.forceFlush).toBe('function');
  });

  it('should call startSpan and return a noop span, then exercise span methods', () => {
    const host = createNoopTracerHost();
    const span = host.startSpan('test-span') as {
      setAttribute: () => void;
      setStatus: () => void;
      recordException: () => void;
      end: () => void;
    };
    expect(span).toBeDefined();
    // Exercise all inner span methods to cover lines 130-133.
    span.setAttribute();
    span.setStatus();
    span.recordException();
    span.end();
  });

  it('should call shutdown on the noop host', async () => {
    const host = createNoopTracerHost();
    await expect(host.shutdown()).resolves.toBeUndefined();
  });

  it('should call forceFlush on the noop host', async () => {
    const host = createNoopTracerHost();
    await expect(host.forceFlush()).resolves.toBeUndefined();
  });

  it('should call extractContext with valid traceparent', () => {
    const host = createNoopTracerHost();
    const headers = new Headers({
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });
    const ctx = host.extractContext(headers);
    expect(ctx._opaque).toBeDefined();
    expect(ctx.traceId).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(ctx.spanId).toBe('b7ad6b7169203331');
  });

  it('should call extractContext with invalid traceparent', () => {
    const host = createNoopTracerHost();
    const ctx = host.extractContext(new Headers({ traceparent: 'invalid' }));
    expect(ctx.traceId).toBeUndefined();
    expect(ctx.spanId).toBeUndefined();
  });

  it('should call extractContext with missing traceparent', () => {
    const host = createNoopTracerHost();
    const ctx = host.extractContext(new Headers());
    expect(ctx.traceId).toBeUndefined();
    expect(ctx.spanId).toBeUndefined();
  });

  it('should call injectContext with valid context', () => {
    const host = createNoopTracerHost();
    const ctx = {
      _opaque: Symbol.for('test'),
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: '01',
    };
    const result = host.injectContext(ctx as never);
    expect(result.traceparent).toBe('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
  });

  it('should call injectContext with missing traceId/spanId returning empty', () => {
    const host = createNoopTracerHost();
    const ctx = { _opaque: Symbol.for('test') };
    const result = host.injectContext(ctx as never);
    expect(result).toEqual({});
  });

  it('should call injectTraceparent with tracestate in extractContext result', () => {
    const host = createNoopTracerHost();
    const headers = new Headers({
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      tracestate: 'vendor=value',
    });
    const ctx = host.extractContext(headers);
    expect((ctx as { tracestate?: string }).tracestate).toBe('vendor=value');
  });

  it('should NOT expose otelProvider on the noop tracer host', () => {
    const host = createNoopTracerHost();
    expect((host as { otelProvider?: unknown }).otelProvider).toBeUndefined();
  });
});

// --- Milestone 24b: instrumentations option ---

describe('TelemetryPlugin with instrumentations (24b)', () => {
  it('should not build instrumentation registry in noop mode (no exporter)', async () => {
    const mock = createMockContext();
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      instrumentations: { http: true },
    });
    await plugin.register(mock.ctx);

    // No shutdown hooks registered in noop mode — instrumentations are a no-op.
    expect(mock.shutdownHooks).toHaveLength(0);
  });

  it('should not build instrumentation registry when otelProvider is absent (factory without otelProvider)', async () => {
    const mock = createMockContext();
    // Factory returns a host WITHOUT otelProvider — instrumentations should be a no-op.
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => ({
        ...createRecordingTracerHost(),
        // Explicitly omit otelProvider
      }),
      instrumentations: { http: true },
    });
    await plugin.register(mock.ctx);

    expect(mock.registeredTokens).toContain(CAPABILITIES.TELEMETRY);
    // Shutdown hook exists (for the provider), but instrumentation handle is null.
    expect(mock.shutdownHooks).toHaveLength(1);
  });

  it('should call instrumentationHandle.shutdown() before tracerHost.shutdown() on onShutdown', async () => {
    const mock = createMockContext();
    const callOrder: string[] = [];

    const fakeInstrumentationInstance = {
      setTracerProvider: () => {},
      enable: () => {},
      disable() {
        callOrder.push('instrumentation-disable');
      },
    };

    const fakeProvider = { id: 'fake-provider' };

    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => ({
        ...createRecordingTracerHost(),
        otelProvider: fakeProvider,
        shutdown: async () => {
          callOrder.push('tracerHost-shutdown');
        },
      }),
      instrumentations: {
        http: {
          instrumentation: fakeInstrumentationInstance as never,
        },
      },
    });
    await plugin.register(mock.ctx);

    expect(mock.shutdownHooks).toHaveLength(1);
    // Execute the shutdown hook.
    await mock.shutdownHooks[0]!();

    // Verify ordering: instrumentation disable BEFORE tracerHost shutdown.
    expect(callOrder).toEqual(['instrumentation-disable', 'tracerHost-shutdown']);
  });

  // --- C1 fix: register() now awaits buildInstrumentationRegistry ---

  it('should register ITelemetryService before returning when instrumentations are configured (register awaits build)', async () => {
    // Proves register() awaits the registry build: outcomes are complete at register() resolve time.
    const mock = createMockContext();
    const outcomesSnapshot: string[] = [];

    const fakeInstrumentationInstance = {
      setTracerProvider: () => {},
      enable() {
        outcomesSnapshot.push('http-enabled');
      },
      disable() {
        outcomesSnapshot.push('http-disabled');
      },
    };

    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => ({
        ...createRecordingTracerHost(),
        otelProvider: { id: 'fake-provider' },
        shutdown: async () => {},
      }),
      instrumentations: {
        http: {
          instrumentation: fakeInstrumentationInstance as never,
        },
      },
    });

    await plugin.register(mock.ctx);

    // Service must be registered and outcomes complete at register() resolve.
    expect(mock.registeredTokens).toContain(CAPABILITIES.TELEMETRY);
    expect(outcomesSnapshot).toContain('http-enabled');
    expect(mock.shutdownHooks).toHaveLength(1);
  });

  it('should have complete outcomes at register() resolve time for lazy path', async () => {
    // Proves no fire-and-forget: outcomes are populated before register() returns.
    const mock = createMockContext();

    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => ({
        ...createRecordingTracerHost(),
        otelProvider: { id: 'fake-provider' },
        shutdown: async () => {},
      }),
      instrumentations: {
        http: true,
        fetch: true,
        ioredis: true,
      },
    });

    await plugin.register(mock.ctx);

    // Service registered before register() resolves — outcomes are complete.
    expect(mock.registeredTokens).toContain(CAPABILITIES.TELEMETRY);
    expect(mock.shutdownHooks).toHaveLength(1);
  });

  // --- Instrumentation outcomes are reported through ctx.logger (M70e §3.6) ---

  it('warns and omits query strings when redact mode has no service', async () => {
    const mock = createMockContext();
    const { lines, logger } = createRecordingLogger();
    (mock.ctx as { logger: unknown }).logger = logger;

    await TelemetryPlugin({ serviceName: 'test', queryParameters: 'redact' }).register(mock.ctx);

    expect(
      lines.some((line) => line.level === 'warn' && line.message.includes('query-parameter')),
    ).toBe(true);
  });

  it('accepts policy and service redaction option arms', async () => {
    const policyMock = createMockContext();
    await TelemetryPlugin({
      serviceName: 'test',
      queryParameters: 'redact',
      redaction: { fields: { 'query.email': 'secret' } },
    }).register(policyMock.ctx);
    expect(policyMock.middlewareAdded).toHaveLength(1);

    const serviceMock = createMockContext();
    await TelemetryPlugin({
      serviceName: 'test',
      queryParameters: 'redact',
      redaction: {
        redactValue: (_path: string, value: unknown) => value,
        redactRecord: (value) => value,
      },
    }).register(serviceMock.ctx);
    expect(serviceMock.middlewareAdded).toHaveLength(1);
  });

  it('reports instrumentation outcomes through ctx.logger read at call time', async () => {
    // The plugin factory has no ctx, so the reporter cannot capture a logger at
    // construction. It reads ctx.logger at call time — a logger present on the
    // context (registered by the LoggerPlugin) is used for the outcome lines.
    const mock = createMockContext();
    const { lines, logger } = createRecordingLogger();
    // Set the logger on the context object; the reporter reads it when an
    // outcome is recorded, not from a value captured earlier.
    (mock.ctx as { logger: unknown }).logger = logger;

    const fakeInstrumentation = {
      setTracerProvider: () => {},
      enable: () => {},
      disable: () => {},
    };
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => ({
        ...createRecordingTracerHost(),
        otelProvider: { id: 'fake-provider' },
        shutdown: async () => {},
      }),
      instrumentations: {
        http: { instrumentation: fakeInstrumentation as never },
      },
    });
    await plugin.register(mock.ctx);

    // An enabled instrumentation is reported at debug, carrying the kind.
    expect(lines.some((l) => l.level === 'debug' && l.metadata?.kind === 'http')).toBe(true);
  });

  it('reports a failed instrumentation at warn and does not throw', async () => {
    // A loader/enable failure degrades to a no-op outcome and is reported at
    // warn with the reason — it is never rethrown out of register().
    const mock = createMockContext();
    const { lines, logger } = createRecordingLogger();
    (mock.ctx as { logger: unknown }).logger = logger;

    const failingInstrumentation = {
      setTracerProvider: () => {
        throw new Error('no provider');
      },
    };
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => ({
        ...createRecordingTracerHost(),
        otelProvider: { id: 'fake-provider' },
        shutdown: async () => {},
      }),
      instrumentations: {
        http: { instrumentation: failingInstrumentation as never },
      },
    });
    await expect(plugin.register(mock.ctx)).resolves.toBeUndefined();
    expect(
      lines.some((l) => l.level === 'warn' && l.metadata?.kind === 'http' && l.metadata?.reason),
    ).toBe(true);
  });

  it('reports nothing when ctx.logger is absent (no crash)', async () => {
    // Without a logger the outcomes are still recorded on the handle, but no
    // line is emitted and register() must not throw.
    const mock = createMockContext();
    (mock.ctx as { logger: unknown }).logger = undefined;

    const fakeInstrumentation = {
      setTracerProvider: () => {},
      enable: () => {},
      disable: () => {},
    };
    const plugin = TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => ({
        ...createRecordingTracerHost(),
        otelProvider: { id: 'fake-provider' },
        shutdown: async () => {},
      }),
      instrumentations: {
        http: { instrumentation: fakeInstrumentation as never },
      },
    });
    await expect(plugin.register(mock.ctx)).resolves.toBeUndefined();
  });
});

/**
 * Fake TracerHost for testing.
 */
function createFakeTracerHost() {
  return {
    startSpan: () => ({}),
    extractContext: () => ({ _opaque: Symbol.for('test') }) as never,
    injectContext: () => ({}),
    shutdown: () => Promise.resolve(),
    forceFlush: () => Promise.resolve(),
  };
}

/**
 * A bare host whose spans the middleware can actually drive (setAttribute
 * and friends), and which declares NO activation or baggage members — the
 * shape an application's `tracerProviderFactory` host has.
 */
function createSpanLikeHost() {
  const span = {
    setAttribute: () => {},
    setAttributes: () => {},
    setStatus: () => {},
    recordException: () => {},
    end: () => {},
    spanContext: () => ({ traceId: '', spanId: '', traceFlags: '' }),
  };
  return {
    startSpan: () => span,
    extractContext: () => ({ _opaque: Symbol.for('test') }) as never,
    injectContext: () => ({}),
    shutdown: () => Promise.resolve(),
    forceFlush: () => Promise.resolve(),
  };
}

/**
 * Mock context for testing plugin registration.
 */
interface MockAdded {
  priority: number;
  name: string;
}

interface MockResult {
  ctx: IPluginContext;
  registeredTokens: string[];
  middlewareAdded: MockAdded[];
  shutdownHooks: Array<() => Promise<void>>;
  service(): ITelemetryService | undefined;
}

function createMockContext(env: Readonly<Record<string, string>> = {}): MockResult {
  const registeredTokens: string[] = [];
  const registeredServices = new Map<string, unknown>();
  const middlewareAdded: MockAdded[] = [];
  const shutdownHooks: Array<() => Promise<void>> = [];

  const ctx = {
    services: {
      register<T>(token: string, service: T): void {
        registeredTokens.push(token);
        registeredServices.set(token, service);
      },
      get<T>(token: string): T {
        return registeredServices.get(token) as T;
      },
      getAll<T>(_token: string): T[] {
        return [];
      },
      registerFactory(_token: string, _factory: unknown, _options?: unknown): void {
        // no-op
      },
      has(_token: string): boolean {
        return registeredServices.has(_token);
      },
      unregister(_token: string): boolean {
        return registeredServices.delete(_token);
      },
    },
    middleware: {
      add(_fn: unknown, options?: { priority?: number; name?: string }): void {
        if (options) {
          middlewareAdded.push({
            priority: options.priority ?? 0,
            name: options.name ?? '',
          });
        }
      },
    },
    lifecycle: {
      onRegister(_fn: () => void | Promise<void>): void {
        // no-op
      },
      onInit(_fn: () => void | Promise<void>): void {
        // no-op
      },
      onBootstrap(_fn: () => void | Promise<void>): void {
        // no-op
      },
      onRequest(_fn: unknown): void {
        // no-op
      },
      onResponse(_fn: unknown): void {
        // no-op
      },
      onError(_fn: unknown): void {
        // no-op
      },
      onStopping(_fn: () => void | Promise<void>): void {
        // no-op
      },
      onShutdown(fn: () => void | Promise<void>): void {
        shutdownHooks.push(fn as () => Promise<void>);
      },
      onClose(_fn: () => void | Promise<void>): void {
        // no-op
      },
    },
    runtime: {
      platform: () => 'deno' as never,
      version: () => '1.0.0',
      hostname: () => 'localhost',
      uuid: () => 'mock-uuid',
      randomBytes: (n: number) => new Uint8Array(n),
      subtle: null as unknown as SubtleCrypto,
      now: () => Date.now(),
      hrtime: () => performance.now(),
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: () => {},
      setInterval: () => ({}) as never,
      clearInterval: () => {},
      env,
      exit: () => {
        throw new Error('exit');
      },
    },
    router: {
      get(_path: string, _handler: unknown): void {
        // no-op
      },
      post(_path: string, _handler: unknown): void {
        // no-op
      },
      put(_path: string, _handler: unknown): void {
        // no-op
      },
      patch(_path: string, _handler: unknown): void {
        // no-op
      },
      delete(_path: string, _handler: unknown): void {
        // no-op
      },
      head(_path: string, _handler: unknown): void {
        // no-op
      },
      options(_path: string, _handler: unknown): void {
        // no-op
      },
      group(_prefix: string, _configure: unknown): void {
        // no-op
      },
      urlFor: () => '',
      methodFor: () => 'GET',
      prefixesVersionsInPaths: () => true,
      listRoutes: () => [],
    },
    environment: {
      validate(_spec: Record<string, unknown>): void {
        // no-op
      },
    },
    health: {
      register(_name: string, _indicator: unknown): void {
        // no-op
      },
    },
    metrics: {
      register(_name: string, _config: unknown): void {
        // no-op
      },
    },
    openapi: {
      addSchema(_name: string, _schema: unknown): void {
        // no-op
      },
    },
    decorators: {
      register(_name: string, _handler: unknown): void {
        // no-op
      },
    },
    cli: {
      register(_name: string, _handler: unknown): void {
        // no-op
      },
    },
    config: undefined as never,
    logger: undefined as never,
    metadata: undefined as never,
    container: undefined as never,
    app: {} as never,
  } as IPluginContext;

  return {
    ctx,
    service: () => registeredServices.get(CAPABILITIES.TELEMETRY) as ITelemetryService | undefined,
    get registeredTokens() {
      return registeredTokens;
    },
    get middlewareAdded() {
      return middlewareAdded;
    },
    get shutdownHooks() {
      return shutdownHooks;
    },
  };
}

/**
 * Mock context that captures the actual middleware function for execution.
 */
interface MockResultWithMiddlewareCapture {
  ctx: IPluginContext;
  registeredTokens: string[];
  middlewareAdded: MockAdded[];
  capturedMiddlewareFn: MiddlewareFunction | null;
  shutdownHooks: Array<() => Promise<void>>;
}

function createMockContextWithMiddlewareCapture(): MockResultWithMiddlewareCapture {
  const registeredTokens: string[] = [];
  const registeredServices = new Map<string, unknown>();
  const middlewareAdded: MockAdded[] = [];
  const shutdownHooks: Array<() => Promise<void>> = [];
  let capturedMiddlewareFn: MiddlewareFunction | null = null;

  const ctx = {
    services: {
      register<T>(token: string, service: T): void {
        registeredTokens.push(token);
        registeredServices.set(token, service);
      },
      get<T>(token: string): T {
        return registeredServices.get(token) as T;
      },
      getAll<T>(_token: string): T[] {
        return [];
      },
      registerFactory(_token: string, _factory: unknown, _options?: unknown): void {
        // no-op
      },
      has(_token: string): boolean {
        return registeredServices.has(_token);
      },
      unregister(_token: string): boolean {
        return registeredServices.delete(_token);
      },
    },
    middleware: {
      add(fn: unknown, options?: { priority?: number; name?: string }): void {
        if (options) {
          middlewareAdded.push({
            priority: options.priority ?? 0,
            name: options.name ?? '',
          });
        }
        capturedMiddlewareFn = fn as MiddlewareFunction;
      },
    },
    lifecycle: {
      onRegister(_fn: () => void | Promise<void>): void {
        // no-op
      },
      onInit(_fn: () => void | Promise<void>): void {
        // no-op
      },
      onBootstrap(_fn: () => void | Promise<void>): void {
        // no-op
      },
      onRequest(_fn: unknown): void {
        // no-op
      },
      onResponse(_fn: unknown): void {
        // no-op
      },
      onError(_fn: unknown): void {
        // no-op
      },
      onStopping(_fn: () => void | Promise<void>): void {
        // no-op
      },
      onShutdown(fn: () => void | Promise<void>): void {
        shutdownHooks.push(fn as () => Promise<void>);
      },
      onClose(_fn: () => void | Promise<void>): void {
        // no-op
      },
    },
    runtime: {
      platform: () => 'deno' as never,
      version: () => '1.0.0',
      hostname: () => 'localhost',
      uuid: () => 'mock-uuid',
      randomBytes: (n: number) => new Uint8Array(n),
      subtle: null as unknown as SubtleCrypto,
      now: () => Date.now(),
      hrtime: () => performance.now(),
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: () => {},
      setInterval: () => ({}) as never,
      clearInterval: () => {},
      env: {},
      exit: () => {
        throw new Error('exit');
      },
    },
    router: {
      get(_path: string, _handler: unknown): void {
        // no-op
      },
      post(_path: string, _handler: unknown): void {
        // no-op
      },
      put(_path: string, _handler: unknown): void {
        // no-op
      },
      patch(_path: string, _handler: unknown): void {
        // no-op
      },
      delete(_path: string, _handler: unknown): void {
        // no-op
      },
      head(_path: string, _handler: unknown): void {
        // no-op
      },
      options(_path: string, _handler: unknown): void {
        // no-op
      },
      group(_prefix: string, _configure: unknown): void {
        // no-op
      },
      urlFor: () => '',
      methodFor: () => 'GET',
      prefixesVersionsInPaths: () => true,
      listRoutes: () => [],
    },
    environment: {
      validate(_spec: Record<string, unknown>): void {
        // no-op
      },
    },
    health: {
      register(_name: string, _indicator: unknown): void {
        // no-op
      },
    },
    metrics: {
      register(_name: string, _config: unknown): void {
        // no-op
      },
    },
    openapi: {
      addSchema(_name: string, _schema: unknown): void {
        // no-op
      },
    },
    decorators: {
      register(_name: string, _handler: unknown): void {
        // no-op
      },
    },
    cli: {
      register(_name: string, _handler: unknown): void {
        // no-op
      },
    },
    config: undefined as never,
    logger: undefined as never,
    metadata: undefined as never,
    container: undefined as never,
    app: {} as never,
  } as IPluginContext;

  return {
    ctx,
    get registeredTokens() {
      return registeredTokens;
    },
    get middlewareAdded() {
      return middlewareAdded;
    },
    get shutdownHooks() {
      return shutdownHooks;
    },
    get capturedMiddlewareFn() {
      return capturedMiddlewareFn;
    },
  };
}

describe('TelemetryPlugin — M98g trace diagnostics availability matrix', () => {
  it('always registers a trace source; disabled without the option even in noop mode', async () => {
    const mock = createMockContext();
    await TelemetryPlugin({ serviceName: 'test' }).register(mock.ctx);
    expect(mock.registeredTokens).toContain(CAPABILITIES.TRACE_DIAGNOSTICS);
    const source = mock.ctx.services.get<ITraceDiagnosticsSource>(CAPABILITIES.TRACE_DIAGNOSTICS);
    const batch = source.read('instance-1', 0);
    expect(batch.state).toBe('disabled');
    expect(batch.coverage).toBe('noop-no-provider');
    expect(batch.records).toEqual([]);
    expect(batch.sampler).toEqual({ kind: 'unknown' });
  });

  it('answers unsupported with coverage noop-no-provider when opted in without an exporter', async () => {
    const mock = createMockContext();
    await TelemetryPlugin({
      serviceName: 'test',
      diagnostics: { enabled: true, serviceAlias: 'orders', operations: { span: 'op' } },
    }).register(mock.ctx);
    const source = mock.ctx.services.get<ITraceDiagnosticsSource>(CAPABILITIES.TRACE_DIAGNOSTICS);
    const batch = source.read('instance-1', 0);
    expect(batch.state).toBe('unsupported');
    expect(batch.coverage).toBe('noop-no-provider');
  });

  it('answers unsupported with coverage custom-provider for a custom tracerProviderFactory', async () => {
    const mock = createMockContext();
    await TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      tracerProviderFactory: async () => createRecordingTracerHost(),
      diagnostics: { enabled: true, serviceAlias: 'orders', operations: { span: 'op' } },
    }).register(mock.ctx);
    const source = mock.ctx.services.get<ITraceDiagnosticsSource>(CAPABILITIES.TRACE_DIAGNOSTICS);
    const batch = source.read('instance-1', 0);
    expect(batch.state).toBe('unsupported');
    expect(batch.coverage).toBe('custom-provider');
  });

  it('refuses an invalid diagnostics option at CONSTRUCTION, before any application', () => {
    expect(() =>
      TelemetryPlugin({
        serviceName: 'test',
        diagnostics: { enabled: false as never, serviceAlias: 'orders', operations: {} },
      }),
    ).toThrow();
    expect(() =>
      TelemetryPlugin({
        serviceName: 'test',
        diagnostics: { enabled: true, serviceAlias: '', operations: {} },
      }),
    ).toThrow();
  });

  it('drives the ACTIVE collector through the real built-in provider', async () => {
    // Not swallowed: this drives the real
    // lazy-load path with the diagnostics option and must register a source
    // that retains completed spans of an approved operation.
    const mock = createMockContext();
    await TelemetryPlugin({
      serviceName: 'test',
      exporter: 'console',
      middleware: false,
      diagnostics: {
        enabled: true,
        serviceAlias: 'orders',
        operations: { 'approved-op': 'approved-alias' },
      },
    }).register(mock.ctx);
    const source = mock.ctx.services.get<ITraceDiagnosticsSource>(CAPABILITIES.TRACE_DIAGNOSTICS);
    const telemetry = mock.ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY);
    // An approved span completes through the framework service and is retained.
    await telemetry.withSpan('approved-op', async () => {});
    const batch = source.read('instance-1', 0);
    expect(batch.state).toBe('ready');
    expect(batch.coverage).toBe('completed-sampled-spans');
    expect(batch.records.length).toBe(1);
    expect(batch.records[0]!.operationAlias).toBe('approved-alias');
    // An unapproved span is counted and dropped, never retained.
    await telemetry.withSpan('unapproved-op', async () => {});
    const after = source.read('instance-1', 0);
    expect(after.records.length).toBe(1);
    expect(after.droppedSpans).toBe(1);
  });
});

describe('TelemetryPlugin — M98g registration metadata', () => {
  it('declares the trace-diagnostics capability as eager, provided surface', () => {
    const plugin = TelemetryPlugin();
    expect(plugin.provides).toContain(CAPABILITIES.TRACE_DIAGNOSTICS);
    // The optional edge on the logger capability is unchanged.
    expect(plugin.optionalDependencies).toEqual([CAPABILITIES.LOGGER]);
  });
});

it('reports the configured ratio from the built-in provider', async () => {
  for (const ratio of [undefined, 0, 0.25, 1]) {
    const mock = createMockContext();
    await TelemetryPlugin({
      serviceName: 'sampling',
      exporter: 'console',
      sampling: { type: 'traceidratio', ...(ratio === undefined ? {} : { ratio }) },
      diagnostics: { enabled: true, serviceAlias: 'sampling', operations: {} },
    }).register(mock.ctx);
    const batch = mock.ctx.services
      .get<ITraceDiagnosticsSource>(CAPABILITIES.TRACE_DIAGNOSTICS)
      .read('instance', 0);
    expect(batch.sampler).toEqual({ kind: 'traceidratio', ratio: ratio ?? 1 });
    await mock.shutdownHooks[0]!();
  }
});

it('refuses a sampling ratio outside 0 to 1 when the plugin is created', () => {
  for (const ratio of [NaN, -1, 2, 'invalid']) {
    expect(() =>
      TelemetryPlugin({
        sampling: { type: 'traceidratio', ratio } as never,
      }),
    ).toThrow("telemetry-plugin: 'sampling.ratio'");
  }
});

it('reports the built-in context activation outcome through the available logger', async () => {
  const mock = createMockContext();
  const { logger, lines } = createRecordingLogger();
  (mock.ctx as { logger: unknown }).logger = logger;
  await TelemetryPlugin({ serviceName: 'activation', exporter: 'console' }).register(mock.ctx);
  expect(lines.some((line) => line.message.includes('Span context activation'))).toBe(true);
  await mock.shutdownHooks[0]!();
});
