import { describe, it } from 'node:test';
import assert from 'node:assert';
import { telemetryOptions } from '../setu.config.ts';

/**
 * Runs `body` with the two variables `telemetryOptions()` reads set as given,
 * then restores exactly what was there: a variable that was unset is deleted.
 */
function withEnv(env: { endpoint?: string; nodeEnv?: string }, body: () => void): void {
  const previousEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const previousNodeEnv = process.env.NODE_ENV;
  if (env.endpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  else process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = env.endpoint;
  if (env.nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = env.nodeEnv;
  try {
    body();
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = previousEndpoint;
  }
}

describe('orders telemetry options', () => {
  it('configures no exporter for a production NODE_ENV without an endpoint', () => {
    // Production without a collector: noop mode, so a deployed pod logs
    // pure JSON. The options carry nothing — no exporter, no sampling.
    withEnv({ nodeEnv: 'production' }, () => {
      assert.deepStrictEqual(telemetryOptions(), {});
    });
  });

  it('ships spans over OTLP to the endpoint when one is set, in production too', () => {
    withEnv({ endpoint: 'http://collector:4318/v1/traces', nodeEnv: 'production' }, () => {
      const options = telemetryOptions();
      assert.equal(options.exporter, 'otlp');
      assert.equal(options.endpoint, 'http://collector:4318/v1/traces');
      assert.deepStrictEqual(options.baggage, { keys: ['region'] });
      assert.deepStrictEqual(options.sampling, { type: 'traceidratio', ratio: 1 });
    });
  });
});
