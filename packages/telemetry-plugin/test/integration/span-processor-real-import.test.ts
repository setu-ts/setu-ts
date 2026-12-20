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
import { createSpanProcessor } from '../../src/services/span-processor-factory.ts';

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
});
