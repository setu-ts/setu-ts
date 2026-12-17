import type { InMemorySpanExporter, SpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import type { TestContext } from 'vitest';
import { loadOptionalProbePackage } from './optional-probe-package.ts';

export interface ProbeInstrumentation {
  setTracerProvider(provider: TracerProvider): void;
  enable(): void;
  disable(): void;
}

/** Creates a real tracer provider with an exporter the driver probe can inspect. */
export async function realProvider(ctx: TestContext, processors: readonly SpanProcessor[] = []) {
  const sdk = await loadOptionalProbePackage(
    ctx,
    '@opentelemetry/sdk-trace',
    () => import('@opentelemetry/sdk-trace'),
  );
  const resources = await loadOptionalProbePackage(
    ctx,
    '@opentelemetry/resources',
    () => import('@opentelemetry/resources'),
  );
  const exporter = new sdk.InMemorySpanExporter();
  const provider = new sdk.TracerProvider({
    resource: resources.resourceFromAttributes({ 'service.name': 'driver-probe' }),
    spanProcessors: [...processors, new sdk.SimpleSpanProcessor({ exporter })],
  });
  return { provider, exporter };
}

/** Reads the first completed statement span, preferring the requested attribute. */
export function recordedStatement(exporter: InMemorySpanExporter, key = 'db.statement') {
  for (const span of exporter.getFinishedSpans()) {
    const value = span.attributes[key] ?? span.attributes['db.query.text'];
    if (value !== undefined) return String(value);
  }
  return undefined;
}

/** Releases resources even when opening the driver or enabling its hooks failed. */
export async function closeProbe(
  provider: TracerProvider,
  instrumentation: ProbeInstrumentation | undefined,
  closeDriver: () => Promise<unknown> | undefined,
): Promise<void> {
  try {
    await closeDriver();
  } finally {
    try {
      instrumentation?.disable();
    } finally {
      await provider.shutdown();
    }
  }
}
