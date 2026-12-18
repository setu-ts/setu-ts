/**
 * The member's routes under the telemetry plugin's documented test seam: the
 * production `TelemetryPlugin` options (ratio 1, `region` baggage) with a
 * recording tracer host, so a test can read spans and `/metrics` exemplars
 * without an exporter shipping to production.
 *
 * @module
 */
import type { IKernelApplication } from '@setu-ts/kernel';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MetricsPlugin } from '@setu-ts/metrics-plugin';
import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';
import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { discoveryOptions } from '../../src/discovery/services.ts';
import { transportPlugins } from '../../src/transport/index.ts';
import { registerGeneratedRoutes } from '../../src/controllers/index.ts';
import { CUSTOM_METRICS } from '../../src/metrics/index.ts';
import { createRecordingTelemetry } from './tracer-host.ts';
import type { RecordingTelemetry } from './tracer-host.ts';

/** The member's telemetry options, with spans recorded instead of exported. */
export interface RecordingOrders {
  /** The unstarted application; wrap it in `createTestApp` to run requests. */
  readonly app: IKernelApplication;
  /** The recording host the app's telemetry plugin was built with. */
  readonly telemetry: RecordingTelemetry;
}

/**
 * Composes the member's routes with its telemetry and metrics options, the
 * tracer host swapped for the recording one. The member's own
 * `createApp()` stays in production telemetry mode (no exporter); this is the
 * test-side view of the same configuration.
 */
export async function recordingOrdersApp(): Promise<RecordingOrders> {
  const telemetry = await createRecordingTelemetry(1);
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ValidationPlugin({ errorFormat: 'rfc9457' }),
      // Present so a test's `overrideCapability` has the capability to replace.
      ServiceDiscoveryPlugin(discoveryOptions()),
      // The member's own gRPC client seam: billing is called the same way the
      // production composition calls it.
      ...transportPlugins(),
      MetricsPlugin({ exemplars: true, customMetrics: [...CUSTOM_METRICS] }),
      TelemetryPlugin({
        serviceName: 'orders',
        // Real mode is gated on `exporter`; the factory below replaces the
        // built-in host, so no console exporter is ever constructed.
        exporter: 'console',
        sampling: { type: 'traceidratio', ratio: 1 },
        baggage: { keys: ['region'] },
        tracerProviderFactory: () => Promise.resolve(telemetry.host),
      }),
    ],
  });
  registerGeneratedRoutes(app.router, app.services);
  return { app, telemetry };
}
