import { describe, it } from 'node:test';
import assert from 'node:assert';
import { telemetryOptions } from '../setu.config.ts';

describe('orders telemetry options', () => {
  it('configures no exporter for a production NODE_ENV without an endpoint', () => {
    const previousEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    process.env.NODE_ENV = 'production';
    try {
      // Production without a collector: noop mode, so a deployed pod logs
      // pure JSON. The options carry nothing — no exporter, no sampling.
      assert.deepStrictEqual(telemetryOptions(), {});
    } finally {
      // Restore exactly what was set: a variable that was unset is deleted.
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = previousEndpoint;
    }
  });
});
