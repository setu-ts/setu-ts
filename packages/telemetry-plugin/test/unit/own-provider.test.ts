import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { ITelemetryService } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { TelemetryPlugin } from '../../src/index.ts';
import { wrapOtelProvider } from '../../src/tracing/provider-host.ts';
import { createFakeTracerHost } from '../fixtures/fake-tracer-host.ts';

vi.mock('@opentelemetry/api', () => {
  throw new Error('API absent');
});

describe('tracerProviderFactory', () => {
  it.each([null, undefined, {}, { getTracer: true }, () => ({})])(
    'refuses a result with no supported tracing method',
    async (result) => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          TelemetryPlugin({ tracerProviderFactory: () => Promise.resolve(result as never) }),
        ],
      });
      await expect(app.start()).rejects.toMatchObject({
        name: 'TypeError',
        message: expect.stringMatching(
          /tracerProviderFactory.*TracerHost.*startSpan.*TracerProvider.*getTracer/,
        ),
      });
    },
  );

  it('uses the original TracerHost as the method receiver without loading the API', async () => {
    const host = {
      ...createFakeTracerHost(),
      getTracer: vi.fn(),
    };
    const startSpan = vi.spyOn(host, 'startSpan');
    const shutdown = vi.spyOn(host, 'shutdown');
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({ tracerProviderFactory: () => Promise.resolve(host) }),
      ],
    });
    await app.start();
    try {
      const telemetry = app.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY);
      await telemetry.withSpan('original-host', () => Promise.resolve());
      expect(startSpan.mock.contexts[0]).toBe(host);
      expect(host.getTracer).not.toHaveBeenCalled();
    } finally {
      await app.stop();
    }
    expect(shutdown.mock.contexts[0]).toBe(host);
  });

  it('calls lifecycle methods on their provider and defaults to a resolved promise', async () => {
    const getTracer = vi.fn(() => ({ startSpan: vi.fn() }));
    const provider = { getTracer, forceFlush: vi.fn(() => Promise.resolve()) };
    const host = wrapOtelProvider(provider, 'scope', undefined, false);
    await expect(host.forceFlush()).resolves.toBeUndefined();
    await expect(host.shutdown()).resolves.toBeUndefined();
    expect(provider.forceFlush.mock.contexts).toEqual([provider, provider]);
    expect(getTracer.mock.contexts[0]).toBe(provider);
    await expect(
      wrapOtelProvider({ getTracer }, 'scope', undefined, false).forceFlush(),
    ).resolves.toBeUndefined();
    await expect(
      wrapOtelProvider({ getTracer }, 'scope', undefined, false).shutdown(),
    ).resolves.toBeUndefined();
  });

  it('treats a provider with a startSpan of its own as a provider', async () => {
    const provider = { getTracer: vi.fn(), startSpan: vi.fn() };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({ tracerProviderFactory: () => Promise.resolve(provider) }),
      ],
    });
    // Wrapping loads the API, which is absent here.
    await expect(app.start()).rejects.toBeInstanceOf(OptionalDependencyUnavailableError);
  });

  it('reports the missing API when wrapping a provider', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({ tracerProviderFactory: () => Promise.resolve({ getTracer: vi.fn() }) }),
      ],
    });
    await expect(app.start()).rejects.toBeInstanceOf(OptionalDependencyUnavailableError);
  });
});
