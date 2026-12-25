/**
 * Real-import integration test for the span-processor factory: the installed
 * `@opentelemetry/sdk-trace` constructs both processor kinds from the
 * `{ exporter }` options object the factory passes, and each exports a
 * finished span. Guarded: skipped when the optional peer is absent.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';
import {
  createSpanProcessor,
  resolveBatchConfig,
} from '../../src/services/span-processor-factory.ts';

let sdk: typeof import('@opentelemetry/sdk-trace') | undefined;
try {
  sdk = await import('@opentelemetry/sdk-trace');
} catch {
  sdk = undefined;
}

describe('span processor factory against the real SDK', () => {
  it.each(['simple', 'batch'] as const)(
    'exports a finished span through a real %s processor',
    { skip: sdk === undefined },
    async (kind) => {
      // The skip guard above is what makes this non-null.
      if (sdk === undefined) return;
      const { TracerProvider, InMemorySpanExporter } = sdk;
      const exporter = new InMemorySpanExporter();
      const processor = createSpanProcessor(kind, exporter, sdk);
      const provider = new TracerProvider({ spanProcessors: [processor as SpanProcessor] });
      try {
        provider.getTracer('span-processor-real-import').startSpan('exported-span').end();
        await provider.forceFlush();
        expect(exporter.getFinishedSpans().map((span) => span.name)).toContain('exported-span');
      } finally {
        await provider.shutdown();
      }
    },
  );

  it('drops nothing of the largest queue the batch option accepts', async () => {
    if (sdk === undefined) return;
    const limits = resolveBatchConfig({
      spanProcessor: 'batch',
      batch: { maxQueueSize: 58, maxExportBatchSize: 2, scheduledDelayMillis: 60_000 },
    });
    const sizes: number[] = [];
    let running = 0;
    let most = 0;
    const exporter = {
      export(spans: unknown[], done: (result: { code: number }) => void): void {
        sizes.push(spans.length);
        most = Math.max(most, ++running);
        setTimeout(() => {
          running--;
          done({ code: 0 });
        }, 5);
      },
      shutdown: () => Promise.resolve(),
    };
    const processor = createSpanProcessor('batch', exporter, sdk, limits);
    const provider = new sdk.TracerProvider({ spanProcessors: [processor as SpanProcessor] });
    const tracer = provider.getTracer('batch-limits');
    // Two spans start an export at once; 58 more fill the queue behind it.
    for (let i = 0; i < 60; i++) tracer.startSpan(`span-${i}`).end();
    await provider.shutdown();
    expect(sizes).toEqual(Array<number>(30).fill(2));
    expect(most).toBe(30);
  });
});
