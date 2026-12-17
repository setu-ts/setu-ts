/**
 * Factory for creating span processors from the loaded OTel SDK module.
 *
 * @module
 * @since 0.2.0
 */

import type { SpanExporter } from '@opentelemetry/sdk-trace';
import type { SpanProcessorKind } from '../interfaces/index.ts';

/**
 * Module handle for the OTel SDK trace package — provides processor constructors.
 *
 * The exporter is typed as the SDK's own `SpanExporter`, so the real
 * `SimpleSpanProcessor` and `BatchSpanProcessor` classes satisfy this
 * interface and a change to their constructor shape fails to compile here.
 *
 * @internal
 */
export interface SpanProcessorSdkModule {
  SimpleSpanProcessor: new (options: { exporter: SpanExporter }) => unknown;
  BatchSpanProcessor: new (options: { exporter: SpanExporter }) => unknown;
}

/**
 * Creates a span processor of the requested kind.
 *
 * Both `SimpleSpanProcessor` and `BatchSpanProcessor` are imported from the
 * already-pinned `@opentelemetry/sdk-trace` and passed in via
 * `sdkMod` — this factory does NOT perform lazy imports itself.
 *
 * @param kind - The processor kind (`'simple'` or `'batch'`).
 * @param exporter - The span exporter instance to attach to the processor.
 * @param sdkMod - The loaded OTel SDK module providing processor constructors.
 * @returns A new span processor instance.
 * @since 0.2.0
 */
export function createSpanProcessor(
  kind: SpanProcessorKind,
  exporter: unknown,
  sdkMod: SpanProcessorSdkModule,
): unknown {
  const { SimpleSpanProcessor, BatchSpanProcessor } = sdkMod;
  // The caller's exporter handle is opaque here (the plugin never names an SDK
  // type at its optional-peer boundary); the processors only forward it.
  const spanExporter = exporter as SpanExporter;

  if (kind === 'batch') {
    return new BatchSpanProcessor({ exporter: spanExporter });
  }

  return new SimpleSpanProcessor({ exporter: spanExporter });
}
