/* eslint-disable require-await */
/**
 * TracerHost baggage scoping tests: activation carries the
 * request's allowlisted entries on the OTel context, `activeBaggage` reads
 * them back, foreign values are filtered, and a host without an API handle
 * neither carries nor reads anything.
 *
 * @module
 * @since 0.14.0
 */
import { TELEMETRY_CONTEXT_OPAQUE } from '@setu-ts/common';
import type { Span, SpanProcessor } from '@opentelemetry/sdk-trace';
import type { TelemetryPluginOptions } from '../../src/interfaces/index.ts';
import { TelemetryService } from '../../src/services/telemetry-service.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildTracerHost,
  setOtelApi,
  type OtelResourcesModule,
  type OtelSdkModule,
} from '../../src/tracing/tracer.ts';

/** The immutable key→value context the fake api hands out. */
interface FakeContext {
  readonly values: Map<symbol, unknown>;
  getValue(key: symbol): unknown;
  setValue(key: symbol, value: unknown): FakeContext;
  deleteValue(key: symbol): FakeContext;
}

function fakeContext(entries?: Map<symbol, unknown>): FakeContext {
  const values = entries ?? new Map<symbol, unknown>();
  return {
    values,
    getValue(key: symbol): unknown {
      return values.get(key);
    },
    deleteValue(key: symbol): FakeContext {
      const entries = new Map(values);
      entries.delete(key);
      return fakeContext(entries);
    },
    setValue(key: symbol, value: unknown): FakeContext {
      return fakeContext(new Map([...values, [key, value]]));
    },
  };
}

/** Installs a fake api whose `context.with` really swaps the active context. */
function installMapApi(): void {
  let current: FakeContext = fakeContext();
  setOtelApi({
    trace: {
      wrapSpanContext: () => ({}),
      setSpan: (context: unknown) => context,
      getActiveSpan: () => undefined,
    },
    context: {
      active: (): FakeContext => current,
      with: async <T>(context: unknown, fn: () => Promise<T>): Promise<T> => {
        const previous = current;
        current = context as FakeContext;
        try {
          return await fn();
        } finally {
          current = previous;
        }
      },
      setGlobalContextManager: () => true,
    },
    createContextKey: () => Symbol('setu-probe-key'),
  } as never);
}

/** The sdk/resources fakes `buildTracerHost` destructures. */
function fakeModules(processors?: SpanProcessor[]): {
  sdkMod: OtelSdkModule;
  resourcesMod: OtelResourcesModule;
} {
  return {
    sdkMod: {
      TracerProvider: class {
        constructor(config: { spanProcessors: SpanProcessor[] }) {
          processors?.push(...config.spanProcessors);
        }
        getTracer() {
          return {
            startSpan() {
              return {
                setAttribute: () => {},
                setStatus: () => {},
                recordException: () => {},
                end: () => {},
              };
            },
          };
        }
        async forceFlush() {}
        async shutdown() {}
      } as unknown as OtelSdkModule['TracerProvider'],
      SimpleSpanProcessor: class {} as unknown as OtelSdkModule['SimpleSpanProcessor'],
      BatchSpanProcessor: class {} as unknown as OtelSdkModule['BatchSpanProcessor'],
      TraceIdRatioBasedSampler: class {} as unknown as OtelSdkModule['TraceIdRatioBasedSampler'],
      AlwaysOnSampler: class {} as unknown as OtelSdkModule['AlwaysOnSampler'],
      ParentBasedSampler: class {} as unknown as OtelSdkModule['ParentBasedSampler'],
    },
    resourcesMod: {
      resourceFromAttributes: () => ({}),
    } as unknown as OtelResourcesModule,
  };
}

/** A host with activation on. */
function host(
  instrumentations?: TelemetryPluginOptions['instrumentations'],
  processors?: SpanProcessor[],
) {
  const { sdkMod, resourcesMod } = fakeModules(processors);
  return buildTracerHost({
    sdkMod,
    resourcesMod,
    pluginOptions: {
      serviceName: 'probe',
      exporter: 'console',
      ...(instrumentations === undefined ? {} : { instrumentations }),
    },
    consoleExporterCtor: class {} as never,
    validated: true,
    contextActivation: true,
  });
}

afterEach(() => {
  // Module-level state: restored so a fake cannot leak into another file's
  // no-api assertions.
  setOtelApi(null);
});

describe('TracerHost baggage scoping', () => {
  it('activate carries the entries; activeBaggage reads them back and restores', async () => {
    installMapApi();
    const h = host();
    expect(h.activeBaggage?.()).toEqual({});
    await h.activate!(
      { marker: 'span' },
      async () => {
        expect(h.activeBaggage?.()).toEqual({ 'tenant.id': 't-1' });
      },
      { 'tenant.id': 't-1' },
    );
    expect(h.activeBaggage?.()).toEqual({});
  });

  it('clears ambient baggage for an explicit parent without baggage and replaces it with supplied baggage', async () => {
    installMapApi();
    const service = new TelemetryService(host());
    const request = { _opaque: TELEMETRY_CONTEXT_OPAQUE } as const;
    await service.withSpan(
      'request',
      async () => {
        expect(service.activeBaggage()).toEqual({ tenant: 'a' });
        await service.withSpan('child', async () => {
          expect(service.activeBaggage()).toEqual({ tenant: 'a' });
        });
        await service.withSpan(
          'empty',
          async () => {
            expect(service.activeBaggage()).toEqual({});
          },
          { parentContext: request },
        );
        await service.withSpan(
          'other parent',
          async () => {
            expect(service.activeBaggage()).toEqual({ tenant: 'b' });
          },
          { parentContext: { ...request, baggage: { tenant: 'b' } } },
        );
        await service.withSpan(
          'independent root',
          async () => {
            expect(service.activeBaggage()).toEqual({});
          },
          { root: true, parentContext: { ...request, baggage: { tenant: 'b' } } },
        );
        expect(service.activeBaggage()).toEqual({ tenant: 'a' });
      },
      { parentContext: { ...request, baggage: { tenant: 'a' } } },
    );
    expect(service.activeBaggage()).toEqual({});
  });

  it('a foreign context value is filtered to the string entries', async () => {
    installMapApi();
    const h = host();
    await h.activate!(
      { marker: 'span' },
      async () => {
        expect(h.activeBaggage?.()).toEqual({ keep: 'v' });
      },
      { keep: 'v', wrong: 42 as unknown as string, alsoWrong: undefined as unknown as string },
    );
  });

  it('a host without activation declares neither member', () => {
    const { sdkMod, resourcesMod } = fakeModules();
    const h = buildTracerHost({
      sdkMod,
      resourcesMod,
      pluginOptions: { serviceName: 'probe', exporter: 'console' },
      consoleExporterCtor: class {} as never,
      validated: true,
    });
    expect(h.activate).toBeUndefined();
    expect(h.activeBaggage).toBeUndefined();
  });
});

describe('mysql2 span processor', () => {
  it.each([
    ['default', true, 'Duplicate entry ?'],
    ['custom', { config: { maskStatementHook: () => 'custom masked' } }, 'Duplicate entry ?'],
    ['disabled', { config: { maskStatement: false } }, undefined],
  ] as const)('renames mysql2 spans and applies %s error masking', (_label, config, expected) => {
    const processors: SpanProcessor[] = [];
    host({ mysql2: config }, processors);
    const updateName = vi.fn();
    const setStatus = vi.fn();
    const fake = {
      name: "select\n'private'",
      attributes: {},
      events: [],
      instrumentationScope: { name: '@opentelemetry/instrumentation-mysql2' },
      status: { code: 2, message: "Duplicate entry 'private' for key 'probe'" },
      updateName,
      setStatus,
    } as unknown as Span;
    for (const processor of processors) {
      processor.onStart?.(fake, {} as never);
      processor.onEnding?.(fake);
    }
    expect(updateName).toHaveBeenCalledExactlyOnceWith('SELECT');
    if (expected === undefined) expect(setStatus).not.toHaveBeenCalled();
    else expect(setStatus).toHaveBeenCalledExactlyOnceWith({ code: 2, message: expected });
  });
});
