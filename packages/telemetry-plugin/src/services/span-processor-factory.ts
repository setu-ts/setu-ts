/**
 * Factory for creating span processors from the loaded OTel SDK module.
 *
 * @module
 * @since 0.2.0
 */

import type { SpanExporter } from '@opentelemetry/sdk-trace';
import type {
  BatchSpanProcessorConfig,
  SpanProcessorKind,
  TelemetryPluginOptions,
} from '../interfaces/index.ts';

/** The SDK's own queue and batch sizes, used where the option leaves them out. */
const DEFAULT_QUEUE_SIZE = 2048;
const DEFAULT_BATCH_SIZE = 512;

/** The longest timer the runtimes keep; a larger value fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The most batches one queue may hold. A flush exports them all at once, beside
 * one export that may be running, and the OTLP exporter drops what is past 30.
 */
const MAX_BATCHES = 29;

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
  BatchSpanProcessor: new (
    options: { exporter: SpanExporter } & BatchSpanProcessorConfig,
  ) => unknown;
}

/**
 * Checks the `batch` option and completes its batch size.
 *
 * @param options - The plugin options
 * @returns The limits for the batch processor, or `undefined` when none are set
 * @throws {RangeError} When a limit is not a positive integer, a time is over
 *   2147483647 ms, the batch is larger than the queue, or the queue holds more
 *   than 29 batches
 * @throws {Error} When no batch processor of this plugin would read the option
 * @internal
 */
export function resolveBatchConfig(
  options: Pick<
    TelemetryPluginOptions,
    'batch' | 'spanProcessor' | 'tracerProviderFactory' | 'exporter'
  >,
): BatchSpanProcessorConfig | undefined {
  const { batch } = options;
  if (batch === undefined) return undefined;
  if (options.tracerProviderFactory !== undefined) {
    throw new Error(
      "TelemetryPlugin: 'batch' has no effect with 'tracerProviderFactory', whose host brings its own span processors",
    );
  }
  const kind = options.spanProcessor ?? (options.exporter === 'console' ? 'simple' : 'batch');
  if (kind !== 'batch') {
    throw new Error("TelemetryPlugin: 'batch' needs spanProcessor: 'batch'");
  }
  for (const [name, max] of [
    ['maxQueueSize', Number.MAX_SAFE_INTEGER],
    ['maxExportBatchSize', Number.MAX_SAFE_INTEGER],
    ['scheduledDelayMillis', MAX_TIMER_MS],
    ['exportTimeoutMillis', MAX_TIMER_MS],
  ] as const) {
    const value = batch[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max)) {
      throw new RangeError(
        `TelemetryPlugin: 'batch.${name}' must be a positive integer` +
          (max === MAX_TIMER_MS ? ` of at most ${max}` : ''),
      );
    }
  }
  const maxQueueSize = batch.maxQueueSize ?? DEFAULT_QUEUE_SIZE;
  const maxExportBatchSize = batch.maxExportBatchSize ?? Math.min(DEFAULT_BATCH_SIZE, maxQueueSize);
  if (maxExportBatchSize > maxQueueSize) {
    throw new RangeError(
      `TelemetryPlugin: 'batch.maxExportBatchSize' (${maxExportBatchSize}) must not be larger than 'batch.maxQueueSize' (${maxQueueSize})`,
    );
  }
  if (Math.ceil(maxQueueSize / maxExportBatchSize) > MAX_BATCHES) {
    throw new RangeError(
      `TelemetryPlugin: 'batch.maxQueueSize' (${maxQueueSize}) holds more than ${MAX_BATCHES} batches of ${maxExportBatchSize} spans, and the exporter drops what is past that in one flush. ` +
        `Set 'batch.maxExportBatchSize' to at least ${Math.ceil(maxQueueSize / MAX_BATCHES)}.`,
    );
  }
  return { ...batch, maxQueueSize, maxExportBatchSize };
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
 * @param batch - The validated batch limits, passed to the batch processor.
 * @returns A new span processor instance.
 * @since 0.2.0
 */
export function createSpanProcessor(
  kind: SpanProcessorKind,
  exporter: unknown,
  sdkMod: SpanProcessorSdkModule,
  batch?: BatchSpanProcessorConfig,
): unknown {
  const { SimpleSpanProcessor, BatchSpanProcessor } = sdkMod;
  // The caller's exporter handle is opaque here (the plugin never names an SDK
  // type at its optional-peer boundary); the processors only forward it.
  const spanExporter = exporter as SpanExporter;

  if (kind === 'batch') {
    return new BatchSpanProcessor({ ...batch, exporter: spanExporter });
  }

  return new SimpleSpanProcessor({ exporter: spanExporter });
}
