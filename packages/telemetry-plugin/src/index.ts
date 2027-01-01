/**
 * @module
 *
 * OpenTelemetry distributed tracing plugin for Setu-TS.
 *
 * Provides `ITelemetryService` registration under `CAPABILITIES.TELEMETRY`,
 * a request-span middleware at priority 30, and lazy-loaded OTel SDK support.
 *
 * @since 0.2.0
 */

export { TelemetryPlugin } from './plugin/telemetry-plugin.ts';
export type {
  BaggageConfig,
  InstrumentationConfig,
  InstrumentationKind,
  InstrumentationsConfig,
  InstrumentationSwitch,
  SamplingConfig,
  SpanExporterKind,
  BatchSpanProcessorConfig,
  SpanProcessorKind,
  TelemetryPluginOptions,
  TraceDiagnosticsOptions,
  TracerHost,
} from './interfaces/index.ts';
export {
  TELEMETRY_BAGGAGE_STATE_KEY,
  TELEMETRY_SPAN_KEY,
  telemetryMiddleware,
} from './plugin/telemetry-plugin.ts';
/** A provider supplied by the application. @since 0.15.0 */
export type { OtelTracerProvider } from './interfaces/index.ts';
export { NoopTelemetryService } from './services/telemetry-service.ts';

// Re-export common types for convenience
export type {
  ISpan,
  ITelemetryService,
  SpanAttributeValue,
  SpanKind,
  SpanOptions,
  SpanStatus,
  TelemetryContext,
} from '@setu-ts/common';
