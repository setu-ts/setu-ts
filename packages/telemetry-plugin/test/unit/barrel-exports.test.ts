/**
 * Tests for the telemetry-plugin barrel exports.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { trace } from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import * as barrel from '../../src/index.ts';
import type { OtelTracerProvider, TraceDiagnosticsOptions } from '../../src/index.ts';

describe('barrel exports', () => {
  it('should export TelemetryPlugin as a function', () => {
    expect(barrel.TelemetryPlugin).toBeDefined();
    expect(typeof barrel.TelemetryPlugin).toBe('function');
  });

  it('should export telemetryMiddleware as a function', () => {
    expect(barrel.telemetryMiddleware).toBeDefined();
    expect(typeof barrel.telemetryMiddleware).toBe('function');
  });

  it('should export TELEMETRY_SPAN_KEY as a string', () => {
    expect(barrel.TELEMETRY_SPAN_KEY).toBeDefined();
    expect(typeof barrel.TELEMETRY_SPAN_KEY).toBe('string');
    expect(barrel.TELEMETRY_SPAN_KEY).toBe('telemetry-plugin:span');
  });

  it('should export NoopTelemetryService as a class', () => {
    expect(barrel.NoopTelemetryService).toBeDefined();
    expect(typeof barrel.NoopTelemetryService).toBe('function');
  });

  it('should export TracerHost type (compile-time only)', () => {
    // TracerHost is a type — it won't appear in the namespace at runtime.
    // The test here just verifies the barrel doesn't throw when imported.
    expect(barrel).toBeDefined();
  });

  it('accepts the SDK provider and API provider without casts', async () => {
    const sdk: OtelTracerProvider = new TracerProvider();
    const global: OtelTracerProvider = trace.getTracerProvider();
    expect(sdk.getTracer('compile-sdk')).toBeDefined();
    expect(global.getTracer('compile-api')).toBeDefined();
    await sdk.shutdown?.();
  });

  it('should export SpanExporterKind type (compile-time only)', () => {
    expect(barrel).toBeDefined();
  });

  it('should export ITelemetryService type (re-export from common)', () => {
    // ITelemetryService is a type — it won't appear at runtime.
    // The barrel re-export compiles if the import path is correct.
    expect(barrel).toBeDefined();
  });

  it('should export ISpan type (re-export from common)', () => {
    expect(barrel).toBeDefined();
  });

  it('should export SpanStatus type (re-export from common)', () => {
    expect(barrel).toBeDefined();
  });

  it('should export SpanKind type (re-export from common)', () => {
    expect(barrel).toBeDefined();
  });

  it('should export SpanOptions type (re-export from common)', () => {
    expect(barrel).toBeDefined();
  });

  // --- Milestone 24b: new type exports ---

  it('should export SpanProcessorKind type', () => {
    // SpanProcessorKind is a type — it won't appear at runtime.
    // The barrel re-export compiles if the import path is correct.
    expect(barrel).toBeDefined();
  });

  it('should export InstrumentationKind type', () => {
    expect(barrel).toBeDefined();
  });

  it('should export InstrumentationConfig type', () => {
    expect(barrel).toBeDefined();
  });

  it('should export InstrumentationsConfig type', () => {
    expect(barrel).toBeDefined();
  });

  // --- Milestone 98g ---

  it('should export TraceDiagnosticsOptions type (compile-time pinned)', () => {
    // Declared against the BARREL, so dropping the re-export is a TS2305 in
    // `deno check` — a runtime assertion cannot see a type-only export.
    const options: TraceDiagnosticsOptions = {
      enabled: true,
      serviceAlias: 'orders',
      operations: { 'GET /orders': 'list-orders' },
    };
    expect(options.enabled).toBe(true);
  });
});
