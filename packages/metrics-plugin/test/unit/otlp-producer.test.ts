/**
 * OTLP producer tests: the snapshot translation, the internal producer's
 * `MetricProducer` shape, and — against the REAL sdk-metrics — the
 * experimental `metricProducers` reader option this file owns. The shape test
 * feeds the real reader through a real `MeterProvider` and reads the registry's
 * point back through `collect()`, so it fails the day the option moves or
 * changes shape.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import type { MetricSnapshot } from '../../src/interfaces/index.ts';
import {
  buildOtlpMetricsExport,
  createRegistryMetricProducer,
  translateSnapshots,
  type OtelEnums,
  type OtlpMetricsExporterModule,
  type OtlpResourcesModule,
  type SdkMetricsModule,
} from '../../src/export/otlp-producer.ts';

const BASE = {
  name: 'http_requests_total',
  type: 'counter',
  help: 'total requests',
  labels: [] as readonly string[],
} as const;

function snapshot(partial: Partial<MetricSnapshot>): MetricSnapshot {
  return { ...BASE, labels: [], values: new Map(), ...partial } as MetricSnapshot;
}

describe('translateSnapshots', () => {
  const enums: OtelEnums = {
    dataPointType: { HISTOGRAM: 0, EXPONENTIAL_HISTOGRAM: 1, GAUGE: 2, SUM: 3 },
    temporality: { DELTA: 0, CUMULATIVE: 1 },
  };

  it('exports counters as monotonic cumulative sums, one point per label set', () => {
    const metrics = translateSnapshots(
      [
        snapshot({
          labels: ['method'],
          values: new Map([
            ['GET', { value: 5, labels: { method: 'GET' } }],
            ['POST', { value: 2, labels: { method: 'POST' } }],
          ]),
        }),
      ],
      enums,
      { startMs: 41_000, readNowMs: () => 42_000 },
    );
    expect(metrics).toHaveLength(1);
    const sum = metrics[0] as {
      dataPointType: number;
      isMonotonic: boolean;
      aggregationTemporality: number;
      dataPoints: Array<{
        attributes: Record<string, string>;
        value: number;
        startTime: [number, number];
        endTime: [number, number];
      }>;
      descriptor: { name: string; description: string };
    };
    expect(sum.dataPointType).toBe(3); // the runtime SUM value
    expect(sum.isMonotonic).toBe(true);
    expect(sum.aggregationTemporality).toBe(1); // cumulative
    expect(sum.dataPoints).toHaveLength(2);
    expect(sum.dataPoints[0]).toEqual({
      attributes: { method: 'GET' },
      value: 5,
      startTime: [41, 0],
      endTime: [42, 0],
    });
    expect(sum.descriptor).toEqual({
      name: 'http_requests_total',
      description: 'total requests',
      unit: '',
      valueType: 1,
    });
  });

  it('exports gauges, histograms with bucket counts, and skips summaries', () => {
    const metrics = translateSnapshots(
      [
        snapshot({
          name: 'queue_depth',
          type: 'gauge',
          values: new Map([['', { value: 3 }]]),
        }),
        snapshot({
          name: 'http_request_duration_seconds',
          type: 'histogram',
          values: new Map([
            [
              '',
              {
                value: 9,
                sum: 4.5,
                buckets: new Map<number, number>([
                  [0.1, 3],
                  [1, 7],
                  [Number.POSITIVE_INFINITY, 9],
                ]),
              },
            ],
          ]),
        }),
        snapshot({ name: 'summary_one', type: 'summary', values: new Map([['', { value: 1 }]]) }),
      ],
      enums,
      { startMs: 41_000, readNowMs: () => 42_000 },
    );
    expect(metrics).toHaveLength(2);
    const histogram = metrics[1] as {
      dataPointType: number;
      dataPoints: Array<{
        value: {
          count: number;
          sum: number;
          buckets: { counts: number[]; boundaries: number[] };
        };
      }>;
    };
    expect(histogram.dataPointType).toBe(0); // the runtime HISTOGRAM value
    // Per-bucket counts (cum 3, cum 7, total 9): [3, 4, 2] — the overflow
    // bucket included, `bucketCounts.length === boundaries.length + 1`.
    expect(histogram.dataPoints[0]!.value.buckets.counts).toEqual([3, 4, 2]);
    expect(histogram.dataPoints[0]!.value.buckets.boundaries).toEqual([0.1, 1]);
    expect(histogram.dataPoints[0]!.value.count).toBe(9);
    expect(histogram.dataPoints[0]!.value.sum).toBe(4.5);
    // The registry does not track min/max: neither is exported.
    expect(histogram.dataPoints[0]!.value).not.toHaveProperty('min');
    expect(histogram.dataPoints[0]!.value).not.toHaveProperty('max');
  });

  it('defaults a histogram with no recorded buckets and an omitted serviceName', () => {
    // A histogram whose value entry carries no bucket map: the translation
    // synthesizes empty counts/bounds instead of failing the export.
    const metrics = translateSnapshots(
      [
        snapshot({
          name: 'bare_histogram',
          type: 'histogram',
          values: new Map([['', { value: 1, sum: 1 }]]),
        }),
      ],
      enums,
      { startMs: 41_000, readNowMs: () => 42_000 },
    );
    const histogram = metrics[0] as {
      dataPoints: Array<{ value: { buckets: { counts: number[]; boundaries: number[] } } }>;
    };
    expect(histogram.dataPoints[0]!.value.buckets).toEqual({ counts: [0], boundaries: [] });
  });

  it('omits non-finite gauge and histogram points', () => {
    const metrics = translateSnapshots(
      [
        snapshot({
          name: 'g',
          type: 'gauge',
          values: new Map([
            ['nan', { value: Number.NaN }],
            ['infinity', { value: Number.POSITIVE_INFINITY }],
            ['finite', { value: 3 }],
          ]),
        }),
        snapshot({
          name: 'h',
          type: 'histogram',
          values: new Map([
            ['non-finite count', { value: Number.POSITIVE_INFINITY, sum: 7 }],
            ['non-finite sum', { value: 1, sum: Number.NaN }],
            ['non-finite bucket', { value: 1, sum: 7, buckets: new Map([[1, Number.NaN]]) }],
            ['finite', { value: 1, sum: 7, buckets: new Map([[Number.POSITIVE_INFINITY, 1]]) }],
          ]),
        }),
      ],
      enums,
      { startMs: 41_000, readNowMs: () => 42_000 },
    );
    const gauge = metrics[0] as { dataPoints: Array<{ value: number }> };
    expect(gauge.dataPoints.map((point) => point.value)).toEqual([3]);
    const histogram = metrics[1] as { dataPoints: Array<{ value: { sum: number } }> };
    expect(histogram.dataPoints.map((point) => point.value.sum)).toEqual([7]);
  });
});

describe('createRegistryMetricProducer', () => {
  it('collects the registry snapshot as a scope-named CollectionResult', async () => {
    const producer = createRegistryMetricProducer(
      {
        snapshot: () => [snapshot({ values: new Map([['', { value: 1 }]]) })],
      },
      {
        dataPointType: { HISTOGRAM: 0, EXPONENTIAL_HISTOGRAM: 1, GAUGE: 2, SUM: 3 },
        temporality: { DELTA: 0, CUMULATIVE: 1 },
      },
      { startMs: 0, readNowMs: () => 0 },
    );
    const result = await producer.collect();
    expect(result.errors).toEqual([]);
    const scope = result.resourceMetrics.scopeMetrics[0]!;
    expect(scope.scope.name).toBe('@setu-ts/metrics-plugin');
    expect(scope.metrics).toHaveLength(1);
  });

  it('reads the wall clock on EVERY collect: a later collection carries a later endTime', async () => {
    // The frozen-clock defect: one wall-clock reading when the export was
    // built made every later export repeat the same timestamp. Two collects
    // with an advancing clock must differ in endTime, and startTime must stay
    // the series start the cumulative temporality needs.
    let nowMs = 41_000;
    const producer = createRegistryMetricProducer(
      {
        snapshot: () => [snapshot({ values: new Map([['', { value: 1 }]]) })],
      },
      {
        dataPointType: { HISTOGRAM: 0, EXPONENTIAL_HISTOGRAM: 1, GAUGE: 2, SUM: 3 },
        temporality: { DELTA: 0, CUMULATIVE: 1 },
      },
      { startMs: 40_000, readNowMs: () => nowMs },
    );
    const pointOf = async (): Promise<{
      startTime: [number, number];
      endTime: [number, number];
    }> => {
      const result = await producer.collect();
      const scope = result.resourceMetrics.scopeMetrics[0]!;
      const metric = scope.metrics[0] as {
        dataPoints: Array<{ startTime: [number, number]; endTime: [number, number] }>;
      };
      return metric.dataPoints[0]!;
    };
    const first = await pointOf();
    nowMs = 42_000;
    const second = await pointOf();
    expect(first.startTime).toEqual([40, 0]);
    expect(first.endTime).toEqual([41, 0]);
    expect(second.startTime).toEqual([40, 0]);
    expect(second.endTime).toEqual([42, 0]);
    expect(second.endTime[0]! > first.endTime[0]!).toBe(true);
    // startTime <= endTime on each collection.
    expect(first.startTime[0]! <= first.endTime[0]!).toBe(true);
    expect(second.startTime[0]! <= second.endTime[0]!).toBe(true);
  });
});

describe('buildOtlpMetricsExport — the experimental seam, pinned', () => {
  const enums = {
    DataPointType: { HISTOGRAM: 0, EXPONENTIAL_HISTOGRAM: 1, GAUGE: 2, SUM: 3 } as const,
    AggregationTemporality: { DELTA: 0, CUMULATIVE: 1 } as const,
    AggregationType: { DEFAULT: 0 },
  };
  const fakeSdk = (captured: { reader?: unknown; provider?: unknown }): SdkMetricsModule => ({
    ...enums,
    MeterProvider: class {
      constructor(options: { resource?: unknown; readers?: unknown[] }) {
        captured.provider = options;
      }
      async shutdown(): Promise<void> {}
    } as unknown as SdkMetricsModule['MeterProvider'],
    PeriodicExportingMetricReader: class {
      constructor(options: unknown) {
        captured.reader = options;
      }
    } as unknown as SdkMetricsModule['PeriodicExportingMetricReader'],
  });
  const fakeExporter = (captured: { exporter?: unknown }): OtlpMetricsExporterModule => ({
    OTLPMetricExporter: class {
      constructor(options: unknown) {
        captured.exporter = options;
      }
    } as unknown as OtlpMetricsExporterModule['OTLPMetricExporter'],
  });
  const fakeResources: OtlpResourcesModule = {
    resourceFromAttributes: (attrs) => attrs,
  };
  it('refuses a 1.x SDK by package name, with the version to install', () => {
    const build = (sdk: SdkMetricsModule, resources: OtlpResourcesModule) => () =>
      buildOtlpMetricsExport(
        { snapshot: () => [] },
        { endpoint: 'http://collector:4318/v1/metrics' },
        { startMs: 0, readNowMs: () => 0 },
        sdk,
        fakeExporter({}),
        resources,
      );
    // 1.x of `resources` has no `resourceFromAttributes`, 1.x of `sdk-metrics` no `AggregationType`.
    const oneDotX: Partial<SdkMetricsModule> = fakeSdk({});
    delete oneDotX.AggregationType;
    expect(build(oneDotX as SdkMetricsModule, fakeResources)).toThrow(
      /'@opentelemetry\/sdk-metrics'.*1\.x.*\^3\.1\.2/,
    );
    expect(build(fakeSdk({}), { Resource: class {} } as unknown as OtlpResourcesModule)).toThrow(
      /'@opentelemetry\/resources'.*1\.x.*\^3\.1\.2/,
    );
  });

  it('defaults serviceName to the telemetry plugin default, and the option wins', () => {
    // No option: the telemetry plugin's own default, so one application's
    // traces and metrics carry the same service.name.
    const fallback: { provider?: unknown; reader?: unknown; exporter?: unknown } = {};
    buildOtlpMetricsExport(
      { snapshot: () => [] },
      { endpoint: 'http://collector:4318/v1/metrics' },
      { startMs: 0, readNowMs: () => 0 },
      fakeSdk(fallback),
      fakeExporter(fallback),
      fakeResources,
    );
    expect(
      (fallback.provider as { resource: Record<string, string> }).resource['service.name'],
    ).toBe('hono-app');
    // The option wins over the default.
    const named: { provider?: unknown; reader?: unknown; exporter?: unknown } = {};
    buildOtlpMetricsExport(
      { snapshot: () => [] },
      { endpoint: 'http://collector:4318/v1/metrics', serviceName: 'orders' },
      { startMs: 0, readNowMs: () => 0 },
      fakeSdk(named),
      fakeExporter(named),
      fakeResources,
    );
    expect((named.provider as { resource: Record<string, string> }).resource['service.name']).toBe(
      'orders',
    );
  });

  it('hands the producer to the reader under metricProducers, and the resource carries service.name', () => {
    const captured: { reader?: unknown; provider?: unknown; exporter?: unknown } = {};
    buildOtlpMetricsExport(
      { snapshot: () => [] },
      { endpoint: 'http://collector:4318/v1/metrics', serviceName: 'orders' },
      { startMs: 0, readNowMs: () => 0 },
      fakeSdk(captured),
      fakeExporter(captured),
      fakeResources,
    );
    expect(
      (captured.provider as { resource: Record<string, string> }).resource['service.name'],
    ).toBe('orders');
    const readerOptions = captured.reader as {
      exporter: unknown;
      exportIntervalMillis?: number;
      metricProducers?: unknown[];
    };
    expect(readerOptions.metricProducers).toHaveLength(1);
    expect(typeof (readerOptions.metricProducers![0] as { collect: unknown }).collect).toBe(
      'function',
    );
    expect(readerOptions.exportIntervalMillis).toBeUndefined();
    expect(captured.exporter).toEqual({ url: 'http://collector:4318/v1/metrics' });
    const providerOptions = captured.provider as {
      resource: Record<string, string>;
      readers: unknown[];
    };
    expect(providerOptions.resource['service.name']).toBe('orders');
    expect(providerOptions.readers).toHaveLength(1);
  });

  it('carries headers and the interval when configured', () => {
    const captured: { reader?: unknown; exporter?: unknown } = {};
    buildOtlpMetricsExport(
      { snapshot: () => [] },
      {
        endpoint: 'http://collector:4318/v1/metrics',
        headers: { authorization: 'Bearer t' },
        intervalMs: 5000,
        serviceName: 'orders',
      },
      { startMs: 0, readNowMs: () => 0 },
      fakeSdk(captured),
      fakeExporter(captured),
      fakeResources,
    );
    expect(captured.exporter).toEqual({
      url: 'http://collector:4318/v1/metrics',
      headers: { authorization: 'Bearer t' },
    });
    expect((captured.reader as { exportIntervalMillis?: number }).exportIntervalMillis).toBe(5000);
  });

  describe('the guarded default imports', () => {
    it('each absent peer throws the named load error', async () => {
      const { vi } = await import('vitest');
      const { createOtlpMetricsExport } = await import('../../src/export/otlp-producer.ts');
      const source = { snapshot: () => [] };
      const options = { endpoint: 'http://collector:4318/v1/metrics' };

      for (const specifier of [
        '@opentelemetry/sdk-metrics',
        '@opentelemetry/exporter-metrics-otlp-http',
        '@opentelemetry/resources',
      ]) {
        vi.doMock(specifier, () => {
          throw new Error('Cannot find package');
        });
        try {
          let caught: unknown;
          try {
            await createOtlpMetricsExport(source, options, 0, () => 0);
          } catch (error) {
            caught = error;
          }
          const loadError = caught as Error & { dependency: string; cause: unknown };
          expect(loadError).toBeInstanceOf(Object);
          expect(loadError.name).toBe('OptionalDependencyUnavailableError');
          expect(loadError.dependency).toBe(specifier);
          expect(loadError.cause).toBeInstanceOf(Error);
        } finally {
          vi.doUnmock(specifier);
        }
      }
    });
  });

  it('reads a registry point back through the REAL reader and provider (guarded)', async (ctx) => {
    let sdk: typeof import('@opentelemetry/sdk-metrics');
    let resources: typeof import('@opentelemetry/resources');
    try {
      sdk = await import('@opentelemetry/sdk-metrics');
      resources = await import('@opentelemetry/resources');
    } catch {
      // The optional peers are absent on this install; the fake tests above
      // pin the construction.
      ctx.skip();
      return;
    }
    // The runtime enum values the producer relies on, pinned against the real
    // module: a reshuffle must fail here, not mislabel exported points.
    expect(sdk.DataPointType.HISTOGRAM).toBe(0);
    expect(sdk.DataPointType.EXPONENTIAL_HISTOGRAM).toBe(1);
    expect(sdk.DataPointType.GAUGE).toBe(2);
    expect(sdk.DataPointType.SUM).toBe(3);
    expect(sdk.AggregationTemporality.DELTA).toBe(0);
    expect(sdk.AggregationTemporality.CUMULATIVE).toBe(1);
    const counter = {
      name: 'probe_total',
      type: 'counter',
      help: 'probe',
      labels: [] as readonly string[],
      values: new Map([['', { value: 7 }]]),
    } as MetricSnapshot;
    // An exporter the real reader accepts but that never touches the network.
    class NoopExporter {
      export(_records: unknown, resultCallback: (result: { code: number }) => void): void {
        resultCallback({ code: 0 });
      }
      async shutdown(): Promise<void> {}
      async forceFlush(): Promise<void> {}
      selectAggregationTemporality(): number {
        return sdk.AggregationTemporality.CUMULATIVE;
      }
    }
    // The exact construction this file performs: the experimental option,
    // spelled as the installed sdk-metrics spells it. A rename or reshape of
    // `metricProducers` fails HERE, and the registry point below is then
    // missing — two independent failures, one cause. The wall clock advances
    // between the two collections, so each export must carry its OWN time.
    let nowMs = 1_000;
    const producer = createRegistryMetricProducer(
      { snapshot: () => [counter] },
      { dataPointType: sdk.DataPointType, temporality: sdk.AggregationTemporality },
      { startMs: 0, readNowMs: () => nowMs },
    );
    const reader = new sdk.PeriodicExportingMetricReader({
      exporter: new NoopExporter() as never,
      metricProducers: [producer] as never,
    });
    try {
      new sdk.MeterProvider({
        resource: resources.resourceFromAttributes({ 'service.name': 'probe' }),
        readers: [reader],
      });
      type Collected = {
        resourceMetrics: {
          scopeMetrics: {
            scope: { name: string };
            metrics: {
              descriptor: { name: string };
              dataPoints: Array<{ startTime: [number, number]; endTime: [number, number] }>;
            }[];
          }[];
        };
      };
      const collectOnce = (reader as unknown as { collect(): Promise<Collected> }).collect.bind(
        reader,
      );
      const pointOf = (collected: Collected) => {
        const scope = collected.resourceMetrics.scopeMetrics.find(
          (entry) => entry.scope.name === '@setu-ts/metrics-plugin',
        );
        expect(scope).toBeDefined();
        const metric = scope!.metrics.find((entry) => entry.descriptor.name === 'probe_total');
        expect(metric).toBeDefined();
        return metric!.dataPoints[0]!;
      };
      const firstPoint = pointOf(await collectOnce());
      nowMs = 2_000;
      const secondPoint = pointOf(await collectOnce());
      // startTime stays the series start; endTime is each collection's own time.
      expect(firstPoint.startTime).toEqual([0, 0]);
      expect(firstPoint.endTime).toEqual([1, 0]);
      expect(secondPoint.startTime).toEqual([0, 0]);
      expect(secondPoint.endTime).toEqual([2, 0]);
      expect(secondPoint.endTime[0]! > firstPoint.endTime[0]!).toBe(true);
      expect(firstPoint.startTime[0]! <= firstPoint.endTime[0]!).toBe(true);
      expect(secondPoint.startTime[0]! <= secondPoint.endTime[0]!).toBe(true);
    } finally {
      await reader.shutdown();
    }
  });
});
