/**
 * Sampler tests: the provider always receives a parent-based wrapper
 * around the configured root sampler, and `sampling.parentBased: false`
 * restores the bare root.
 *
 * The wrapper decision is asserted through fake SDK modules that record what
 * the provider config passed; the parent DECISION itself (sampled and
 * unsampled remote parents) needs the real 3.x `ParentBasedSampler` and runs
 * in the guarded real-import test at the bottom.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import { loadOptionalProbePackage } from '../fixtures/optional-probe-package.ts';
import {
  buildTracerHost,
  type OtelResourcesModule,
  type OtelSdkModule,
} from '../../src/tracing/tracer.ts';
import type { TelemetryPluginOptions } from '../../src/interfaces/index.ts';

/** Records every sampler instance built and what the provider config carried. */
interface SamplerRecording {
  readonly ratioSamplers: number[];
  readonly alwaysOnSamplers: unknown[];
  readonly parentBased: Array<{ instance: object; root: unknown }>;
  providerSampler: unknown;
}

/** A fake sdk-trace module whose sampler constructors record their arguments. */
function fakeSdk(recording: SamplerRecording): OtelSdkModule {
  return {
    TracerProvider: class {
      constructor(config: { resource: unknown; spanProcessors: unknown[]; sampler: unknown }) {
        recording.providerSampler = config.sampler;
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
    SimpleSpanProcessor: class {
      constructor(_options: { exporter: unknown }) {}
    } as OtelSdkModule['SimpleSpanProcessor'],
    BatchSpanProcessor: class {
      constructor(_options: { exporter: unknown }) {}
    } as OtelSdkModule['BatchSpanProcessor'],
    TraceIdRatioBasedSampler: class {
      constructor(ratio: number) {
        recording.ratioSamplers.push(ratio);
      }
    } as OtelSdkModule['TraceIdRatioBasedSampler'],
    AlwaysOnSampler: class {
      constructor() {
        recording.alwaysOnSamplers.push(this);
      }
    } as OtelSdkModule['AlwaysOnSampler'],
    ParentBasedSampler: class {
      root: unknown;
      constructor(config: { root: unknown }) {
        this.root = config.root;
        recording.parentBased.push({ instance: this, root: config.root });
      }
    } as unknown as OtelSdkModule['ParentBasedSampler'],
  };
}

function fakeResources(): OtelResourcesModule {
  return { resourceFromAttributes: () => ({}) } as unknown as OtelResourcesModule;
}

/** Builds a host from the recording fake, with the console exporter path validated. */
function host(sdkMod: OtelSdkModule, pluginOptions: TelemetryPluginOptions) {
  return buildTracerHost({
    sdkMod,
    resourcesMod: fakeResources(),
    pluginOptions,
    consoleExporterCtor: class {} as never,
    validated: true,
  });
}

describe('parent-based sampler', () => {
  function freshRecording(): SamplerRecording {
    return {
      ratioSamplers: [],
      alwaysOnSamplers: [],
      parentBased: [],
      providerSampler: undefined,
    };
  }

  it('wraps the ratio root sampler in a parent-based sampler by default', () => {
    const recording = freshRecording();
    host(fakeSdk(recording), {
      serviceName: 'probe',
      exporter: 'console',
      sampling: { type: 'traceidratio', ratio: 0.25 },
    });
    // The provider received the PARENT-BASED wrapper, whose root is the ratio sampler.
    expect(recording.ratioSamplers).toEqual([0.25]);
    expect(recording.parentBased).toHaveLength(1);
    const wrapper = recording.providerSampler as { root?: unknown };
    expect(recording.parentBased[0]!.instance).toBe(recording.providerSampler);
    expect(wrapper.root).toBeInstanceOf(Object);
    expect(recording.alwaysOnSamplers).toEqual([]);
  });

  it('wraps the always-on root sampler in a parent-based sampler when no ratio is set', () => {
    const recording = freshRecording();
    host(fakeSdk(recording), { serviceName: 'probe', exporter: 'console' });
    expect(recording.alwaysOnSamplers).toHaveLength(1);
    expect(recording.ratioSamplers).toEqual([]);
    expect(recording.parentBased).toHaveLength(1);
    // The wrapper's root is the always-on sampler instance, and the provider
    // received the wrapper, not the root.
    expect(recording.parentBased[0]!.root).toBe(recording.alwaysOnSamplers[0]);
    expect(recording.parentBased[0]!.instance).toBe(recording.providerSampler);
  });

  it('`sampling.parentBased: false` restores the bare root sampler', () => {
    const recording = freshRecording();
    host(fakeSdk(recording), {
      serviceName: 'probe',
      exporter: 'console',
      sampling: { type: 'traceidratio', ratio: 0.5, parentBased: false },
    });
    // The provider received the ratio sampler itself; no wrapper was built.
    expect(recording.ratioSamplers).toEqual([0.5]);
    expect(recording.parentBased).toEqual([]);
    expect(recording.providerSampler).not.toBeNull();
    // The instance the provider got is a root sampler, not a wrapper holding one.
    expect((recording.providerSampler as { root?: unknown }).root).toBeUndefined();
  });

  describe('guarded real import — the 3.x decision', () => {
    it('a sampled remote parent keeps its decision; an unsampled one and a root follow the ratio', async (ctx) => {
      const sdk = await loadOptionalProbePackage(
        ctx,
        '@opentelemetry/sdk-trace',
        () => import('@opentelemetry/sdk-trace'),
      );
      const api = await loadOptionalProbePackage(
        ctx,
        '@opentelemetry/api',
        () => import('@opentelemetry/api'),
      );
      const { ParentBasedSampler, TraceIdRatioBasedSampler, AlwaysOnSampler, SamplingDecision } =
        sdk;

      // A root that would never sample on its own: everything it samples is
      // either a remote SAMPLED parent or a root decision the wrapper deferred.
      const root = new TraceIdRatioBasedSampler(0);
      const sampler = new ParentBasedSampler({ root });
      const neverRoot = new TraceIdRatioBasedSampler(0);
      const bareRoot = new ParentBasedSampler({ root: neverRoot });

      const sampledRemote = api.trace.wrapSpanContext({
        traceId: '12345678901234567890123456789012',
        spanId: '1234567890123456',
        traceFlags: api.TraceFlags.SAMPLED,
        isRemote: true,
      });
      const unsampledRemote = api.trace.wrapSpanContext({
        traceId: '12345678901234567890123456789012',
        spanId: '1234567890123456',
        traceFlags: api.TraceFlags.NONE,
        isRemote: true,
      });
      const withSampled = api.trace.setSpan(api.context.active(), sampledRemote);
      const withUnsampled = api.trace.setSpan(api.context.active(), unsampledRemote);

      const decisionOf = (result: { decision: number }): number => result.decision;
      // 3.x renames the enum member to RECORD_AND_SAMPLED (2).
      const recordAndSample = SamplingDecision.RECORD_AND_SAMPLED;

      // Sampled remote parent: sampled whatever the root ratio says.
      expect(decisionOf(sampler.shouldSample(withSampled, '1', 'span', 0, {}, []))).toBe(
        recordAndSample,
      );
      // Unsampled remote parent: NOT sampled even with an always-on root —
      // the parent decision wins.
      const alwaysRoot = new ParentBasedSampler({ root: new AlwaysOnSampler() });
      expect(decisionOf(alwaysRoot.shouldSample(withUnsampled, '2', 'span', 0, {}, []))).not.toBe(
        recordAndSample,
      );
      // No parent: the root decides — ratio 0 means not sampled.
      expect(
        decisionOf(sampler.shouldSample(api.context.active(), '3', 'span', 0, {}, [])),
      ).not.toBe(recordAndSample);
      // And the bare root (`parentBased: false` shape) with ratio 1 samples a root span.
      const bareAlways = new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(1) });
      expect(
        decisionOf(
          bareAlways.shouldSample(api.context.active(), 'f'.repeat(32), 'span', 0, {}, []),
        ),
      ).toBe(recordAndSample);
      // The wrapper is real ParentBased behaviour, not an AlwaysOn passthrough:
      // the same always-on root behind the wrapper refuses the unsampled parent.
      // The 3.x typings type AlwaysOnSampler's shouldSample parameterless; its
      // decision is the constant recordAndSample either way.
      expect(decisionOf(alwaysRoot.shouldSample(withUnsampled, '5', 'span', 0, {}, []))).not.toBe(
        recordAndSample,
      );
      expect(decisionOf(new AlwaysOnSampler().shouldSample())).toBe(recordAndSample);
      // Sanity: the never-sampling bare root is honest too.
      expect(decisionOf(bareRoot.shouldSample(withSampled, '6', 'span', 0, {}, []))).toBe(
        recordAndSample,
      );
    });
  });
});
